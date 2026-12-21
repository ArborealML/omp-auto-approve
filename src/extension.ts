import { basename, resolve, sep } from "node:path";
import { loadConfig, type AutoApproveConfig } from "./config.ts";
import {
  buildOperatorOutcomePrompt,
  compactReviewerHistory,
  learnFromOperatorOutcome,
  resolveApprovalTarget,
  reviewToolApproval,
  summarizeRecentBranch,
} from "./reviewer.ts";
import { appendWorkspaceRule, loadOwnerRules } from "./rules.ts";
import { formatError, sanitizeText } from "./sanitize.ts";
import type {
  ApprovalMode,
  CompleteFn,
  ExtensionAPILike,
  ExtensionContextLike,
  LookupSettingFn,
  ModelDescriptor,
  ReviewDecision,
  ReviewerMessage,
  SettingHandle,
  ToolApprovalRequestedEvent,
  ToolApprovalResolvedEvent,
} from "./types.ts";

interface ParentSessionState {
  readonly sessionKey: string;
  cwd: string;
  enabled: boolean;
  modelOverride: string;
  autoDeny: boolean;
  history: ReviewerMessage[];
  compactedSummary: string;
  generation: number;
  queue: Promise<void>;
  stats: {
    approved: number;
    escalated: number;
    denied: number;
    errors: number;
    rulesLearned: number;
  };
}

interface EscalatedApprovalRecord {
  readonly parentSessionKey: string;
  readonly cwd: string;
  readonly toolName: string;
  readonly approvalMode: ApprovalMode;
  readonly compact: string;
  readonly shellCommand?: string;
  readonly full: string;
  readonly reviewerDecision: ReviewDecision | "unreviewed";
  readonly reviewerReason: string;
  readonly agentLabel?: string;
  readonly signal?: AbortSignal;
}

export interface AutoApproveExtensionDeps {
  readonly completeSimple: CompleteFn;
  readonly lookupSetting?: LookupSettingFn;
  readonly config?: AutoApproveConfig;
  readonly globalRulesPath?: string;
}

const DEFAULT_SESSION_KEY = "default";
const MAX_PENDING_ESCALATIONS = 200;

function safeLookupSetting<T>(lookup: LookupSettingFn | undefined, id: string): SettingHandle<T> | undefined {
  if (!lookup) return undefined;
  try {
    return lookup<T>(id);
  } catch {
    return undefined;
  }
}

function getOwnSessionId(ctx: ExtensionContextLike, fallbackSessionId?: string): string {
  const fromManager = ctx.sessionManager?.getSessionId?.();
  if (typeof fromManager === "string" && fromManager.trim()) return fromManager.trim();
  if (typeof fallbackSessionId === "string" && fallbackSessionId.trim()) return fallbackSessionId.trim();
  return DEFAULT_SESSION_KEY;
}

function formatAgentLabel(ctx: ExtensionContextLike): string | undefined {
  const agent = ctx.agent;
  if (!agent || agent.kind !== "sub") return undefined;
  const parts: string[] = ["subagent"];
  if (agent.id) parts.push(agent.id);
  else if (agent.name) parts.push(agent.name);
  if (agent.parentId) parts.push(`(parent ${agent.parentId})`);
  return parts.join(" ");
}

function enqueueSessionWork<T>(state: ParentSessionState, work: () => Promise<T>): Promise<T> {
  const run = state.queue.then(work, work);
  state.queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function isSubPath(parentDir: string, candidateDir: string): boolean {
  if (parentDir === candidateDir) return true;
  const prefix = parentDir.endsWith(sep) ? parentDir : `${parentDir}${sep}`;
  return candidateDir.startsWith(prefix);
}

export function createAutoApproveExtension(deps: AutoApproveExtensionDeps): (pi: ExtensionAPILike) => void {
  return function ompAutoApprove(pi: ExtensionAPILike): void {
    const config = deps.config ?? loadConfig();
    const sessions = new Map<string, ParentSessionState>();
    const activeMainSessions = new Set<string>();
    const sessionFileToParentKey = new Map<string, string>();
    const mainSessionByCwd = new Map<string, string>();
    const agentIdToParentKey = new Map<string, string>();
    const pendingEscalations = new Map<string, EscalatedApprovalRecord>();

    const modelTagsHandle = safeLookupSetting<Record<string, { name: string; color?: string }>>(
      deps.lookupSetting,
      "modelTags",
    );
    const modelRolesHandle = safeLookupSetting<Record<string, unknown>>(deps.lookupSetting, "modelRoles");
    const approvalModeHandle = safeLookupSetting<string>(deps.lookupSetting, "tools.approvalMode");

    // Register the configured role tag (default: `approval`) idempotently with OMP's /model UI.
    if (modelTagsHandle?.override && pi.pi?.settings && config.role) {
      try {
        const existingTags = modelTagsHandle.get(pi.pi.settings) || {};
        if (!Object.prototype.hasOwnProperty.call(existingTags, config.role)) {
          modelTagsHandle.override(pi.pi.settings, {
            ...existingTags,
            [config.role]: {
              name: config.role.charAt(0).toUpperCase() + config.role.slice(1),
              color: "warning",
            },
          });
        }
      } catch (err) {
        pi.logger?.warn?.(`[omp-auto-approve] could not register model tag "${config.role}": ${formatError(err)}`);
      }
    }

    if (config.warning) {
      pi.logger?.warn?.(`[omp-auto-approve] ${config.warning}`);
    }

    function trackPendingEscalation(approvalId: string, record: EscalatedApprovalRecord): void {
      if (pendingEscalations.has(approvalId)) {
        pendingEscalations.delete(approvalId);
      }
      pendingEscalations.set(approvalId, record);
      while (pendingEscalations.size > MAX_PENDING_ESCALATIONS) {
        const oldestKey = pendingEscalations.keys().next().value;
        if (oldestKey === undefined) break;
        pendingEscalations.delete(oldestKey);
      }
    }

    function registerTopLevelSession(ctx: ExtensionContextLike, fallbackSessionId?: string): string {
      const sessionKey = getOwnSessionId(ctx, fallbackSessionId);
      activeMainSessions.add(sessionKey);

      const sessionFile = ctx.sessionManager?.getSessionFile?.();
      if (typeof sessionFile === "string" && sessionFile.trim()) {
        sessionFileToParentKey.set(sessionFile.trim(), sessionKey);
        sessionFileToParentKey.set(resolve(sessionFile.trim()), sessionKey);
      }

      if (ctx.cwd && ctx.cwd.trim()) {
        mainSessionByCwd.set(resolve(ctx.cwd), sessionKey);
      }

      if (ctx.agent?.id && ctx.agent.id.trim()) {
        agentIdToParentKey.set(ctx.agent.id.trim(), sessionKey);
      }

      return sessionKey;
    }

    function resolveParentFromHeader(parentSession: string): string {
      const trimmed = parentSession.trim();
      if (sessions.has(trimmed) || activeMainSessions.has(trimmed)) {
        return trimmed;
      }
      const mappedDirect = sessionFileToParentKey.get(trimmed);
      if (mappedDirect) return mappedDirect;
      const mappedResolved = sessionFileToParentKey.get(resolve(trimmed));
      if (mappedResolved) return mappedResolved;

      // Handle session file paths (e.g. `<dir>/<timestamp>_<sessionId>.jsonl`) when the parent session is tracked.
      if (trimmed.endsWith(".jsonl")) {
        const stem = basename(trimmed, ".jsonl");
        for (const candidate of activeMainSessions) {
          if (stem === candidate || stem.endsWith(`_${candidate}`)) {
            return candidate;
          }
        }
        for (const candidate of sessions.keys()) {
          if (stem === candidate || stem.endsWith(`_${candidate}`)) {
            return candidate;
          }
        }
      }

      return trimmed;
    }

    /**
     * Resolve the owning parent session key.
     * - Top-level sessions (`ctx.agent?.kind !== "sub"`) register and use their own sessionId.
     * - Subagents (`ctx.agent?.kind === "sub"`) route to their parent session via:
     *   1. `ctx.sessionManager?.getHeader?.()?.parentSession`
     *   2. Tracked main session for that cwd / process
     *   3. `ctx.agent?.parentId`
     *   4. Fallback `event.sessionId` / own sessionId
     */
    function resolveParentSessionKey(ctx: ExtensionContextLike, fallbackSessionId?: string): string {
      if (ctx.agent?.kind !== "sub") {
        return registerTopLevelSession(ctx, fallbackSessionId);
      }

      let resolvedKey: string | undefined;

      // 1. Session header `parentSession` (session ID or parent session file path)
      const headerParent = ctx.sessionManager?.getHeader?.()?.parentSession;
      if (typeof headerParent === "string" && headerParent.trim()) {
        resolvedKey = resolveParentFromHeader(headerParent);
      }

      // 2. Tracked main session for this cwd (or ancestor cwd, or sole active main session in process)
      if (!resolvedKey) {
        const normalizedCwd = ctx.cwd && ctx.cwd.trim() ? resolve(ctx.cwd) : "";
        if (normalizedCwd) {
          const exact = mainSessionByCwd.get(normalizedCwd);
          if (exact) {
            resolvedKey = exact;
          } else {
            let bestMatchLen = -1;
            for (const [trackedCwd, parentKey] of mainSessionByCwd.entries()) {
              if (isSubPath(trackedCwd, normalizedCwd) && trackedCwd.length > bestMatchLen) {
                bestMatchLen = trackedCwd.length;
                resolvedKey = parentKey;
              }
            }
          }
        }
        if (!resolvedKey && activeMainSessions.size === 1) {
          const soleMain = activeMainSessions.values().next().value;
          if (soleMain) resolvedKey = soleMain;
        }
      }

      // 3. `ctx.agent.parentId` (mapped to root parent if registered, else raw parentId)
      if (!resolvedKey && ctx.agent.parentId && ctx.agent.parentId.trim()) {
        const pid = ctx.agent.parentId.trim();
        resolvedKey = agentIdToParentKey.get(pid) ?? pid;
      }

      // 4. Fallback to event.sessionId / own sessionId
      if (!resolvedKey) {
        resolvedKey = getOwnSessionId(ctx, fallbackSessionId);
      }

      // Track this subagent's agent.id -> root parentKey so nested subagents route to the same parent.
      if (ctx.agent.id && ctx.agent.id.trim()) {
        agentIdToParentKey.set(ctx.agent.id.trim(), resolvedKey);
      }

      return resolvedKey;
    }

    function getParentSessionState(parentSessionKey: string, cwd?: string): ParentSessionState {
      let state = sessions.get(parentSessionKey);
      const resolvedCwd = cwd && cwd.trim() ? resolve(cwd) : resolve(process.cwd());
      if (!state) {
        state = {
          sessionKey: parentSessionKey,
          cwd: resolvedCwd,
          enabled: config.enabled,
          modelOverride: "",
          autoDeny: config.autoDeny,
          history: [],
          compactedSummary: "",
          generation: 0,
          queue: Promise.resolve(),
          stats: { approved: 0, escalated: 0, denied: 0, errors: 0, rulesLearned: 0 },
        };
        sessions.set(parentSessionKey, state);
      } else if (cwd && cwd.trim()) {
        state.cwd = resolvedCwd;
      }
      return state;
    }

    function cleanupParentSession(parentSessionKey: string): void {
      sessions.delete(parentSessionKey);
      activeMainSessions.delete(parentSessionKey);

      for (const [k, v] of sessionFileToParentKey.entries()) {
        if (v === parentSessionKey) sessionFileToParentKey.delete(k);
      }
      for (const [k, v] of mainSessionByCwd.entries()) {
        if (v === parentSessionKey) mainSessionByCwd.delete(k);
      }
      for (const [k, v] of agentIdToParentKey.entries()) {
        if (v === parentSessionKey) agentIdToParentKey.delete(k);
      }
      for (const [approvalId, record] of pendingEscalations.entries()) {
        if (record.parentSessionKey === parentSessionKey) {
          pendingEscalations.delete(approvalId);
        }
      }
    }

    function getConfiguredRoles(): Record<string, unknown> {
      try {
        return (modelRolesHandle && pi.pi?.settings ? modelRolesHandle.get(pi.pi.settings) : {}) || {};
      } catch {
        return {};
      }
    }

    function getCurrentApprovalMode(): string {
      try {
        const mode = approvalModeHandle && pi.pi?.settings ? approvalModeHandle.get(pi.pi.settings) : undefined;
        return typeof mode === "string" && mode.trim() ? mode.trim() : "yolo";
      } catch {
        return "unknown";
      }
    }

    function resolveTarget(ctx: ExtensionContextLike, state: ParentSessionState) {
      return resolveApprovalTarget({
        models: ctx.models,
        configuredRoles: getConfiguredRoles(),
        sessionOverride: state.modelOverride,
        configModel: config.model,
        role: config.role,
        fallbackRole: config.fallbackRole,
        blockedProviders: config.blockedProviders,
      });
    }

    async function resolveAuth(
      ctx: ExtensionContextLike,
      model: ModelDescriptor,
    ): Promise<{ apiKey?: string; headers?: Record<string, string> }> {
      if (ctx.modelRegistry?.getApiKeyAndHeaders) {
        const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
        return { apiKey: auth?.apiKey, headers: auth?.headers };
      }
      if (ctx.modelRegistry?.getApiKey) {
        const apiKey = await ctx.modelRegistry.getApiKey(model);
        return { apiKey };
      }
      return {};
    }

    function commitHistoryTurn(state: ParentSessionState, startGeneration: number, pair: readonly ReviewerMessage[]): void {
      if (state.generation !== startGeneration) return;
      state.history.push(...pair);
      const compacted = compactReviewerHistory({
        history: state.history,
        compactedSummary: state.compactedSummary,
        maxTurns: config.maxHistoryTurns,
        maxChars: config.maxHistoryChars,
      });
      state.history = compacted.history;
      state.compactedSummary = compacted.compactedSummary;
    }

    function notify(ctx: ExtensionContextLike, text: string, level: "info" | "warning" | "error" | "success" = "info") {
      if (ctx.hasUI) {
        ctx.ui?.notify?.(text, level);
      }
    }

    pi.on("session_start", (_event, ctx) => {
      if (ctx.agent?.kind !== "sub") {
        const key = registerTopLevelSession(ctx);
        getParentSessionState(key, ctx.cwd);
      }
    });

    pi.on("session_shutdown", (_event, ctx) => {
      if (ctx.agent?.kind === "sub") {
        if (ctx.agent.id) {
          agentIdToParentKey.delete(ctx.agent.id.trim());
        }
        return;
      }
      const ownKey = getOwnSessionId(ctx);
      // Guard against minimal mocks where a child session carries header.parentSession without ctx.agent.kind.
      const headerParent = ctx.sessionManager?.getHeader?.()?.parentSession;
      if (typeof headerParent === "string" && headerParent.trim() && headerParent.trim() !== ownKey) {
        sessions.delete(ownKey);
        return;
      }
      cleanupParentSession(ownKey);
    });

    pi.on("tool_approval_requested", async (event: ToolApprovalRequestedEvent, ctx: ExtensionContextLike) => {
      const parentSessionKey = resolveParentSessionKey(ctx, event.sessionId);
      const isTopLevel = ctx.agent?.kind !== "sub";
      const state = getParentSessionState(parentSessionKey, isTopLevel ? ctx.cwd : undefined);

      // Strict fail-closed gates: never intercept when disabled, non-answerable, or safety-checked.
      if (!state.enabled) return;
      if (!event.answerable || event.safetyChecks) {
        state.stats.escalated += 1;
        return;
      }
      if (event.signal?.aborted) return;
      if (config.alwaysEscalateTools.includes(event.toolName.trim().toLowerCase())) {
        state.stats.escalated += 1;
        return;
      }
      if (!ctx.resolveToolApproval) return;

      const requestCwd = resolve(ctx.cwd || state.cwd || process.cwd());
      const workspaceCwd = isTopLevel ? requestCwd : state.cwd || requestCwd;
      const agentLabel = formatAgentLabel(ctx);

      await enqueueSessionWork(state, async () => {
        if (!state.enabled || event.signal?.aborted) return;

        const target = resolveTarget(ctx, state);
        if (!target) {
          state.stats.escalated += 1;
          trackPendingEscalation(event.approvalId, {
            parentSessionKey,
            cwd: workspaceCwd,
            toolName: event.toolName,
            approvalMode: event.approvalMode,
            compact: event.prompt.compact || "",
            shellCommand: event.prompt.shellCommand,
            full: event.prompt.full || "",
            reviewerDecision: "unreviewed",
            reviewerReason: "No eligible reviewer model resolved.",
            agentLabel,
            signal: event.signal,
          });
          notify(
            ctx,
            `[auto-approve] No eligible reviewer model resolved for "${sanitizeText(event.toolName)}" — escalating.`,
            "warning",
          );
          return;
        }

        const modelLabel = `${target.model.provider}/${target.model.id}`;
        const startGeneration = state.generation;
        try {
          if (ctx.hasUI) {
            ctx.ui?.setWorkingMessage?.(
              `[auto-approve] Reviewing ${sanitizeText(event.toolName)} via ${modelLabel} (${target.source})…`,
            );
          }

          const { apiKey, headers } = await resolveAuth(ctx, target.model);
          if (event.signal?.aborted) return;

          const recentContext = summarizeRecentBranch(ctx.sessionManager?.getBranch?.() || [], {
            maxMessages: config.maxContextMessages,
            maxChars: config.maxContextChars,
          });

          const loadedRules = loadOwnerRules({
            cwd: workspaceCwd,
            globalRulesPath: deps.globalRulesPath,
            maxChars: config.maxRulesChars,
          });

          const review = await reviewToolApproval({
            target,
            apiKey,
            headers,
            completeFn: deps.completeSimple,
            event,
            cwd: requestCwd,
            recentContext,
            history: state.history,
            compactedSummary: state.compactedSummary,
            rulesPromptBlock: loadedRules.promptBlock,
            agentLabel,
            timeoutMs: config.timeoutMs,
            maxPromptChars: config.maxPromptChars,
          });

          if (review.aborted || event.signal?.aborted) return;

          if (review.userMessage && review.assistantMessage) {
            commitHistoryTurn(state, startGeneration, [review.userMessage, review.assistantMessage]);
          }

          if (review.decision === "approve") {
            // Single-action grant only: never automatically grant "session" or persistent "always".
            const settled = ctx.resolveToolApproval?.(event.approvalId, "once") ?? false;
            if (settled) {
              state.stats.approved += 1;
              if (config.notifyOnApprove) {
                notify(
                  ctx,
                  `[auto-approve · ${review.modelLabel} (${review.source})] ALLOW_ONCE "${sanitizeText(event.toolName)}" — ${review.reason}`,
                  "info",
                );
              }
            }
            return;
          }

          if (review.decision === "deny" && state.autoDeny) {
            const settled = ctx.resolveToolApproval?.(event.approvalId, "deny") ?? false;
            if (settled) {
              state.stats.denied += 1;
              const toolLabel = sanitizeText(event.toolName);
              notify(
                ctx,
                `[auto-approve · ${review.modelLabel} (${review.source})] DENY "${toolLabel}" — ${review.reason}`,
                "warning",
              );
              // Pass the reviewer's denial reason to the agent as a non-interrupting aside
              // so the model knows why the tool call was rejected rather than only seeing a bare denial error.
              try {
                pi.sendMessage?.(
                  {
                    customType: "omp-auto-approve-denial",
                    content: `Tool call "${toolLabel}" (${event.toolCallId}) was denied by the approval reviewer (${review.modelLabel}): ${review.reason}`,
                    display: true,
                    details: {
                      approvalId: event.approvalId,
                      toolCallId: event.toolCallId,
                      toolName: event.toolName,
                      model: review.modelLabel,
                      source: review.source,
                      reason: review.reason,
                    },
                  },
                  { deliverAs: "aside", triggerTurn: false },
                );
              } catch {
                // Ignore in non-interactive or restricted contexts.
              }
            }
            return;
          }

          state.stats.escalated += 1;
          trackPendingEscalation(event.approvalId, {
            parentSessionKey,
            cwd: workspaceCwd,
            toolName: event.toolName,
            approvalMode: event.approvalMode,
            compact: event.prompt.compact || "",
            shellCommand: event.prompt.shellCommand,
            full: event.prompt.full || "",
            reviewerDecision: review.decision,
            reviewerReason: review.reason,
            agentLabel,
            signal: event.signal,
          });
          const tag = review.decision === "deny" ? "ESCALATE (reviewer advised deny)" : "ESCALATE";
          notify(
            ctx,
            `[auto-approve · ${review.modelLabel} (${review.source})] ${tag} "${sanitizeText(event.toolName)}" — ${review.reason}`,
            "warning",
          );
        } catch (err) {
          state.stats.errors += 1;
          state.stats.escalated += 1;
          const detail = formatError(err);
          trackPendingEscalation(event.approvalId, {
            parentSessionKey,
            cwd: workspaceCwd,
            toolName: event.toolName,
            approvalMode: event.approvalMode,
            compact: event.prompt.compact || "",
            shellCommand: event.prompt.shellCommand,
            full: event.prompt.full || "",
            reviewerDecision: "escalate",
            reviewerReason: `Reviewer error: ${detail}`,
            agentLabel,
            signal: event.signal,
          });
          pi.logger?.warn?.(`[omp-auto-approve] reviewer error for "${event.toolName}": ${detail}`);
          notify(
            ctx,
            `[auto-approve] Reviewer failed for "${sanitizeText(event.toolName)}": ${detail} — escalating.`,
            "warning",
          );
        } finally {
          if (ctx.hasUI) {
            ctx.ui?.setWorkingMessage?.(undefined);
          }
        }
      });
    });

    pi.on("tool_approval_resolved", async (event: ToolApprovalResolvedEvent, ctx: ExtensionContextLike) => {
      try {
        const escalated = pendingEscalations.get(event.approvalId);
        pendingEscalations.delete(event.approvalId);
        if (!escalated) return;
        if (event.by !== "local") return;

        // Ignore aborted approvals (e.g. operator pressed Esc or switched sessions).
        if (!event.approved && escalated.signal?.aborted) return;

        const state = sessions.get(escalated.parentSessionKey);
        if (!state) return;

        await enqueueSessionWork(state, async () => {
          const startGeneration = state.generation;
          try {
            const target = resolveTarget(ctx, state);
            const auth = target ? await resolveAuth(ctx, target.model) : {};
            const loadedRules = loadOwnerRules({
              cwd: escalated.cwd,
              globalRulesPath: deps.globalRulesPath,
              maxChars: config.maxRulesChars,
            });
            const outcomePrompt = buildOperatorOutcomePrompt({
              cwd: escalated.cwd,
              toolName: escalated.toolName,
              approvalMode: escalated.approvalMode,
              compact: escalated.compact,
              shellCommand: escalated.shellCommand,
              full: escalated.full,
              agentLabel: escalated.agentLabel,
              reviewerDecision: escalated.reviewerDecision,
              reviewerReason: escalated.reviewerReason,
              approved: event.approved,
              operatorReason: event.reason,
              maxPromptChars: config.maxPromptChars,
            });

            const learned = await learnFromOperatorOutcome({
              target,
              apiKey: auth.apiKey,
              headers: auth.headers,
              completeFn: deps.completeSimple,
              outcomePrompt,
              history: state.history,
              compactedSummary: state.compactedSummary,
              rulesPromptBlock: loadedRules.promptBlock,
              allowRuleDistillation: config.learnRules,
              timeoutMs: config.timeoutMs,
            });

            commitHistoryTurn(state, startGeneration, [learned.userMessage, learned.assistantMessage]);

            if (learned.rule && config.learnRules) {
              const saved = appendWorkspaceRule(escalated.cwd, learned.rule, {
                globalRulesPath: deps.globalRulesPath,
              });
              if (saved.added) {
                state.stats.rulesLearned += 1;
                notify(
                  ctx,
                  `[auto-approve] Learned workspace rule: "${saved.rule}" (saved to .omp/owner-rules.md)`,
                  "info",
                );
              }
            }
          } catch (err) {
            // Fail silently — learning must never disrupt OMP.
            pi.logger?.debug?.(`[omp-auto-approve] outcome learning skipped: ${formatError(err)}`);
          }
        });
      } catch (err) {
        pi.logger?.debug?.(`[omp-auto-approve] tool_approval_resolved error: ${formatError(err)}`);
      }
    });

    pi.registerCommand("approve", {
      description:
        "Inspect or configure target-model tool auto-approval (/approve [status|on|off|model|autodeny|rules|reset|help])",
      handler(rawArgs: string, ctx: ExtensionContextLike): void {
        const parentSessionKey = resolveParentSessionKey(ctx);
        const isTopLevel = ctx.agent?.kind !== "sub";
        const state = getParentSessionState(parentSessionKey, isTopLevel ? ctx.cwd : undefined);
        const workspaceCwd = isTopLevel ? resolve(ctx.cwd || state.cwd || process.cwd()) : state.cwd;
        const trimmedArgs = (rawArgs || "").trim();
        const parts = trimmedArgs.split(/\s+/).filter(Boolean);
        const sub = (parts[0] || "status").toLowerCase();

        if (sub === "help") {
          notify(
            ctx,
            [
              "omp-auto-approve commands:",
              "  /approve [status]                  Show status, OMP approval mode, resolved model, history, and rules",
              "  /approve on | off                  Enable or pause auto-approval for this session",
              "  /approve model <provider/id[:eff]> Override reviewer model for this session",
              "  /approve model reset               Clear session model override (use config / @approval)",
              "  /approve autodeny on | off         Allow reviewer 'deny' verdicts to deny immediately vs escalate",
              "  /approve rules                     Inspect loaded global and workspace owner-rules.md ledgers",
              "  /approve rules add <rule>          Append a rule to <workspace>/.omp/owner-rules.md",
              "  /approve reset                     Clear in-memory reviewer conversation (keeps owner-rules.md)",
            ].join("\n"),
            "info",
          );
          return;
        }

        if (sub === "on" || sub === "enable") {
          state.enabled = true;
          notify(ctx, "Tool auto-approval enabled for this session.", "info");
          return;
        }

        if (sub === "off" || sub === "disable") {
          state.enabled = false;
          notify(ctx, "Tool auto-approval paused for this session (all prompts will go directly to you).", "info");
          return;
        }

        if (sub === "reset") {
          state.history = [];
          state.compactedSummary = "";
          state.generation += 1;
          notify(
            ctx,
            `Cleared in-memory reviewer conversation for session ${parentSessionKey} (owner-rules.md untouched).`,
            "info",
          );
          return;
        }

        if (sub === "rules") {
          const action = (parts[1] || "").toLowerCase();
          if (!action || action === "list" || action === "show") {
            const loaded = loadOwnerRules({
              cwd: workspaceCwd,
              globalRulesPath: deps.globalRulesPath,
              maxChars: config.maxRulesChars,
            });
            const lines = [
              "omp-auto-approve owner rules:",
              `Global (${loaded.globalPath}):`,
              ...(loaded.globalRules.length > 0 ? loaded.globalRules.map((r) => `  - ${r}`) : ["  (none)"]),
              `Workspace (${loaded.workspacePath}):`,
              ...(loaded.workspaceRules.length > 0 ? loaded.workspaceRules.map((r) => `  - ${r}`) : ["  (none)"]),
            ];
            notify(ctx, lines.join("\n"), "info");
            return;
          }

          if (action === "add") {
            const match = trimmedArgs.match(/^rules\s+add\s+([\s\S]+)$/i);
            const ruleText = match?.[1]?.trim() ?? "";
            if (!ruleText) {
              notify(ctx, "Usage: /approve rules add <rule>", "error");
              return;
            }
            try {
              const res = appendWorkspaceRule(workspaceCwd, ruleText, {
                globalRulesPath: deps.globalRulesPath,
              });
              if (!res.rule) {
                notify(ctx, "Rule text was empty after sanitization.", "error");
                return;
              }
              if (res.duplicate) {
                notify(ctx, `Rule already exists in owner rules: "${res.rule}"`, "info");
                return;
              }
              notify(ctx, `Added workspace rule to ${res.path}: "${res.rule}"`, "info");
            } catch (err) {
              notify(ctx, `Failed to append workspace rule: ${formatError(err)}`, "error");
            }
            return;
          }

          notify(ctx, `Unknown /approve rules action "${sanitizeText(action)}". Use /approve rules [add <rule>].`, "error");
          return;
        }

        if (sub === "autodeny") {
          const val = (parts[1] || "").toLowerCase();
          if (val === "on" || val === "true") {
            state.autoDeny = true;
            notify(
              ctx,
              "Auto-deny enabled for this session (reviewer 'deny' verdicts will deny immediately with reason).",
              "info",
            );
            return;
          }
          if (val === "off" || val === "false") {
            state.autoDeny = false;
            notify(ctx, "Auto-deny disabled for this session (reviewer 'deny' verdicts will escalate to you).", "info");
            return;
          }
          notify(ctx, `Auto-deny is currently ${state.autoDeny ? "on" : "off"}. Use /approve autodeny on|off.`, "info");
          return;
        }

        if (sub === "model") {
          const spec = parts.slice(1).join(" ").trim();
          if (!spec) {
            const target = resolveTarget(ctx, state);
            notify(
              ctx,
              target
                ? `Current reviewer model: ${target.model.provider}/${target.model.id}${target.effort ? `:${target.effort}` : ""} (${target.source}).`
                : "No eligible reviewer model resolved. Pass /approve model <provider/id[:effort]>.",
              "info",
            );
            return;
          }
          if (spec.toLowerCase() === "reset" || spec.toLowerCase() === "clear") {
            state.modelOverride = "";
            const target = resolveTarget(ctx, state);
            notify(
              ctx,
              `Cleared session reviewer override.${target ? ` Now using ${target.model.provider}/${target.model.id}${target.effort ? `:${target.effort}` : ""} (${target.source}).` : ""}`,
              "info",
            );
            return;
          }
          const testTarget = resolveApprovalTarget({
            models: ctx.models,
            configuredRoles: getConfiguredRoles(),
            sessionOverride: spec,
            configModel: "",
            role: "",
            fallbackRole: "",
            blockedProviders: config.blockedProviders,
          });
          if (!testTarget) {
            notify(
              ctx,
              `Could not resolve eligible reviewer model "${sanitizeText(spec)}" (blocked providers: ${config.blockedProviders.join(", ") || "none"}).`,
              "error",
            );
            return;
          }
          state.modelOverride = spec;
          notify(
            ctx,
            `Reviewer model set to ${testTarget.model.provider}/${testTarget.model.id}${testTarget.effort ? `:${testTarget.effort}` : ""} for this session.`,
            "info",
          );
          return;
        }

        if (sub === "status") {
          const target = resolveTarget(ctx, state);
          const approvalMode = getCurrentApprovalMode();
          const loadedRules = loadOwnerRules({
            cwd: workspaceCwd,
            globalRulesPath: deps.globalRulesPath,
            maxChars: config.maxRulesChars,
          });
          const turns = Math.floor(state.history.length / 2);
          const lines = [
            `omp-auto-approve: ${state.enabled ? "enabled" : "paused"} (session ${parentSessionKey})`,
            `  OMP tools.approvalMode: ${approvalMode}${approvalMode === "yolo" ? " (no prompts raised unless per-tool policy is 'prompt' or --approval-mode is set)" : ""}`,
            `  Role lookup: ${config.role ? `@${config.role}` : "(none)"}${config.fallbackRole ? ` -> @${config.fallbackRole}` : ""}`,
            `  Session model override: ${state.modelOverride || "(none)"}`,
            `  Resolved reviewer: ${target ? `${target.model.provider}/${target.model.id}${target.effort ? `:${target.effort}` : ""} (${target.source})` : "(none — will escalate)"}`,
            `  Auto-deny on deny verdict: ${state.autoDeny ? "on (denies immediately with reason)" : "off (escalates with warning)"}`,
            `  Reviewer memory: turns=${turns}/${config.maxHistoryTurns}${state.compactedSummary ? " (compacted summary active)" : ""}`,
            `  Owner rules: global=${loadedRules.globalRules.length} workspace=${loadedRules.workspaceRules.length}`,
            `  Session counts: approved=${state.stats.approved} escalated=${state.stats.escalated} denied=${state.stats.denied} errors=${state.stats.errors} rulesLearned=${state.stats.rulesLearned}`,
          ];
          notify(ctx, lines.join("\n"), "info");
          return;
        }

        notify(ctx, `Unknown /approve subcommand "${sanitizeText(sub)}". Run /approve help.`, "error");
      },
    });
  };
}
