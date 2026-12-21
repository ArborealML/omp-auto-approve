# omp-auto-approve

Local **Oh My Pi (OMP)** extension written in TypeScript that runs a lightweight, persistent per-parent-session LLM reviewer (no repo read tools) to conservatively evaluate OMP tool approval prompts across all providers and tools:

- **`approve`** → grants the single pending tool call (`"once"`, never `"session"` or persistent `"always"`) before the dialog opens.
- **`deny`** → denies the tool call immediately and delivers the reviewer's exact reason to both the operator and the agent (via a non-interrupting `aside` message). Configurable via `autoDeny` / `/approve autodeny off` if you prefer `"deny"` verdicts to escalate instead.
- **`escalate`** → leaves OMP's normal interactive approval dialog open for human judgment (which also surfaces to Collab / mobile companions).

Zero runtime npm dependencies — pure erasable TypeScript loaded natively by OMP's embedded Bun runtime and tested natively with Node `>=22.18` (`node --test`).

## Key Features

- **Persistent per-parent-session reviewer:** Maintains a multi-turn conversation per top-level OMP session serialized through a FIFO queue so concurrent approvals never race and the reviewer retains session memory and prompt-cache prefix reuse across approvals.
- **Subagent routing:** Approvals from spawned subagents (`ctx.agent?.kind === "sub"`) automatically route to their parent session's persistent reviewer (resolved via `sessionManager.getHeader().parentSession`, tracked main session for cwd/process, or `ctx.agent.parentId`). Subagent shutdowns never destroy the parent reviewer's state; only the owning parent session's `session_shutdown` cleans up its state.
- **Auto-compacting history:** When the in-memory reviewer conversation exceeds `maxHistoryTurns` or `maxHistoryChars`, older turns are distilled into a bounded summary while keeping the most recent turns.
- **Shared persistent Owner Rules (`owner-rules.md`):** Loads bounded, secret-sanitized rules from both `<workspace>/.omp/owner-rules.md` (shared with `omp-ask-proxy`) and optional `~/.omp/agent/owner-rules.md` into the reviewer's system prompt.
- **Continuous learning from operator resolutions:** Hooks `tool_approval_resolved`; when a previously escalated approval is resolved locally by the human (`by: "local"`), the outcome (`APPROVED` or `DENIED`) is recorded back into the parent session's persistent reviewer conversation, and the reviewer may distill a concise, reusable workspace rule into `<workspace>/.omp/owner-rules.md`.

## Usage

OMP only raises tool approval prompts when `tools.approvalMode` is non-`yolo` (`write`, `always-ask-cached`, or `always-ask`) or when specific tools have `tools.approval.<tool>: prompt`.

For example, run OMP with approval prompts enabled:

```bash
omp --approval-mode always-ask
# or
omp --approval-mode write
```

### Slash commands (`/approve`)

All overrides and in-memory history are scoped per parent OMP session and cleaned up on parent shutdown:

| Command | Effect |
| --- | --- |
| `/approve` or `/approve status` | Show enabled state, active OMP `tools.approvalMode`, resolved reviewer model, `autoDeny` setting, reviewer memory turns, loaded owner rules counts, and session counts |
| `/approve on` / `/approve off` | Enable or pause auto-approval for this session |
| `/approve model <provider/id[:effort]>` | Override the reviewer model for this session |
| `/approve model reset` | Clear session override and return to config / `@approval` |
| `/approve autodeny on \| off` | Toggle whether reviewer `"deny"` verdicts deny immediately (`on`, default) or escalate (`off`) |
| `/approve rules` | Inspect loaded global (`~/.omp/agent/owner-rules.md`) and workspace (`<workspace>/.omp/owner-rules.md`) rules |
| `/approve rules add <rule>` | Manually append a sanitized, deduplicated rule to `<workspace>/.omp/owner-rules.md` |
| `/approve reset` | Clear the current parent session's in-memory reviewer conversation without touching `owner-rules.md` |
| `/approve help` | Show command reference |

### Target model resolution

1. Session override (`/approve model <provider/id[:effort]>`)
2. `model` in `~/.omp/agent/auto-approve.json`
3. OMP `modelRoles.approval` (assignable directly in `/model` under the `Approval` tag, shared with `omp-antigravity`)
4. Fallback `modelRoles.default`

Providers listed in `blockedProviders` (default `["agy"]`) are never used as the reviewer model.

## Configuration

Optional non-secret config at `~/.omp/agent/auto-approve.json` (override path with `OMP_AUTO_APPROVE_CONFIG`):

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
  "maxHistoryTurns": 24,
  "maxHistoryChars": 32000,
  "maxRulesChars": 8000,
  "learnRules": true,
  "notifyOnApprove": true
}
```

## Safety invariants (fail-closed)

The extension always escalates to the human dialog without resolving when:
- `!event.answerable` (headless/no-UI, `tools.restrictedFolders`)
- `event.safetyChecks === true`
- Tool name is in `alwaysEscalateTools`
- Session has `/approve off`
- No eligible reviewer model resolves
- Reviewer times out, errors, returns empty/malformed JSON, or is aborted (`event.signal` / `Esc`)

All prompts, notices, and rules written to or read from `owner-rules.md` are secret-sanitized. Learning failures in `tool_approval_resolved` fail silently and never disrupt OMP.

## Installation & rollback

Symlink `index.ts` into your OMP extensions directory:

```bash
ln -s /path/to/omp-auto-approve/index.ts ~/.omp/agent/extensions/auto-approve.ts
```

To uninstall:

```bash
rm -f ~/.omp/agent/extensions/auto-approve.ts
# Optional, if you created custom config:
rm -f ~/.omp/agent/auto-approve.json
```

Restart OMP (or run `/restart`).

## Tests

```bash
npm test
```

See [DESIGN.md](./DESIGN.md) for the verified OMP 19.8.2 extension contract and architecture notes.
