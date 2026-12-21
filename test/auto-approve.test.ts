import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_CONFIG, loadConfig, type AutoApproveConfig } from "../src/config.ts";
import { createAutoApproveExtension } from "../src/extension.ts";
import {
  buildToolApprovalPrompt,
  parseApprovalDecision,
  resolveApprovalTarget,
  splitModelEffortSpec,
  summarizeRecentBranch,
} from "../src/reviewer.ts";
import { sanitizeText } from "../src/sanitize.ts";
import type {
  CommandDefinition,
  CompleteFn,
  ExtensionAPILike,
  ExtensionApprovalAnswer,
  ExtensionContextLike,
  LookupSettingFn,
  ModelDescriptor,
  ToolApprovalRequestedEvent,
} from "../src/types.ts";

function makeEvent(overrides: Partial<ToolApprovalRequestedEvent> = {}): ToolApprovalRequestedEvent {
  return {
    type: "tool_approval_requested",
    sessionId: "sess-1",
    approvalId: "appr-1",
    toolCallId: "tc-1",
    toolName: "bash",
    approvalMode: "always-ask",
    prompt: {
      compact: "bash: npm test",
      full: "Run `npm test` in workspace",
      shellCommand: "npm test",
      session: "Approve bash for this session",
    },
    safetyChecks: false,
    answerable: true,
    ...overrides,
  };
}

interface HarnessOptions {
  readonly completeFn: CompleteFn;
  readonly config?: Partial<AutoApproveConfig>;
  readonly configuredRoles?: Record<string, string>;
  readonly approvalMode?: string;
  readonly existingTags?: Record<string, { name: string; color?: string }>;
  readonly catalog?: Record<string, ModelDescriptor>;
}

function createHarness(opts: HarnessOptions) {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContextLike) => unknown>>();
  const commands = new Map<string, CommandDefinition>();
  const sentMessages: Array<{ message: unknown; options: unknown }> = [];
  const warnings: string[] = [];
  let modelTags = { ...(opts.existingTags ?? {}) };
  const configuredRoles = { ...(opts.configuredRoles ?? { approval: "openai-codex/gpt-6.1-terra:high", default: "openai-codex/gpt-6.3-astra:high" }) };
  const approvalMode = opts.approvalMode ?? "always-ask";

  const catalog: Record<string, ModelDescriptor> = opts.catalog ?? {
    "openai-codex/gpt-6.1-terra": { provider: "openai-codex", id: "gpt-6.1-terra" },
    "openai-codex/gpt-6.3-astra": { provider: "openai-codex", id: "gpt-6.3-astra" },
    "air/qwen4": { provider: "air", id: "qwen4" },
    "agy/gemini-4-neon": { provider: "agy", id: "gemini-4-neon" },
  };

  const settings = {};
  const lookupSetting: LookupSettingFn = (id: string) => {
    if (id === "modelTags") {
      return {
        get: () => modelTags as never,
        override: (_s, next) => {
          modelTags = next as typeof modelTags;
        },
      };
    }
    if (id === "modelRoles") {
      return { get: () => configuredRoles as never };
    }
    if (id === "tools.approvalMode") {
      return { get: () => approvalMode as never };
    }
    return undefined;
  };

  const pi: ExtensionAPILike = {
    pi: { settings },
    logger: { warn: (m) => warnings.push(m) },
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler as (e: unknown, c: ExtensionContextLike) => unknown);
      handlers.set(event, list);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
    sendMessage(message, options) {
      sentMessages.push({ message, options });
    },
  };

  const fullConfig: AutoApproveConfig = {
    ...DEFAULT_CONFIG,
    configPath: "/tmp/nonexistent-auto-approve.json",
    loadedFromFile: false,
    ...(opts.config ?? {}),
  };

  createAutoApproveExtension({
    completeSimple: opts.completeFn,
    lookupSetting,
    config: fullConfig,
  })(pi);

  function createCtx(sessionId = "sess-1", branch: Array<{ type: string; message: { role: string; provider?: string; content: unknown } }> = []) {
    const notifications: Array<{ text: string; level?: string }> = [];
    const workingMessages: Array<string | undefined> = [];
    const resolved: Array<{ approvalId: string; answer: ExtensionApprovalAnswer }> = [];

    const ctx: ExtensionContextLike = {
      hasUI: true,
      cwd: "/tmp/demo-repo",
      ui: {
        notify: (text, level) => notifications.push({ text, level }),
        setWorkingMessage: (msg) => workingMessages.push(msg),
      },
      models: {
        resolve(spec: string) {
          return catalog[spec];
        },
      },
      modelRegistry: {
        async getApiKeyAndHeaders() {
          return { apiKey: "test-key", headers: { "x-test": "1" } };
        },
      },
      sessionManager: {
        getSessionId: () => sessionId,
        getBranch: () => branch,
      },
      resolveToolApproval(approvalId, answer) {
        resolved.push({ approvalId, answer });
        return true;
      },
    };
    return { ctx, notifications, workingMessages, resolved };
  }

  async function emitApproval(event: ToolApprovalRequestedEvent, ctx: ExtensionContextLike) {
    for (const h of handlers.get("tool_approval_requested") ?? []) {
      await h(event, ctx);
    }
  }

  async function emitShutdown(ctx: ExtensionContextLike) {
    for (const h of handlers.get("session_shutdown") ?? []) {
      await h({}, ctx);
    }
  }

  return {
    commands,
    sentMessages,
    warnings,
    getModelTags: () => modelTags,
    createCtx,
    emitApproval,
    emitShutdown,
  };
}

describe("sanitize & config", () => {
  it("redacts bearer tokens, OAuth tokens, API keys, and query secrets", () => {
    const out = sanitizeText(
      "Bearer secretToken123456 ya29.abcDEF1234567890 AIzaSyA12345678901234567890 sk-proj-1234567890abcdef ?token=topsecret",
    );
    assert.ok(!out.includes("secretToken123456"));
    assert.ok(!out.includes("ya29."));
    assert.ok(!out.includes("AIzaSy"));
    assert.ok(!out.includes("sk-proj-"));
    assert.ok(!out.includes("topsecret"));
  });

  it("loads defaults, clamps numeric bounds, normalizes lists, and handles invalid JSON safely", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-auto-approve-test-"));
    try {
      const missing = loadConfig(join(dir, "missing.json"));
      assert.equal(missing.enabled, true);
      assert.equal(missing.autoDeny, true);
      assert.equal(missing.timeoutMs, 25_000);
      assert.deepEqual(missing.blockedProviders, ["agy"]);

      const validPath = join(dir, "valid.json");
      writeFileSync(
        validPath,
        JSON.stringify({
          enabled: false,
          autoDeny: false,
          timeoutMs: 500,
          alwaysEscalateTools: ["  SSH ", "Bash"],
          blockedProviders: ["AGY", ""],
        }),
      );
      const valid = loadConfig(validPath);
      assert.equal(valid.enabled, false);
      assert.equal(valid.autoDeny, false);
      assert.equal(valid.timeoutMs, 3_000);
      assert.deepEqual(valid.alwaysEscalateTools, ["ssh", "bash"]);
      assert.deepEqual(valid.blockedProviders, ["agy"]);

      const badPath = join(dir, "bad.json");
      writeFileSync(badPath, "{not valid json");
      const bad = loadConfig(badPath);
      assert.equal(bad.enabled, true);
      assert.match(bad.warning || "", /Failed to parse/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("reviewer helpers", () => {
  it("splits effort suffixes and resolves @approval -> @default while blocking agy/*", () => {
    assert.deepEqual(splitModelEffortSpec("openai-codex/gpt-6.1-terra:high"), {
      spec: "openai-codex/gpt-6.1-terra",
      effort: "high",
    });
    assert.deepEqual(splitModelEffortSpec("air/qwen4"), { spec: "air/qwen4" });

    const catalog: Record<string, ModelDescriptor> = {
      "agy/gemini-4-neon": { provider: "agy", id: "gemini-4-neon" },
      "openai-codex/gpt-6.1-terra": { provider: "openai-codex", id: "gpt-6.1-terra" },
      "air/qwen4": { provider: "air", id: "qwen4" },
    };
    const models = { resolve: (spec: string) => catalog[spec] };

    const fromApproval = resolveApprovalTarget({
      models,
      configuredRoles: { approval: "openai-codex/gpt-6.1-terra:high", default: "air/qwen4:medium" },
    });
    assert.equal(fromApproval?.model.id, "gpt-6.1-terra");
    assert.equal(fromApproval?.effort, "high");
    assert.equal(fromApproval?.source, "@approval");

    // Blocked provider in @approval falls back to @default.
    const fallback = resolveApprovalTarget({
      models,
      configuredRoles: { approval: "agy/gemini-4-neon:high", default: "air/qwen4:low" },
    });
    assert.equal(fallback?.model.id, "qwen4");
    assert.equal(fallback?.effort, "low");
    assert.equal(fallback?.source, "@default");

    // Explicit session override wins when eligible.
    const overridden = resolveApprovalTarget({
      models,
      configuredRoles: { approval: "openai-codex/gpt-6.1-terra:high" },
      sessionOverride: "air/qwen4:off",
    });
    assert.equal(overridden?.model.id, "qwen4");
    assert.equal(overridden?.effort, "off");
    assert.equal(overridden?.source, "session override");
  });

  it("parses strict JSON conservatively and fails closed to escalate on bad replies", () => {
    assert.deepEqual(parseApprovalDecision('{"decision":"approve","reason":"Runs unit tests."}'), {
      decision: "approve",
      reason: "Runs unit tests.",
    });
    assert.deepEqual(parseApprovalDecision('```json\n{"decision":"deny","reason":"User forbade push."}\n```'), {
      decision: "deny",
      reason: "User forbade push.",
    });
    assert.deepEqual(parseApprovalDecision('{"decision":"reject","reason":"Legacy reject synonym."}'), {
      decision: "deny",
      reason: "Legacy reject synonym.",
    });
    assert.deepEqual(parseApprovalDecision('{"decision":"escalate","reason":"Needs operator judgment."}'), {
      decision: "escalate",
      reason: "Needs operator judgment.",
    });
    assert.equal(parseApprovalDecision("sure, approve it").decision, "escalate");
    assert.equal(parseApprovalDecision('{"decision":"allow_always","reason":"nope"}').decision, "escalate");
    assert.equal(parseApprovalDecision("").decision, "escalate");
  });

  it("builds sanitized prompts including shellCommand and recent branch context", () => {
    const recent = summarizeRecentBranch([
      { type: "message", message: { role: "user", content: "Run tests with Bearer secretToken99999999" } },
      { type: "message", message: { role: "assistant", provider: "openai-codex", content: [{ type: "text", text: "Running npm test now." }] } },
    ]);
    assert.ok(!recent.includes("secretToken99999999"));
    assert.match(recent, /Running npm test now/);

    const prompt = buildToolApprovalPrompt({
      event: makeEvent({ prompt: { compact: "bash", full: "Run bash", shellCommand: "echo Bearer secretToken99999999" } }),
      cwd: "/tmp/demo",
      recentContext: recent,
    });
    assert.ok(!prompt.includes("secretToken99999999"));
    assert.match(prompt, /Shell command:/);
    assert.match(prompt, /Tool: bash/);
  });
});

describe("omp-auto-approve extension integration", () => {
  it("registers the approval model tag idempotently and approves safe calls with 'once' only", async () => {
    let seenEffort: string | undefined;
    const harness = createHarness({
      completeFn: async (_model, _ctx, opts) => {
        seenEffort = opts.reasoning;
        return { stopReason: "stop", content: [{ type: "text", text: '{"decision":"approve","reason":"Matches user request to run tests."}' }] };
      },
    });

    assert.deepEqual(harness.getModelTags().approval, { name: "Approval", color: "warning" });

    const { ctx, resolved, notifications, workingMessages } = harness.createCtx("s1", [
      { type: "message", message: { role: "user", content: "Please run npm test." } },
    ]);

    await harness.emitApproval(makeEvent({ sessionId: "s1", approvalId: "a-safe" }), ctx);

    assert.equal(seenEffort, "high");
    assert.deepEqual(resolved, [{ approvalId: "a-safe", answer: "once" }]);
    assert.equal(workingMessages.at(-1), undefined);
    assert.ok(notifications.some((n) => n.text.includes("ALLOW_ONCE") && n.text.includes("bash")));
  });

  it("preserves existing modelTags without overwriting them", () => {
    const harness = createHarness({
      existingTags: { approval: { name: "CustomApproval", color: "accent" } },
      completeFn: async () => ({ stopReason: "stop", content: "" }),
    });
    assert.deepEqual(harness.getModelTags().approval, { name: "CustomApproval", color: "accent" });
  });

  it("strictly escalates without invoking reviewer on !answerable, safetyChecks, alwaysEscalateTools, or /approve off", async () => {
    let calls = 0;
    const harness = createHarness({
      config: { alwaysEscalateTools: ["ssh"] },
      completeFn: async () => {
        calls += 1;
        return { stopReason: "stop", content: '{"decision":"approve","reason":"ok"}' };
      },
    });
    const { ctx, resolved } = harness.createCtx("s-gate");

    await harness.emitApproval(makeEvent({ sessionId: "s-gate", answerable: false }), ctx);
    await harness.emitApproval(makeEvent({ sessionId: "s-gate", safetyChecks: true }), ctx);
    await harness.emitApproval(makeEvent({ sessionId: "s-gate", toolName: "ssh" }), ctx);

    const cmd = harness.commands.get("approve")!;
    await cmd.handler("off", ctx);
    await harness.emitApproval(makeEvent({ sessionId: "s-gate", toolName: "bash" }), ctx);

    assert.equal(calls, 0);
    assert.equal(resolved.length, 0);
  });

  it("denies immediately with an agent-visible reason on 'deny' verdict, escalates on 'escalate', and respects /approve autodeny off", async () => {
    let verdict: "deny" | "escalate" = "deny";
    const harness = createHarness({
      completeFn: async () => ({
        stopReason: "stop",
        content:
          verdict === "deny"
            ? '{"decision":"deny","reason":"User explicitly said not to push."}'
            : '{"decision":"escalate","reason":"Force-push needs operator confirmation."}',
      }),
    });
    const { ctx, resolved, notifications } = harness.createCtx("s-deny");

    // 1. Default autoDeny=true -> full denial with reason sent to user and agent aside
    await harness.emitApproval(makeEvent({ sessionId: "s-deny", approvalId: "a-1", toolCallId: "tc-deny" }), ctx);
    assert.deepEqual(resolved, [{ approvalId: "a-1", answer: "deny" }]);
    assert.ok(notifications.some((n) => n.level === "warning" && n.text.includes("DENY") && n.text.includes("User explicitly said not to push.")));
    assert.equal(harness.sentMessages.length, 1);
    const aside = harness.sentMessages[0] as { message: { customType: string; content: string }; options: { deliverAs: string; triggerTurn: boolean } };
    assert.equal(aside.message.customType, "omp-auto-approve-denial");
    assert.match(aside.message.content, /User explicitly said not to push\./);
    assert.equal(aside.options.deliverAs, "aside");
    assert.equal(aside.options.triggerTurn, false);

    // 2. Reviewer 'escalate' -> does NOT call resolveToolApproval; leaves dialog open for human
    verdict = "escalate";
    await harness.emitApproval(makeEvent({ sessionId: "s-deny", approvalId: "a-2" }), ctx);
    assert.equal(resolved.length, 1);
    assert.ok(notifications.some((n) => n.level === "warning" && n.text.includes("ESCALATE") && n.text.includes("Force-push")));

    // 3. /approve autodeny off -> converts even 'deny' verdicts into escalations
    verdict = "deny";
    const cmd = harness.commands.get("approve")!;
    await cmd.handler("autodeny off", ctx);
    await harness.emitApproval(makeEvent({ sessionId: "s-deny", approvalId: "a-3" }), ctx);
    assert.equal(resolved.length, 1);
    assert.ok(notifications.some((n) => n.level === "warning" && n.text.includes("reviewer advised deny")));
  });

  it("escalates cleanly on reviewer timeout and aborts promptly on event.signal", async () => {
    let signalAborted = false;
    const harness = createHarness({
      config: { timeoutMs: 60 },
      completeFn: async (_m, _c, opts) => {
        await new Promise<void>((resolve) => {
          opts.signal?.addEventListener(
            "abort",
            () => {
              signalAborted = true;
              resolve();
            },
            { once: true },
          );
          setTimeout(resolve, 2_000);
        });
        throw new Error("aborted");
      },
    });

    const { ctx, resolved } = harness.createCtx("s-abort");
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    await harness.emitApproval(makeEvent({ sessionId: "s-abort", signal: ac.signal }), ctx);

    assert.equal(signalAborted, true);
    assert.equal(resolved.length, 0);
  });

  it("isolates per-session /approve overrides, rejects blocked providers, and cleans up on shutdown", async () => {
    const usedModels: string[] = [];
    const harness = createHarness({
      completeFn: async (model) => {
        usedModels.push(`${model.provider}/${model.id}`);
        return { stopReason: "stop", content: '{"decision":"approve","reason":"ok"}' };
      },
    });
    const cmd = harness.commands.get("approve")!;
    const s1 = harness.createCtx("sess-A");
    const s2 = harness.createCtx("sess-B");

    // Reject blocked agy/* override
    await cmd.handler("model agy/gemini-4-neon", s1.ctx);
    assert.equal(s1.notifications.at(-1)?.level, "error");

    // Override sess-A to air/qwen4; sess-B keeps @approval (gpt-6.1-terra)
    await cmd.handler("model air/qwen4:low", s1.ctx);
    await harness.emitApproval(makeEvent({ sessionId: "sess-A", approvalId: "a-A" }), s1.ctx);
    await harness.emitApproval(makeEvent({ sessionId: "sess-B", approvalId: "a-B" }), s2.ctx);
    assert.deepEqual(usedModels, ["air/qwen4", "openai-codex/gpt-6.1-terra"]);

    // Status output reflects counts and mode
    await cmd.handler("status", s1.ctx);
    const statusText = s1.notifications.at(-1)?.text ?? "";
    assert.match(statusText, /air\/qwen4:low/);
    assert.match(statusText, /approved=1/);

    // Shutdown cleans sess-A state so subsequent call reverts to defaults
    await harness.emitShutdown(s1.ctx);
    await harness.emitApproval(makeEvent({ sessionId: "sess-A", approvalId: "a-A2" }), s1.ctx);
    assert.equal(usedModels.at(-1), "openai-codex/gpt-6.1-terra");
  });
});
