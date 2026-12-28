# AGENTS.md

Clinic EMR and operations. Backend uses FastAPI, Python 3.11+, PostgreSQL, Alembic, Redis and WebSockets. Frontend uses React 19, Vite and strict TypeScript. Read this file from the refreshed base before each slice. Use current source and focused tests to settle behavior. Keep policy, authorization and clinical controls in force.

## Start here

- Read-only analysis, plans and dossiers need no execution gate. For changes, identify the owner, risk, mode, allowed and denied paths, read-only anchors, actual gate command or exemption, validation, rollback and first stop before editing. Keep one checkpoint per independent assignment. See [task memory and handoff](docs/runbooks/AGENT_POLICIES.md#automatic-task-memory).
- Use a clean personal worktree on fresh `origin/main` unless another base was requested. Inspect every dirty change. Never switch or rebase the clinic tree, discard foreign work or edit generated output. Keep generated session files only in ignored `/.scratch/` and `/.gate_artifacts/`. Never store required evidence there.
- Carry existing user authorization forward. Do safe independent work while blocked. Ask only for a missing consequential decision, explicit approval, expansion beyond a user limit or new material effect. A plan, checkpoint, worktree or gate does not require separate approval. Stop the affected action on unclear ownership or targets, unsafe data, unresolved contracts or new protected boundaries. Record necessary changes to an agent-defined scope and repeat the required gate before editing.
- One purpose per PR. Finish, merge and clean up or explicitly retain the current task's branch before its next PR cycle. Independent authorized tasks may proceed in parallel on separate branches with separate IDs. Coordinate shared files and dependencies before editing. Never start a second PR to escape a failed check. Follow the [cyclic workflow](docs/runbooks/AGENT_CYCLIC_WORKFLOW.md) and [session rules](docs/runbooks/AGENT_SESSION_WORKTREES.md).

## CodeGraph and DevBrain

For ownership searches, cross-module dependencies, API tracing and change impact, use [CodeGraph and DevBrain](docs/devbrain/CODEGRAPH_ADAPTER.md) together. Skip extra calls for simple local tasks. Run `Status` first for the exact target, then `Lookup`, `Route` or `Client` in readOnly with the current exact task ID when available. Use graph results only for a clean registered worktree whose own `.scratch/devbrain-codegraph/index.db` is ready at its HEAD. Never reuse a sibling index.

If unavailable, dirty or stale, continue with current source, tests, DevBrain and OpenAPI. If protected CodeGraph queries cannot start in Codex Cloud, use that source-based fallback instead; never retry outside readOnly or change sandbox permissions. See the adapter guide for the confirmed Cloud limitation. Archify verifies source locations only. Preserve mandatory gate and memory rules. Build or refresh only on explicit request for that worktree, once in the foreground. No automatic or background indexing, hooks, watchers or persistent services.

## Task execution

When the task calls for the [Codex workflow guard](docs/runbooks/CODEX_SUPERPOWERS_GUARD.md), use it with the risk table below.

Apply the strictest relevant row first, including policy changes in documentation. Use the same risk criteria for every model.

| Risk | Execution rule |
| --- | --- |
| Strict | Mandatory `gate` for DB, migrations, auth, RBAC, security, financial state, queue ownership or fairness, clinical lifecycle or signatures, route canonicalization, cross-layer contracts, Telegram, EMR, lab, rollout, evidence, release decisions, CI permissions, deployment, production, broad or unclear scope, mixed owners, unclear canonical paths and handoffs. |
| Reviewed | Use `gate` for other multi-component work. For a low-risk UI or API change outside every strict trigger, optional `advisory_gate` may inform a confirmed scope. Advisory output never grants more access. |
| Routine | Use `direct_execute` only for a narrow, known cause with clear ownership, scope and no risk trigger. No execution gate in this mode. |

Run `scripts/run_agent_gate.ps1` from `ai/langgraph`. Never invoke the gate through bare Python. Use [the two launcher recipes](docs/runbooks/AGENT_POLICIES.md#gate-recipes).

- For ordinary confirmed ownership use `gate_known_root_cause` with the actual relative path in the task, `--known-root-cause` and a repeated `--scope` for every reviewed file including that owner. Without a confirmed owner, first locate and review the proposed routing.
- For migration ownership **omit `--scope`**. Require migration mode, new Alembic revision first, model references read-only, and the returned handoff. Keep companion work separately scoped.
- Inspect the JSON result, first-touch list, stops and required execution prompt. Exit zero alone is insufficient. Stop the affected operation on a failed mandatory gate. For a misroute retry once with confirmed ownership and the applicable recipe. A `narrow_override` requires explicit human or repository approval after that retry. Record both. Never adjust routing to pass a task. Keep unchanged source anchors read-only and record any authorized host action separately.

## Canonical ownership and domain guardrails

Read [the relevant domain section](docs/runbooks/AGENT_POLICIES.md#canonical-ownership-and-domain-guardrails) before changing behavior and [select matching skills](docs/runbooks/AGENT_POLICIES.md#skill-routing). For the public site use the [handoff and publication plans](docs/runbooks/AGENT_POLICIES.md#project-specific-references).

- PostgreSQL and Alembic are authoritative. New tables require RLS, model registration and a new revision. Never rewrite applied revisions or run ad-hoc production DDL. Stop on multiple heads, an existing target, destructive operations or model mismatch.
- Preserve canonical routes, role guards and backend specialty RBAC. Queue identity, ordering, fairness, `queue_time`, payment state and notification contracts belong to the backend. Never infer payment from printing, or identity from labels. Preserve single-use Telegram credentials and expiry.
- Apply [screen latency and WebSocket rules](docs/runbooks/AGENT_POLICIES.md#performance-and-websocket-guardrail) and [DevBrain guidance](docs/runbooks/AGENT_POLICIES.md#devbrain-and-legacy-retrieval) when relevant.

## Privacy, patient safety, and monitoring

This repository handles patient data. Never expose PHI/PII or secrets in logs, Sentry/breadcrumbs, client errors, audit payloads (except explicit masked audit need), committed test fixtures, or external AI prompts. Sensitive data includes names, phone/email, birth/document identifiers, diagnosis, complaints, prescriptions, medications, and allergies. Preserve current masks: phone tail only, email first character plus domain, full redact document IDs, year-only birth date, initials for names, and redact clinical details outside medical contexts. Preserve scrubbing at code → logs → Sentry; update backend `PII_FIELD_PATTERNS` and the frontend scrubber when a new field applies. Enforce backend specialty RBAC, mandatory admin 2FA, and audit every patient-record read; keep secrets environment-only and never disable production controls. See [authentication policy](docs/AUTHENTICATION_SECURITY_POLICY.md), [role protection](docs/ROLE_SYSTEM_PROTECTION.md), [security checklist](docs/SECURITY_CHECKLIST.md), [Sentry setup](docs/runbooks/SENTRY_SETUP.md), `backend/app/core/pii_masker.py`, and `frontend/src/services/sentry.ts`.

Every AI medical response must carry `ai_safety_meta.requires_doctor_confirmation: true`; missing metadata is a P0: stop related changes, inspect the response, disable the feature flag or revert, trace its provider through `ai_tracking`, file an incident, restore the contract, and add/keep its guardrail test. AI is a suggestion layer: never block care on AI availability. During AI/DB outage preserve the patient/EMR routes in `frontend/sw.template.js` offline cache, allow manual visit entry, then sync offline changes and reconcile late AI suggestions after recovery. See `frontend/e2e/ai-safety-guardrails.spec.ts`.

Use generated synthetic data for dev/demo/staging only; generated rows carry their `SYNTHETIC-` or `DEV-DEMO` marker. Never restore/copy production patient data into staging or commit real-looking patient fixtures. Check staging state first. Sources: `backend/app/synthetic_seed.py`, `backend/app/scripts/dev_seed.py`, and [session worktrees](docs/runbooks/AGENT_SESSION_WORKTREES.md).

## Worktree, PR, and validation rules

- Use [change impact](docs/runbooks/STAGING_VALIDATION.md#choose-verification-by-change-impact). Start with affected tests, then mandatory CI and `git diff --check`. Fix red checks in this PR. Follow [GitGuardian recovery](docs/runbooks/AGENT_POLICIES.md#gitguardian-recovery). Never bypass hooks or branch protections.
- Before accepting a disposable staging or database test candidate, verify its exact selected SHA, execution SHA, declared Alembic head and actual database revision with `scripts/check_acceptance_revision.py`; see [candidate revision compatibility](docs/runbooks/STAGING_VALIDATION.md#candidate-revision-compatibility). Keep intentionally historical migration tests pinned, mark them as such, and do not count them as current-candidate acceptance.
- Reuse passed evidence only after verifying unchanged inputs. Record its original revision. Every applicable release check must pass on the selected candidate as required. Report failures, blocks and omissions explicitly. No whole-system claim from partial checks.
- Run full release staging in a fresh published Codex Cloud `final` task. Clinic WSL needs explicit operator approval. Use a unique disposable synthetic project and verify teardown. Retain a failed stack only with explicit `KEEP_STAGING=1` recorded. Follow [integration authorization](docs/runbooks/STAGING_VALIDATION.md#cloud-staging-integrations). Never ask for raw secrets, infer consent or resend to verify delivery.
- Production restarts only from clean synced `main` in `C:\final` through `scripts/deploy_restart.ps1` with deployment authority. A blocked production sync does not stop isolated work.

## Codex PR review and merge

For authorized PRs, Codex reviews scope, diff and evidence at the current head. Fix blockers and record the verdict and full SHA. Confirm the same head, applicable gate, smoke and required CI before the protected App squash merge. Follow [the full review procedure](docs/runbooks/AGENT_CYCLIC_WORKFLOW.md#codex-review-and-merge). A separate Approve is optional. Revalidate and resubmit after a head change. Merge never authorizes deployment.

## Additional merge gate for ChatGPT-authored PRs (owner instruction, 2026-11-10)

Mark every ChatGPT-authored PR, including docs, with `AI-authored by ChatGPT: yes` in the body regardless of account. The [full owner rule](docs/runbooks/AGENT_POLICIES.md#chatgpt-merge-evidence) is mandatory. A responsible operator must actually run the canonical PowerShell wrapper on a verified checkout and record command, tested SHA, time, exit, sanitized result, handoff and coverage on the PR. Verify it before merge. Absent, failed, misrouted or stale evidence keeps the PR Draft. A remote GitHub-only proposal without the wrapper is allowed solely in isolated Draft with **`gate not run; do not merge or deploy`**. No main, data, secret or environment changes.

## Completion response

For completed execution, report `Changed`, `Why`, `Validation run`, `Result`, `Scope check`, `Stop conditions hit`, and `Next smallest step`. For risky work that should not execute yet, return a `plan`, `dossier`, or `handoff`.
