# Staging validation

Owned by the clinic development team. Reviewed 2026-12-18. Use this as the release decision record and index. Start with scope, then run the applicable procedures on an isolated synthetic target. Preserve the original evidence, including failures.

## Choose verification by change impact

| Change or task | Verification to run |
| --- | --- |
| Routine PR or unrelated update to `main` (for example, copy or CSS in one screen) | Run required CI and the relevant screen, behavior or contract tests. Do not start the full Docker staging stack or repeat live Sentry, Telegram or SMS checks solely because the SHA changed. |
| Change that affects an integration | Recheck the affected integration and its relevant runtime path. Use local or synthetic checks first; use a protected, authorized live check when delivery or the external contract needs proving. |
| Shared runtime or dependencies with uncertain impact | Include every integration the change may affect. Consider shared worker and notification routing, privacy and serialization, auth, DB, Docker/Compose, networking, and dependency or runtime changes. Do not infer “unrelated” only from a filename or PR label. |
| Selected release candidate or explicitly requested full acceptance | Run the full isolated checklist on the exact candidate. Account for every required check and apply any stricter release or incident requirements. Do not use a routine PR result as release evidence. |

### Carry forward passed checks after a revision change

When the candidate or its base changes, assess each completed check separately.
Compare the cumulative tree diff from the tested revision to the new candidate.
Carry forward a passed result when its evidence is traceable and all inputs
that can affect the result are demonstrably unchanged. Check the relevant code
and shared dependencies, schema and fixtures, test or workflow, build and
environment configuration, permissions, feature flags, and provider or runtime
state. A path name or a label alone does not establish that a change is unrelated.

Record the check, original result and evidence link, tested SHA, new SHA,
cumulative delta, and why the check is unaffected. For live checks, also record
the date and environment label. Mark the result **prior PASS, unchanged inputs**.
If an independently recorded scenario passed before a later revision freshness
check failed, carry forward only the passed scenario after reconciling the
revision difference. Keep the original workflow's outcome. Never record secret
values or recipient identifiers.

Repeat checks when relevant inputs changed, their identity is uncertain,
the evidence is no longer current, or an incident calls the result into question.
For example, a change only to `.gitleaksignore` requires the current secret scan.
It leaves a previously passed Mini App session scenario applicable when its app,
environment and test inputs are unchanged.

Run mandatory CI, applicable DevBrain gates and review on the revision each
requires. Carry-forward evidence does not replace protected environment
approval or a required exact-candidate acceptance. Apply any explicit
repository-owner exception only within its stated scope and only when required
technical checks and branch protection still pass. If a required verification
cannot run, record `NOT_RUN` and the blocker.

This scope selection does not bypass required GitHub checks, PowerShell gate
policy, protected staging approval, release criteria, or authorization for
live sends. Report a scoped result as scoped; do not call the system verified
or deployment complete unless the applicable release checklist is satisfied.

### Required scope and precedence

Apply the union of requirements. The following strict triggers take precedence over routine scope.

- Before deployment, major refactor merge, migration deployment, a new AI provider, auth or RBAC changes, and after a security incident, run full applicable acceptance on the exact candidate. Repeat after a release-blocking fix before deployment. Only the incident owner may determine additional incident requirements.
- AI endpoint, flag or RBAC changes always require checks 3 and 4. Integration changes need their affected contract, runtime and delivery checks. Review shared dependencies before deciding coverage. Run the separate weekly synthetic recovery drill.
- Ordinary documentation or screen changes need affected tests and mandatory CI. Check 8 is required for full acceptance and changes to developer controls. A failed or unavailable prerequisite blocks dependent actions only.
- No live check can be inferred from the availability of credentials. Verify authorization before each external action. An applicable delivery check without authorization remains BLOCKED. It cannot silently become optional.

## Cloud staging integrations

Use a fresh task in published Cloud `final` at the exact checkout SHA and follow [setup, secret boundaries, loopback ports, cleanup and event readback](staging/CLOUD.md). The clinic WSL fallback requires explicit approval. Start no service on the Windows production port. Use dedicated staging projects, scoped injection, generated synthetic data and normal admin 2FA. Never ask for raw credentials or log resolved configuration. Do not reuse a production database, token or patient.

### Prerequisites

Verify the Git revision, clean checkout, unique project, image provenance, isolated ports and database, migrations, generated users and applicable environment inputs. Record evidence of served backend and service-worker revisions independently. Check 0 is the first acceptance check after isolated provisioning. Ensure cleanup also runs after an interruption. Verify removal and preserve only sanitized evidence outside the disposable project. If an authorized failure investigation retains a stack, record `KEEP_STAGING=1` and block cleanup sign-off until removal is verified.

### Candidate revision compatibility

Before any acceptance stage (including a resumed registrar, lab or EMR
stand), record the full target commit, the candidate manifest's commit and
expected Alembic revision, the actual executed build/checkout revision, and
the actual database migration rows from the verified isolated target. Run
`scripts/check_acceptance_revision.py` from the selected clean checkout using
Python 3.11+:

```bash
python scripts/check_acceptance_revision.py --target-sha "$TARGET_SHA" \
  --candidate-sha "$MANIFEST_SHA" --executed-sha "$EXECUTED_SHA" \
  --declared-head "$MANIFEST_ALEMBIC_HEAD" --observed-head "$OBSERVED_DB_HEAD"
```

Derive `TARGET_SHA` from the explicitly selected release/PR candidate; the
checker independently reads that clean checkout and its literal Alembic source
graph without importing migration modules. If using the checker from a separate
reviewed copy, pass `--repo` with the selected candidate checkout. Unsupported layouts or metadata
are blocking; the isolated baseline checks Alembic's runtime graph separately.
Obtain `EXECUTED_SHA` independently from the executed checkout or served
version; do not substitute a source revision for a running service. Obtain
`OBSERVED_DB_HEAD` using a read-only `SELECT version_num FROM
public.alembic_version` on the already verified disposable PostgreSQL target.
Pass `--observed-head` once for **every** returned row; if none are returned,
omit it. Do not copy the expected head into the observed value. Record the
sanitized JSON report in acceptance evidence. The shared isolated Cloud
baseline uses the same comparison on its actual migrated database and checks
the served backend and frontend revisions independently.

A `BLOCKED` result is a stop for this acceptance stage, not a reason to stamp,
change permissions or upgrade any database automatically. For a stale manifest
or old stage (for example declared `0178_visit_start_patient` against selected
source `0180_free_visit_guard`), preserve the old evidence, assess affected
contracts, prepare a separate synthetic candidate and repeat affected checks.
At every new migration integration and before resuming an interrupted test,
recheck active acceptance manifests against the selected target; explicitly
planned historical-revision tests retain their historical target and cannot
establish acceptance of a newer candidate. This guard checks revision identity
only; it does not certify database contents, provenance, roles, behavior or
release readiness. Missing or unverified observations are blocking.

## Release checklist

Stable uppercase identifiers distinguish release requirements from the separate SMOKE_JSON probes. The last column lists partial evidence only. A dash means the script does not exercise that requirement. Never infer coverage from a number alone.

| Check | Release ID | Applies | Required evidence | Smoke IDs |
| --- | --- | --- | --- | --- |
| 0 | DOCTOR_LINK | required | No active profile violates doctor linkage, no bypass | - |
| 1 | SENTRY | required | Frontend and backend event IDs, readback, environment and release | SENTRY_CAPTURE |
| 2 | RECOVERY | required | Named synthetic archive restored and scratch database removed | DR_RESTORE |
| 3 | AI_FLAG | required | Both expected 503 reasons and exact original state read back | AI_WIRING |
| 4 | AI_SAFETY | required | Auth, permission, controlled refusals and successful safety envelope | - |
| 5 | REMINDER | required | Restricted worker, one simulated delivery, stamp, released claim and empty queue | ARQ_PIPELINE |
| 6 | TELEGRAM | conditional | When used, verified private linkage, authorized attempt, actual receipt and cleanup | - |
| 7 | PRIVACY | required | Object masks, log filtering and hosted redaction proved separately | PII_UNIT, PII_FIELDS |
| 8 | HOOKS | required | Both negative commits fail for the intended reasons | HOOK_INSTALL |
| 9 | BACKEND | required | Unit suite and integration RBAC matrix with required DB evidence | BACKEND_UNIT |
| 10 | FRONTEND | required | Clean install, lint, build and complete frontend unit suite | FRONTEND_BUILD_TEST |

Additional smoke-only probe `BANDIT` records a static scan. It cannot establish RBAC behavior.

## Check 0 — Doctor linkage

Run [reconciliation](staging/OPERATIONS.md#check-0--doctor-linkage-reconciliation). A bypass disqualifies this check.

## Check 1 — Sentry

Use [separate frontend and backend canaries](staging/CLOUD.md#sentry-smoke). Record individual ingest, exact event readback and hosted masking results. An HTTP success or SDK ID alone cannot establish receipt. Never resend to compensate for missing read access.

## Check 2 — Recovery

Follow the [isolated PostgreSQL drill](staging/OPERATIONS.md#check-2--dr-drill-backup-restore). Verify the exit status after cleanup. Code 3 means cleanup failure. A synthetic drill provides no evidence for the clinic's nightly scheduler, object-store upload or a specific production archive.

## Check 3 — AI feature flags kill-switch

On an owned synthetic backend with exclusive access to this flag, verify the exact version and staging environment using detailed health. Obtain `ADMIN_TOKEN` and `DOCTOR_TOKEN` from normal login, including admin 2FA. Supply them only through an approved private environment. Never log tokens. Confirm the flag exists. For a missing row verify the target first and use `python -m app.scripts.seed_ai_feature_flags` only on the isolated database, without reset.

Run from repository root after confirming the loopback port and ownership.
After checking the staging revision and original flag, the helper obtains a separate
CSRF cookie and matching response token for each role from `GET /api/v1/auth/csrf-token`.
It keeps both pairs in memory, sends the matching cookie and `X-CSRF-Token` on each
POST, and uses the original admin pair for rollback. Missing or mismatched pairs
block the first write. Leave CSRF protection enabled. No extra credentials are needed.

```bash
: "${STAGING_BACKEND_PORT:?isolated backend port required}"
export STAGING_BACKEND_PORT
CONFIRM_SYNTHETIC_STAGING=yes python3 scripts/check_staging_ai_flag.py
```

The POST target is `/api/v1/emr/ai-enhanced/generate-smart-template?specialty=cardiology`. With the flag enabled or missing it must return HTTP 503 and only `detail.error=ai_feature_unavailable`. With it disabled require HTTP 503, `detail.error=feature_disabled` and `detail.flag=ai_smart_template`. No provider generation is expected. Never enable model generation as a workaround.

The helper restores and reads back the original value on success, errors and handled interruptions. Treat `RESTORE_UNVERIFIED`, process loss or missing final confirmation as blocking. Compare against the captured value and restore under normal admin controls before proceeding. Never count a failed restore as a pass.

## Check 4 — AI safety contract (Playwright)

Use an isolated synthetic seed with enrolled admin TOTP, a doctor and a registrar. The local dev seed uses `doctor@example.com`, `admin@example.com`, `registrar@example.com`. The isolated CI seed uses its own explicitly configured logins. Supply passwords and `QA_ADMIN_TOTP_SECRET` from approved ephemeral inputs. Do not copy CI credentials into staging. Use the reviewed synthetic provider. Verify the initial flag states before testing enabled paths. Preserve the original state. A disabled path is a separate denial scenario and cannot establish an enabled contract.

```bash
cd frontend
: "${STAGING_BACKEND_PORT:?}" "${QA_ADMIN_TOTP_SECRET:?}" "${QA_ADMIN_PASSWORD:?}"
: "${QA_DOCTOR_PASSWORD:?}" "${QA_REGISTRAR_PASSWORD:?}"
export QA_ADMIN_TOTP_SECRET QA_ADMIN_PASSWORD QA_DOCTOR_PASSWORD QA_REGISTRAR_PASSWORD
export BACKEND_URL="http://127.0.0.1:$STAGING_BACKEND_PORT"
npx playwright test e2e/ai-safety-guardrails.spec.ts --project=chromium
```

Require no skips. Smart template and smart suggestions currently return explicit 503 without clinical content. Check 3 enforces the template refusal separately. The complaints gateway must succeed with `status=success`. Successful suggestions require `ai_safety_meta.requires_doctor_confirmation` and root `requires_doctor_confirmation` both literally true, `decision_boundary=suggestion_only` and a nonempty notice. Deny unauthenticated and registrar probes with 401 or 403 as tested. Missing safety metadata is P0. Follow [the medical safety policy](../../AGENTS.md#privacy-patient-safety-and-monitoring), preserve manual care and stop release.

## Check 5 — Restricted reminder

Follow [the synthetic worker procedure](staging/OPERATIONS.md#check-5--arq-worker--visit-reminder). A queue echo proves plumbing only. A mock delivery cannot establish private receipt.

## Check 6 — Telegram when used

Use only [current private delivery controls](staging/OPERATIONS.md#check-6--protected-telegram-delivery). Protect queue contents and webhook state. No polling for recipients, no implicit resends and no changes to protected settings. Prior run instructions are [archived for review only](staging/ARCHIVE-2026-12-17.md).

For native Mini App booking, require a reviewed dispatcher, a matching approved PR head based on current main, and authorization for one launch button in the verified private staging chat. Stop if the protected environment does not admit the reviewed source. Start with an empty disposable database and seed only a linked synthetic patient, service, doctor and slot. Keep services on internal networks and the worker off. Verify the token-free Telegram TLS relay from the backend, bot and recipient, empty pending queue and unchanged webhook before sending.

Open the new button on one device and use the synthetic service, doctor and exact slot shown by the run. Submit once without personal or medical details and verify the success screen. Within the 25-minute window, verify one pending request and zero appointments before staff confirmation, then exactly one linked appointment and both submitted and confirmed audit events. Verify removal of the button, tunnel and stack, unchanged access and webhook, and recheck main, the PR head and approval. Never retry an uncertain submission.

## Check 7 — Privacy

Follow [object, log and hosted checks](staging/OPERATIONS.md#check-7--pii-scrubbing-3-layers). Apply the Nginx analytics check before enabling collection. Keep raw events, secrets and medical data out of reports.

## Check 8 — Local hooks

Use [the disposable negative tests](staging/OPERATIONS.md#check-8--pre-commit-hooks-installed). A missing executable or unrelated commit error never establishes enforcement.

## Check 9 — Backend contracts

From the backend in an isolated Linux checkout run `pytest tests/unit/ -v --tb=short` and `pytest tests/integration/test_rbac_matrix.py -v`. Use repository launchers on the clinic host. Verify all expected roles, no failures, and no skipped mandatory tests. For PostgreSQL suites insist on the explicit isolated DSN and fresh absolute-path JUnit reports specified in [prerequisites](staging/CLOUD.md#prerequisites). Do not assume every test fixture honors the same database setting.

## Check 10 — Frontend

In `frontend` run `npm ci`, `npm run lint:check`, `npm run build`, then `npm run test:run`. All commands must succeed. Record actual counts, skips and duration. Inspect every failure before changing code or tests. Never edit the release candidate during validation.

## Automated smoke test script

Run `python3 scripts/check_staging_contract.py --json` from the root for the current coverage matrix and consistency check without live inputs. Run `bash scripts/smoke_test_staging.sh --strict` only after verifying the owned synthetic environment, explicit isolated database and Redis URLs, fresh synthetic archive, private scratch database and authorization for Sentry ingestion. The command can send a backend canary. Never point it at production. The isolated Compose baseline is independent and supplies no external proof.

For `DR_RESTORE` export the verified loopback `DATABASE_URL`, `POSTGRES_DB`, `POSTGRES_USER` and `STAGING_POSTGRES_HOST_PORT` from [Check 2](staging/OPERATIONS.md#check-2--dr-drill-backup-restore). Set `BACKUP_FILE` to the absolute path of the same fresh synthetic dump while its private directory still exists. Confirm provenance independently. A missing path skips the probe. A relative path, symbolic link, empty or unreadable file, or mismatched target fails it. The smoke probe never selects the latest backup automatically.

Each `SMOKE_JSON` line has an ID, scope and verdict. Code 0 means all runnable probes passed. Default mode allows disclosed skips. Strict mode returns 2 for skipped probes without failures, 1 for any failure and 64 for invalid arguments. A smoke pass never approves release. Record every missing dependency separately.

## Agent contract

Record one row per release ID with tested SHA, environment, UTC, applicability, result, sanitized evidence link, blocker and cleanup. Use PASS, FAIL, BLOCKED, NOT_RUN, NOT_VERIFIED or PARTIAL. Only a demonstrably inapplicable conditional check can be N/A with a reason. For mandatory checks only PASS qualifies. Never promote earlier passes to new evidence. A blocked item prevents release approval. It need not stop independent safe work.

Report actual coverage. Never claim system verification or deployment completion until applicable checks, reviewed revision, release authority and deployment evidence all agree. Fix the cause, rerun affected tests and full release acceptance before deployment. Record serious incidents. Update procedures, table and regression checks together when adding subsystems or discovering new failures.
