# omp-auto-approve

Local **Oh My Pi (OMP)** extension that uses a configurable target LLM reviewer to conservatively auto-approve safe, in-scope tool calls across all OMP providers and tools, escalating risky or ambiguous actions to the human operator.

> **Status:** Repository initialized with verified architecture and implementation plan ([DESIGN.md](./DESIGN.md)). Implementation is held pending owner approval of the plan and open options.

## What it will do

- Hooks OMP's native `tool_approval_requested` event and answers safe, `answerable` calls via `ctx.resolveToolApproval(event.approvalId, "once")` **before** the interactive approval dialog opens.
- Covers all native OMP tools (`bash`, `edit`, `write`, `ssh`, MCP, custom tools) across all OMP providers, complementing `omp-antigravity`'s ACP permission reviewer while sharing the same `@approval` model role in `/model`.
- Strictly fail-closed:
  - Never grants `"session"` or `"always"` (`approval-cache.db`) permissions automatically — single-action `"once"` only.
  - Always escalates to the normal OMP approval dialog (and Collab / mobile notifications) when `!event.answerable`, `event.safetyChecks === true`, `tools.restrictedFolders` is triggered, the reviewer model is unavailable, the verdict is `"escalate"`, or the review times out / returns malformed output.
- Per-session control via `/approve status | on | off | model <provider/id[:effort]> | model reset`.
- Zero runtime npm dependencies (pure ESM `.mjs`, Node `>=22`).

## Planned installation (after implementation & validation)

```bash
ln -s /path/to/omp-auto-approve/index.mjs ~/.omp/agent/extensions/auto-approve.js
```

OMP's tool approval only triggers when `tools.approvalMode` is set to a non-`yolo` mode (`write`, `always-ask-cached`, or `always-ask`) or when specific tools have `tools.approval.<tool>: prompt`.

See [DESIGN.md](./DESIGN.md) for the full technical design, OMP 19.8.2 contract details, configuration schema, and verification plan.
