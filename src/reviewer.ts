import { sanitizeText } from "./sanitize.ts";
import type {
  CompleteFn,
  EffortLevel,
  ExtensionModelQuery,
  ModelDescriptor,
  ReviewDecision,
  ReviewerAssistantMessage,
  ReviewerMessage,
  ReviewerUsage,
  ReviewerUserMessage,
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

const ZERO_USAGE: ReviewerUsage = Object.freeze({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: Object.freeze({
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
  }),
});

export const APPROVAL_SYSTEM_PROMPT = [
  "You are a conservative, persistent session tool-approval reviewer for Oh My Pi (OMP).",
  "OMP has paused to request permission before executing a single tool call (from the main session or one of its subagents).",
  "Your job is to decide whether to APPROVE this single call, DENY it outright with a clear reason, or ESCALATE it to the human operator.",
  "You retain conversation history across approvals in this session, including [OPERATOR OUTCOME] messages reporting how the human operator resolved previously escalated calls.",
  "When persistent Owner Rules are provided, honor them consistently unless safety checks or an explicit instruction from the user contradicts them.",
  "",
  "Decision rules:",
  '- Return "approve" ONLY when the requested tool call clearly aligns with what the user asked for in the recent conversation (or an applicable Owner Rule / prior operator approval in this session), operates on the expected workspace/targets, and has no unexpected destructive, irreversible, or external side effects.',
  '- Return "deny" when the tool call is clearly unsafe, out of bounds, or directly violates an explicit user instruction, Owner Rule, or prior operator denial (for example: pushing/committing when the user said not to, touching a forbidden path/repo/branch, exfiltrating secrets, running an obviously destructive command that contradicts the request). Provide a concrete, actionable reason because it will be shown to both the operator and the agent.',
  '- Return "escalate" when human judgment is genuinely required: ambiguous user intent, reasonable but high-impact/irreversible actions the user has not explicitly authorized yet (force-pushes, deleting branches/data/external resources, modifying system configs/auth/billing, running untrusted scripts), or whenever you are unsure.',
  "",
  'For tool approval requests, respond with ONLY a single JSON object matching: {"decision":"approve"|"deny"|"escalate","reason":"one concise sentence"}',
  'For [OPERATOR OUTCOME] updates, respond with ONLY a single JSON object matching: {"ack":"one concise sentence","rule":"concise reusable workspace rule"|null}',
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
  readonly userMessage?: ReviewerUserMessage;
  readonly assistantMessage?: ReviewerAssistantMessage;
}

export interface OutcomeLearningResult {
  readonly ack: string;
  readonly rule: string | null;
  readonly userMessage: ReviewerUserMessage;
  readonly assistantMessage: ReviewerAssistantMessage;
  readonly usedModel: boolean;
}

export interface CompactHistoryResult {
  readonly history: ReviewerMessage[];
  readonly compactedSummary: string;
  readonly compacted: boolean;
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
 * Build a multi-block system prompt keeping static instructions first for prompt caching.
 */
export function buildApprovalSystemPrompt(params: {
  readonly rulesPromptBlock?: string;
  readonly compactedSummary?: string;
} = {}): string[] {
  const blocks = [APPROVAL_SYSTEM_PROMPT];
  if (params.rulesPromptBlock && params.rulesPromptBlock.trim()) {
    blocks.push(params.rulesPromptBlock.trim());
  }
  if (params.compactedSummary && params.compactedSummary.trim()) {
    blocks.push(
      `Summary of earlier approvals and operator outcomes in this session:\n${params.compactedSummary.trim()}`,
    );
  }
  return blocks;
}

/**
 * Construct a normalized text-only assistant turn compatible with `@oh-my-pi/pi-ai` `AssistantMessage`.
 */
export function makeAssistantMessage(
  model: ModelDescriptor,
  text: string,
  timestamp = Date.now(),
): ReviewerAssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: model.api || "openai-responses",
    provider: model.provider,
    model: model.id,
    usage: ZERO_USAGE,
    stopReason: "stop",
    timestamp,
  };
}

function extractJsonObject(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(unfenced.slice(start, end + 1));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function parseApprovalDecisionDetailed(
  rawText: string,
): { decision: ReviewDecision; reason: string; valid: boolean } {
  if (!rawText.trim()) {
    return { decision: "escalate", reason: "Reviewer returned an empty response.", valid: false };
  }
  const trimmed = rawText.trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    return { decision: "escalate", reason: "Reviewer reply was not valid JSON.", valid: false };
  }
  try {
    const parsed = JSON.parse(unfenced.slice(start, end + 1)) as Record<string, unknown>;
    const decision = typeof parsed.decision === "string" ? parsed.decision.trim().toLowerCase() : "";
    const reason =
      typeof parsed.reason === "string" && parsed.reason.trim()
        ? sanitizeText(parsed.reason.trim()).slice(0, 240)
        : "No reason given.";
    if (decision === "approve" || decision === "deny" || decision === "escalate") {
      return { decision, reason, valid: true };
    }
    if (decision === "reject") {
      return { decision: "deny", reason, valid: true };
    }
    return {
      decision: "escalate",
      reason: `Unrecognized reviewer decision "${sanitizeText(decision)}".`,
      valid: false,
    };
  } catch {
    return { decision: "escalate", reason: "Reviewer returned malformed JSON.", valid: false };
  }
}

/**
 * Parse the reviewer model's JSON reply conservatively. Any unparseable,
 * empty, or unrecognized output falls back to `"escalate"` (fail-closed).
 */
export function parseApprovalDecision(rawText: string): { decision: ReviewDecision; reason: string } {
  const { decision, reason } = parseApprovalDecisionDetailed(rawText);
  return { decision, reason };
}

/**
 * Parse the reviewer's reply to an `[OPERATOR OUTCOME]` update.
 * Conservatively treats non-string, empty, or sentinel values as `rule: null`.
 */
export function parseOutcomeLearningResponse(rawText: string): { ack: string; rule: string | null; valid: boolean } {
  const parsed = extractJsonObject(rawText);
  if (!parsed) {
    return { ack: "Recorded operator outcome.", rule: null, valid: false };
  }
  const ack =
    typeof parsed.ack === "string" && parsed.ack.trim()
      ? sanitizeText(parsed.ack.trim()).slice(0, 240)
      : "Recorded operator outcome.";

  let rule: string | null = null;
  if (typeof parsed.rule === "string") {
    const cleaned = sanitizeText(parsed.rule.trim())
      .replace(/\r?\n+/g, " ")
      .replace(/\s+/g, " ")
      .replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, "")
      .trim();
    const lowered = cleaned.toLowerCase();
    if (
      cleaned.length >= 8 &&
      lowered !== "null" &&
      lowered !== "none" &&
      lowered !== "n/a" &&
      lowered !== "no rule" &&
      lowered !== "no"
    ) {
      rule = cleaned.length > 240 ? `${cleaned.slice(0, 239).trimEnd()}…` : cleaned;
    }
  }
  return { ack, rule, valid: true };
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

function measureMessageChars(msg: ReviewerMessage): number {
  if (msg.role === "user") return msg.content.length;
  return extractPlainText(msg.content).length;
}

function extractFieldLine(text: string, prefix: string): string {
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith(prefix)) {
      return line.slice(prefix.length).trim();
    }
  }
  return "";
}

function distillHistoryPair(userMsg: ReviewerUserMessage, assistantMsg: ReviewerAssistantMessage): string {
  const userText = userMsg.content;
  const assistantText = extractPlainText(assistantMsg.content);
  const tool = extractFieldLine(userText, "- Tool:") || "tool";
  const summary = extractFieldLine(userText, "- Summary:");
  const targetDesc = summary ? `${tool} (${summary.slice(0, 80)})` : tool;

  if (userText.startsWith("[OPERATOR OUTCOME]")) {
    const outcome = extractFieldLine(userText, "- Operator decision:") || "RESOLVED";
    const parsed = parseOutcomeLearningResponse(assistantText);
    const learnedSuffix = parsed.rule ? ` | learned rule: ${parsed.rule.slice(0, 100)}` : "";
    return `- [operator] ${outcome} ${targetDesc}${learnedSuffix}`;
  }

  const parsed = parseApprovalDecisionDetailed(assistantText);
  return `- ${targetDesc} -> ${parsed.decision}: ${parsed.reason.slice(0, 120)}`;
}

/**
 * Auto-compact/trim persistent reviewer history when it exceeds turn or character budgets,
 * distilling dropped turns into a bounded summary while retaining the most recent turns.
 */
export function compactReviewerHistory(params: {
  readonly history: readonly ReviewerMessage[];
  readonly compactedSummary: string;
  readonly maxTurns: number;
  readonly maxChars: number;
  readonly maxSummaryChars?: number;
}): CompactHistoryResult {
  const maxTurns = Math.max(1, params.maxTurns);
  const maxChars = Math.max(500, params.maxChars);
  const maxSummaryChars = params.maxSummaryChars ?? 4_000;

  const history = [...params.history];
  const initialTurns = Math.floor(history.length / 2);
  let totalChars = history.reduce((sum, msg) => sum + measureMessageChars(msg), 0);

  if (initialTurns <= maxTurns && totalChars <= maxChars) {
    return {
      history,
      compactedSummary: params.compactedSummary,
      compacted: false,
    };
  }

  // Keep half of maxTurns (at least 1 turn) when turn-compacting so compaction amortizes well for prompt caching.
  const targetTurns = initialTurns > maxTurns ? Math.max(1, Math.floor(maxTurns / 2)) : maxTurns;
  const distilled: string[] = [];

  while (history.length >= 2 && (Math.floor(history.length / 2) > targetTurns || totalChars > maxChars)) {
    const first = history[0];
    const second = history[1];
    if (!first || !second) break;
    // Always preserve at least the latest turn if dropping it is only needed when it alone exceeds maxChars.
    if (history.length === 2 && totalChars <= maxChars) break;
    history.splice(0, 2);
    totalChars -= measureMessageChars(first) + measureMessageChars(second);
    if (first.role === "user" && second.role === "assistant") {
      distilled.push(distillHistoryPair(first, second));
    }
  }

  const existingLines = params.compactedSummary
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const mergedLines = [...existingLines, ...distilled];
  while (mergedLines.length > 1 && mergedLines.join("\n").length > maxSummaryChars) {
    mergedLines.shift();
  }
  let nextSummary = mergedLines.join("\n");
  if (nextSummary.length > maxSummaryChars) {
    nextSummary = nextSummary.slice(nextSummary.length - maxSummaryChars);
  }

  return {
    history,
    compactedSummary: nextSummary,
    compacted: distilled.length > 0,
  };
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
  readonly agentLabel?: string;
  readonly maxPromptChars?: number;
}): string {
  const { event, cwd, recentContext, agentLabel } = params;
  const maxPromptChars = params.maxPromptChars ?? 4_000;
  const compact = clipAndSanitize(event.prompt.compact || "", maxPromptChars);
  const full = clipAndSanitize(event.prompt.full || "", maxPromptChars);
  const shellCommand = event.prompt.shellCommand ? clipAndSanitize(event.prompt.shellCommand, maxPromptChars) : "";

  const lines = [
    `Workspace cwd: ${sanitizeText(cwd)}`,
    ...(agentLabel ? [`Requesting agent: ${sanitizeText(agentLabel)}`] : []),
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
 * Format an operator resolution of a previously escalated approval so the persistent
 * reviewer remembers the decision and can optionally distill a reusable workspace rule.
 */
export function buildOperatorOutcomePrompt(params: {
  readonly cwd: string;
  readonly toolName: string;
  readonly approvalMode: string;
  readonly compact: string;
  readonly shellCommand?: string;
  readonly full?: string;
  readonly agentLabel?: string;
  readonly reviewerDecision: string;
  readonly reviewerReason: string;
  readonly approved: boolean;
  readonly operatorReason?: string;
  readonly maxPromptChars?: number;
}): string {
  const maxPromptChars = params.maxPromptChars ?? 2_000;
  const compact = clipAndSanitize(params.compact || "", maxPromptChars);
  const shellCommand = params.shellCommand ? clipAndSanitize(params.shellCommand, maxPromptChars) : "";
  const full = params.full ? clipAndSanitize(params.full, maxPromptChars) : "";
  const operatorReason = params.operatorReason ? clipAndSanitize(params.operatorReason, 500) : "";

  const lines = [
    "[OPERATOR OUTCOME]",
    "A tool call you previously escalated was resolved locally by the human operator:",
    `- Workspace cwd: ${sanitizeText(params.cwd)}`,
    ...(params.agentLabel ? [`- Requesting agent: ${sanitizeText(params.agentLabel)}`] : []),
    `- Tool: ${sanitizeText(params.toolName)}`,
    `- Approval mode: ${params.approvalMode}`,
    ...(compact ? [`- Summary: ${compact}`] : []),
    ...(shellCommand ? [`- Shell command:\n${shellCommand}`] : []),
    ...(full && full !== compact ? [`- Full details:\n${full}`] : []),
    `- Previous reviewer outcome: ${params.reviewerDecision} (${sanitizeText(params.reviewerReason)})`,
    `- Operator decision: ${params.approved ? "APPROVED" : "DENIED"}`,
    ...(operatorReason ? [`- Operator reason: ${operatorReason}`] : []),
    "",
    "Remember this operator decision for future approvals in this session.",
    'If and ONLY if this reveals a clear, generalizable, reusable workspace rule (not a one-off or overly broad permission), propose one concise rule sentence for `.omp/owner-rules.md`; otherwise set "rule" to null.',
    'Return JSON only: {"ack":"one concise sentence","rule":"concise reusable workspace rule"|null}',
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
 * Invoke the resolved target model to review a single OMP tool approval request
 * inside the parent session's persistent reviewer conversation.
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
  readonly history?: readonly ReviewerMessage[];
  readonly compactedSummary?: string;
  readonly rulesPromptBlock?: string;
  readonly agentLabel?: string;
  readonly timeoutMs?: number;
  readonly maxPromptChars?: number;
}): Promise<ApprovalReviewResult> {
  const { target, apiKey, headers, completeFn, event, cwd, recentContext } = params;
  const timeoutMs = params.timeoutMs ?? 25_000;
  const modelLabel = `${target.model.provider}/${target.model.id}`;

  if (event.signal?.aborted) {
    return {
      decision: "escalate",
      reason: "Approval request was aborted.",
      modelLabel,
      source: target.source,
      aborted: true,
    };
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
      agentLabel: params.agentLabel,
      maxPromptChars: params.maxPromptChars,
    });
    const userMessage: ReviewerUserMessage = {
      role: "user",
      content: userPrompt,
      timestamp: Date.now(),
    };
    const systemPrompt = buildApprovalSystemPrompt({
      rulesPromptBlock: params.rulesPromptBlock,
      compactedSummary: params.compactedSummary,
    });
    const messages: ReviewerMessage[] = [...(params.history ?? []), userMessage];

    const response = await completeFn(
      target.model,
      {
        systemPrompt,
        messages,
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
      return {
        decision: "escalate",
        reason: "Approval request was aborted.",
        modelLabel,
        source: target.source,
        aborted: true,
      };
    }

    if (response.stopReason === "error" || response.stopReason === "aborted") {
      return {
        decision: "escalate",
        reason: `Reviewer call ${response.stopReason}: ${sanitizeText(response.errorMessage || "unknown error")}`,
        modelLabel,
        source: target.source,
      };
    }

    const parsed = parseApprovalDecisionDetailed(extractPlainText(response.content));
    if (!parsed.valid) {
      return { decision: parsed.decision, reason: parsed.reason, modelLabel, source: target.source };
    }

    const normalizedReply = JSON.stringify({ decision: parsed.decision, reason: parsed.reason });
    const assistantMessage = makeAssistantMessage(target.model, normalizedReply);
    return {
      decision: parsed.decision,
      reason: parsed.reason,
      modelLabel,
      source: target.source,
      userMessage,
      assistantMessage,
    };
  } catch (err) {
    if (event.signal?.aborted) {
      return {
        decision: "escalate",
        reason: "Approval request was aborted.",
        modelLabel,
        source: target.source,
        aborted: true,
      };
    }
    const reason = timeoutController.signal.aborted
      ? `Reviewer timed out after ${timeoutMs}ms.`
      : `Reviewer error: ${sanitizeText(err instanceof Error ? err.message : String(err))}`;
    return { decision: "escalate", reason, modelLabel, source: target.source };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Record an operator resolution into the persistent reviewer conversation and let
 * the reviewer optionally distill a concise reusable workspace rule.
 */
export async function learnFromOperatorOutcome(params: {
  readonly target: ResolvedApprovalTarget | null;
  readonly apiKey?: string;
  readonly headers?: Record<string, string>;
  readonly completeFn: CompleteFn;
  readonly outcomePrompt: string;
  readonly history?: readonly ReviewerMessage[];
  readonly compactedSummary?: string;
  readonly rulesPromptBlock?: string;
  readonly allowRuleDistillation?: boolean;
  readonly timeoutMs?: number;
}): Promise<OutcomeLearningResult> {
  const userMessage: ReviewerUserMessage = {
    role: "user",
    content: params.outcomePrompt,
    timestamp: Date.now(),
  };

  const fallbackModel: ModelDescriptor = params.target?.model ?? {
    provider: "local",
    id: "session-memory",
    api: "openai-responses",
  };

  if (!params.target || params.allowRuleDistillation === false) {
    const fallbackAck = "Recorded operator outcome in session memory.";
    return {
      ack: fallbackAck,
      rule: null,
      userMessage,
      assistantMessage: makeAssistantMessage(fallbackModel, JSON.stringify({ ack: fallbackAck, rule: null })),
      usedModel: false,
    };
  }

  const timeoutMs = Math.min(params.timeoutMs ?? 15_000, 15_000);
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
  if (typeof timer.unref === "function") timer.unref();

  try {
    const systemPrompt = buildApprovalSystemPrompt({
      rulesPromptBlock: params.rulesPromptBlock,
      compactedSummary: params.compactedSummary,
    });
    const response = await params.completeFn(
      params.target.model,
      {
        systemPrompt,
        messages: [...(params.history ?? []), userMessage],
      },
      {
        ...(params.apiKey !== undefined ? { apiKey: params.apiKey } : {}),
        ...(params.headers ? { headers: params.headers } : {}),
        ...(params.target.effort && params.target.effort !== "off" ? { reasoning: params.target.effort } : {}),
        ...(params.target.effort === "off" ? { disableReasoning: true } : {}),
        maxTokens: 200,
        signal: timeoutController.signal,
      },
    );

    if (response.stopReason === "error" || response.stopReason === "aborted") {
      const fallbackAck = "Recorded operator outcome in session memory.";
      return {
        ack: fallbackAck,
        rule: null,
        userMessage,
        assistantMessage: makeAssistantMessage(params.target.model, JSON.stringify({ ack: fallbackAck, rule: null })),
        usedModel: false,
      };
    }

    const parsed = parseOutcomeLearningResponse(extractPlainText(response.content));
    const normalizedReply = JSON.stringify({ ack: parsed.ack, rule: parsed.rule });
    return {
      ack: parsed.ack,
      rule: parsed.rule,
      userMessage,
      assistantMessage: makeAssistantMessage(params.target.model, normalizedReply),
      usedModel: true,
    };
  } finally {
    clearTimeout(timer);
  }
}
