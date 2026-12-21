# omp-auto-approve — Design & Architecture

**Status:** Implemented & validated (strict erasable TypeScript, zero runtime dependencies)
**Target OMP version:** Oh My Pi `19.8.2` (verified against `ArborealML/oh-my-pi` source)
**Related repositories:**
- `ArborealML/oh-my-pi` (host runtime & extension API)
- `ArborealML/omp-antigravity` (shares the `@approval` model role convention; handles Antigravity ACP permissions separately)
- `ArborealML/omp-companion` (receives escalated approvals via OMP Collab / notification pipeline)
- `omp-ask-proxy` (shares the `<workspace>/.omp/owner-rules.md` and `~/.omp/agent/owner-rules.md` rules ledgers)

---

## 1. Goal

Provide a lightweight, standalone OMP extension (with **no repo read tools**) that intercepts OMP's native tool approval prompts across all providers and tools, evaluates each pending tool call inside a **persistent per-parent-session reviewer conversation** backed by a configurable target model (defaulting to the `@approval` role in `/model`), automatically approves clearly safe, in-scope calls (`"once"`), denies clearly forbidden calls with an actionable reason, and escalates anything risky, destructive, or ambiguous to the human operator — learning from the operator's resolutions over time.

## 2. Verified OMP 19.8.2 Extension Contract

Verified directly against `packages/coding-agent/src/tools/approval.ts`, `packages/coding-agent/src/session/session-manager.ts`, and `packages/coding-agent/src/extensibility/extensions/types.ts`:

- **Approval modes (`APPROVAL_MODES`):** `"always-ask"`, `"always-ask-cached"`, `"write"`, `"yolo"` (default when unset is `"yolo"`).
- **Events:**
  - `pi.on("session_start", (event, ctx) => ...)` — Registers top-level session identity (`sessionId`, `sessionFile`, `cwd`, `agent.id`).
  - `pi.on("tool_approval_requested", async (event, ctx) => ...)` — Awaited by OMP before opening `presentApproval()`. Calling `ctx.resolveToolApproval(event.approvalId, "once" | "deny")` settles the approval (`by: "extension"`) before the host dialog opens. Returning without resolving lets OMP open the interactive dialog (and broadcast to Collab companions).
  - `pi.on("tool_approval_resolved", async (event, ctx) => ...)` — Reports `{ sessionId, approvalId, toolCallId, toolName, approved, reason, by: "local" | "extension" }`.
  - `pi.on("session_shutdown", (event, ctx) => ...)` — Cleans up top-level parent session state; ignores subagent shutdowns (`ctx.agent?.kind === "sub"`).
- **Agent & session identity:**
  - `ctx.agent`: `{ kind: "main" | "sub", id, name, depth, parentId? }`
  - `ctx.sessionManager`: `getSessionId()`, `getSessionFile()`, `getHeader()` (`{ id, cwd, parentSession? }`), `getBranch()`
- **Model role registration:** Registers the configured role tag (default `"approval"`) idempotently in `modelTags` so it integrates cleanly with `/model` alongside `omp-antigravity`.

## 3. Implemented File Layout

```text
omp-auto-approve/
├── index.ts                   # Thin OMP entry wiring @oh-my-pi/pi-ai + config/registry
├── src/
│   ├── extension.ts           # Extension factory: parent-session state, FIFO queue, hooks, /approve
│   ├── config.ts              # Non-secret config loader (~/.omp/agent/auto-approve.json)
│   ├── reviewer.ts            # Model resolution, multi-turn prompts, history compaction, outcome learning
│   ├── rules.ts               # Shared owner-rules.md ledger reader/writer (workspace + global)
│   ├── sanitize.ts            # Token/secret redaction for prompts, logs, rules, and notices
│   └── types.ts               # Strict structural TypeScript types matching OMP 19.8.2
├── types/
│   └── omp-runtime.d.ts       # Ambient declarations for OMP's runtime-provided packages
├── test/
│   └── auto-approve.test.ts   # Deterministic unit + mock-OMP integration tests (node --test)
├── tsconfig.json              # Strict erasable TypeScript config
├── package.json               # Zero runtime dependencies, pure ESM
├── README.md
├── DESIGN.md
└── LICENSE
```

## 4. Persistent Per-Parent-Session Reviewer & Subagent Routing

- **State table:** `Map<parentSessionKey, ParentSessionState>` holds:
  - Session preferences (`enabled`, `modelOverride`, `autoDeny`, `cwd`)
  - Persistent multi-turn `history: ReviewerMessage[]` (strictly alternating `user` and normalized `@oh-my-pi/pi-ai`-compatible text-only `assistant` messages)
  - `compactedSummary: string` (distilled bullets from pruned earlier turns)
  - `generation: number` (incremented on `/approve reset` so in-flight turns cannot re-commit stale history)
  - `queue: Promise<void>` (FIFO queue serializing all approval reviews and operator-outcome learning turns for that parent session so concurrent tool approvals never race on history)
  - Session counters (`approved`, `escalated`, `denied`, `errors`, `rulesLearned`)
- **Parent-session resolution:**
  1. Top-level sessions (`ctx.agent?.kind !== "sub"`) register and use their own `sessionId`, indexing `sessionFile`, `cwd`, and `agent.id` for child lookup.
  2. Subagents (`ctx.agent?.kind === "sub"`) resolve their owning parent key in order:
     - `ctx.sessionManager?.getHeader?.()?.parentSession` (mapped from parent session file path or session ID)
     - Tracked main session for that `cwd` (exact match, ancestor workspace match, or sole active main session in process)
     - `ctx.agent?.parentId` (following registered subagent-to-root mappings for nested subagents)
     - Fallback to `event.sessionId` / own `sessionId`
  3. Subagent `session_shutdown` removes only the subagent's `agent.id` mapping and **never** deletes the parent session's state. Only the owning parent session's `session_shutdown` removes its state and pending escalation records.
- **Prompt caching & history compaction:**
  - `systemPrompt` is structured as stable blocks: `[APPROVAL_SYSTEM_PROMPT, ownerRulesBlock?, compactedSummaryBlock?]`.
  - `messages` grows append-only with `(user, assistant)` pairs until `maxHistoryTurns` (default `24`) or `maxHistoryChars` (default `32_000`) is exceeded.
  - When exceeded, `compactReviewerHistory()` deterministically distills oldest pairs into concise one-line bullets in `compactedSummary` (bounded to 4,000 chars) and retains the most recent turns.

## 5. Shared Owner Rules Ledger (`owner-rules.md`) & Continuous Learning

- **Shared ledger files:**
  - Global (optional): `~/.omp/agent/owner-rules.md` (respects `PI_CODING_AGENT_DIR`)
  - Workspace: `<workspace>/.omp/owner-rules.md` (shared with `omp-ask-proxy`)
  - Both files are bounded (`maxRulesChars`, default `8_000`) and secret-sanitized before being included in the reviewer's system prompt.
- **Learning from `tool_approval_resolved`:**
  - Whenever the extension escalates an answerable, non-safety-checked approval while enabled, it records the escalation metadata keyed by `approvalId` (bounded FIFO map).
  - When `tool_approval_resolved` fires with `event.by === "local"` for a tracked escalation (ignoring aborted approvals), an `[OPERATOR OUTCOME]` turn is enqueued onto the **same persistent parent-session reviewer conversation**.
  - The reviewer acknowledges the outcome for the remainder of the session and optionally proposes one concise, generalizable workspace rule (`{"ack":"...","rule":"..."|null}`).
  - Proposed rules are secret-sanitized, normalized, deduplicated against existing global + workspace rules, appended to `<workspace>/.omp/owner-rules.md`, and announced via a concise notice.
  - Any error during learning fails silently and never disrupts OMP.

## 6. Target Model Resolution

Resolution order for each review and learning turn:
1. Per-session override set via `/approve model <provider/id[:effort]>`
2. Explicit `model` in `~/.omp/agent/auto-approve.json`
3. OMP `modelRoles.approval` (configured via `/model` → `@approval`)
4. Fallback role `modelRoles.default` (configurable via `fallbackRole`, can be disabled with `""`)

Guardrails:
- Reject any reviewer model whose provider is `agy` (or any configured `blockedProviders`), because `agy/*` runs an external ACP agent loop rather than a lightweight completion.
- Uses OMP's `completeSimple` API with bounded `maxTokens` (`256` for reviews, `200` for learning) and `AbortSignal.any([event.signal, timeoutController.signal])`.

## 7. Safety Invariants (Fail-Closed)

The handler returns immediately (escalating to the human dialog) without invoking the reviewer when any of the following hold:
- Auto-approval is disabled globally or for the current session (`/approve off`)
- `!event.answerable`
- `event.safetyChecks === true`
- `event.toolName` matches `alwaysEscalateTools`
- `event.signal?.aborted`
- No eligible non-blocked reviewer model resolves

Verdict handling:
- `"approve"` → `ctx.resolveToolApproval(event.approvalId, "once")`. **Never** passes `"session"` or persistent `"always"` grants.
- `"deny"` → when `autoDeny` is `true` (default), calls `ctx.resolveToolApproval(event.approvalId, "deny")`, notifies the user with the denial reason, and delivers the reason to the agent via `pi.sendMessage(..., { deliverAs: "aside", triggerTurn: false })`. When `autoDeny` is `false` (`/approve autodeny off`), escalates to the human dialog with the reviewer's warning.
- `"escalate"`, timeout, provider/network error, empty reply, or malformed JSON → escalates cleanly without polluting conversation history.

## 8. Slash Command UX (`/approve`)

- `/approve` or `/approve status` — Show enabled state, OMP `approvalMode`, resolved reviewer model, `autoDeny`, reviewer memory turn count, global/workspace rule counts, and session counters.
- `/approve on` / `/approve off` — Enable or pause auto-approval for this parent session.
- `/approve model <provider/id[:effort]>` / `/approve model reset` — Override or reset the reviewer model for this parent session.
- `/approve autodeny on|off` — Toggle immediate deny vs. escalate on `"deny"` verdicts.
- `/approve rules` — Inspect loaded global and workspace `owner-rules.md` ledgers.
- `/approve rules add <rule>` — Manually append a sanitized, deduplicated rule to `<workspace>/.omp/owner-rules.md`.
- `/approve reset` — Clear the current parent session's in-memory reviewer conversation without touching `owner-rules.md` or session overrides.
- `/approve help` — Show command reference.
