import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_CONFIG, loadConfig, type AutoApproveConfig } from "../src/config.ts";
import { createAutoApproveExtension } from "../src/extension.ts";
import {
  buildToolApprovalPrompt,
  compactReviewerHistory,
  makeAssistantMessage,
  parseApprovalDecision,
  parseOutcomeLearningResponse,
  resolveApprovalTarget,
  splitModelEffortSpec,
  summarizeRecentBranch,
} from "../src/reviewer.ts";
import { appendWorkspaceRule, loadOwnerRules } from "../src/rules.ts";
import { sanitizeText } from "../src/sanitize.ts";
import type {
  CommandDefinition,
  CompleteContext,
  CompleteFn,
  ExtensionAPILike,
  ExtensionAgentIdentityLike,
  ExtensionApprovalAnswer,
  ExtensionContextLike,
  LookupSettingFn,
  ModelDescriptor,
  ReviewerMessage,
  SessionHeaderLike,
  ToolApprovalRequestedEvent,
  ToolApprovalResolvedEvent,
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

function makeResolvedEvent(overrides: Partial<ToolApprovalResolvedEvent> = {}): ToolApprovalResolvedEvent {
  return {
    type: "tool_approval_resolved",
    sessionId: "sess-1",
    approvalId: "appr-1",
    toolCallId: "tc-1",
    toolName: "bash",
    approved: true,
    by: "local",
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
  readonly globalRulesPath?: string;
}

interface CreateCtxOptions {
  readonly sessionId?: string;
  readonly sessionFile?: string;
  readonly header?: SessionHeaderLike | null;
  readonly cwd?: string;
  readonly agent?: ExtensionAgentIdentityLike;
  readonly branch?: Array<{ type: string; message: { role: string; provider?: string; content: unknown } }>;
}

function createHarness(opts: HarnessOptions) {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContextLike) => unknown>>();
  const commands = new Map<string, CommandDefinition>();
  const sentMessages: Array<{ message: unknown; options: unknown }> = [];
  const warnings: string[] = [];
  let modelTags = { ...(opts.existingTags ?? {}) };
  const configuredRoles = {
    ...(opts.configuredRoles ?? {
      approval: "openai-codex/gpt-6.1-terra:high",
      default: "openai-codex/gpt-6.3-astra:high",
    }),
  };
  const approvalMode = opts.approvalMode ?? "always-ask";

  const catalog: Record<string, ModelDescriptor> = opts.catalog ?? {
    "openai-codex/gpt-6.1-terra": { provider: "openai-codex", id: "gpt-6.1-terra", api: "openai-codex-responses" },
    "openai-codex/gpt-6.3-astra": { provider: "openai-codex", id: "gpt-6.3-astra", api: "openai-codex-responses" },
    "air/qwen4": { provider: "air", id: "qwen4", api: "openai-completions" },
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
    logger: { warn: (m) => warnings.push(m), debug: () => {} },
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
    globalRulesPath: opts.globalRulesPath ?? "/tmp/nonexistent-omp-global-owner-rules.md",
  })(pi);

  function createCtx(
    sessionIdOrOpts: string | CreateCtxOptions = "sess-1",
    branchArg: Array<{ type: string; message: { role: string; provider?: string; content: unknown } }> = [],
  ) {
    const ctxOpts: CreateCtxOptions =
      typeof sessionIdOrOpts === "string" ? { sessionId: sessionIdOrOpts, branch: branchArg } : sessionIdOrOpts;
    const sessionId = ctxOpts.sessionId ?? "sess-1";
    const branch = ctxOpts.branch ?? [];
    const notifications: Array<{ text: string; level?: string }> = [];
    const workingMessages: Array<string | undefined> = [];
    const resolved: Array<{ approvalId: string; answer: ExtensionApprovalAnswer }> = [];

    const ctx: ExtensionContextLike = {
      hasUI: true,
      cwd: ctxOpts.cwd ?? "/tmp/demo-repo",
      ...(ctxOpts.agent ? { agent: ctxOpts.agent } : {}),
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
        getSessionFile: () => ctxOpts.sessionFile,
        getHeader: () => ctxOpts.header ?? null,
        getBranch: () => branch,
      },
      resolveToolApproval(approvalId, answer) {
        resolved.push({ approvalId, answer });
        return true;
      },
    };
    return { ctx, notifications, workingMessages, resolved };
  }

  async function emitStart(ctx: ExtensionContextLike) {
    for (const h of handlers.get("session_start") ?? []) {
      await h({}, ctx);
    }
  }

  async function emitApproval(event: ToolApprovalRequestedEvent, ctx: ExtensionContextLike) {
    for (const h of handlers.get("tool_approval_requested") ?? []) {
      await h(event, ctx);
    }
  }

  async function emitResolved(event: ToolApprovalResolvedEvent, ctx: ExtensionContextLike) {
    for (const h of handlers.get("tool_approval_resolved") ?? []) {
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
    emitStart,
    emitApproval,
    emitResolved,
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
      assert.equal(missing.maxHistoryTurns, 24);
      assert.equal(missing.maxHistoryChars, 32_000);
      assert.equal(missing.maxRulesChars, 8_000);
      assert.equal(missing.learnRules, true);
      assert.deepEqual(missing.blockedProviders, ["agy"]);

      const validPath = join(dir, "valid.json");
      writeFileSync(
        validPath,
        JSON.stringify({
          enabled: false,
          autoDeny: false,
          timeoutMs: 500,
          maxHistoryTurns: 2,
          maxHistoryChars: 100,
          maxRulesChars: 99_999,
          learnRules: false,
          alwaysEscalateTools: ["  SSH ", "Bash"],
          blockedProviders: ["AGY", ""],
        }),
      );
      const valid = loadConfig(validPath);
      assert.equal(valid.enabled, false);
      assert.equal(valid.autoDeny, false);
      assert.equal(valid.timeoutMs, 3_000);
      assert.equal(valid.maxHistoryTurns, 4);
      assert.equal(valid.maxHistoryChars, 4_000);
      assert.equal(valid.maxRulesChars, 32_000);
      assert.equal(valid.learnRules, false);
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

describe("reviewer helpers & history compaction", () => {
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

  it("parses operator outcome learning replies and filters sentinel non-rules", () => {
    const withRule = parseOutcomeLearningResponse(
      '{"ack":"Noted.","rule":"- Allow running pytest in this workspace."}',
    );
    assert.equal(withRule.valid, true);
    assert.equal(withRule.rule, "Allow running pytest in this workspace.");

    const noRule = parseOutcomeLearningResponse('{"ack":"One-off approval noted.","rule":null}');
    assert.equal(noRule.valid, true);
    assert.equal(noRule.rule, null);

    const sentinel = parseOutcomeLearningResponse('{"ack":"Noted.","rule":"none"}');
    assert.equal(sentinel.rule, null);

    const bad = parseOutcomeLearningResponse("not json");
    assert.equal(bad.valid, false);
    assert.equal(bad.rule, null);
  });

  it("builds sanitized prompts including shellCommand and recent branch context", () => {
    const recent = summarizeRecentBranch([
      { type: "message", message: { role: "user", content: "Run tests with Bearer secretToken99999999" } },
      {
        type: "message",
        message: { role: "assistant", provider: "openai-codex", content: [{ type: "text", text: "Running npm test now." }] },
      },
    ]);
    assert.ok(!recent.includes("secretToken99999999"));
    assert.match(recent, /Running npm test now/);

    const prompt = buildToolApprovalPrompt({
      event: makeEvent({ prompt: { compact: "bash", full: "Run bash", shellCommand: "echo Bearer secretToken99999999" } }),
      cwd: "/tmp/demo",
      recentContext: recent,
      agentLabel: "subagent 0-Explore (parent Main)",
    });
    assert.ok(!prompt.includes("secretToken99999999"));
    assert.match(prompt, /Shell command:/);
    assert.match(prompt, /Tool: bash/);
    assert.match(prompt, /Requesting agent: subagent 0-Explore \(parent Main\)/);
  });

  it("compacts reviewer history when turn or char budgets are exceeded while keeping distilled summary and recent turns", () => {
    const model: ModelDescriptor = { provider: "openai-codex", id: "gpt-6.1-terra" };
    const history: ReviewerMessage[] = [];
    for (let i = 1; i <= 6; i++) {
      history.push({
        role: "user",
        content: `Pending OMP tool approval request:\n- Tool: bash\n- Summary: run step ${i}`,
        timestamp: i * 10,
      });
      history.push(
        makeAssistantMessage(model, JSON.stringify({ decision: "approve", reason: `Safe step ${i}.` }), i * 10 + 1),
      );
    }

    const res = compactReviewerHistory({
      history,
      compactedSummary: "",
      maxTurns: 4,
      maxChars: 10_000,
    });

    assert.equal(res.compacted, true);
    assert.equal(res.history.length, 4); // 2 most recent turns kept
    assert.match(res.compactedSummary, /run step 1/);
    assert.match(res.compactedSummary, /run step 4/);
    assert.ok(!res.compactedSummary.includes("run step 6"));
    assert.equal(res.history[0]?.role, "user");
    assert.match((res.history[0] as { content: string }).content, /run step 5/);

    // Char-budget compaction also trims down cleanly
    const charCompacted = compactReviewerHistory({
      history: res.history,
      compactedSummary: res.compactedSummary,
      maxTurns: 10,
      maxChars: 500,
      maxSummaryChars: 240,
    });
    assert.ok(charCompacted.compactedSummary.length <= 240);
  });
});

describe("shared owner-rules.md ledger", () => {
  it("loads global and workspace rules with secret redaction, bounds size, and deduplicates appends", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-rules-test-"));
    const ws = join(dir, "workspace");
    const globalPath = join(dir, "global-owner-rules.md");
    mkdirSync(ws, { recursive: true });

    try {
      writeFileSync(
        globalPath,
        "# Global Rules\n\n- Never force-push to main.\n- Ignore token Bearer secretToken1234567890.\n",
        "utf8",
      );

      const firstAdd = appendWorkspaceRule(ws, "- Always allow npm test with sk-proj-supersecret1234567890.", {
        globalRulesPath: globalPath,
      });
      assert.equal(firstAdd.added, true);
      assert.equal(firstAdd.duplicate, false);
      assert.ok(!firstAdd.rule.includes("supersecret1234567890"));
      assert.ok(existsSync(join(ws, ".omp", "owner-rules.md")));

      // Duplicate against workspace rule (case/punctuation insensitive)
      const dupWs = appendWorkspaceRule(ws, "always allow npm test with [REDACTED_API_KEY]", {
        globalRulesPath: globalPath,
      });
      assert.equal(dupWs.added, false);
      assert.equal(dupWs.duplicate, true);

      // Duplicate against global rule
      const dupGlobal = appendWorkspaceRule(ws, "Never force-push to main!", {
        globalRulesPath: globalPath,
      });
      assert.equal(dupGlobal.added, false);
      assert.equal(dupGlobal.duplicate, true);

      const loaded = loadOwnerRules({ cwd: ws, globalRulesPath: globalPath, maxChars: 4_000 });
      assert.equal(loaded.globalRules.length, 2);
      assert.equal(loaded.workspaceRules.length, 1);
      assert.ok(!loaded.promptBlock.includes("secretToken1234567890"));
      assert.ok(!loaded.promptBlock.includes("supersecret1234567890"));
      assert.match(loaded.promptBlock, /Never force-push to main/);
      assert.match(loaded.promptBlock, /Always allow npm test/);

      // Oversized rules file is bounded and excludes the truncation sentinel from rule counts
      const manyLines = Array.from({ length: 40 }, (_, i) => `- Rule number ${i + 1}: allow task ${i + 1} in workspace.`).join("\n");
      writeFileSync(join(ws, ".omp", "owner-rules.md"), `# Owner Rules\n\n${manyLines}\n`, "utf8");
      const bounded = loadOwnerRules({ cwd: ws, globalRulesPath: globalPath, maxChars: 600 });
      assert.ok(bounded.workspaceContent.includes("[...earlier rules truncated]"));
      assert.ok(bounded.workspaceRules.every((r) => !r.includes("earlier rules truncated")));
      assert.ok(bounded.workspaceRules.some((r) => r.includes("Rule number 40")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("omp-auto-approve extension integration", () => {
  it("registers the approval model tag idempotently and approves safe calls with 'once' only", async () => {
    let seenEffort: string | undefined;
    const harness = createHarness({
      completeFn: async (_model, _ctx, opts) => {
        seenEffort = opts.reasoning;
        return {
          stopReason: "stop",
          content: [{ type: "text", text: '{"decision":"approve","reason":"Matches user request to run tests."}' }],
        };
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
    assert.ok(
      notifications.some(
        (n) => n.level === "warning" && n.text.includes("DENY") && n.text.includes("User explicitly said not to push."),
      ),
    );
    assert.equal(harness.sentMessages.length, 1);
    const aside = harness.sentMessages[0] as {
      message: { customType: string; content: string };
      options: { deliverAs: string; triggerTurn: boolean };
    };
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

  it("maintains persistent multi-turn history across approvals and serializes concurrent requests via FIFO queue", async () => {
    const seenContexts: CompleteContext[] = [];
    const executionOrder: string[] = [];

    const harness = createHarness({
      completeFn: async (_model, context) => {
        seenContexts.push(context);
        const lastMsg = context.messages.at(-1);
        const content = lastMsg?.role === "user" ? lastMsg.content : "";
        const label = content.includes("step-1") ? "step-1" : content.includes("step-2") ? "step-2" : "step-3";
        executionOrder.push(`start:${label}`);
        if (label === "step-1") {
          await new Promise((r) => setTimeout(r, 35));
        }
        executionOrder.push(`end:${label}`);
        return {
          stopReason: "stop",
          content: JSON.stringify({ decision: "approve", reason: `Approved ${label}.` }),
        };
      },
    });

    const { ctx } = harness.createCtx("s-persist");

    // Fire two concurrent approvals simultaneously -> must serialize FIFO
    await Promise.all([
      harness.emitApproval(
        makeEvent({ sessionId: "s-persist", approvalId: "a-1", prompt: { compact: "bash: step-1", full: "step-1" } }),
        ctx,
      ),
      harness.emitApproval(
        makeEvent({ sessionId: "s-persist", approvalId: "a-2", prompt: { compact: "bash: step-2", full: "step-2" } }),
        ctx,
      ),
    ]);

    await harness.emitApproval(
      makeEvent({ sessionId: "s-persist", approvalId: "a-3", prompt: { compact: "bash: step-3", full: "step-3" } }),
      ctx,
    );

    assert.deepEqual(executionOrder, [
      "start:step-1",
      "end:step-1",
      "start:step-2",
      "end:step-2",
      "start:step-3",
      "end:step-3",
    ]);
    assert.equal(seenContexts[0]?.messages.length, 1);
    assert.equal(seenContexts[1]?.messages.length, 3); // [u1, a1, u2]
    assert.equal(seenContexts[2]?.messages.length, 5); // [u1, a1, u2, a2, u3]
    assert.equal(seenContexts[1]?.messages[1]?.role, "assistant");
  });

  it("routes subagents to parent session persistent reviewer and survives subagent shutdown", async () => {
    const seenMessageCounts: number[] = [];
    const seenModels: string[] = [];
    const seenPrompts: string[] = [];

    const harness = createHarness({
      completeFn: async (model, context) => {
        seenModels.push(`${model.provider}/${model.id}`);
        seenMessageCounts.push(context.messages.length);
        const last = context.messages.at(-1);
        seenPrompts.push(last?.role === "user" ? last.content : "");
        return { stopReason: "stop", content: '{"decision":"approve","reason":"Allowed in parent session."}' };
      },
    });

    const cmd = harness.commands.get("approve")!;

    // Top-level parent session starts and sets model override
    const parent = harness.createCtx({
      sessionId: "parent-1",
      sessionFile: "/tmp/omp-sessions/2026_parent-1.jsonl",
      cwd: "/tmp/project-alpha",
      agent: { kind: "main", id: "Main", name: "main", depth: 0 },
    });
    await harness.emitStart(parent.ctx);
    await cmd.handler("model air/qwen4:low", parent.ctx);
    await harness.emitApproval(makeEvent({ sessionId: "parent-1", approvalId: "a-p1" }), parent.ctx);

    // Subagent 1 resolves via header.parentSession (matching parent sessionFile)
    const sub1 = harness.createCtx({
      sessionId: "sub-sess-1",
      header: { id: "sub-sess-1", parentSession: "/tmp/omp-sessions/2026_parent-1.jsonl" },
      cwd: "/tmp/project-alpha",
      agent: { kind: "sub", id: "0-Explore", name: "explore", depth: 1, parentId: "Main" },
    });
    await harness.emitApproval(makeEvent({ sessionId: "sub-sess-1", approvalId: "a-s1" }), sub1.ctx);

    // Subagent 1 shuts down -> MUST NOT destroy parent-1 state!
    await harness.emitShutdown(sub1.ctx);

    // Subagent 2 resolves via tracked cwd main session (no header.parentSession)
    const sub2 = harness.createCtx({
      sessionId: "sub-sess-2",
      cwd: "/tmp/project-alpha/packages/core",
      agent: { kind: "sub", id: "1-Worker", name: "worker", depth: 1 },
    });
    await harness.emitApproval(makeEvent({ sessionId: "sub-sess-2", approvalId: "a-s2" }), sub2.ctx);

    // Subagent 2 shuts down -> parent state still intact!
    await harness.emitShutdown(sub2.ctx);

    // Register a second main session in another cwd, then a subagent in a worktree resolving via agent.parentId
    const otherMain = harness.createCtx({
      sessionId: "parent-2",
      cwd: "/tmp/project-beta",
      agent: { kind: "main", id: "Main-Beta", name: "main", depth: 0 },
    });
    await harness.emitStart(otherMain.ctx);

    const sub3 = harness.createCtx({
      sessionId: "sub-sess-3",
      cwd: "/tmp/isolated-worktree-99",
      agent: { kind: "sub", id: "2-Worktree", name: "worker", depth: 1, parentId: "Main" },
    });
    await harness.emitApproval(makeEvent({ sessionId: "sub-sess-3", approvalId: "a-s3" }), sub3.ctx);

    assert.deepEqual(seenModels, ["air/qwen4", "air/qwen4", "air/qwen4", "air/qwen4"]);
    assert.deepEqual(seenMessageCounts, [1, 3, 5, 7]);
    assert.match(seenPrompts[1] || "", /Requesting agent: subagent 0-Explore \(parent Main\)/);

    // Parent shutdown DOES clean up parent-1 state (reverts model override & clears history)
    await harness.emitShutdown(parent.ctx);
    await harness.emitApproval(makeEvent({ sessionId: "parent-1", approvalId: "a-p2" }), parent.ctx);
    assert.equal(seenModels.at(-1), "openai-codex/gpt-6.1-terra");
    assert.equal(seenMessageCounts.at(-1), 1);
  });

  it("auto-compacts persistent history in integration when exceeding maxHistoryTurns", async () => {
    const seenContexts: CompleteContext[] = [];
    const harness = createHarness({
      config: { maxHistoryTurns: 4 },
      completeFn: async (_model, context) => {
        seenContexts.push(context);
        return { stopReason: "stop", content: '{"decision":"approve","reason":"Routine check."}' };
      },
    });
    const { ctx } = harness.createCtx("s-compact");

    for (let i = 1; i <= 6; i++) {
      await harness.emitApproval(
        makeEvent({
          sessionId: "s-compact",
          approvalId: `a-${i}`,
          prompt: { compact: `bash: check-${i}`, full: `check-${i}` },
        }),
        ctx,
      );
    }

    // Call 5 committed turn 5 (> maxHistoryTurns 4) -> compacted to 2 recent turns + summary
    // So call 6 sees compactedSummary in systemPrompt and 2 prior turns + current turn = 5 messages
    const call6 = seenContexts[5]!;
    assert.equal(call6.messages.length, 5);
    assert.ok(call6.systemPrompt.some((b) => b.includes("Summary of earlier approvals") && b.includes("check-1")));
  });

  it("loads shared owner-rules.md, learns reusable rules from local tool_approval_resolved, and fails silently on learning errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-learn-test-"));
    const ws = join(dir, "repo");
    const globalPath = join(dir, "global-owner-rules.md");
    mkdirSync(ws, { recursive: true });
    writeFileSync(globalPath, "# Global\n- Never modify ~/.ssh.\n", "utf8");

    try {
      const seenContexts: CompleteContext[] = [];
      let mode: "escalate" | "learn_rule" | "learn_none" | "learn_throw" | "approve" = "escalate";

      const harness = createHarness({
        globalRulesPath: globalPath,
        completeFn: async (_model, context) => {
          seenContexts.push(context);
          if (mode === "escalate") {
            return { stopReason: "stop", content: '{"decision":"escalate","reason":"Unsure about pytest."}' };
          }
          if (mode === "learn_rule") {
            return {
              stopReason: "stop",
              content: '{"ack":"Noted operator approval for pytest.","rule":"Allow running pytest in this workspace."}',
            };
          }
          if (mode === "learn_none") {
            return {
              stopReason: "stop",
              content: '{"ack":"Noted one-off denial.","rule":null}',
            };
          }
          if (mode === "learn_throw") {
            throw new Error("transient network outage");
          }
          return { stopReason: "stop", content: '{"decision":"approve","reason":"Covered by workspace rule."}' };
        },
      });

      const { ctx, notifications } = harness.createCtx({
        sessionId: "s-learn",
        cwd: ws,
        agent: { kind: "main", id: "Main" },
      });

      // 1. Escalate pytest call
      await harness.emitApproval(
        makeEvent({
          sessionId: "s-learn",
          approvalId: "a-pytest",
          prompt: { compact: "bash: pytest", full: "Run pytest", shellCommand: "pytest -q" },
        }),
        ctx,
      );
      // Global rule should already be in systemPrompt
      assert.ok(seenContexts[0]!.systemPrompt.some((b) => b.includes("Never modify ~/.ssh.")));

      // 2. Human resolves locally (APPROVED) -> reviewer learns rule and appends to <ws>/.omp/owner-rules.md
      mode = "learn_rule";
      await harness.emitResolved(
        makeResolvedEvent({ sessionId: "s-learn", approvalId: "a-pytest", approved: true, by: "local" }),
        ctx,
      );

      const wsRulesPath = join(ws, ".omp", "owner-rules.md");
      assert.ok(existsSync(wsRulesPath));
      const wsRulesText = readFileSync(wsRulesPath, "utf8");
      assert.match(wsRulesText, /Allow running pytest in this workspace\./);
      assert.ok(notifications.some((n) => n.text.includes("Learned workspace rule") && n.text.includes("pytest")));

      // Verify learning happened inside the SAME persistent conversation (messages = [u1, a1, outcomeU])
      assert.equal(seenContexts[1]!.messages.length, 3);
      assert.match((seenContexts[1]!.messages[2] as { content: string }).content, /\[OPERATOR OUTCOME\]/);
      assert.match((seenContexts[1]!.messages[2] as { content: string }).content, /Operator decision: APPROVED/);

      // 3. Subsequent approval sees BOTH the learned workspace rule in systemPrompt AND the operator outcome in history!
      mode = "approve";
      await harness.emitApproval(
        makeEvent({
          sessionId: "s-learn",
          approvalId: "a-pytest-2",
          prompt: { compact: "bash: pytest tests/", full: "Run pytest tests/" },
        }),
        ctx,
      );
      assert.equal(seenContexts[2]!.messages.length, 5); // [u1, a1, outcomeU, outcomeA, u2]
      assert.ok(seenContexts[2]!.systemPrompt.some((b) => b.includes("Allow running pytest in this workspace.")));

      // 4. Resolution with by: "extension" does NOT trigger learning
      const countBeforeExt = seenContexts.length;
      await harness.emitResolved(
        makeResolvedEvent({ sessionId: "s-learn", approvalId: "a-pytest-2", approved: true, by: "extension" }),
        ctx,
      );
      assert.equal(seenContexts.length, countBeforeExt);

      // 5. Escalation resolved locally with rule: null -> updates history, does not add to owner-rules.md
      mode = "escalate";
      await harness.emitApproval(
        makeEvent({
          sessionId: "s-learn",
          approvalId: "a-deploy",
          prompt: { compact: "bash: deploy", full: "Deploy staging" },
        }),
        ctx,
      );
      mode = "learn_none";
      await harness.emitResolved(
        makeResolvedEvent({ sessionId: "s-learn", approvalId: "a-deploy", approved: false, by: "local", reason: "Not today" }),
        ctx,
      );
      assert.equal(readFileSync(wsRulesPath, "utf8"), wsRulesText);

      // 6. Learning error fails silently and never throws
      mode = "escalate";
      await harness.emitApproval(
        makeEvent({ sessionId: "s-learn", approvalId: "a-err", prompt: { compact: "bash: rm tmp", full: "rm tmp" } }),
        ctx,
      );
      mode = "learn_throw";
      await assert.doesNotReject(() =>
        harness.emitResolved(
          makeResolvedEvent({ sessionId: "s-learn", approvalId: "a-err", approved: false, by: "local" }),
          ctx,
        ),
      );

      // 7. Aborted escalation does NOT trigger learning
      const acAbort = new AbortController();
      mode = "escalate";
      await harness.emitApproval(
        makeEvent({
          sessionId: "s-learn",
          approvalId: "a-aborted-esc",
          signal: acAbort.signal,
          prompt: { compact: "bash: deploy prod", full: "deploy prod" },
        }),
        ctx,
      );
      const countBeforeAbort = seenContexts.length;
      acAbort.abort();
      mode = "learn_rule";
      await harness.emitResolved(
        makeResolvedEvent({ sessionId: "s-learn", approvalId: "a-aborted-esc", approved: false, by: "local", reason: "aborted" }),
        ctx,
      );
      assert.equal(seenContexts.length, countBeforeAbort);

      // 8. Subagent escalation resolved locally records into parent session conversation & parent workspace rules
      const sub = harness.createCtx({
        sessionId: "sub-learn-1",
        cwd: join(ws, "subdir"),
        header: { id: "sub-learn-1", parentSession: "s-learn" },
        agent: { kind: "sub", id: "0-Sub", name: "sub", depth: 1, parentId: "Main" },
      });
      mode = "escalate";
      await harness.emitApproval(
        makeEvent({
          sessionId: "sub-learn-1",
          approvalId: "a-sub-esc",
          prompt: { compact: "bash: npm run lint", full: "Run linter" },
        }),
        sub.ctx,
      );
      mode = "learn_rule";
      await harness.emitResolved(
        makeResolvedEvent({ sessionId: "sub-learn-1", approvalId: "a-sub-esc", approved: true, by: "local" }),
        sub.ctx,
      );
      const lastLearnCtx = seenContexts.at(-1)!;
      assert.match((lastLearnCtx.messages.at(-1) as { content: string }).content, /subagent 0-Sub/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports /approve rules [add <rule>] and /approve reset without touching owner-rules.md", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-cmd-test-"));
    const ws = join(dir, "repo");
    const globalPath = join(dir, "global-owner-rules.md");
    mkdirSync(ws, { recursive: true });
    writeFileSync(globalPath, "# Global\n- Always ask before git push.\n", "utf8");

    try {
      const seenContexts: CompleteContext[] = [];
      const harness = createHarness({
        globalRulesPath: globalPath,
        completeFn: async (_model, context) => {
          seenContexts.push(context);
          return { stopReason: "stop", content: '{"decision":"approve","reason":"Matches rules."}' };
        },
      });
      const cmd = harness.commands.get("approve")!;
      const { ctx, notifications } = harness.createCtx({
        sessionId: "s-cmd",
        cwd: ws,
        agent: { kind: "main", id: "Main" },
      });

      // Inspect rules before adding
      await cmd.handler("rules", ctx);
      const beforeText = notifications.at(-1)?.text ?? "";
      assert.match(beforeText, /Always ask before git push\./);
      assert.match(beforeText, /\(none\)/);

      // Add a workspace rule via /approve rules add
      await cmd.handler("rules add Allow running cargo test in this repository.", ctx);
      assert.match(notifications.at(-1)?.text ?? "", /Added workspace rule/);

      // Inspect rules again
      await cmd.handler("rules", ctx);
      const afterText = notifications.at(-1)?.text ?? "";
      assert.match(afterText, /Allow running cargo test in this repository\./);

      // Run two approvals to build conversation history
      await cmd.handler("model air/qwen4:low", ctx);
      await harness.emitApproval(makeEvent({ sessionId: "s-cmd", approvalId: "a-1" }), ctx);
      await harness.emitApproval(makeEvent({ sessionId: "s-cmd", approvalId: "a-2" }), ctx);
      assert.equal(seenContexts[1]!.messages.length, 3);

      // /approve reset clears in-memory history without touching owner-rules.md or modelOverride
      await cmd.handler("reset", ctx);
      assert.match(notifications.at(-1)?.text ?? "", /Cleared in-memory reviewer conversation/);
      assert.ok(existsSync(join(ws, ".omp", "owner-rules.md")));
      assert.match(readFileSync(join(ws, ".omp", "owner-rules.md"), "utf8"), /cargo test/);

      // Next approval starts fresh (1 message) while still loading owner-rules.md!
      await harness.emitApproval(makeEvent({ sessionId: "s-cmd", approvalId: "a-3" }), ctx);
      assert.equal(seenContexts[2]!.messages.length, 1);
      assert.ok(seenContexts[2]!.systemPrompt.some((b) => b.includes("Allow running cargo test")));

      // /approve status reports memory turns and owner rules counts
      await cmd.handler("status", ctx);
      const statusText = notifications.at(-1)?.text ?? "";
      assert.match(statusText, /Reviewer memory: turns=1\//);
      assert.match(statusText, /Owner rules: global=1 workspace=1/);
      assert.match(statusText, /air\/qwen4:low/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
