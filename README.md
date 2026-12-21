# omp-auto-approve

Local **Oh My Pi (OMP)** extension written in TypeScript that uses a configurable target LLM reviewer to conservatively evaluate OMP tool approval prompts across all providers and tools:

- **`approve`** → grants the single pending tool call (`"once"`, never `"session"` or persistent `"always"`) before the dialog opens.
- **`deny`** → denies the tool call immediately and delivers the reviewer's exact reason to both the operator and the agent (via a non-interrupting `aside` message). Configurable via `autoDeny` / `/approve autodeny off` if you prefer `"deny"` verdicts to escalate instead.
- **`escalate`** → leaves OMP's normal interactive approval dialog open for human judgment (which also surfaces to Collab / mobile companions).

Zero runtime npm dependencies — pure erasable TypeScript loaded natively by OMP's embedded Bun runtime and tested natively with Node `>=22.18` (`node --test`).

## Usage

OMP only raises tool approval prompts when `tools.approvalMode` is non-`yolo` (`write`, `always-ask-cached`, or `always-ask`) or when specific tools have `tools.approval.<tool>: prompt`.

For example, run OMP with approval prompts enabled:

```bash
omp --approval-mode always-ask
# or
omp --approval-mode write
```

### Slash commands (`/approve`)

All overrides are scoped per OMP session and cleaned up on shutdown:

| Command | Effect |
| --- | --- |
| `/approve` or `/approve status` | Show enabled state, active OMP `tools.approvalMode`, resolved reviewer model, `autoDeny` setting, and session counts |
| `/approve on` / `/approve off` | Enable or pause auto-approval for this session |
| `/approve model <provider/id[:effort]>` | Override the reviewer model for this session |
| `/approve model reset` | Clear session override and return to config / `@approval` |
| `/approve autodeny on \| off` | Toggle whether reviewer `"deny"` verdicts deny immediately (`on`, default) or escalate (`off`) |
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
