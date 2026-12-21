# omp-auto-approve — Design & Implementation Plan

**Status:** Implemented & validated (TypeScript, zero runtime dependencies)
**Target OMP version:** Oh My Pi `19.8.2` (verified against `ArborealML/oh-my-pi` source)
**Related repositories:**
- `ArborealML/oh-my-pi` (host runtime & extension API)
- `ArborealML/omp-antigravity` (shares the `@approval` model role convention; handles Antigravity ACP permissions separately)
- `ArborealML/omp-companion` (receives escalated approvals via OMP Collab / notification pipeline)

---

## 1. Goal

Provide a lightweight, standalone OMP extension that intercepts OMP's native tool approval prompts across all providers and tools, evaluates each pending tool call with a configurable target model (defaulting to the `@approval` role in `/model`), automatically approves clearly safe, in-scope calls (`"once"`), and escalates anything risky, destructive, or ambiguous to the human operator.

## 2. Verified OMP 19.8.2 Extension Contract

Verified directly against `packages/coding-agent/src/tools/approval.ts` and `packages/coding-agent/src/extensibility/extensions/types.ts`:

- **Approval modes (`APPROVAL_MODES`):** `"always-ask"`, `"always-ask-cached"`, `"write"`, `"yolo"` (default when unset is `"yolo"`).
- **Event:** `pi.on("tool_approval_requested", async (event, ctx) => ...)`
  - Fields on `ToolApprovalRequestedEvent`:
    - `sessionId: string`
    - `approvalId: string` (unique per pending approval across concurrent agent loops; pass to `ctx.resolveToolApproval`)
    - `toolCallId: string`
    - `toolName: string`
    - `reason?: string`
    - `approvalMode: ApprovalMode`
    - `prompt: ExtensionApprovalPrompt` (`summary`, `full`, `session`, `grants`)
    - `safetyChecks: boolean` (true when provider safety checks are attached)
    - `signal?: AbortSignal` (aborts on `Esc` or session switch)
    - `answerable: boolean` (`false` when headless/no-UI, provider safety checks, or `tools.restrictedFolders`)
- **Lifecycle semantics (`ApprovalBroker.#settle`):**
  1. OMP emits `tool_approval_requested` and awaits all handlers **before** opening `presentApproval()` (the interactive host dialog).
  2. Calling `ctx.resolveToolApproval(event.approvalId, "once")` (or `"deny"`) inside the handler marks the approval settled (`by: "extension"`) so the host dialog never opens.
  3. Returning without calling `ctx.resolveToolApproval` lets OMP immediately open the host approval dialog (which also broadcasts to Collab guests and sets `inputRequired: true, inputKind: "approval"` in `omp collab list --json`).
  4. `event.signal` cancels the wait immediately if the user presses `Esc` or switches sessions while a handler is running.
- **Resolution event:** `pi.on("tool_approval_resolved", (event, ctx) => ...)` reports `{ approvalId, toolName, approved, reason, by: "local" | "extension" }`.
- **Model role registration:** `pi.registerModelRole("approval", ...)` integrates with `/model`. Note: `omp-antigravity` may also register `"approval"`, so registration must be guarded/idempotent.

## 3. Implemented File Layout

```text
omp-auto-approve/
├── index.ts                   # Thin OMP entry wiring @oh-my-pi/pi-ai + config/registry
├── src/
│   ├── extension.ts           # Extension factory: role tag, tool_approval_requested hook, /approve
│   ├── config.ts              # Non-secret config loader (~/.omp/agent/auto-approve.json)
│   ├── reviewer.ts            # Model resolution, prompt builder, strict JSON parser, completeSimple call
│   ├── sanitize.ts            # Token/secret redaction for prompts, logs, and notices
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

## 4. Target Model Resolution

Resolution order for each review:
1. Per-session override set via `/approve model <provider/id[:effort]>`
2. Explicit `model` in `~/.omp/agent/auto-approve.json`
3. OMP `modelRoles.approval` (configured via `/model` → `@approval`)
4. Fallback role `modelRoles.default` (configurable via `fallbackRole`, can be disabled with `""`)

Guardrails:
- Reject any reviewer model whose provider is `agy` (or any configured `blockedProviders`), because `agy/*` runs a full external ACP agent loop rather than a single-shot review completion.
- Use OMP's `completeSimple` API (with `maxTokens` bounded, e.g. `256`, and `signal` wired to `AbortSignal.any([event.signal, timeoutController.signal])`).

## 5. Safety Invariants (Fail-Closed)

The handler returns immediately (escalating to the human dialog) without invoking the reviewer when any of the following hold:
- Auto-approval is disabled globally or for the current session (`/approve off`)
- `!event.answerable`
- `event.safetyChecks === true`
- `event.toolName` matches `alwaysEscalateTools`
- `event.signal?.aborted`
- No eligible non-blocked reviewer model + API key/auth can be resolved

When the reviewer runs:
- Prompt includes: workspace `cwd`, `toolName`, `approvalMode`, `reason`, `prompt.compact`, `prompt.shellCommand` (when present), `prompt.full`, and a bounded, secret-sanitized tail of recent user/assistant messages from `ctx.sessionManager.getBranch()`.
- Reviewer must return strict JSON:
  ```json
  {"decision":"approve"|"deny"|"escalate","reason":"one concise sentence"}
  ```
  (`"reject"` is also normalized to `"deny"`.)
- Handling verdicts:
  - `"approve"` → `ctx.resolveToolApproval(event.approvalId, "once")`. **Never** passes `"session"` or `{ grant, always: true }`. Emits a concise info notification (`[auto-approve] ALLOW_ONCE <tool> — <reason>`).
  - `"deny"` → when `autoDeny` is `true` (default), calls `ctx.resolveToolApproval(event.approvalId, "deny")`, notifies the user with the denial reason, and delivers the reason to the agent via `pi.sendMessage(..., { deliverAs: "aside", triggerTurn: false })` so the model knows *why* the call was denied. When `autoDeny` is `false` (`/approve autodeny off`), escalates to the human dialog with the reviewer's warning.
  - `"escalate"`, timeout, network/provider error, empty reply, or malformed JSON → escalates to the human dialog cleanly.

## 6. Configuration (`~/.omp/agent/auto-approve.json`)

Override path with `OMP_AUTO_APPROVE_CONFIG`. Non-secret settings only:

```json
{
  "enabled": true,
  "role": "approval",
  "fallbackRole": "default",
  "model": "",
  "timeoutMs": 25000,
  "autoDeny": true,
  "blockedProviders": ["agy"],
  "alwaysEscalateTools": [],
  "maxContextMessages": 8,
  "maxContextChars": 6000,
  "maxPromptChars": 4000,
  "notifyOnApprove": true
}
```

## 7. Slash Command UX (`/approve`)

Per-session state is keyed by `ctx.sessionManager.getSessionId()` (so subagents and sibling sessions do not clobber each other; cleaned up on `session_shutdown`):

- `/approve` or `/approve status` — Show enabled state, current OMP `approvalMode`, resolved target model + source (`session override` / `config` / `@approval` / `@default`), `autoDeny` mode, and session counters (`approved`, `escalated`, `denied`, `errors`).
- `/approve on` / `/approve off` — Enable or pause auto-approval for this session.
- `/approve model <provider/id[:effort]>` — Override the reviewer model for this session.
- `/approve model reset` — Clear the per-session model override and return to config/`@approval`.
- `/approve autodeny on|off` — Toggle `autoDeny` for this session.

## 8. Validation & Rollout Plan

1. **Deterministic unit & mock-OMP tests (`npm test`):**
   - Config loading, clamping, invalid JSON fallback.
   - Model spec splitting (`provider/id:effort`), role fallback, `agy/*` blocking.
   - Strict JSON decision parsing (valid JSON, fenced JSON, malformed, unknown verdict, empty → fail-closed `"escalate"`).
   - Secret redaction in prompts and notices.
   - Mock OMP harness covering `tool_approval_requested`:
     - Safe tool → calls `resolveToolApproval(id, "once")` and never grants `"session"`/`"always"`.
     - `!answerable` and `safetyChecks: true` → bypasses reviewer and escalates.
     - `alwaysEscalateTools` → bypasses reviewer and escalates.
     - `"reject"` with `autoDeny: false` vs `autoDeny: true`.
     - Reviewer timeout and `event.signal` abort → cancels reviewer cleanly and escalates.
     - Per-session `/approve off` and `/approve model <spec>` isolation.
2. **Live installation (only after tests pass & owner approves):**
   - Symlink `~/.omp/agent/extensions/auto-approve.js -> ~/src/arboreal/omp-auto-approve/index.mjs`.
   - Verify OMP startup cleanly alongside `air.js` and `antigravity.js` (no duplicate role registration conflicts).
   - Smoke-test in a disposable directory with `omp --approval-mode always-ask` on one harmless read/command and one intentionally escalated command.

## 9. Resolved Decisions

1. **Language:** Implemented in strict erasable TypeScript (`index.ts`, `src/*.ts`, `test/*.test.ts`), runnable directly in OMP's Bun runtime and Node `>=22.18` (`node --test`) with zero build step and zero runtime dependencies.
2. **Full denial with reason vs. escalation:** Enabled by default (`autoDeny: true`). The reviewer explicitly chooses `"approve"`, `"deny"` (denies immediately via `resolveToolApproval(id, "deny")` and sends the reason to both the user and the agent via an `aside` message), or `"escalate"` (falls through to the human approval dialog). Override per session via `/approve autodeny off`.
3. **OMP `tools.approvalMode`:** Left untouched in `~/.omp/agent/config.yml` so the operator opts in per-session/per-project (`--approval-mode always-ask` or `write`) or configures a global default when ready.
