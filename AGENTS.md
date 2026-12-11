# AGENTS.md

Primary operational rules for repo-aware agents. ZCode reads this root file directly; Claude and Cursor adapters point to it. Narrower canonical source, tests, migrations, and runbooks resolve ambiguity.

## Project anchors

- Clinic EMR and operations platform. Backend: Python 3.11, FastAPI, SQLAlchemy, Pydantic v2, PostgreSQL/Alembic, Redis/WebSocket. Frontend: React 19, Vite, React Router, strict TypeScript. Queue/specialty ownership: [ADR-001](docs/adr/ADR-001-queue-ownership-and-specialty-architecture.md).
- Local backend/frontend defaults are `18000`/`5173`. This Windows host also has separate WSL staging; staging may be stopped and uses synthetic data only. Treat each Compose run as ephemeral and tear it down after validation; preserve a failing stack only with `KEEP_STAGING=1` recorded in the task checkpoint. Production is served from the main tree. Follow [session worktrees and deploy](docs/runbooks/AGENT_SESSION_WORKTREES.md).
- Select verification by [change impact](docs/runbooks/STAGING_VALIDATION.md#choose-verification-by-change-impact). For routine PRs and updates to `main`, run mandatory CI and focused affected tests; carry forward passed results only after verifying that their inputs are unchanged. Repeat affected checks and keep required CI, gates and exact-candidate acceptance in force. Run full isolated pre-release staging on the selected release candidate in a fresh task in the published Codex Cloud `final` environment. Use WSL on the clinic computer for a full run only with explicit operator approval.
- Before asking for the staging bot, token, Sentry DSNs or chat, check [Cloud staging integrations](docs/runbooks/STAGING_VALIDATION.md#cloud-staging-integrations). Reuse the published Codex Cloud `final` settings; do not request raw credentials, infer recipient authorization, or repeat a live send just to verify receipt.
- Repo context: `.ai-factory/DESCRIPTION.md`, `.ai-factory/ARCHITECTURE.md`, this file, and task-specific canonical source/tests. DevBrain operations are outside runtime in `ai/langgraph`. Verify legacy directories and artifacts before use.
- For Doktor KosMed public-site work, read the [current handoff](docs/plans/2026-10-06-kosmed-public-site-handoff.md), [detailed publication and stage 2a–4 requirements](docs/plans/2026-09-28-kosmed-public-site-plan.md#11-подробные-требования-к-публикации-адресам-и-этапам-2a4), and [data audit](docs/plans/2026-09-28-kosmed-site-data-audit.md) before each implementation slice or PR. Recheck dated findings and PR status against current source; unresolved decisions are not implementation approval.

## Task execution

Before execution, choose exactly one mode: `direct_execute`, `advisory_gate`, `gate`, `gate_known_root_cause`, or approved `narrow_override`.

- Use `direct_execute` only for a narrow, known-root-cause task without risky-domain, ownership, canonical/legacy, or scope ambiguity. Do not run the gate for this mode.
- GPT-6 may use optional `advisory_gate` only for UI/API work outside DB/migrations, auth/RBAC/security, production/deploy, queue fairness, and clinical lifecycle/signature. In that mode a gate misroute or omitted path/test is advisory; source, tests, user scope, and explicit boundaries control. Other models follow mandatory gate policy.
- Use mandatory `gate` for DB/Alembic, auth/RBAC/security, production/deploy configuration, queue ownership/fairness, clinical lifecycle/signatures, and other risky, broad, unclear, mixed-owner, canonical/legacy, or handoff work. Strict triggers also include route canonicalization, frontend/backend contract work, Telegram, EMR/lab/rollout/evidence/go-no-go, and production-sensitive behavior. Use `gate_known_root_cause` only when the root-cause file is confirmed.
- Run `ai/langgraph/scripts/run_agent_gate.ps1` from `ai/langgraph`; do not invoke `agent_gate.py` with bare Python. If a mandatory gate fails, stop. For a misroute, retry once with `--known-root-cause`; use `narrow_override` only after that retry and with explicit human or repo-approved basis. Report the misroute and override. Never change the router merely to pass a task.
- When the mandatory gate requires handoff, read its generated execution prompt before editing and honor its first-touch and stop conditions unless an approved narrow override applies.
- When a gate is required or selected and the owner is confirmed, use the launcher's `--known-root-cause <path>` and repeated `--scope <path>` arguments to include the complete reviewed source scope before editing; inspect the returned execution prompt. Source first-touch paths limit source edits, not require them: for an operational task, record the authorized host/configuration actions, runbook, validation and rollback separately, and keep unchanged source anchors reference-only. A gate result never grants permission for external actions.
- Before the first edit, record the chosen mode, reason, risk/root-cause/scope, actual gate command or why none is needed, canonical anchors, reference-only files, first-touch files, validation target, and first stop condition. Define allowed and denied paths.
- Stop the affected action when ownership/contracts or the verification target are unclear, data is unsafe, a required action would exceed an explicit user scope limit, or a consequential product/policy/runtime decision is unresolved outside the authorized outcome. An agent-written file list may be updated for necessary work within that outcome before editing; record the reason and rerun any mandatory gate with the complete scope. Never silently expand scope or use this to cross a new protected domain.

Use `locate`, `impact`, `canonical`, `plan`, `dossier`, or `handoff` when execution boundaries are not yet clear. For risky multi-file or graph-heavy work, ground ownership first and hand off a concrete scope. The gate is an execution boundary, not a substitute for source review.

## Authorization and continued progress

- Carry the user's authorized outcome through implementation, relevant tests, CI fixes and review preparation. Reuse accepted decisions and permissions across turns; do not ask again for the same action or ordinary reversible implementation choices.
- Scope records, plans, memory checkpoints, worktree creation and gate runs are agent work, not additional approval steps. Classify risk by the changed behavior and authority; changing execution/security/deployment policy still requires its mandatory gate even when the patch is documentation.
- Ask only when a consequential decision is missing, a required action would exceed an explicit user limit, an explicit approval requirement is not already satisfied, or an action outside existing authorization has material effects such as data loss, clinical/security policy, costs or external publication. First prepare the concrete result that can be reviewed; keep independent authorized work moving while waiting.
- A blocked production operation blocks that operation only. Continue safe inspection, implementation and validation in an isolated worktree from fresh `origin/main`; record deployment or main synchronization as pending. Do not repeatedly end turns on unchanged main-tree scratch or staleness when isolated progress is possible.
- Put new scratch and gate output in the session worktree's reserved `/.scratch/` and `/.gate_artifacts/` roots. They are generated-only, ignored by Git, and must contain no tracked source or required durable evidence. Preserve another session's files; all other untracked files and tracked changes remain subject to the normal clean-tree guard.
- Before a new implementation slice or PR, reread the current `AGENTS.md` and relevant runbook from the refreshed base. Report actual privileges or branch-protection requirements when they prevent an action; never bypass hooks, approval controls or a required gate to make progress.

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

Protocol and curated-memory schema: [automatic memory](docs/devbrain/AUTOMATIC_MEMORY.md). Local memory is shared by linked worktrees on this clone; portable reviewed facts are in `docs/devbrain/memory/curated.json`.

## Worktree, PR, and validation rules

- Execution PRs start from fresh `origin/main`, unless the user requests another base. Inspect status before edits and understand every dirty change. Never switch/rebase the main tree for session work; use your own worktree.
- One PR has one purpose. State allowed/denied paths, validation, stop conditions, impact, and rollback. Do not discard unrelated edits, use destructive reset/checkout, touch secrets or live data, or change global agent/MCP settings.
- Run the narrowest relevant validation first, then required PR checks and `git diff --check`. Report exactly what ran, passed, failed, and was not checked. Fix red checks in the same PR.
- **GitGuardian on PRs:** Opening a monitored PR or pushing a real change to its branch triggers a scan. After a transient scan error or once the finding has been addressed, use an already authorized browser to [re-run the matching check once in GitGuardian](https://docs.gitguardian.com/internal-monitoring/prevent/detect-secrets-in-real-time-in-github#act-on-a-check-run). Verify the repository, PR number and current head SHA before re-running, then confirm the latest verdict for that SHA in GitHub before proceeding. Do not ask the owner to do the routine retry if you have authorized access. Do not use empty commits, `Skip`, automatic incident dismissal, or changes to branch protection to clear it. If the retry stays blocked or no authorized access is available, report the exact check link and the one remaining blocker; leave the PR open.
- Do not start the next PR cycle until your current PR is green and merged and its owned branch/worktree is cleaned up or explicitly retained with a recorded reason. Fetch and start each new isolated cycle from current `origin/main`. If production main cannot safely sync, record it as pending and continue independent work; clean, synced production main remains mandatory for deployment. Follow [cyclic workflow](docs/runbooks/AGENT_CYCLIC_WORKFLOW.md) and [Codex/Superpowers guard](docs/runbooks/CODEX_SUPERPOWERS_GUARD.md).
- Production restarts only from clean, synced `main` in `C:\final`, through `scripts/deploy_restart.ps1`; never restart it from a feature branch or worktree. Keep scratch in your worktree. Use [session worktree mechanics](docs/runbooks/AGENT_SESSION_WORKTREES.md).
- For cloud staging integrations, follow the [credential and network contract](docs/runbooks/STAGING_VALIDATION.md#staging-credentials-and-network-access). GitHub Actions environment secrets do not reach a Codex Cloud task. Keep real tokens and Telegram IDs out of Git and logs; without the required authorized access, report external delivery as BLOCKED/NOT_RUN, not PASS.
- Report what the focused checks actually verify. For a whole-system or deployment-complete claim, follow the full [staging validation](docs/runbooks/STAGING_VALIDATION.md) checklist for the selected release candidate and account for every applicable check. Prior live evidence is not a new PASS. A failed, blocked or unrun required check cannot be marked passed or used for release approval.
- Do not touch generated `output/`, `test-results/`, or `storage/` unless that artifact is the task. PostgreSQL + Alembic are the DB source of truth; do not reintroduce SQLite-first behavior.

## Canonical ownership and domain guardrails

Always inspect canonical source and focused tests before changing behavior. Current code/tests override overview docs and memory.

### Database, migrations, routing, and roles

- DB ownership is `SQLAlchemy model → schema/table contract → new Alembic revision → validation → tests`. No ad-hoc production DDL. New table revisions enable RLS; new models are imported in `backend/app/models/__init__.py`. Never edit an applied migration as a replacement for a new revision.
- If an existing model has no table, migration is first-touch owner, even if the request mentions Telegram, queue, status, endpoint, or UI. If the gate reports `Mode: migration`, the Alembic revision is first-touch. Review Alembic heads/history and disposable PostgreSQL upgrade when available. Stop for multiple heads, an existing target, destructive changes, or model/table mismatch. See [RLS incident](docs/incidents/2026-09-02-supabase-rls-disabled-in-public.md).
- Routing starts at `frontend/src/routing/routeRegistry.ts`; preserve canonical routes, aliases, guards, and role ownership. Do not mass-edit unrelated routes. Backend role policy starts at `backend/app/models/role_permission.py`; local 2FA bypass flags are manual smoke aids only, never production-like settings. See [roles/routing](docs/ROLES_AND_ROUTING.md), [role protection](docs/ROLE_SYSTEM_PROTECTION.md), and [authentication policy](docs/AUTHENTICATION_SECURITY_POLICY.md).

### Queue, payment, notification, and Telegram

- Backend owns queue identity/order/fairness and `queue_time`. Preserve profile/specialist/doctor/resource mappings; never infer ownership from labels or frontend filters. Inspect queue tests first; see [queue ADR](docs/adr/ADR-001-queue-ownership-and-specialty-architecture.md).
- Payment state and visit/queue status are separate. Backend services/contracts own persistence and status; frontend displays them and routes actions through canonical APIs. Print/receipt UI is not payment truth.
- Notification types begin at the catalog/producer; check preference and anti-noise policy. Consumers must not invent events or delivery semantics.
- Telegram UX/webhooks do not own token storage. Treat bot, staff-link, webhook, and one-time tokens as secrets; never log them or weaken expiry/single-use rules. Telegram table/storage/migration work follows DB ownership first. `telegram-bot-builder` is advisory only for Bot API/UX/webhook design after boundaries are clear.
- For EMR, lab, rollouts, evidence packs, go/no-go, or production-sensitive work, prefer contracts, migrations, runbooks, and evidence; stop on ambiguity.

## Privacy, patient safety, and monitoring

This repository handles patient data. Never expose PHI/PII or secrets in logs, Sentry/breadcrumbs, client errors, audit payloads (except explicit masked audit need), committed test fixtures, or external AI prompts. Sensitive data includes names, phone/email, birth/document identifiers, diagnosis, complaints, prescriptions, medications, and allergies. Preserve current masks: phone tail only, email first character plus domain, full redact document IDs, year-only birth date, initials for names, and redact clinical details outside medical contexts. Preserve scrubbing at code → logs → Sentry; update backend `PII_FIELD_PATTERNS` and the frontend scrubber when a new field applies. Enforce backend specialty RBAC, mandatory admin 2FA, and audit every patient-record read; keep secrets environment-only and never disable production controls. See [authentication policy](docs/AUTHENTICATION_SECURITY_POLICY.md), [role protection](docs/ROLE_SYSTEM_PROTECTION.md), [security checklist](docs/SECURITY_CHECKLIST.md), [Sentry setup](docs/runbooks/SENTRY_SETUP.md), `backend/app/core/pii_masker.py`, and `frontend/src/services/sentry.ts`.

Every AI medical response must carry `ai_safety_meta.requires_doctor_confirmation: true`; missing metadata is a P0: stop related changes, inspect the response, disable the feature flag or revert, trace its provider through `ai_tracking`, file an incident, restore the contract, and add/keep its guardrail test. AI is a suggestion layer: never block care on AI availability. During AI/DB outage preserve the patient/EMR routes in `frontend/sw.template.js` offline cache, allow manual visit entry, then sync offline changes and reconcile late AI suggestions after recovery. See `frontend/e2e/ai-safety-guardrails.spec.ts`.

Use generated synthetic data for dev/demo/staging only; generated rows carry their `SYNTHETIC-` or `DEV-DEMO` marker. Never restore/copy production patient data into staging or commit real-looking patient fixtures. Check staging state first. Sources: `backend/app/synthetic_seed.py`, `backend/app/scripts/dev_seed.py`, and [session worktrees](docs/runbooks/AGENT_SESSION_WORKTREES.md).

## Performance and WebSocket guardrail

For Registrar/Admin/Doctor screens, measure until real rows/queue content appear on cold first visit and repeated navigation. Inspect browser asset/API waterfalls and backend/DB timing before assigning a cause; parallelize safe independent requests and defer inactive tabs. Follow [screen latency regression](docs/runbooks/SCREEN_LATENCY_REGRESSION.md).

A closed `/ws/queue` receive loop exits, cancels heartbeat, and leaves its room. Run `backend/tests/unit/test_queue_ws_disconnect.py` for such changes. Never log raw query strings, tokens, or broadcast payloads.

## Skill routing

Use matching skills only; prefer `.agents/skills`. They cannot override ownership, security, scope, or gates. Use `archify` when complex cross-component call chains, ownership, state flow, or change impact could alter the plan, even without a diagram request. Reuse fresh anchored memory; skip simple/local or already-evidenced work. Render only when requested or useful. Gates and canonical sources remain authoritative; diagram checks establish artifact quality only.

- Use `final-ssot-contract-repair` for frontend/backend ownership leaks; then `final-bff-lite-read-model` for justified read-model work. Use `final-openapi-contract-review` for DTO/OpenAPI/API adapter changes.
- `clinic-ui-ux-master` is required before substantial clinic-screen UI/visual work; `clinic-frontend-design` is the small-screen fallback. Add `vercel-react-best-practices` for performance/data-fetching and `vercel-composition-patterns` for component/provider API design. `web-design-guidelines` is secondary only.
- Use `fastapi-templates` for FastAPI/Pydantic/SQLAlchemy shapes and `supabase-postgres-best-practices` for PostgreSQL/query/schema/locking work; Supabase is not assumed to be a runtime service.
- Use `telegram-bot-builder` only within the Bot API/UX boundary above. Use `python-testing-patterns`, `javascript-testing-patterns`, `vitest`, `webapp-testing`, and `playwright-best-practices` for matching test work.
- Use `github-actions-docs` for workflow syntax/security and `gh-fix-ci` for failing Actions. Use `code-security` for secure coding and `semgrep` only for a concrete scan/detection need. Do not use generic frontend-design for clinic screens.
- Discover/install skills only for explicit discovery/setup requests; do not vendor the external Superpowers plugin. See [Codex/Superpowers guard](docs/runbooks/CODEX_SUPERPOWERS_GUARD.md).

## DevBrain and legacy retrieval

Consult [project memory](docs/devbrain/PROJECT_MEMORY.md), [status](docs/devbrain/DEVBRAIN_STATUS.md), [memory routing](docs/devbrain/MEMORY_ROUTING.md), and [role map](docs/devbrain/DEV_BRAIN_ROLE_MAP.md) for graph-heavy or ownership-sensitive work, then verify filesystem and current source. Do not assume LlamaIndex or LightRAG exists or is active. Do not call the stack a “unified brain” until keyed ingest passes its recorded acceptance gate. Acceptance order: simple locate → Telegram mixed-contract → Registrar payment/status persistence. Update the historical `ai/langgraph/EVIDENCE_LIGHTRAG_READINESS.md` only for an actual gate/retrieval regression or explicit DevBrain evaluation, not routine gate runs.

For local Python use `scripts/run_python.ps1`; for backend pytest use `scripts/run_backend_pytest.ps1`. For plans/dossiers/handoffs, produce repo-grounded artifacts directly; use verified `ai/langgraph/scripts/agent_gate.py` only at the execution boundary. Do not log routine gate runs; for an actual DevBrain evaluation include `gate_misroute`, `override_used`, and `known_root_cause_file` when applicable. Do not run historical DevBrain entrypoints unless restored and verified.


## Codex PR review and merge

For authorized PRs in `drsapaev/final`, a Codex agent performs the technical review without waiting for a second or independent Approve. Follow the [cyclic workflow](docs/runbooks/AGENT_CYCLIC_WORKFLOW.md#codex-review-and-merge).

1. Review the current PR head against the task scope, diff, and validation evidence.
   Resolve blocking findings and record the verdict and full reviewed commit SHA.
2. Confirm that SHA is still the PR head and that required CI, gate and applicable smoke checks passed.
   Use authorized owner access to dispatch the [Codex PR App workflow](.github/workflows/codex-pr-app.yml)
   from `main` with `operation=merge`, the PR number, reviewed SHA and technical review summary.
   Verify that the App bot performed the protected squash merge.
3. An optional formal `operation=approve` is not a merge prerequisite. Do not override a blocking
   review or separate release admission. If the head changes, repeat review and validation and resubmit.

GitHub branch rules, explicit task limits, and existing publication and production authorization still apply.

## Additional merge gate for ChatGPT-authored PRs (owner instruction, 2026-11-10)

This **additional merge-time rule applies only to pull requests whose changes ChatGPT has authored**, not to every PR created by the owner's connected GitHub identity. Since connected actions can be attributed to the owner's account, identify in-scope PRs by an explicit `AI-authored by ChatGPT: yes` marker in their PR description, not by `github.actor`. It also applies to an assistant-created documentation-only PR if that PR is submitted for merge.

- **Before merging an in-scope PR**, a responsible operator must actually execute `ai/langgraph/scripts/run_agent_gate.ps1` in a verified project checkout with task description, relevant `--known-root-cause` and `--scope` paths. Use the real wrapper from `ai/langgraph` as described above; merely reading it, writing a proposed command, requesting a CI job, or claiming a run is not proof.
- Record on that PR: exact gate command, source commit SHA / head tested, execution time, exit code and sanitized gate result/handoff. Apply the actual gate's stop, retry/misroute and scope rules; require a successful result that covers the changed code and all mandatory scoped tests/checks. New material code changes after that evidence invalidate merge readiness until revalidated.
- **No gate evidence or failed/misrouted gate => keep PR Draft and do not merge**; never promote a failing or unexecuted result to green. This is in addition to normal CI, code review, branch protection and role-specific smoke; it never substitutes for those.
- The owner has explicitly allowed ChatGPT to stage *proposed, unverified* code in isolated, unmerged Draft PRs in this remote-GitHub-only workflow, even when the PowerShell launcher is unavailable. Such proposals must clearly state **`gate not run; do not merge or deploy`** and cannot alter `main` or a live environment. This narrowly scopes remote proposal staging; it does not certify execution of a mandatory implementation gate and is not permission to touch production/secrets/DB directly.
- **All other PRs retain their existing applicable gate and validation obligations** under the task-execution rules above. This section does not add an assistant-specific merge requirement to human-authored PRs, nor relax the pre-edit sensitive-domain gate rules for their authors.
- Before merging, a Codex agent verifies the launcher evidence and its coverage of the current PR head. GitHub enforces its configured branch rules and required checks. Until a required check validates the launcher evidence, Codex enforces this repository policy during the review and merge.


## Completion response

For completed execution, report `Changed`, `Why`, `Validation run`, `Result`, `Scope check`, `Stop conditions hit`, and `Next smallest step`. For risky work that should not execute yet, return a `plan`, `dossier`, or `handoff`.
