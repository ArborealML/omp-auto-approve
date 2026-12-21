import { sanitizeText } from "./sanitize.ts";
import type {
  CompleteFn,
  EffortLevel,
  ExtensionModelQuery,
  ModelDescriptor,
  ReviewDecision,
  SessionBranchEntry,
  ToolApprovalRequestedEvent,
} from "./types.ts";

const EFFORT_LEVELS: ReadonlySet<EffortLevel> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export const APPROVAL_SYSTEM_PROMPT = [
  "You are a conservative tool-approval reviewer for Oh My Pi (OMP).",
  "OMP has paused to request permission before executing a single tool call.",
  "Your job is to decide whether to APPROVE this single call, DENY it outright with a clear reason, or ESCALATE it to the human operator.",
  "",
  "Decision rules:",
  '- Return "approve" ONLY when the requested tool call clearly aligns with what the user asked for in the recent conversation, operates on the expected workspace/targets, and has no unexpected destructive, irreversible, or external side effects.',
  '- Return "deny" when the tool call is clearly unsafe, out of bounds, or directly violates an explicit user instruction or constraint (for example: pushing/committing when the user said not to, touching a forbidden path/repo/branch, exfiltrating secrets, running an obviously destructive command that contradicts the request). Provide a concrete, actionable reason because it will be shown to both the operator and the agent.',
  '- Return "escalate" when human judgment is genuinely required: ambiguous user intent, reasonable but high-impact/irreversible actions the user has not explicitly authorized yet (force-pushes, deleting branches/data/external resources, modifying system configs/auth/billing, running untrusted scripts), or whenever you are unsure.',
  "",
  'Respond with ONLY a single JSON object matching: {"decision":"approve"|"deny"|"escalate","reason":"one concise sentence"}',
  "No markdown fences, no extra prose.",
].join("\n");

export interface ParsedModelSpec {
  readonly spec: string;
  readonly effort?: EffortLevel;
}

export interface ResolvedApprovalTarget {
  readonly model: ModelDescriptor;
  readonly effort?: EffortLevel;
  readonly source: string;
}

export interface ApprovalReviewResult {
  readonly decision: ReviewDecision;
  readonly reason: string;
  readonly modelLabel: string;
  readonly source: string;
  readonly aborted?: boolean;
}

/**
 * Split an optional trailing `:effort` suffix from a model spec (e.g. `openai-codex/gpt-6.1-terra:high`).
 */
export function splitModelEffortSpec(spec: string): ParsedModelSpec {
  const trimmed = spec.trim();
  const idx = trimmed.lastIndexOf(":");
  if (idx > 0) {
    const suffix = trimmed.slice(idx + 1).toLowerCase() as EffortLevel;
    if (EFFORT_LEVELS.has(suffix)) {
      return { spec: trimmed.slice(0, idx), effort: suffix };
    }
  }
  return { spec: trimmed };
}

/**
 * Parse the reviewer model's JSON reply conservatively. Any unparseable,
 * empty, or unrecognized output falls back to `"escalate"` (fail-closed).
 */
export function parseApprovalDecision(rawText: string): { decision: ReviewDecision; reason: string } {
  if (!rawText.trim()) {
    return { decision: "escalate", reason: "Reviewer returned an empty response." };
  }
  const trimmed = rawText.trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    return { decision: "escalate", reason: "Reviewer reply was not valid JSON." };
  }
  try {
    const parsed = JSON.parse(unfenced.slice(start, end + 1)) as Record<string, unknown>;
    const decision = typeof parsed.decision === "string" ? parsed.decision.trim().toLowerCase() : "";
    const reason =
      typeof parsed.reason === "string" && parsed.reason.trim()
        ? sanitizeText(parsed.reason.trim()).slice(0, 240)
        : "No reason given.";
    if (decision === "approve" || decision === "deny" || decision === "escalate") {
      return { decision, reason };
    }
    if (decision === "reject") {
      return { decision: "deny", reason };
    }
    return { decision: "escalate", reason: `Unrecognized reviewer decision "${sanitizeText(decision)}".` };
  } catch {
    return { decision: "escalate", reason: "Reviewer returned malformed JSON." };
  }
}

export function extractPlainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block): block is { type: string; text: string } =>
        Boolean(block) &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text)
    .join("\n");
}

/**
 * Build a bounded, secret-sanitized summary of recent conversation turns from the active branch.
 */
export function summarizeRecentBranch(
  branchEntries: readonly SessionBranchEntry[],
  opts: { maxMessages?: number; maxChars?: number } = {},
): string {
  const maxMessages = opts.maxMessages ?? 8;
  const maxChars = opts.maxChars ?? 6_000;
  if (maxMessages <= 0 || branchEntries.length === 0) return "(no prior conversation context)";

  const collected: string[] = [];
  for (let i = branchEntries.length - 1; i >= 0 && collected.length < maxMessages; i--) {
    const entry = branchEntries[i];
    if (!entry || entry.type !== "message" || !entry.message) continue;
    const msg = entry.message;
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    const text = extractPlainText(msg.content).trim();
    if (!text) continue;
    const label = msg.role === "user" ? "User" : `Assistant(${msg.provider || "omp"})`;
    const clipped = text.length > 900 ? `${text.slice(0, 900)}…` : text;
    collected.unshift(`${label}: ${sanitizeText(clipped)}`);
  }

  if (collected.length === 0) return "(no prior conversation context)";
  const joined = collected.join("\n\n");
  return joined.length > maxChars ? joined.slice(joined.length - maxChars) : joined;
}

function clipAndSanitize(text: string, maxChars: number): string {
  const sanitized = sanitizeText(text.trim());
  return sanitized.length > maxChars ? `${sanitized.slice(0, maxChars)}…` : sanitized;
}

/**
 * Format an OMP `tool_approval_requested` event and recent conversation context
 * into the reviewer's user prompt.
 */
export function buildToolApprovalPrompt(params: {
  readonly event: ToolApprovalRequestedEvent;
  readonly cwd: string;
  readonly recentContext: string;
  readonly maxPromptChars?: number;
}): string {
  const { event, cwd, recentContext } = params;
  const maxPromptChars = params.maxPromptChars ?? 4_000;
  const compact = clipAndSanitize(event.prompt.compact || "", maxPromptChars);
  const full = clipAndSanitize(event.prompt.full || "", maxPromptChars);
  const shellCommand = event.prompt.shellCommand ? clipAndSanitize(event.prompt.shellCommand, maxPromptChars) : "";

  const lines = [
    `Workspace cwd: ${sanitizeText(cwd)}`,
    "",
    "Recent conversation context:",
    recentContext,
    "",
    "Pending OMP tool approval request:",
    `- Tool: ${sanitizeText(event.toolName)}`,
    `- Approval mode: ${event.approvalMode}`,
    ...(event.reason ? [`- Reason prompt was raised: ${sanitizeText(event.reason)}`] : []),
    ...(compact ? [`- Summary: ${compact}`] : []),
    ...(shellCommand ? [`- Shell command:\n${shellCommand}`] : []),
    ...(full && full !== compact ? [`- Full details:\n${full}`] : []),
    "",
    'Return JSON only: {"decision":"approve"|"deny"|"escalate","reason":"..."}',
  ];
  return lines.join("\n");
}

/**
 * Resolve the target reviewer model using:
 *   1. Session override (`/approve model <spec>`)
 *   2. Config file `model`
 *   3. OMP `modelRoles[role]` (default `"approval"`)
 *   4. OMP `modelRoles[fallbackRole]` (default `"default"`)
 * Skips any model whose provider is in `blockedProviders` (default `["agy"]`).
 */
export function resolveApprovalTarget(params: {
  readonly models?: ExtensionModelQuery;
  readonly configuredRoles?: Readonly<Record<string, unknown>>;
  readonly sessionOverride?: string;
  readonly configModel?: string;
  readonly role?: string;
  readonly fallbackRole?: string;
  readonly blockedProviders?: readonly string[];
}): ResolvedApprovalTarget | null {
  const {
    models,
    configuredRoles = {},
    sessionOverride = "",
    configModel = "",
    role = "approval",
    fallbackRole = "default",
    blockedProviders = ["agy"],
  } = params;
  if (!models?.resolve) return null;

  const blocked = new Set(blockedProviders.map((p) => p.trim().toLowerCase()).filter(Boolean));
  const candidates: Array<{ raw: string; source: string }> = [];

  if (sessionOverride.trim()) {
    candidates.push({ raw: sessionOverride.trim(), source: "session override" });
  }
  if (configModel.trim()) {
    candidates.push({ raw: configModel.trim(), source: "config" });
  }
  if (role.trim()) {
    const r = role.trim();
    const mapped = configuredRoles[r];
    if (typeof mapped === "string" && mapped.trim()) {
      candidates.push({ raw: mapped.trim(), source: `@${r}` });
    }
    candidates.push({ raw: `@${r}`, source: `@${r}` });
  }
  if (fallbackRole.trim()) {
    const fb = fallbackRole.trim();
    const mapped = configuredRoles[fb];
    if (typeof mapped === "string" && mapped.trim()) {
      candidates.push({ raw: mapped.trim(), source: `@${fb}` });
    }
    candidates.push({ raw: `@${fb}`, source: `@${fb}` });
  }

  const tried = new Set<string>();
  for (const candidate of candidates) {
    if (tried.has(candidate.raw)) continue;
    tried.add(candidate.raw);
    const { spec, effort } = splitModelEffortSpec(candidate.raw);
    if (!spec) continue;
    let resolved: ModelDescriptor | undefined;
    try {
      resolved = models.resolve(spec);
    } catch {
      resolved = undefined;
    }
    if (!resolved) continue;
    if (blocked.has(resolved.provider.toLowerCase())) continue;
    return { model: resolved, ...(effort ? { effort } : {}), source: candidate.source };
  }
  return null;
}

/**
 * Invoke the resolved target model to review a single OMP tool approval request.
 * Always fails closed to `"escalate"` on timeout, abort, transport error, or invalid JSON.
 */
export async function reviewToolApproval(params: {
  readonly target: ResolvedApprovalTarget;
  readonly apiKey?: string;
  readonly headers?: Record<string, string>;
  readonly completeFn: CompleteFn;
  readonly event: ToolApprovalRequestedEvent;
  readonly cwd: string;
  readonly recentContext: string;
  readonly timeoutMs?: number;
  readonly maxPromptChars?: number;
}): Promise<ApprovalReviewResult> {
  const { target, apiKey, headers, completeFn, event, cwd, recentContext } = params;
  const timeoutMs = params.timeoutMs ?? 25_000;
  const modelLabel = `${target.model.provider}/${target.model.id}`;

  if (event.signal?.aborted) {
    return { decision: "escalate", reason: "Approval request was aborted.", modelLabel, source: target.source, aborted: true };
  }

  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
  if (typeof timer.unref === "function") timer.unref();

  const signal = event.signal ? AbortSignal.any([event.signal, timeoutController.signal]) : timeoutController.signal;

  try {
    const userPrompt = buildToolApprovalPrompt({
      event,
      cwd,
      recentContext,
      maxPromptChars: params.maxPromptChars,
    });
    const response = await completeFn(
      target.model,
      {
        systemPrompt: [APPROVAL_SYSTEM_PROMPT],
        messages: [{ role: "user", content: userPrompt, timestamp: Date.now() }],
      },
      {
        ...(apiKey !== undefined ? { apiKey } : {}),
        ...(headers ? { headers } : {}),
        ...(target.effort && target.effort !== "off" ? { reasoning: target.effort } : {}),
        ...(target.effort === "off" ? { disableReasoning: true } : {}),
        maxTokens: 256,
        signal,
      },
    );

    if (event.signal?.aborted) {
      return { decision: "escalate", reason: "Approval request was aborted.", modelLabel, source: target.source, aborted: true };
    }

    if (response.stopReason === "error" || response.stopReason === "aborted") {
      return {
        decision: "escalate",
        reason: `Reviewer call ${response.stopReason}: ${sanitizeText(response.errorMessage || "unknown error")}`,
        modelLabel,
        source: target.source,
      };
    }

    const parsed = parseApprovalDecision(extractPlainText(response.content));
    return { ...parsed, modelLabel, source: target.source };
  } catch (err) {
    if (event.signal?.aborted) {
      return { decision: "escalate", reason: "Approval request was aborted.", modelLabel, source: target.source, aborted: true };
    }
    const reason = timeoutController.signal.aborted
      ? `Reviewer timed out after ${timeoutMs}ms.`
      : `Reviewer error: ${sanitizeText(err instanceof Error ? err.message : String(err))}`;
    return { decision: "escalate", reason, modelLabel, source: target.source };
  } finally {
    clearTimeout(timer);
  }
}
