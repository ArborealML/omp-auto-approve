import { resolve } from "node:path";
import { loadConfig, type AutoApproveConfig } from "./config.ts";
import { resolveApprovalTarget, reviewToolApproval, summarizeRecentBranch } from "./reviewer.ts";
import { formatError, sanitizeText } from "./sanitize.ts";
import type {
  CompleteFn,
  ExtensionAPILike,
  ExtensionContextLike,
  LookupSettingFn,
  SettingHandle,
  ToolApprovalRequestedEvent,
} from "./types.ts";

interface SessionState {
  enabled: boolean;
  modelOverride: string;
  autoDeny: boolean;
  stats: {
    approved: number;
    escalated: number;
    denied: number;
    errors: number;
  };
}

export interface AutoApproveExtensionDeps {
  readonly completeSimple: CompleteFn;
  readonly lookupSetting?: LookupSettingFn;
  readonly config?: AutoApproveConfig;
}

const DEFAULT_SESSION_KEY = "default";

function safeLookupSetting<T>(lookup: LookupSettingFn | undefined, id: string): SettingHandle<T> | undefined {
  if (!lookup) return undefined;
  try {
    return lookup<T>(id);
  } catch {
    return undefined;
  }
}

function getSessionKey(ctx: ExtensionContextLike, fallbackSessionId?: string): string {
  const fromManager = ctx.sessionManager?.getSessionId?.();
  if (typeof fromManager === "string" && fromManager.trim()) return fromManager.trim();
  if (typeof fallbackSessionId === "string" && fallbackSessionId.trim()) return fallbackSessionId.trim();
  return DEFAULT_SESSION_KEY;
}

export function createAutoApproveExtension(deps: AutoApproveExtensionDeps): (pi: ExtensionAPILike) => void {
  return function ompAutoApprove(pi: ExtensionAPILike): void {
    const config = deps.config ?? loadConfig();
    const sessions = new Map<string, SessionState>();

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

    function getSessionState(sessionKey: string): SessionState {
      let state = sessions.get(sessionKey);
      if (!state) {
        state = {
          enabled: config.enabled,
          modelOverride: "",
          autoDeny: config.autoDeny,
          stats: { approved: 0, escalated: 0, denied: 0, errors: 0 },
        };
        sessions.set(sessionKey, state);
      }
      return state;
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

    function resolveTarget(ctx: ExtensionContextLike, state: SessionState) {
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

    function notify(ctx: ExtensionContextLike, text: string, level: "info" | "warning" | "error" | "success" = "info") {
      if (ctx.hasUI) {
        ctx.ui?.notify?.(text, level);
      }
    }

    pi.on("session_shutdown", (_event, ctx) => {
      sessions.delete(getSessionKey(ctx));
    });

    pi.on("tool_approval_requested", async (event: ToolApprovalRequestedEvent, ctx: ExtensionContextLike) => {
      const sessionKey = getSessionKey(ctx, event.sessionId);
      const state = getSessionState(sessionKey);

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

      const target = resolveTarget(ctx, state);
      if (!target) {
        state.stats.escalated += 1;
        notify(
          ctx,
          `[auto-approve] No eligible reviewer model resolved for "${sanitizeText(event.toolName)}" — escalating.`,
          "warning",
        );
        return;
      }

      const modelLabel = `${target.model.provider}/${target.model.id}`;
      try {
        if (ctx.hasUI) {
          ctx.ui?.setWorkingMessage?.(
            `[auto-approve] Reviewing ${sanitizeText(event.toolName)} via ${modelLabel} (${target.source})…`,
          );
        }

        let apiKey: string | undefined;
        let headers: Record<string, string> | undefined;
        if (ctx.modelRegistry?.getApiKeyAndHeaders) {
          const auth = await ctx.modelRegistry.getApiKeyAndHeaders(target.model);
          apiKey = auth?.apiKey;
          headers = auth?.headers;
        } else if (ctx.modelRegistry?.getApiKey) {
          apiKey = await ctx.modelRegistry.getApiKey(target.model);
        }

        if (event.signal?.aborted) return;

        const recentContext = summarizeRecentBranch(ctx.sessionManager?.getBranch?.() || [], {
          maxMessages: config.maxContextMessages,
          maxChars: config.maxContextChars,
        });

        const review = await reviewToolApproval({
          target,
          apiKey,
          headers,
          completeFn: deps.completeSimple,
          event,
          cwd: resolve(ctx.cwd || process.cwd()),
          recentContext,
          timeoutMs: config.timeoutMs,
          maxPromptChars: config.maxPromptChars,
        });

        if (review.aborted || event.signal?.aborted) return;

        if (review.decision === "approve") {
          // Single-action grant only: never automatically grant "session" or persistent "always".
          const settled = ctx.resolveToolApproval(event.approvalId, "once");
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
          const settled = ctx.resolveToolApproval(event.approvalId, "deny");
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
        pi.logger?.warn?.(`[omp-auto-approve] reviewer error for "${event.toolName}": ${detail}`);
        notify(ctx, `[auto-approve] Reviewer failed for "${sanitizeText(event.toolName)}": ${detail} — escalating.`, "warning");
      } finally {
        if (ctx.hasUI) {
          ctx.ui?.setWorkingMessage?.(undefined);
        }
      }
    });

    pi.registerCommand("approve", {
      description: "Inspect or configure target-model tool auto-approval (/approve [status|on|off|model|autodeny|help])",
      handler(rawArgs: string, ctx: ExtensionContextLike): void {
        const sessionKey = getSessionKey(ctx);
        const state = getSessionState(sessionKey);
        const parts = (rawArgs || "").trim().split(/\s+/).filter(Boolean);
        const sub = (parts[0] || "status").toLowerCase();

        if (sub === "help") {
          notify(
            ctx,
            [
              "omp-auto-approve commands:",
              "  /approve [status]                  Show status, OMP approval mode, resolved model, and counts",
              "  /approve on | off                  Enable or pause auto-approval for this session",
              "  /approve model <provider/id[:eff]> Override reviewer model for this session",
              "  /approve model reset               Clear session model override (use config / @approval)",
              "  /approve autodeny on | off         Allow reviewer 'deny' verdicts to deny immediately vs escalate",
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

        if (sub === "autodeny") {
          const val = (parts[1] || "").toLowerCase();
          if (val === "on" || val === "true") {
            state.autoDeny = true;
            notify(ctx, "Auto-deny enabled for this session (reviewer 'deny' verdicts will deny immediately with reason).", "info");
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
          const lines = [
            `omp-auto-approve: ${state.enabled ? "enabled" : "paused"} (session ${sessionKey})`,
            `  OMP tools.approvalMode: ${approvalMode}${approvalMode === "yolo" ? " (no prompts raised unless per-tool policy is 'prompt' or --approval-mode is set)" : ""}`,
            `  Role lookup: ${config.role ? `@${config.role}` : "(none)"}${config.fallbackRole ? ` -> @${config.fallbackRole}` : ""}`,
            `  Session model override: ${state.modelOverride || "(none)"}`,
            `  Resolved reviewer: ${target ? `${target.model.provider}/${target.model.id}${target.effort ? `:${target.effort}` : ""} (${target.source})` : "(none — will escalate)"}`,
            `  Auto-deny on deny verdict: ${state.autoDeny ? "on (denies immediately with reason)" : "off (escalates with warning)"}`,
            `  Session counts: approved=${state.stats.approved} escalated=${state.stats.escalated} denied=${state.stats.denied} errors=${state.stats.errors}`,
          ];
          notify(ctx, lines.join("\n"), "info");
          return;
        }

        notify(ctx, `Unknown /approve subcommand "${sanitizeText(sub)}". Run /approve help.`, "error");
      },
    });
  };
}
