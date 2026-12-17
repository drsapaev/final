# Staging Validation Runbook

> **MANDATORY READING** for any agent or human claiming "the system works".
>
> **Status**: Active. Last updated: 2026-07-04.
> **Owner**: clinic dev team.
> **Trigger**: Before every production deploy, after major refactors, or when
> anyone asks "is the system working?".

---

## Why this runbook exists

Code passing CI ≠ system working. CI proves the code compiles and unit tests
pass. It does NOT prove:

- AI endpoints actually return safety metadata
- Feature flag toggles actually block endpoints
- Backup files actually restore
- Sentry actually receives events
- Telegram bot actually delivers messages
- arq worker actually processes jobs

This runbook closes that gap with **concrete commands and expected outputs**.
Choose the scope below before running this checklist. If a required check
fails or is blocked, do not claim the selected scope passed.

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

---

## Cloud staging integrations

Run full pre-release staging in a fresh Codex Cloud task in the published
**`final`** environment. Verify that the checkout matches the exact release
SHA before running checks. This keeps full validation off the clinic
computer. Use local WSL for a full run only with explicit operator approval.

Use only synthetic fixtures and owned loopback services, and record teardown.
Never copy a clinic database, access the production bot, or reuse production
credentials. Codex Cloud and GitHub Actions store integration settings
separately.

| Purpose | Codex Cloud `final` | GitHub Actions |
|---|---|---|
| Frontend Sentry | `STAGING_VITE_SENTRY_DSN` → build argument `VITE_SENTRY_DSN` | Same staging input name as a variable scoped to protected Environment `staging-integrations` |
| Backend Sentry | `STAGING_SENTRY_DSN` → backend runtime `SENTRY_DSN` | Same staging input name as a variable scoped to protected Environment `staging-integrations` |
| Telegram token | `STAGING_TELEGRAM_BOT_TOKEN`, a host-only network secret for `api.telegram.org`; use the authorized proxy injection, not a raw token | Same name as an Actions secret scoped to protected Environment `staging-integrations` |
| Telegram destination | `STAGING_TELEGRAM_CHAT_ID` is provisioned as a Personal Vault environment variable scoped to `final` for the verified private staging chat. Start a fresh task in the published environment and check that the input is available. | `STAGING_TELEGRAM_CHAT_ID` is a separate secret in `staging-integrations` for approved native acceptance. Verify the configured bot and private destination before use. |

Verify settings are available in the selected executor before asking for
anything. If a specific input is missing, report its **name and scope**, not
its value. Never request credentials in chat, export the proxy-injected
token, embed it in a URL yourself in Cloud, dump resolved configuration, or
broaden network access or token scopes. Only reviewed workflows explicitly
bound to `staging-integrations` can consume its variables/secrets; their
existence does not prove a workflow uses them.

**Sentry:** Use only the dedicated `kosmed-staging-frontend` and
`kosmed-staging-backend` projects in `kosmed-clinic` (IDs
`4512459389730816` and `4512459393335296`, respectively). The configured
ingest host is `o4511673323749376.ingest.us.sentry.io`. For a Cloud run,
build the frontend with `VITE_SENTRY_ENV=staging` and
`VITE_APP_VERSION=<full SHA>`; run the backend with `SENTRY_ENV=staging`
and `APP_VERSION=<full SHA>`. Pass both values through the supported build
or runtime path.

For a Compose build, set `APP_VERSION` to the verified checkout SHA before
building the frontend. Compose passes it as `VITE_APP_VERSION` to the builder
and as `APP_VERSION` to the backend and worker. Set
`VERCEL_GIT_COMMIT_SHA` to the same SHA for the service worker and artifact
source check.

#### Compose in the published Linux Cloud environment

Use a disposable checkout and the prerequisites below. Set a unique project
name, loopback ports and the path to a private synthetic env file. Keep that
file outside the build contexts. From the checkout root run

```bash
set -euo pipefail
: "${COMPOSE_PROJECT_NAME:?unique staging project required}" "${STAGING_ENV_FILE:?}"
overlay=$(python3 ops/scripts/prepare_cloud_staging.py)
dc=(docker compose --project-name "$COMPOSE_PROJECT_NAME" --env-file "$STAGING_ENV_FILE"
    -f ops/compose.staging.yml -f "$overlay")
"${dc[@]}" config --quiet
"${dc[@]}" build backend worker frontend
"${dc[@]}" up -d --no-build --wait backend frontend
```

Keep both files in this order for every operation, including teardown.
The helper generates isolated Dockerfile copies in a new `.scratch` directory.
Only the reviewed pip and npm install steps mount the Linux CA bundle as a
required BuildKit secret. If the bundle or install commands change, verify
trust and the scoped commands before proceeding. Never disable TLS checks.
Use a cold build after CA changes. BuildKit does not key its cache on the
contents of a secret.

Use a clean Git checkout. The helper exports tracked backend files to a
private copy and creates empty mount points there before Docker binds the
copy read-only. Uploads, logs and storage are temporary.
The backup bind is isolated under the generated directory. Only the loopback
frontend probe bypasses the proxy. This overlay grants no database privileges
and does not configure or authorize delivery. Follow Check 5 separately.
On completion or failure run `"${dc[@]}" down -v --remove-orphans --rmi local`,
verify that the project's resources are gone, then remove only this run's
generated directory with the disposable checkout. Keep any required evidence
outside it. Run the Check 7 Nginx probe from the same checkout.

#### Staging frontend artifact

The GitHub staging frontend artifact workflow takes the dedicated frontend DSN
from `staging-integrations`. It verifies the destination and checks the
compiled release before publishing the artifact. Use an artifact from the
exact release with these checks. Pulling an existing artifact into Compose
keeps the Sentry release and destination that were compiled into it. The
browser canary and Sentry project readback are still required.

### Mini App pre-merge preflight and live acceptance

Use the manual **Mini App PR staging preflight** as a credential-free check
of the reviewed SHA. Once this workflow is merged into `main`, dispatch it
from `main` with the `source-sha` input set to
`33f35996a1f86726b17f8caa819d1ed99aa1729a` (PR #4118). The workflow
runs from `main` but fetches and validates that exact PR commit in a
detached checkout; the PR branch does not need this workflow file.
The preflight checks Compose configuration with a
synthetic marker and does not start containers or use GitHub Environment
secrets, HTTPS or the Telegram API. It cannot produce native acceptance.

The reviewed live job uses the protected GitHub Environment
`staging-integrations`. Do not add or use a real token until the exact
credential-consuming workflow, isolated runner and staging HTTPS endpoint
have been reviewed. The host-only Codex Cloud Bot API secret cannot verify
Mini App signatures locally. In a live run, supply the staging credential only
to the isolated backend from the approved secret store. Do not start the
worker: the base Compose file also maps `TELEGRAM_BOT_TOKEN` into that service.
Use a fresh synthetic patient and record the exact tested SHA, native result
and teardown. Do not reuse the reminder workflow or production credentials.

For native booking acceptance, the backend needs the Telegram Bot API only to
validate the staging bot and send one task-owned Mini App launch button. Keep
the backend and worker on internal Docker networks. The backend reaches
`api.telegram.org` through a short-lived TLS-passthrough relay that connects
only to a globally routable IPv4 address resolved by the runner; the relay has
no bot token and does not decrypt the connection. Do not attach the backend to
a general outbound network or start the worker.

For the already merged PR #4118, run the bounded post-merge mode from trusted
`main` with `acceptance=pr-4118-merged-sessions` and `source-sha` equal to the
PR's exact `merge_commit_sha`. The workflow rejects a feature-branch SHA, a
merge not present in the exact current `main`, an unapproved original PR head,
or a `main` change during the run. It uses the existing `staging-integrations`
secrets and creates only synthetic patient/session data. Before dispatch, its
read-only Telegram preflight must confirm the expected staging bot and
approved private chat, and observe zero pending updates. If updates are
pending, stop and preserve them. The workflow sends one synthetic launch-button
message from the backend to that private chat and deletes that exact
task-owned message during cleanup. It never clears the queue, calls
`getUpdates`, starts polling, or changes the webhook/global menu; the existing
webhook URL must remain unchanged across the send. The operator opens the
staging Mini App from that one-time button and completes the sequence in
`TELEGRAM_MINI_APP_SESSIONS.md`. Record `/start` and language-menu smoke
separately; those checks do not prove patient session behavior. The workflow
stops its temporary HTTPS ingress and removes the isolated stack on exit.

### Registrar candidate 6032573 — one private ARQ reminder

The repository owner runs **Mini App native staging acceptance** from protected `main`.
Select `registrar-6032573-arq` and supply
`6032573b5324ea9229d9ebf6c145b04570976dd3` as `source-sha`.
Keep queue clearing off. Verify the operator has authorized one synthetic
reminder to the configured private staging chat and can use the test device.
Check previous attempts and the staging hostname before dispatch. Never
rerun the job or dispatch again to check delivery.

The workflow checks the current main and `codex/registrar-candidate-6032573`
refs, exact commit, tree and trusted ARQ helper. It uses the staging-integrations
environment, a restricted Telegram relay and the ordinary synthetic ARQ fixture.
The bot and private chat must match, with no
active webhook or pending updates. Stop on a mismatch and preserve the queue.

On the empty disposable database only, the reviewed workflow installs the
financial quote capability with a non-login owner and a separate
`registrar_reminder_runtime` login without a password. It enables no
registrar decisions. The backend verifies the signed link and cabinet audit
and enqueues the single job before the login receives a password on stdin.
At that point the owner removes bootstrap grants in one transaction. Direct
reads are confined by RLS to the synthetic fixture. Configuration tables
return no rows. Only `reminder_claimed_at`, `reminder_sent_at`,
`confirmation_token` and `confirmation_expires_at` on the selected visit
are writable. The private quote function and its two required financial
guards keep their canonical access checks.

The worker must connect as that login, with the matching trusted role,
schema `public`, owner `pg_database_owner` and UTC. Before giving it a bot
credential, run the tokenless preflight with the same restricted login.
It verifies privileges, the linked fixture, audit and the actual quote.
Stop on failure. Never substitute the database owner or a Lab role. For an
offline check, use an isolated PostgreSQL and Redis, substitute only the
Telegram transport and verify one simulated delivery, one attempt, a sent
timestamp, released claim and empty queue. Record this separately from
device receipt. To roll back, stop dispatches, verify menu restoration and
teardown, then revert the workflow and matching helper pin together.

After the **Mini App button verified** notice, use the temporary **Mini App
[run.attempt]** button in the verified private chat with `@kosmed_staging_bot`.
No launch message is sent. Within 25 minutes submit only `SYNTHETIC staging`,
`+998000000000`, tomorrow and 09:30. Leave optional fields empty. After the
request is linked, reopen Cabinet to record the signed access audit.
The existing private menu receipt and restoration steps apply. A failed
restoration blocks the worker. Follow the protected menu recovery procedure
if cleanup fails.

The worker step rechecks the refs, recipient, bot and link after ingress
shutdown. Record the successful cabinet audit, one ARQ attempt,
`reminder_sent_at`, operator confirmation of a single notification, restored
menu and clean teardown separately. Mark missing evidence as blocked. If
delivery is ambiguous, inspect the existing run and chat without resending.
No receipt, raw ID, token or patient content belongs in a public report.

### Merged Lab release a86c0178

The owner can dispatch `lab-a86c0178-arq` from protected `main` with
`source-sha=a86c017840dc4a323d079e10ee401a39f05341e8` for one
authorized synthetic reminder in the verified private staging chat. Wait until
the operator has the phone ready. Use only the first attempt, with queue
clearing off. The app must match tree `1a48b7526f22207158b62ad9eb2ed07867d0ba87`.
Before checkout and again before delivery, verify the single-parent chain
from the app through #4465 (`e9ebe0cd8eb4a60ec53ab60f0451401f7bab8dae`)
and #4466 (`9acc0113dca199bada82097007f2f5b2c4812f52`) to the workflow
commit at the tip of main. Reject additional commits and merge parents.

Check each change separately before starting the stack. The first commit
is limited to the two workflows, restricted worker, two tests and this
runbook. The second changes only the audit registry to the pinned blob.
The final commit may touch only the reusable workflow, the registrar
workflow test and this runbook. A changed main requires a new review.

This mode shares the registrar worker safeguards above, including restricted
reads of the selected visit's services, the private temporary menu, signed
link and cabinet checks, menu restoration before delivery, and final bot,
chat and source verification. After the button notice open the matching
Mini App once, submit only the synthetic request and view the cabinet summary.
Confirm one reminder without pressing its buttons. On any uncertain outcome,
inspect the run and cleanup before considering another authorization.
The earlier open-PR mode remains bound to its own branch and SHA.

### Other protected Mini App acceptance runs

For PR #4195, the reviewed **Mini App native staging acceptance**
workflow can supplement an exact-SHA Cloud run that is otherwise complete.
Dispatch from `main` with `acceptance=pr-4195-arq-reminder` and `source-sha`
set to the full current PR #4195 head after it includes the current `main`.
Before building, the job verifies the requested head and current base with
GitHub, proves the app tree matches the SHA pinned by the reviewed workflow,
and verifies the four workflow, helper and runbook files against trusted
`main`. This keeps the app content fixed when the approved CI changes land
on `main`, while the run attests the exact PR head. The existing protected
environment, `miniapp-staging.finalclinic.fyi` hostname, and default
`pr-4118-sessions` choice apply.

For PR #4251, use `acceptance=pr-4251-arq-reminder` from protected `main`
and pass the full current PR head as `source-sha`. It must match the open
same-repository PR head and the remote `codex/laboratory-panel-v2` branch tip.
The checkout verifies the live `refs/heads/main` against the workflow SHA.
The PR's REST metadata identifies the base branch by name because its
recorded `base.sha` can lag the live ref.

The trusted workflow stores the exact app head in `pinned_app` and the shared
review base in `review_base`. For the current candidate head,
`pinned_app` is `f18538ea35d0f010d1238178237812b8af424d09` and `review_base` is
`e57a4f7912cf9419ba298531050601f99687bf65`. Update pinned_app after an exact-head review. For a new candidate, verify
that review_base is still the intended shared ancestor and change it only when
the selected review baseline changes. The workflow
rechecks the open PR, branch tip, full SHA, live main SHA, and ancestry from
the review base before it builds the candidate.

At this exact app head, PR Review Quality Gate (run `49620142147`), Security
scan (run `49620141963`), and Unified CI (run `49620141833`) passed. The
extended run `49620302096` passed Docker, integration, and load checks.
Staging and production readiness reports were skipped. The Telegram run
supplements the exact-SHA Cloud checklist and does not authorize deployment.

The candidate and the reviewed workflow baseline must both descend from
`review_base`. The native dispatcher, ARQ helper and five role provisioning
inputs must match that shared base. The separate `reviewed_main` pin
`e57a4f7912cf9419ba298531050601f99687bf65` matches the shared base through #4442.
The pinned app includes the appointment labels from #4441 and Alembic merge
revision `0172_merge_main_lab_heads`.
Current `main` must descend from `reviewed_main` and may differ from it only in
`.github/workflows/staging-miniapp-pr.yml`,
`.github/workflows/staging-miniapp-queue-clear.yml`,
`ops/scripts/staging_miniapp_queue_clear.py`,
`ops/scripts/staging_lab_arq_worker.py`,
`backend/tests/unit/test_staging_lab_arq_worker.py`,
`backend/tests/unit/test_staging_miniapp_queue_clear.py`, and this runbook.
Current `main` supplies the trusted ARQ helper. The Lab worker must match
the reviewed Git blob pinned in the workflow. An app change requires review
of its new SHA before updating the pin. Use the same
`staging-integrations` environment and staging HTTPS hostname. Dispatch only
with explicit authorization for the approved private test recipient and the
single reminder. The result supplements the exact-SHA Cloud run with the
Telegram evidence described below.

The Lab reminder job provisions the existing benefit quote capability
without registrar decisions. After ingress closes and the single job is
queued, the isolated database owner narrows the staging login
`lab_seed_runtime` in one transaction. RLS confines direct visit access to the
linked synthetic visit. Only its claim time, sent time, confirmation token
and expiry are writable. A random password travels on stdin. Never persist
it or grant this role on a shared database. The canonical quote function
uses its own definer permissions and requires a complete financial view.
Keep the owner check for exactly one synthetic patient and one visit before
enabling the worker login. Never add other data to this disposable stack.

Before the worker receives the bot token, a separate tokenless container
checks the effective connection, UTC, quote capability, write grants,
fixture and cabinet audit. Stop on setup or preflight failure. A failure
in the credentialed worker may mean delivery already happened. Check the
run and recipient evidence before any retry. Always tear down the disposable
project and volumes. To roll back, revert the Lab worker PR and review
the workflow baseline again before dispatch.

For #4251 the seed step checks Telegram **before** writing the fixture. Only a
fixed error category leaves the backend. A network or server failure gets one
retry per read, never a retry of the reminder. For `active_webhook`, stop and
preserve the webhook. For `pending_updates`, preserve the queue unless the
owner explicitly authorizes clearing it. Never send `/start`, poll, call
`getUpdates`, or inspect update contents to unblock this check. For chat or bot
errors, verify the protected staging configuration without publishing values,
API responses or exception text.

When clearing is explicitly authorized, dispatch **Clear pending staging
Telegram updates for PR 4251** from protected `main`. Set `source-sha` to the
full current #4251 head and `confirm-queue-clear=true`. The workflow verifies
that the open same-repository PR head and remote branch tip still match, then
checks the staging bot identity, approved private chat and an empty webhook
inside the isolated backend. The Telegram token stays in that backend. It reads
only the pending-update count, invokes the Bot API queue-drop action once, and
verifies that the webhook remains empty and the queue is empty. If the webhook
is active, identity differs, the request is ambiguous, or readback is not
empty, it stops without an automatic retry. GitHub re-runs cannot clear the
queue. A drop affects all pending updates for the bot across chats and cannot
be undone. This clear-only workflow does not
seed a fixture, install a menu/button, create a public tunnel or send a message.
It shares the native acceptance concurrency lock. After a successful clear,
rerun `pr-4251-arq-reminder` separately with the same exact current source SHA
and the clear input disabled.

Wait for the **Lab Mini App button verified** notice after installation and
readback in the approved private chat. Within 25 minutes tap the matching
`Mini App [run.attempt]` next to the message field. No setup message is sent.
In Appointments use only `SYNTHETIC staging`, `+998000000000`, tomorrow at
09:30, then return to Cabinet after linkage. Verify one reminder, menu
restoration and isolated teardown. A recovery receipt alone is not proof
that the button was installed.

If the #4251 native `link` phase fails, check **Lab onboarding last POST
outcome** in the job notices. The gateway keeps only fixed outcome names for
the exact onboarding POST in temporary memory. No body, URL, headers or client
identifiers are recorded. `no_submit_seen` means the gateway saw no completed
matching POST. `unavailable` means the diagnostic could not be read.
`accepted` means HTTP success only. Always require verified linkage and the
Cabinet audit. For `csrf`, `unauthorized` or `forbidden`, check session and
cookie handling without collecting launch data. For `validation`, compare
the synthetic fields with the request schema. Never replay a live POST to
investigate an uncertain result.

For PR #4271 patient-menu acceptance, use the bounded
`pr-4271-patient-menu` mode from the exact `codex/telegram-patient-menu` head.
The workflow verifies that PR #4271 is open, Ready for review, same-repository,
and at the dispatched SHA; it also verifies the feature head includes the
current `main`. The protected `staging-integrations` environment currently
allows `main` only. For this one run, add only `codex/telegram-patient-menu`
alongside `main`, then remove that exact temporary branch policy and verify
that `main` is the sole allowed branch again. Never replace the allowlist with
`*`, a pattern, or a pull-request rule, and do not change repository branch
protection. If the current environment policy cannot be read back or restored,
stop before dispatch or report the failed restoration and keep the environment
blocked.

For PR #4408 patient booking-request acceptance, use the bounded
`pr-4408-booking-request` mode from the exact
`codex/telegram-miniapp-booking-request-20261213` head. The workflow verifies
that PR #4408 is open, Ready for review, same-repository, mergeable, approved
by the Codex PR App on that exact full SHA, and based on the current `main`.
The reusable workflow and app checkout must both equal the reviewed SHA. The
protected `staging-integrations` environment currently allows `main` only.
For this one run, add only `codex/telegram-miniapp-booking-request-20261213`
alongside `main`, then remove that exact temporary branch policy and verify
that `main` is the sole allowed branch again. Never use a wildcard or change
repository branch protection. If the current environment policy cannot be
read back or restored, stop before dispatch or report the failed restoration.

The job starts a fresh PostgreSQL Compose volume and requires it to contain no
patient, Telegram link, appointment, or public booking request rows. It creates
one linked `SYNTHETIC-` patient, one public test doctor/service, a weekday
09:00–11:00 schedule, and a confirmed synthetic booking calendar. The fixture
creates no appointment. The bot token is passed only to the backend; no worker
or polling process starts. Before sending its one task-owned web-app button,
the job starts the token-free Telegram TLS relay and verifies an HTTPS/TLS
handshake from the isolated backend to `api.telegram.org:443`. If that probe
fails, the workflow stops before any Telegram API request. Once it passes, the
job checks the expected staging bot and approved private chat, confirms an
empty pending-update queue, and records the existing webhook URL. It never
calls `getUpdates`, changes the webhook, changes the bot menu, or clears the
queue. The task-owned message is deleted during cleanup.

Open the new `Открыть тестовую запись` button from `@kosmed_staging_bot` on
one test device. Choose the displayed synthetic doctor and service, select
the exact date and time shown in the run summary (Asia/Tashkent), and submit
the request. Do not enter a real name, phone, medical detail, or comment. The
job waits up to 25 minutes and verifies exactly one pending request and zero
appointments before confirmation. It then confirms that request through the
isolated staff API and verifies the request has exactly one linked appointment
and the expected submitted/confirmed audit events. A user-facing Mini App
success screen is required from the operator; the API/database evidence alone
does not prove that the patient saw the confirmation. After cleanup the job
rechecks the exact PR head, current App approval, and unchanged `main`. The
HTTPS ingress and isolated Compose stack are stopped and removed after the run.

The native menu job builds only the exact PR SHA in a fresh synthetic stack.
Startup failures report a fixed stage marker and only allowlisted Compose
service, state, exit code, OOM and health fields plus a fixed `error_class` to
the step log and summary. Error classes are `none`, `sysctl`, `permission`,
`mount`, `network`, `address_conflict`, `missing_resource`, and `other`; raw
Docker state errors are never emitted. The service allowlist is `postgres`,
`redis`, `backend`, `frontend`, `telegram-relay`, and `menu-webhook-proxy`.
Runtime logs and environment values are never collected.
It checks the Telegram bot and approved private chat from the backend process,
then reads getWebhookInfo; it stops unless the webhook URL is empty and the
pending-update count is zero. The bot token remains in the backend container.
No worker or polling process starts, and this check never calls getUpdates.
The backend reaches only api.telegram.org:443 through the relay's private
`api.telegram.org` service alias on the isolated internal Compose network; it
checks that DNS resolves privately and verifies the Telegram TLS handshake.
The relay itself connects to a pre-resolved Telegram address. The webhook
proxy has no Telegram token or public port and forwards only
allowlisted menu commands from the approved private chat. It replaces Telegram
profile fields with a synthetic name and removes usernames before forwarding.
Messages from any other chat, unsupported buttons, contacts and free text are
not forwarded; the proxy returns a retryable error and cleanup preserves any
pending updates. The public HTTPS route allows only the exact webhook POST.
After the route is verified, the backend sets a task-owned webhook with
allowed_updates limited to messages, one connection, and
drop_pending_updates=false. The isolated database stores the matching secret.
The operator sends /start in the approved private staging chat, verifies the
Russian menu, opens Settings, changes language to Uzbek, verifies the Uzbek
menu, and switches back to Russian. The workflow requires a newly recorded
successful bot reply after each action and checks the synthetic profile's
language transition. Do not share a phone number, contact, medical detail,
free-text response, or real patient record. Telegram's pending queue must be
empty; the visible menu labels still require the operator's confirmation.

The test checks canonical linkage and a signed cabinet access audit, closes
the HTTPS ingress, and processes one versioned synthetic reminder through
ARQ. The worker can reach Telegram through the fixed TCP relay. Record the
ARQ result, `reminder_sent_at`, a single receipt in the approved private
chat, and teardown. Inspect any ambiguous delivery before a rerun. The
Cloud evidence retains all its own checks and the native run only supplies
the missing Telegram reminder evidence.

### Verify Sentry canaries without asking the owner

1. Resolve the full tested Git SHA from the validated checkout, then take
   the exact frontend and backend event IDs from that run's evidence.
   Do not search by issue title, use the latest event in an issue, or reuse
   another run's IDs. If masking used separate events, track their IDs
   separately from delivery canaries.
2. Prefer an already authorized read-only Sentry connector for the two
   staging projects. If unavailable, use an already authorized dashboard
   session if the executor can access it. A Cloud send DSN permits ingest,
   not event reads; a separate executor may have a different authorized
   session. Do not assume those sessions are shared.
3. Open the exact project/event redirect:
   `https://sentry.io/organizations/kosmed-clinic/projects/<project-slug>/events/<event-id>/`.
   Use `kosmed-staging-frontend` or `kosmed-staging-backend`, as applicable.
   The redirect can resolve to the canonical exact issue event
   `/issues/<issue-id>/events/<event-id>/` on the organization domain.
   Confirm the returned event ID, project, `environment=staging`, and
   `release=<full tested SHA>` before declaring readback `PASS`.
4. For an authorized hosted masking check, inspect the exact event's JSON
   in place via its `JSON` link, if accessible. Confirm `user.email` and `extra.diagnosis` are
   absent and the synthetic exception value is `[REDACTED]`. Do not copy,
   export, screenshot, or paste payloads, raw field values, or headers.
   Report only field names and assertion outcomes. If only pre-transport
   masking can be inspected, report that separately; it is not hosted proof.
   UI-only inspection without exact field visibility is `PARTIAL`, not a
   hosted masking PASS.
5. HTTP 200 at ingest is only send-side evidence. A mismatched event,
   project, environment, release, or masking assertion is `FAIL` for that
   check. A 404 for the exact ID is `NOT_VERIFIED (404)`, not proof of
   deletion or an ingest failure. Missing authorization or inaccessible
   dashboard/JSON is `BLOCKED (read access)` for the affected check only.
   No event ID means `NOT_RUN` for readback. Never report a readback PASS
   based on ingest alone.

If no approved read path exists, do not block a separately authorized
send-only preflight or other independent checks. Do not resend, ask for
tokens, broaden access, or routinely ask the owner to open each event.
If a handoff is needed and an approved route to an authorized reviewer
exists, send only the following fields, one line per event. Otherwise
record the same handoff in the task result without interrupting the owner:

```text
project=<slug> event_id=<id> tested_sha=<full SHA> expected_env=staging
ingest=<status> readback=<status and reason> hosted_masking=<status and reason>
```

Delivery readback, pre-transport masking, hosted masking readback, and
full release admission remain separate results scoped to the tested SHA.

**Telegram:** `@kosmed_staging_bot` and the closed **KosMed Staging Alerts**
group are the designated test resources. The Cloud destination input is for
private worker delivery, not the group. In a fresh `final` task, verify the
configured staging bot and use a targeted `getChat` to confirm the expected
private destination without printing the ID. Provisioning is not permission to
send: use the private target only when explicit authorization covers that
recipient and test. Do not use `getUpdates` to find a recipient or verify
delivery, change the webhook, or guess a chat ID. Without a verified,
authorized destination, mark live delivery `BLOCKED` and continue checks
that do not send.

---

## Prerequisites

Before running any check below:

1. **Own isolated staging is up.** For a full pre-release run, follow the
   [Cloud staging instructions](#cloud-staging-integrations) and start the
   owned project using [`ops/compose.staging.yml`](../../ops/compose.staging.yml).
   Use an ignored env file with an explicit unique `COMPOSE_PROJECT_NAME`,
   synthetic credentials, and free non-production ports.

   For an explicitly approved WSL fallback on the Windows clinic host, use
   the launcher from the worktree containing the commit under test:

   ```powershell
   .\ops\scripts\wsl_staging.ps1 -Action Preflight -EnvFile ops/staging.env
   .\ops\scripts\wsl_staging.ps1 -Action Start -EnvFile ops/staging.env
   ```

   For long WSL validation, run the whole validation script through
   `-Action Session -CommandArgs @(...)`. `Start` keeps WSL alive only during
   startup. See [WSL_STAGING_SESSION.md](WSL_STAGING_SESSION.md) for the
   complete recipe.
2. **Migrations applied to that staging database** — the canonical staging
   backend entrypoint runs Alembic when `RUN_ALEMBIC_ON_START=1`. Confirm its
   successful readiness; do not run a host migration command with an implicit
   or production `DATABASE_URL`.
3. **Env vars set for that staging only** — at minimum `DATABASE_URL`,
   `SENTRY_DSN`, `SECRET_KEY`. Do not print secrets or resolved Compose config.
4. **Synthetic test users prepared** — seed only this project's synthetic DB
   using the documented fixture guards. Prepare normal Admin login and 2FA
   enrollment before Admin browser checks; do not bypass authentication.

If any prerequisite fails, stop and fix it. The checks below assume a
running staging environment. Record dependent checks as `NOT_RUN` if a
prerequisite is unavailable. PostgreSQL-required suites need an explicit
isolated local DSN and a fresh absolute-path JUnit report with no skips; a
timeout followed by skipped tests is not a passing PostgreSQL check. The
helper's strict PG mode runs only the audited effective-settings suite via
`RQ23A_PG_ADMIN_URL`; other fixture routing needs a separate audit. Environment
health and mount/image IDs do not establish the served frontend revision or
mark any of the ten checks below as completed.

---

## Check 0 — Doctor-linkage reconciliation (decision #13)

Blocked upgrade / blocked service is the expected outcome when
pre-existing data violates the linkage contract, so this check runs
BEFORE anything else.

### Run

```bash
cd backend
python scripts/reconcile_userless_active_doctors.py
```

### Expected output

- `OK: no active Doctor rows violate the linkage contract ...` — pass;
- `BLOCKED: N active Doctor row(s) ...` — the deployment must not serve
  until every listed row is resolved (link a live doctor-role User via
  AdminDoctors -> "Add doctor", or deactivate the Doctor profile; no
  deletion, no auto-link).

The canonical deployment entrypoint (`ops/backend.entrypoint.sh`) runs
this same check automatically after `alembic upgrade head` and refuses
to start uvicorn on violations. Break-glass override:
`ALLOW_ACTIVE_USERLESS_DOCTORS=1` (logged as a warning).

### If it fails

Operational failures (missing `DATABASE_URL`, unreachable DB) exit with
code 2 and also block — fix the environment before retrying.

## Check 1 — Sentry smoke test (frontend + backend)

**Purpose**: prove Sentry is receiving events from both frontend and backend.

**Why it matters**: without Sentry, you have zero visibility into production
errors. Patients see white screens, you see nothing.

For Codex Cloud, follow [Cloud staging integrations](#cloud-staging-integrations)
for `environment=staging` and exact-SHA release evidence. The local example
below uses a legacy test label and is not Cloud release evidence.

### Backend

```bash
cd backend
(
 : "${STAGING_SENTRY_DSN:?Set a dedicated staging-only Sentry DSN in this shell}"
 export SENTRY_DSN="$STAGING_SENTRY_DSN"
 export SENTRY_ENV=staging-validation-test
 python -c "
from app.core.sentry import init_sentry, capture_exception
init_sentry()
try:
    raise RuntimeError('staging validation smoke test - backend')
except RuntimeError as e:
    capture_exception(e)
print('Sent. Check Sentry dashboard in 10 seconds.')
"
)
```

`STAGING_SENTRY_DSN` must belong to the dedicated staging Sentry project. Do
not copy a production DSN into this variable or commit it to the repository.

**Expected**: console prints `Sent. Check Sentry dashboard in 10 seconds.`
Within 10 seconds, Sentry dashboard (https://sentry.io) → Issues should
show a new `RuntimeError: staging validation smoke test - backend`.

### Frontend

Build and serve the isolated staging frontend with `VITE_SENTRY_DSN` set to
the dedicated staging Sentry project. Do not deploy to Vercel for this check.

1. Open `http://127.0.0.1:<STAGING_FRONTEND_PORT>` in the browser, using the
   frontend port from this worktree's `ops/staging.env`
2. Open DevTools Console (F12)
3. Run: `setTimeout(() => { throw new Error("staging validation smoke test - frontend") }, 1000)`
4. Within 10 seconds, Sentry dashboard should show the new error

### If it fails

- **No event in Sentry**: check the dedicated staging `STAGING_SENTRY_DSN` is configured correctly
- **Backend "sentry-sdk not installed"**: `pip install -r backend/requirements-monitoring.txt`
- **Frontend "VITE_SENTRY_DSN is undefined"**: the isolated staging frontend was not built with its staging DSN
- **Network error**: Sentry ingest URL blocked by firewall

See `docs/runbooks/SENTRY_SETUP.md` section 9 for full troubleshooting.

---

## Check 2 — DR drill (backup restore)

**Purpose**: prove backups actually restore. A backup you've never restored
is a wish, not a backup.

**Why it matters**: if staging burns tonight, you need to restore from
backup. If restore doesn't work, you lose all patient data.

### Run

```bash
cd backend

# Create a backup first (if none exists)
python -c "
from app.services.backup_service import BackupService
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
import os
db = Session(create_engine(os.environ['DATABASE_URL']))
BackupService(db).create_backup(backup_type='validation_test')
print('Backup created.')
"

# Run the DR drill
python -m app.scripts.dr_drill

# Or with explicit backup file:
# BACKUP_FILE=/path/to/backup.dump python -m app.scripts.dr_drill
```

### Expected output

```
2026-07-04 12:00:00  INFO    dr_drill: Found 1 backup(s); using latest: backup_validation_test_20260704.db
2026-07-04 12:00:01  INFO    dr_drill: Dropping drill DB 'clinic_dr_drill' if exists...
2026-07-04 12:00:02  INFO    dr_drill: Creating fresh drill DB 'clinic_dr_drill'...
2026-07-04 12:00:03  INFO    dr_drill: Restoring backup_validation_test_20260704.db → clinic_dr_drill...
2026-07-04 12:00:10  INFO    dr_drill: Restore completed.
2026-07-04 12:00:10  INFO    dr_drill: Smoke testing restored DB...
2026-07-04 12:00:10  INFO    dr_drill:   users            → 5 rows
2026-07-04 12:00:10  INFO    dr_drill:   appointments     → 12 rows
2026-07-04 12:00:10  INFO    dr_drill:   services         → 8 rows
2026-07-04 12:00:10  INFO    dr_drill:   audit_log        → 47 rows
2026-07-04 12:00:10  INFO    dr_drill:   admin users      → 1
2026-07-04 12:00:11  INFO    dr_drill: ✅ Smoke test passed.
2026-07-04 12:00:11  INFO    dr_drill: Cleaning up drill DB 'clinic_dr_drill'...
2026-07-04 12:00:12  INFO    dr_drill: ✅ DR drill PASSED — backup is restorable.
```

Exit code 0 = pass. Exit code 1 = restore failed. Exit code 2 =
preconditions not met (no backup, no psql, etc.).

### If it fails

- **"pg_restore not found"**: install `postgresql-client` package
- **"ERROR: relation already exists"**: harmless warning (pg_restore --clean)
- **"Smoke test failed for tables: users"**: schema drift — run
  `alembic upgrade head` on the backup, then retry
- **"No admin user in restored DB"**: backup is incomplete; create admin
  before backing up

---

## Check 3 — AI feature flags kill-switch

**Purpose**: prove that the `ai_smart_template` flag intercepts its endpoint
before the route handler runs.

**Safety contract**: `generate-smart-template` is intentionally unavailable
and must remain so. With the flag enabled (or absent), it returns HTTP 503
with `detail.error=ai_feature_unavailable`; this check does not enable model
generation or produce clinical content. With the flag disabled, the gate must
run first and return HTTP 503 with `detail.error=feature_disabled` and
`detail.flag=ai_smart_template`.

### Preconditions

- Run this only against synthetic staging, never production.
- Obtain an admin bearer token through the normal authentication flow and
  complete the configured 2FA challenge. Do not disable or bypass 2FA. Use a
  doctor or admin bearer token obtained through the normal login flow for the
  endpoint probe. Keep tokens in shell variables or an approved secret store;
  do not paste them into logs or commit them.
- Confirm `GET /api/v1/admin/feature-flags/ai_smart_template` returns HTTP 200.
  If it returns 404, first confirm staging is pointed at the intended database,
  then run `python -m app.scripts.seed_ai_feature_flags` from `backend/` against
  that staging database and start this check again. The seeder creates missing
  flags with defaults; do not use `--reset` for this check.

### Run

Set `BASE_URL`, `ADMIN_TOKEN`, and `DOCTOR_TOKEN` from the authenticated staging
sessions described above, then run this Bash script. It records the current
flag value and restores that exact value on normal exit, failure, or interrupt.

```bash
set -euo pipefail
BASE_URL="${BASE_URL:-http://localhost:18001}"
: "${ADMIN_TOKEN:?Set an authenticated staging admin token (complete 2FA first)}"
: "${DOCTOR_TOKEN:?Set an authenticated staging doctor or admin token}"
FLAG_URL="$BASE_URL/api/v1/admin/feature-flags/ai_smart_template"
TOGGLE_URL="$FLAG_URL/toggle"
PROBE_URL="$BASE_URL/api/v1/emr/ai-enhanced/generate-smart-template?specialty=cardiology"
TMP_DIR=$(mktemp -d)
restore_flag() {
  if [[ -n "${ORIGINAL_ENABLED:-}" ]]; then
    curl -fsS -X POST "$TOGGLE_URL" -H "Authorization: Bearer $ADMIN_TOKEN" \
      -H 'Content-Type: application/json' \
      -d "{\"enabled\":$ORIGINAL_ENABLED,\"reason\":\"staging validation restore\"}" >/dev/null \
      || echo "ERROR: restore ai_smart_template=$ORIGINAL_ENABLED manually" >&2
  fi
  rm -rf "$TMP_DIR"
}
trap restore_flag EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

HTTP=$(curl -sS -o "$TMP_DIR/flag.json" -w '%{http_code}' \
  -H "Authorization: Bearer $ADMIN_TOKEN" "$FLAG_URL")
[[ "$HTTP" == "200" ]] || { echo "Cannot read flag state (HTTP $HTTP); stop."; exit 1; }
ORIGINAL_ENABLED=$(python -c 'import json,sys; print(str(json.load(open(sys.argv[1]))["enabled"]).lower())' "$TMP_DIR/flag.json")
[[ "$ORIGINAL_ENABLED" == "true" || "$ORIGINAL_ENABLED" == "false" ]] || { echo "Unexpected flag response; stop."; exit 1; }

probe() {
  local expected_error="$1" expected_http="$2" expected_flag="${3:-}" http body error flag
  http=$(curl -sS -o "$TMP_DIR/probe.json" -w '%{http_code}' -X POST "$PROBE_URL" \
    -H "Authorization: Bearer $DOCTOR_TOKEN" -H 'Content-Type: application/json' -d '{}')
  body=$(cat "$TMP_DIR/probe.json")
  error=$(python -c 'import json,sys; d=json.loads(sys.argv[1]).get("detail",{}); print(d.get("error", "") if isinstance(d,dict) else "")' "$body")
  flag=$(python -c 'import json,sys; d=json.loads(sys.argv[1]).get("detail",{}); print(d.get("flag", "") if isinstance(d,dict) else "")' "$body")
  printf 'HTTP %s, detail.error=%s, detail.flag=%s\n' "$http" "$error" "$flag"
  [[ "$http" == "$expected_http" && "$error" == "$expected_error" && ( -z "$expected_flag" || "$flag" == "$expected_flag" ) ]]
}

# Prove the enabled route remains intentionally unavailable; this makes no AI call.
curl -fsS -X POST "$TOGGLE_URL" -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' -d '{"enabled":true,"reason":"staging kill-switch validation"}' >/dev/null
echo 'Enabled flag: expect ai_feature_unavailable (endpoint stays disabled).'
probe ai_feature_unavailable 503

curl -fsS -X POST "$TOGGLE_URL" -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' -d '{"enabled":false,"reason":"staging kill-switch validation"}' >/dev/null
echo 'Disabled flag: expect feature_disabled (kill-switch intercepted first).'
probe feature_disabled 503 ai_smart_template
```

The `EXIT` trap restores the original flag state. Check the script output and
confirm restoration with `GET /api/v1/admin/feature-flags/ai_smart_template`.
If the shell is forcibly terminated before the trap runs, restore the captured
value manually through the admin feature-flags UI or toggle endpoint.

### Expected

- Enabled: HTTP 503, `detail.error=ai_feature_unavailable`.
- Disabled: HTTP 503, `detail.error=feature_disabled`,
  `detail.flag=ai_smart_template`.
- After the check: the flag's original enabled value is restored.

### If it fails

- **Enabled returns `feature_disabled`**: the flag was not enabled or the
  environment/database is not the intended staging target.
- **Disabled returns `ai_feature_unavailable`**: the gate did not intercept;
  inspect `backend/app/services/ai_feature_gating.py` and the route dependency.
- **Either response is not HTTP 503**: inspect the exact route and response;
  do not enable or deploy AI generation as a workaround.
- **Toggle returns 403**: complete admin authentication, including 2FA, and
  verify the account has the Admin role.

---

## Check 4 — AI safety contract (Playwright)

**Purpose**: prove AI endpoints always return `requires_doctor_confirmation: True`.

**Why it matters**: this is the only programmatic signal that AI output is a
suggestion. If it goes missing, AI output might get auto-saved to medical
records → patient harm.

### Run

```bash
cd frontend

# Set test credentials (must match dev_seed.py output)
export QA_DOCTOR_USERNAME=doctor@clinic.com
export QA_DOCTOR_PASSWORD=<doctor password>
export QA_ADMIN_USERNAME=admin@clinic.com
export QA_ADMIN_PASSWORD=<admin password>
export QA_REGISTRAR_USERNAME=registrar@clinic.com
export QA_REGISTRAR_PASSWORD=<registrar password>
# Use your project's chosen staging backend port, not production :18000.
export BACKEND_URL=http://localhost:18001

# Run the spec
npx playwright test e2e/ai-safety-guardrails.spec.ts --project=chromium
```

### Expected

```
Running 6 tests using 1 worker

  ✓  1 [AI Safety Guardrails] › EMR smart-template response includes safety_meta
  ✓  2 [AI Safety Guardrails] › EMR smart-suggestions response includes safety_meta
  ✓  3 [AI Safety Guardrails] › AI gateway analyze-complaints response is role-gated + safe
  ✓  4 [AI Safety Guardrails] › non-doctor role cannot call AI endpoints (403)
  ✓  5 [AI Safety Guardrails] › AI endpoints require authentication (401 without token)
  ✓  6 [AI Feature Flag Toggle (admin)] › disabling ai_smart_template returns 503 from endpoint

  6 passed (6)
```

### If it fails

- **Test 1-2 fail (no safety_meta)**: endpoint dropped `ai_safety_meta()` call —
  check `backend/app/api/v1/endpoints/emr_ai_enhanced.py`
- **Test 3 fails**: AI gateway not returning audit_id — check `ai_gateway.py`
- **Test 4 fails (registrar got 200)**: RBAC broken — check `require_ai_permission`
- **Test 5 fails (no auth)**: endpoint missing auth dependency
- **Test 6 fails (no 503)**: feature flag wiring broken — see Check 3

---

## Check 5 — arq worker + visit reminder

**Purpose**: prove arq worker processes jobs and visit reminders are sent.

**Why it matters**: without working arq, patients don't get reminders, data
retention doesn't run, scheduled reports don't generate.

### Run

**Automated pipeline proof (no real reminders sent):** with `ARQ_TEST_REDIS_URL`
or `REDIS_URL` set, the smoke script runs
`python -m app.scripts.arq_enqueue_process_check` — it enqueues a throwaway
`smoke_echo` job on a dedicated scratch queue (`arq:smoke-check`), processes it
with an in-process worker, verifies the result, and cleans up its keys. This
proves enqueue+process plumbing without touching real jobs or patient data.
### Isolated reminder delivery in Cloud (no live sends)

For release acceptance use the current checkout's staging backend image
after Compose has started the backend. With the `dc` array from the Cloud
setup above and the local PostgreSQL 17 and Redis 7 staging images, run

```bash
backend_image=$("${dc[@]}" images -q backend)
bash ops/scripts/check_staging_reminder.sh "$backend_image"
```

The check exports tracked sources from HEAD, creates fresh PostgreSQL and
Redis containers with loopback only and runs migrations there. Before the
first synthetic visit, a passwordless setup role and a separate NOLOGIN
financial function owner receive the canonical provisioning. After the
fixture is ready, setup login is disabled. A different worker login receives
only the existing restricted quote, read and reminder lease permissions.
The worker container receives only its own credential on stdin.

Require a zero exit status including teardown. The worker must see only
the selected visit, fail to update control rows, use the built-in
`MockSMSProvider` exactly once and leave one stamp, no claim and no queued
job. Stop on any failure. Do not grant access to encounters, relax RLS or
substitute the database owner. This check makes no external delivery and
does not satisfy Check 6. The separate manual path below requires a
provisioned staging database and dedicated, restricted worker.

### Manual check on a provisioned staging environment

```bash
# Terminal 1: start worker
cd backend
arq app.tasks.worker.WorkerSettings

# Terminal 2: enqueue a test reminder
# (Codex round 9: schedule_version is a REQUIRED producer argument — the
# worker rejects unversioned jobs. The version is built from the visit's
# date, time and reminder generation.
# Codex round 15, P1: this check creates its fixture through the APPROVED
# generator — `app.synthetic_seed.seed_staging_reminder_fixture()` — per
# the AGENTS.md synthetic-data policy (all staging/demo data MUST come from
# synthetic_seed.py or dev_seed.py; inline INSERTs are forbidden). The
# generator owns User → Doctor → Patient → Visit with SYNTHETIC markers,
# a unique per-run suffix and an appointment placed in the reminder window
# (now + 24h + 2min, expressed in CLINIC wall-clock), so the check never
# selects or consumes a REAL visit's reminder.
# Codex round 14, P2 (channel honesty): patients have NO telegram_id
# column, so _determine_best_channel() (telegram > pwa > phone) picks the
# PWA branch for a +998 synthetic phone — the generator returns the
# expected channel and the snippet passes it to enqueue_reminder.)
cd backend
python -c "
import asyncio

from app.synthetic_seed import seed_staging_reminder_fixture
from app.db.session import SessionLocal
from app.tasks import enqueue_reminder

async def main():
    db = SessionLocal()
    try:
        fixture = seed_staging_reminder_fixture(db)
        print(
            f\"Created SYNTHETIC staging-check visit id={fixture['visit_id']} \"
            f\"(suffix {fixture['suffix']})\"
        )
        print(f\"Expected delivery channel for this fixture: {fixture['expected_channel']}\")
        print(f\"Schedule version: {fixture['schedule_version']}\")
        job_id = await enqueue_reminder(
            visit_id=fixture['visit_id'],
            channel=fixture['expected_channel'],
            schedule_version=fixture['schedule_version'],
        )
        print(f'Enqueued job: {job_id}')
        print(f\"Cleanup suffix: {fixture['suffix']}\")
    finally:
        db.close()

asyncio.run(main())
"

# Watch Terminal 1 for log output (substitute the printed visit id):
# Expected: 'job.send_visit_reminder visit_id=<visit.id> channel=<expected>'
# Then: 'job.send_visit_reminder: visit <visit.id> reminded via <expected>'
# Or: 'job.send_visit_reminder: send failed for visit <visit.id>: <error>'
# (e.g. no PWA push credentials for the synthetic recipient — see Expected)
```

### Expected

- Worker logs show `task.enqueue.ok job_id=reminder:visit:<visit.id>:<expected>` (the synthetic visit id created by THIS run)
- Worker attempts to send via `NotificationService.send_confirmation_reminder`
- The delivery channel in the log MUST match the generator's printed `_determine_best_channel` priority: the +998 synthetic phone routes to `pwa`; `telegram` fires only for patients with actual Telegram linkage (not this fixture — see Check 6 for a real bot delivery)
- Delivered: `visits.reminder_sent_at` is set for the synthetic visit; failed: job retries 3x with 10s/60s/300s backoff, then gives up

### Cleanup (run after the check)

```bash
# Replace <suffix> with the printed cleanup suffix (unique per run).
cd backend
python -c "
from app.synthetic_seed import remove_staging_reminder_fixture
from app.db.session import SessionLocal

db = SessionLocal()
try:
    removed = remove_staging_reminder_fixture(db, '<suffix>')
    print(f'Removed staging reminder fixture: {removed}')
finally:
    db.close()
"
# A reminder job still sitting in Redis for a deleted synthetic visit is
# harmless: the worker logs 'visit <id> not found' and completes — the
# pipeline's idempotency contract covers missing visits by design.
```

### If it fails

- **"arq: command not found"**: `pip install arq>=0.26.0`
- **"Connection refused on redis:6379"**: verify your configured staging project;
  from its Windows worktree run
  `.\ops\scripts\wsl_staging.ps1 -Action Start -EnvFile ops/staging.env -NoBuild`.
  Do not use bare Compose commands or start another project's Redis.
- **"send failed: TELEGRAM_BOT_TOKEN not set"**: expected in dev; set token for prod
- **Job not picked up**: worker not running, or queue name mismatch

---

## Check 6 — Telegram bot delivery (optional, if used)

**Purpose**: prove Telegram bot actually sends messages to patients.

**Why it matters**: visit reminders are the primary patient-facing
notification channel. If bot is broken, patients miss appointments.

### Prerequisites

- A dedicated staging bot created for this environment; never reuse the
  production bot token
- The staging bot token is set as `TELEGRAM_BOT_TOKEN` in the untracked
  `ops/staging.env`, then the isolated staging backend and worker are recreated
  from that same env file
- No production bot token is saved in the staging database: a DB-configured
  token takes precedence over `TELEGRAM_BOT_TOKEN`
- A synthetic staging patient has linked the staging bot via mini-app and
  started a conversation with it
- Worker is running (Check 5)

Keep the token out of chat, commits, screenshots, shell history, and logs. Do
not enable shell tracing (`set -x`). Never run Compose from the production
checkout against staging until its project name and env file are confirmed.

### Run

```bash
# Run from a trusted staging host. Prompt for the token so it is not stored in
# shell history. Run from the repository root of the isolated staging checkout.
# Use the existing project name shown by `docker compose ls`; do not guess it.
(
set -e
trap 'unset STAGING_TELEGRAM_TOKEN' EXIT
read -rp "Existing staging Compose project name: " STAGING_COMPOSE_PROJECT
docker compose --project-name "$STAGING_COMPOSE_PROJECT" \
  --env-file ops/staging.env \
  -f ops/compose.staging.yml \
  up -d --build --no-deps backend worker
unset STAGING_COMPOSE_PROJECT

# Enter only the dedicated staging bot token.
read -rsp "Staging bot token: " STAGING_TELEGRAM_TOKEN; echo
export STAGING_TELEGRAM_TOKEN

# 1. Check bot identity without printing the token or full response.
python - <<'PY'
import getpass
import json
import os
import urllib.request

token = os.environ.get("STAGING_TELEGRAM_TOKEN") or getpass.getpass("Staging bot token: ")
request = urllib.request.Request(f"https://api.telegram.org/bot{token}/getMe")
try:
    with urllib.request.urlopen(request, timeout=15) as response:
        result = json.load(response)
except Exception:
    raise SystemExit("Telegram getMe request failed; inspect staging bot configuration without sharing the token") from None
if not result.get("ok"):
    raise SystemExit("Telegram getMe failed; inspect staging bot configuration without sharing the token")
bot = result["result"]
print(f"OK: is_bot={bot.get('is_bot')} username=@{bot.get('username', '')}")
PY

# 2. Send one test message only to the explicitly designated synthetic staging
# test chat. The prompt hides the chat ID; do not use a patient's real chat.
python - <<'PY'
import getpass
import json
import os
import urllib.parse
import urllib.request

token = os.environ.get("STAGING_TELEGRAM_TOKEN") or getpass.getpass("Staging bot token: ")
chat_id = getpass.getpass("Synthetic staging test chat ID: ")
body = urllib.parse.urlencode({"chat_id": chat_id, "text": "Staging Telegram delivery check"}).encode()
request = urllib.request.Request(
    f"https://api.telegram.org/bot{token}/sendMessage",
    data=body,
    headers={"Content-Type": "application/x-www-form-urlencoded"},
)
try:
    with urllib.request.urlopen(request, timeout=15) as response:
        result = json.load(response)
except Exception:
    raise SystemExit("Telegram test send failed; inspect staging configuration without sharing token or chat ID") from None
if not result.get("ok"):
    raise SystemExit("Telegram test send failed; inspect staging configuration without sharing token or chat ID")
print("OK: Telegram accepted the staging test message")
PY

# 3. Trigger a reminder for the synthetic, staging-linked patient via arq
# (Check 5 step 2); verify it arrives in that same synthetic test chat.
)
```

The staging DB must contain either no bot-token setting or the same dedicated
staging bot token. If a token was configured through Admin → Telegram settings,
verify it is the staging bot before testing; never copy a production token into
staging.

### If it fails

- **"Unauthorized"**: bot token invalid or revoked
- **"chat not found"**: patient hasn't started a conversation with the bot yet
  (Telegram requires user to /start the bot before bot can message them)
- **"Forbidden: bot was blocked by the user"**: patient blocked the bot —
  handle this case in `NotificationService._determine_best_channel`

---

## Check 7 — PII scrubbing (3 layers)

**Purpose**: prove PII is redacted in logs, Sentry events, and Python objects.

**Why it matters**: patient PII leaking to Sentry/logs is a legal incident
under Uzbekistan data protection law.

### Run

```bash
cd backend
python -c "
from app.core.pii_masker import mask_pii, mask_phone, mask_email, mask_name

# Test per-field maskers
assert mask_phone('+000000000000') == '•••000', mask_phone('+000000000000')
assert mask_email('synthetic@example.invalid').startswith('s'), mask_email('synthetic@example.invalid')
assert mask_name('SYNTHETIC CHECK') == 'S.C.', mask_name('SYNTHETIC CHECK')

# Test recursive mask_pii
patient = {
    'first_name': 'SYNTHETIC',
    'last_name': 'CHECK',
    'phone': '+000000000000',
    'iin': '00000000000000',
    'diagnosis': 'SYNTHETIC',
    'id': 42,
}
masked = mask_pii(patient)
print('Masked patient:', masked)
assert masked['first_name'] == 'S.'
assert masked['last_name'] == 'C.'
assert masked['phone'] == '•••000'
assert masked['iin'] == '[REDACTED]'
assert masked['diagnosis'] == '[REDACTED]'
assert masked['id'] == 42  # untouched

print('✅ All PII scrubbing tests passed.')
"
```

### Expected

```
Masked patient: {'first_name': 'S.', 'last_name': 'C.', 'phone': '•••000', 'iin': '[REDACTED]', 'diagnosis': '[REDACTED]', 'id': 42}
✅ All PII scrubbing tests passed.
```

### If it fails

- **"AssertionError"**: a field is not being scrubbed — add it to
  `PII_FIELD_PATTERNS` in `backend/app/core/pii_masker.py` (single source
  of truth for backend layers). If the field is also relevant to the
  browser surface, add it to `MEDICAL_PII_KEYS` in
  `frontend/src/services/sentry.ts`. The two lists are intentionally
  separate (frontend covers auth tokens + payment fields per BS-57).

### Public-site analytics through Nginx

Before enabling collection behind an Nginx config from this repo, run
`bash scripts/smoke_test_public_site_analytics_proxy.sh` from the release
checkout. Use an isolated Linux or WSL Docker environment with the
`nginx:1.27-alpine` image already available.

The probe checks successful forwarding and a controlled upstream failure
using synthetic requests. The collector's normal, trailing slash, and
encoded paths stay out of inherited access and error logs. The proxy
preserves the 502 response. Nearby API routes still produce their ordinary
access and upstream error entries.

The Nginx error-log exclusion applies after the collector location is
matched. Validate request parsing errors and external ingress separately.
The clinic's Windows production API uses Cloudflare Tunnel, so its HTTP
logging and monitoring settings require their own evidence.

---

## Check 8 — Pre-commit hooks installed

**Purpose**: prove local commits are checked before push.

**Why it matters**: CI catches issues, but pre-commit catches them BEFORE
you push — saving 5-10 min per CI run.

### Run

Run from the repository root in Bash (Git Bash on Windows). The negative tests
use a disposable detached worktree, so even an unexpected successful commit
cannot move `main` or include a probe file in your PR.

```bash
set -euo pipefail

# Install hooks (one-time after clone)
bash scripts/setup-dev.sh

# Verify hooks are installed
test -f "$(git rev-parse --git-path hooks)/pre-commit"

repo_root=$(pwd -P)
probe_dir=$(mktemp -d "$repo_root/.check8-probe.XXXXXX")
probe_dir=$(cd "$probe_dir" && pwd -P)
cleanup() {
  if [[ "$(dirname "$probe_dir")" != "$repo_root" ]]; then
    echo "Refusing to remove a worktree outside $repo_root" >&2
    return 1
  fi
  if ! git -C "$repo_root" worktree remove --force "$probe_dir" >/dev/null 2>&1; then
    rmdir "$probe_dir" 2>/dev/null || echo "Remove disposable worktree manually: $probe_dir" >&2
  fi
}
trap cleanup EXIT
git worktree add --detach "$probe_dir" HEAD >/dev/null
cd "$probe_dir"

# Generate a synthetic Telegram-shaped token at runtime; never use a real one.
python3 - <<'PY' > test_leak.py
import secrets
import string

bot_id = str(1000000000 + secrets.randbelow(9000000000))
alphabet = string.ascii_letters + string.digits + "_-"
secret = "".join(secrets.choice(alphabet) for _ in range(35))
print(f"TELEGRAM_BOT_TOKEN = '{bot_id}:{secret}'")
PY
git add test_leak.py
if git -c commit.gpgsign=false -c user.name=Check8 -c user.email=check8@example.invalid \
  commit -m "test: fake leak must be blocked" > commit.log 2>&1; then
  echo "FAIL: fake leak was committed" >&2
  exit 1
fi
grep -qiE 'gitleaks.*Failed' commit.log || {
  echo "FAIL: commit failed without a gitleaks rejection" >&2
  exit 1
}

git restore --staged -- test_leak.py
rm test_leak.py
printf 'def test_foo(): pass\n' > test_stray.py
git add test_stray.py
if git -c commit.gpgsign=false -c user.name=Check8 -c user.email=check8@example.invalid \
  commit -m "test: stray root test must be blocked" > commit.log 2>&1; then
  echo "FAIL: stray root test was committed" >&2
  exit 1
fi
grep -qiE 'Block test_.*repo root.*Failed' commit.log || {
  echo "FAIL: commit failed without a no-stray-root-tests rejection" >&2
  exit 1
}
echo "PASS: both hooks rejected the synthetic commits"
```

### If it fails

- **"pre-commit: command not found"**: `pip install pre-commit` then `pre-commit install`
- **Hooks not running**: check `.pre-commit-config.yaml` exists at root
- **Hook fails but commit goes through**: hooks not installed — re-run `pre-commit install`
- **Windows blocks a hook executable**: report Check 8 as blocked and resolve
  the application-control policy; a failed commit alone does not prove that
  gitleaks or the stray-file guard ran.

---

## Check 9 — Unit + contract tests

**Purpose**: prove backend test suite passes.

**Why it matters**: this is the bare minimum. If unit tests fail, the system
definitely doesn't work.

### Run

```bash
cd backend
pytest tests/unit/ -v --tb=short
pytest tests/integration/test_rbac_matrix.py -v  # RBAC contract
```

### Expected

- All tests pass
- 0 failures, 0 errors
- RBAC matrix covers all roles (Admin, Doctor, Registrar, Lab, Nurse, Cashier, etc.)

### If it fails

- Read the failing test output
- Most likely: schema drift, missing test fixture, or recent refactor broke contract
- Fix the test OR fix the code — do NOT delete or skip the test without understanding why

---

## Check 10 — Frontend build + unit tests

**Purpose**: prove frontend compiles and tests pass.

**Why it matters**: white screen on patient PWA = lost appointment.

### Run

```bash
cd frontend
npm ci
npm run lint:check    # 0 errors (warnings OK)
npm run build         # completes without error
npm run test:run      # 467+ tests pass
```

### Expected

- `lint:check`: 0 errors
- `build`: `✓ built in <30s`
- `test:run`: all test files pass, 0 failures

### If it fails

- **lint errors**: `npm run lint` (with --fix) to auto-fix
- **build errors**: usually missing import, broken JSX, or invalid env var reference
- **test failures**: read the assertion, fix the component or update the test

---

## Automated smoke test script

Runs all 10 checks in one command (some as wiring-only or reduced subsets —
each such check prints a NOTE stating exactly what it does **not** prove):

```bash
bash scripts/smoke_test_staging.sh
```

This script:
- Reads prerequisites from the shell environment (export `SENTRY_DSN` and
  `DATABASE_URL` first; it does **not** load `backend/.env` itself)
- Runs each check; missing prerequisites are counted as **skipped**, not failed
- Prints ✓ / ✗ / ⊘ next to each check
- Exits 0 if all runnable checks pass, 1 if any check fails
- Outputs a summary listing failed and skipped checks (incomplete coverage
  is reported explicitly)

See `scripts/smoke_test_staging.sh` for the implementation.

---

## When to run this runbook

Run **all checks** before:

- Production deploy
- Major refactor merge
- Database migration deploy
- Adding a new AI provider
- Changing auth/RBAC code
- After security incidents

Run **check 3 (kill-switch) + check 4 (safety contract)** before:

- Any change to AI endpoint code
- Any change to feature flag system
- Any change to RBAC

Run **check 2 (DR drill)** weekly (automated via `.github/workflows/dr-drill.yml`).

---

## What to do if a check fails

1. **Stop**. Do not deploy. Do not claim "it works".
2. **Read** the failure output carefully.
3. **Identify** root cause using the "If it fails" section for that check.
4. **Fix** the root cause (not the symptom).
5. **Re-run** the failing check.
6. **Document** the failure + fix in `docs/incidents/` if it was serious.
7. **Re-run the full runbook** before deploying.

---

## Agent contract

If you are an AI agent (Claude, Cursor, Codex, Aider, etc.):

1. **You MUST run this runbook** before claiming the system works.
2. **You MUST NOT write** "deployment complete" or "system verified" in any
   commit message, PR description, or chat response unless every check passed.
3. **You MUST report** which checks passed and which failed — do not generalize.
4. **You MUST NOT skip** checks you find inconvenient. If a check is broken,
   fix it or report it as broken.
5. **You MUST update** this runbook if you discover a new failure mode or
   add a new subsystem that needs validation.

Violating this contract undermines trust in the entire system. Patient safety
depends on honest reporting.

---

## Related files

| File | Purpose |
|---|---|
| `scripts/smoke_test_staging.sh` | Automated subset of this runbook (per-check coverage notes in its output) |
| `docs/runbooks/SENTRY_SETUP.md` | Sentry setup + troubleshooting |
| `docs/runbooks/CLINIC_BACKUP_RESTORE_REHEARSAL_RUNBOOK.md` | DR drill details |
| `backend/app/scripts/dr_drill.py` | DR drill implementation |
| `backend/app/scripts/seed_ai_feature_flags.py` | AI flag seeder |
| `frontend/e2e/ai-safety-guardrails.spec.ts` | AI safety contract tests |
| `.github/workflows/dr-drill.yml` | Weekly DR drill CI |
| `.github/workflows/ai-safety-guardrails.yml` | Nightly AI safety CI |
| `AGENTS.md` | AI agent rules (references this runbook) |
