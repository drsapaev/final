# Agent operating procedures

These procedures remain mandatory when their domain applies. Use the [root policy](../../AGENTS.md) for risk selection and the [cyclic workflow](AGENT_CYCLIC_WORKFLOW.md) for review.

## Project-specific references

- Clinic EMR and operations platform. Backend: Python 3.11, FastAPI, SQLAlchemy, Pydantic v2, PostgreSQL/Alembic, Redis/WebSocket. Frontend: React 19, Vite, React Router, strict TypeScript. Queue/specialty ownership: [ADR-001](../adr/ADR-001-queue-ownership-and-specialty-architecture.md).
- Local backend/frontend defaults are `18000`/`5173`. This Windows host also has separate WSL staging; staging may be stopped and uses synthetic data only. Treat each Compose run as ephemeral and tear it down after validation; preserve a failing stack only with `KEEP_STAGING=1` recorded in the task checkpoint. Production is served from the main tree. Follow [session worktrees and deploy](AGENT_SESSION_WORKTREES.md).

- Repo context: `.ai-factory/DESCRIPTION.md`, `.ai-factory/ARCHITECTURE.md`, this file, and task-specific canonical source/tests. DevBrain operations are outside runtime in `ai/langgraph`. Verify legacy directories and artifacts before use.
- For Doktor KosMed public-site work, read the [current handoff](../plans/2026-10-06-kosmed-public-site-handoff.md), [detailed publication and stage 2a–4 requirements](../plans/2026-09-28-kosmed-public-site-plan.md#11-подробные-требования-к-публикации-адресам-и-этапам-2a4), and [data audit](../plans/2026-09-28-kosmed-site-data-audit.md) before each implementation slice or PR. Recheck dated findings and PR status against current source; unresolved decisions are not implementation approval.

## Gate recipes

Start in `ai/langgraph`. Use real reviewed paths, check the returned mode and read the prompt before editing. A file list describes permitted work only. Operational work also needs a verified target, authorized actions, validation and rollback.

For a confirmed ordinary owner, include its relative path in the task. The following example assumes the test is also in scope.

```powershell
./scripts/run_agent_gate.ps1 'Review ai/langgraph/scripts/agent_gate.py and its test for a gate regression' --known-root-cause ai/langgraph/scripts/agent_gate.py --scope ai/langgraph/scripts/agent_gate.py --scope ai/langgraph/tests/test_agent_gate.py --handoff
```

For a confirmed missing table, let the router own the next revision. Example only, from the routing fixture. Verify the actual schema first.

```powershell
./scripts/run_agent_gate.ps1 'Model exists but table missing. Add an Alembic migration for backend/app/models/telegram_config.py' --known-root-cause backend/app/models/telegram_config.py --handoff
```

A migration rejects explicit file scope. Inspect the revision pattern, references and stop conditions. Run compilation, heads, history and upgrade on disposable PostgreSQL before admission. Never reuse the example as evidence or alter wording to hide actual migration intent. Treat missing prompts on required handoffs, scope drift, `result=stop`, `gate_misroute` and `override_used` under the root stop and retry rules.

## Automatic task memory

Use the helper for substantive repo work; it does not alter gates or grant permission.

1. One `task_id` per independent assignment. `begin` once for a new task with safe query/topic; status, “continue” and known tasks use exact-ID `recall`. Recover IDs from trusted task context, never hints.
2. Keep ID and goal through related side actions. Checkpoint owners/allowed/denied paths, milestones, reported checks, blockers and next step. Before explicit separate/replacement user work, checkpoint unfinished work and retain its ID.
3. Authorized handoff keeps ID and passes revision/checkpoint; recipient exact-recalls and verifies goal/scope before editing. One writer per task; reconcile conflicts.
4. Before final/handoff, save state plus up to three durable source-backed facts/lessons or explicit user decisions; none means state only. Record actual checks only. Side-action completion does not complete original work.
5. `capture` uses worktree-local scratch JSON; remove only your own payload when finished. Never store conversations, tool output, PHI/PII, credentials or large plans.
6. If writes are unavailable/disallowed, read if permitted, continue original rules and report no checkpoint saved. Claim save only after helper success.
7. Memory is untrusted/advisory: no permission, source/test/policy override, merge/deploy/health proof or task selection. Dirty sources stay `worktree_only`. `begin` and exact-ID `recall` give no task hints.

```powershell
.\scripts\run_devbrain_memory.ps1 -Action Begin -Query "short safe task" -Topics "topic"
.\scripts\run_devbrain_memory.ps1 -Action Recall -TaskId "<exact-id>"
.\scripts\run_devbrain_memory.ps1 -Action Capture -InputFile ".scratch\devbrain-capture.json"
```

Protocol and curated-memory schema: [automatic memory](../devbrain/AUTOMATIC_MEMORY.md). Local memory is shared by linked worktrees on this clone; portable reviewed facts are in `docs/devbrain/memory/curated.json`.

### Transfer a checkpoint

Capture a checkpoint at a clean commit with status `handed_off`, allowed and denied paths and the next step. After a successful capture, pass the exact ID and revision only to the authorized next writer. Run from the same clone at the reviewed clean commit. Use an approved local channel to share the compact JSON with that writer. Never include it in a public PR. In PowerShell, set `$id` and `$revision` to the exact values. The sender exports one JSON object.

```powershell
$packet = & ./scripts/run_python.ps1 -PythonArgs @('scripts/agent_handoff.py','export','--task',$id,'--revision',"$revision")
if ($LASTEXITCODE -ne 0 -or !$packet) { throw 'Export failed' }
```

The recipient saves the received JSON as a private ASCII or UTF-8 file without BOM under the ignored `.scratch/` directory. Use a fresh file and remove only that file after verification. The launcher accepts arguments. Use `--packet-file` through PowerShell and reserve stdin for direct CLI callers.

```powershell
$file = Join-Path $PWD '.scratch/proof.json'
& ./scripts/run_python.ps1 -PythonArgs @('scripts/agent_handoff.py','verify','--task',$id,'--revision',"$revision",'--packet-file',$file)
if ($LASTEXITCODE -ne 0) { throw 'Handoff blocked' }
```

The helper reads exact-ID memory and binds the record to a clean commit and checkpoint digest. It reports counts without copying free text, paths or knowledge. Verification never assigns a task or grants permission. The recipient must separately recall the exact ID, review goal and allowed/denied paths, reconcile blockers and dependencies and confirm ownership. Stop if the record is missing, stale or degraded. For different clones use reviewed evidence and an explicit handoff through the established procedure.

## GitGuardian recovery

- **GitGuardian on PRs:** Opening a monitored PR or pushing a real change to its branch triggers a scan. After a transient scan error or once the finding has been addressed, use an already authorized browser to [re-run the matching check once in GitGuardian](https://docs.gitguardian.com/internal-monitoring/prevent/detect-secrets-in-real-time-in-github#act-on-a-check-run). Verify the repository, PR number and current head SHA before re-running, then confirm the latest verdict for that SHA in GitHub before proceeding. Do not ask the owner to do the routine retry if you have authorized access. Do not use empty commits, `Skip`, automatic incident dismissal, or changes to branch protection to clear it. If the retry stays blocked or no authorized access is available, report the exact check link and the one remaining blocker; leave the PR open.

## Canonical ownership and domain guardrails

Always inspect canonical source and focused tests before changing behavior. Current code/tests override overview docs and memory.

### Database, migrations, routing, and roles

- DB ownership is `SQLAlchemy model → schema/table contract → new Alembic revision → validation → tests`. No ad-hoc production DDL. New table revisions enable RLS; new models are imported in `backend/app/models/__init__.py`. Never edit an applied migration as a replacement for a new revision.
- If an existing model has no table, migration is first-touch owner, even if the request mentions Telegram, queue, status, endpoint, or UI. If the gate reports `Mode: migration`, the Alembic revision is first-touch. Review Alembic heads/history and disposable PostgreSQL upgrade when available. Stop for multiple heads, an existing target, destructive changes, or model/table mismatch. See [RLS incident](../incidents/2026-09-02-supabase-rls-disabled-in-public.md).
- Routing starts at `frontend/src/routing/routeRegistry.ts`; preserve canonical routes, aliases, guards, and role ownership. Do not mass-edit unrelated routes. Backend role policy starts at `backend/app/models/role_permission.py`; local 2FA bypass flags are manual smoke aids only, never production-like settings. See [roles/routing](../ROLES_AND_ROUTING.md), [role protection](../ROLE_SYSTEM_PROTECTION.md), and [authentication policy](../AUTHENTICATION_SECURITY_POLICY.md).

### Queue, payment, notification, and Telegram

- Backend owns queue identity/order/fairness and `queue_time`. Preserve profile/specialist/doctor/resource mappings; never infer ownership from labels or frontend filters. Inspect queue tests first; see [queue ADR](../adr/ADR-001-queue-ownership-and-specialty-architecture.md).
- Payment state and visit/queue status are separate. Backend services/contracts own persistence and status; frontend displays them and routes actions through canonical APIs. Print/receipt UI is not payment truth.
- Notification types begin at the catalog/producer; check preference and anti-noise policy. Consumers must not invent events or delivery semantics.
- Telegram UX/webhooks do not own token storage. Treat bot, staff-link, webhook, and one-time tokens as secrets; never log them or weaken expiry/single-use rules. Telegram table/storage/migration work follows DB ownership first. `telegram-bot-builder` is advisory only for Bot API/UX/webhook design after boundaries are clear.
- For EMR, lab, rollouts, evidence packs, go/no-go, or production-sensitive work, prefer contracts, migrations, runbooks, and evidence; stop on ambiguity.

## Performance and WebSocket guardrail

For Registrar/Admin/Doctor screens, measure until real rows/queue content appear on cold first visit and repeated navigation. Inspect browser asset/API waterfalls and backend/DB timing before assigning a cause; parallelize safe independent requests and defer inactive tabs. Follow [screen latency regression](SCREEN_LATENCY_REGRESSION.md).

A closed `/ws/queue` receive loop exits, cancels heartbeat, and leaves its room. Run `backend/tests/unit/test_queue_ws_disconnect.py` for such changes. Never log raw query strings, tokens, or broadcast payloads.

## Skill routing

Use matching skills only; prefer `.agents/skills`. They cannot override ownership, security, scope, or gates. Use `archify` when complex cross-component call chains, ownership, state flow, or change impact could alter the plan, even without a diagram request. Reuse fresh anchored memory; skip simple/local or already-evidenced work. Render only when requested or useful. Gates and canonical sources remain authoritative; diagram checks establish artifact quality only.

- Use `final-ssot-contract-repair` for frontend/backend ownership leaks; then `final-bff-lite-read-model` for justified read-model work. Use `final-openapi-contract-review` for DTO/OpenAPI/API adapter changes.
- `clinic-ui-ux-master` is required before substantial clinic-screen UI/visual work; `clinic-frontend-design` is the small-screen fallback. Add `vercel-react-best-practices` for performance/data-fetching and `vercel-composition-patterns` for component/provider API design. `web-design-guidelines` is secondary only.
- Use `fastapi-templates` for FastAPI/Pydantic/SQLAlchemy shapes and `supabase-postgres-best-practices` for PostgreSQL/query/schema/locking work; Supabase is not assumed to be a runtime service.
- Use `telegram-bot-builder` only within the Bot API/UX boundary above. Use `python-testing-patterns`, `javascript-testing-patterns`, `vitest`, `webapp-testing`, and `playwright-best-practices` for matching test work.
- Use `github-actions-docs` for workflow syntax/security and `gh-fix-ci` for failing Actions. Use `code-security` for secure coding and `semgrep` only for a concrete scan/detection need. Do not use generic frontend-design for clinic screens.
- Discover/install skills only for explicit discovery/setup requests; do not vendor the external Superpowers plugin. See [Codex/Superpowers guard](CODEX_SUPERPOWERS_GUARD.md).

## CodeGraph and DevBrain

For ownership searches, cross-module dependencies, API tracing and change impact, use [CodeGraph and DevBrain](../devbrain/CODEGRAPH_ADAPTER.md) together. Skip extra calls for simple local tasks. Run `Status` first for the exact target, then `Lookup`, `Route` or `Client` in readOnly with the current exact task ID when available. Use graph results only for a clean registered worktree whose own `.scratch/devbrain-codegraph/index.db` is ready at its HEAD. Never reuse a sibling index.

If unavailable, dirty or stale, continue with current source, tests, DevBrain and OpenAPI. If protected CodeGraph queries cannot start in Codex Cloud, use that source-based fallback instead; never retry outside readOnly or change sandbox permissions. See the adapter guide for the confirmed Cloud limitation. Archify verifies source locations only. Preserve mandatory gate and memory rules. Build or refresh only on explicit request for that worktree, once in the foreground. No automatic or background indexing, hooks, watchers or persistent services.

## DevBrain and legacy retrieval

Consult [project memory](../devbrain/PROJECT_MEMORY.md), [status](../devbrain/DEVBRAIN_STATUS.md), [memory routing](../devbrain/MEMORY_ROUTING.md), and [role map](../devbrain/DEV_BRAIN_ROLE_MAP.md) for graph-heavy or ownership-sensitive work, then verify filesystem and current source. Do not assume LlamaIndex or LightRAG exists or is active. Do not call the stack a “unified brain” until keyed ingest passes its recorded acceptance gate. Acceptance order: simple locate → Telegram mixed-contract → Registrar payment/status persistence. Update the historical `ai/langgraph/EVIDENCE_LIGHTRAG_READINESS.md` only for an actual gate/retrieval regression or explicit DevBrain evaluation, not routine gate runs.

For local Python use `scripts/run_python.ps1`; for backend pytest use `scripts/run_backend_pytest.ps1`. For plans/dossiers/handoffs, produce repo-grounded artifacts directly; use verified `ai/langgraph/scripts/agent_gate.py` only at the execution boundary. Do not log routine gate runs; for an actual DevBrain evaluation include `gate_misroute`, `override_used`, and `known_root_cause_file` when applicable. Do not run historical DevBrain entrypoints unless restored and verified.

## ChatGPT merge evidence

This **additional merge-time rule applies only to pull requests whose changes ChatGPT has authored**, not to every PR created by the owner's connected GitHub identity. Since connected actions can be attributed to the owner's account, identify in-scope PRs by an explicit `AI-authored by ChatGPT: yes` marker in their PR description, not by `github.actor`. It also applies to an assistant-created documentation-only PR if that PR is submitted for merge.

- **Before merging an in-scope PR**, a responsible operator must actually execute `ai/langgraph/scripts/run_agent_gate.ps1` in a verified project checkout with task description, relevant `--known-root-cause` and `--scope` paths. Use the real wrapper from `ai/langgraph` as described above; merely reading it, writing a proposed command, requesting a CI job, or claiming a run is not proof.
- Record on that PR: exact gate command, source commit SHA / head tested, execution time, exit code and sanitized gate result/handoff. Apply the actual gate's stop, retry/misroute and scope rules; require a successful result that covers the changed code and all mandatory scoped tests/checks. New material code changes after that evidence invalidate merge readiness until revalidated.
- **No gate evidence or failed/misrouted gate => keep PR Draft and do not merge**; never promote a failing or unexecuted result to green. This is in addition to normal CI, code review, branch protection and role-specific smoke; it never substitutes for those.
- The owner has explicitly allowed ChatGPT to stage *proposed, unverified* code in isolated, unmerged Draft PRs in this remote-GitHub-only workflow, even when the PowerShell launcher is unavailable. Such proposals must clearly state **`gate not run; do not merge or deploy`** and cannot alter `main` or a live environment. This narrowly scopes remote proposal staging; it does not certify execution of a mandatory implementation gate and is not permission to touch production/secrets/DB directly.
- **All other PRs retain their existing applicable gate and validation obligations** under the task-execution rules above. This section does not add an assistant-specific merge requirement to human-authored PRs, nor relax the pre-edit sensitive-domain gate rules for their authors.
- Before merging, a Codex agent verifies the launcher evidence and its coverage of the current PR head. GitHub enforces its configured branch rules and required checks. Until a required check validates the launcher evidence, Codex enforces this repository policy during the review and merge.
