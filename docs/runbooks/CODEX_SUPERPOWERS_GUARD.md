# Codex Superpowers Guard

This runbook is the repository-owned source of truth for using a Superpowers-style workflow guard in this project.

It does not vendor, install, or configure the external Superpowers plugin. If the plugin is available in Codex, use it as an optional manual guard. If it is not available, follow this runbook and `AGENTS.md`.

## Local SSOT

Use these sources in order:

1. `AGENTS.md`
2. This runbook
3. `.agents/skills/*/SKILL.md` for task-specific skills
4. `ai/langgraph/scripts/agent_gate.py` when `AGENTS.md` says a gate is required
5. The canonical source, tests, routes, migrations, contracts, or runbooks found for the task

Do not treat chat history, plugin marketing pages, broad overview docs, or generated reports as stronger authority than the files above.

## What Superpowers Means Here

In this repository, "Superpowers" means a disciplined execution loop:

1. Clarify the task mode and risk.
2. Locate canonical anchors before editing.
3. Define the first safe patch slice.
4. Use the relevant skill or local gate when needed.
5. Make a small patch.
6. Run the narrowest useful validation.
7. Report evidence, remaining risk, and follow-ups.

This is a workflow policy, not application code.

## What Is Not Repo-Owned

The following are intentionally not part of this repository:

- External Superpowers plugin source code
- User-level Codex plugin installation state
- Global files under `$HOME/.codex`
- Global files under `$HOME/.agents`
- Marketplace metadata or plugin cache directories

Do not add those files to this repository. Do not modify shared user-level Codex settings unless the user explicitly asks for local machine setup.

## Required Agent Behavior

When a prompt says `Use Superpowers workflow guard`, do this before editing:

```text
Execution mode
selected mode:
reason:
risky domain: yes/no
root cause known: yes/no
scope expectation: single-file / narrow / multi-file
command:
actual command to run
or not needed for direct execute

Initial boundaries
canonical anchor:
first-touch files:
validation target:
stop condition to watch first:
```

Apply the [risk table](../../AGENTS.md#task-execution) to every model. Strict triggers take priority. Use `direct_execute` only for routine changes with established boundaries. Keep `advisory_gate` within the low-risk UI or API conditions in that table.

Use the [canonical launcher recipes](AGENT_POLICIES.md#gate-recipes) from `ai/langgraph`. Include every reviewed path for ordinary ownership. Omit file scope in migration mode. Inspect the actual mode, first-touch paths, required handoff and stop conditions before editing. Stop the affected action on a failed mandatory gate. The remote-only Draft exception and merge evidence rules in [AGENTS.md](../../AGENTS.md) still apply.

## Skill Routing

Use the [shared skill routing rules](AGENT_POLICIES.md#skill-routing). Follow the clinic design system and accessibility requirements. A skill cannot change the approved scope, owner, execution mode or safety rules.

## Safe Patch Contract

Before the first edit, name:

- Canonical anchors
- Reference-only files
- First-touch files
- Narrow validation target
- Stop condition

During implementation:

- Keep the first patch small.
- Touch only the allowed first-touch files.
- Avoid opportunistic cleanup.
- Do not expand scope silently.
- Preserve dirty worktree changes you did not create.
- Do not weaken CI, permissions, RBAC, contracts, or production safety gates.

## Validation Contract

Prefer the narrowest validation that can prove the patch:

- Docs-only: markdown/static link checks when available, `git diff --check`, and PR quality gates.
- GitHub Actions: YAML parse, stale-reference search, `actionlint` if available, and PR checks.
- Frontend: lint/unit/build/browser checks scoped to touched files or affected flows.
- Backend: targeted unit/integration tests, migration checks, and contract/parity checks when relevant.
- Security: static checks and focused exploit/regression proof when changing sensitive code.

If a requested validation tool is not installed locally, say that explicitly and use the best available local substitute.

## PR Evidence

Every non-trivial PR should include:

- Summary
- Files changed
- Why the scope is safe
- Validation commands and results
- What was intentionally not changed
- Remaining risks
- Follow-ups

For runtime-risk PRs, also fill the required project PR review fields for contract impact, RBAC, notification/realtime, frontend resilience, and scope gate.

## Acceptance Check

This local SSOT is active when:

- `AGENTS.md` points to this runbook.
- Agents can follow the guard even if the external Superpowers plugin is unavailable.
- Runtime code is not changed by the guard itself.
- PRs using the guard show a small patch, explicit validation, and clear residual risk.
