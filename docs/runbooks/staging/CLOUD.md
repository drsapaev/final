# Isolated staging setup

Use the [selection rules and required outcomes](../STAGING_VALIDATION.md) first. These setup instructions apply to isolated staging checks. Never start integrations from an archived dispatch recipe.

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

#### Required browser booking phase in Cloud

Use a **separate fresh Compose project** for browser booking in every full run.
Keep the general checks on their original project. The general migration owner
cannot serve booking writes. A GitHub baseline pass alone does not test login
or registrar decisions. Never add temporary grants to make a test pass.

In a clean subshell prepare a new private staging env as above, with distinct
loopback ports, POSTGRES_USER=clinic_web_seed, POSTGRES_DB=clinic_web_staging,
a fresh hex POSTGRES_PASSWORD, and STAGING_WEB_PASSWORD generated with
`openssl rand -hex 32`. Keep SENTRY_DSN, TELEGRAM_BOT_TOKEN and TEXTBEE_API_KEY
empty for this bootstrap. Unset inherited overrides. Do not enable TESTING.
Set APP_VERSION and VERCEL_GIT_COMMIT_SHA to HEAD. Repeat the overlay, dc array
and build steps above, **stopping before the first backend startup**.
Use the following sequence in that shell with tracing disabled.

```bash
set -euo pipefail
set +x
sha=$(git rev-parse HEAD)
web=("${dc[@]}" -f ops/compose.staging.booking.yml)
trap '"${web[@]}" down -v --remove-orphans --rmi local' EXIT
"${web[@]}" config --quiet
"${dc[@]}" up -d --wait postgres redis
prepare() { "${dc[@]}" run --rm -T --no-deps backend "$@"; }
prepare /bin/bash /entrypoint.sh --prepare-only
prepare python -m app.synthetic_seed --count-patients 8 --count-visits 0 --confirm-synthetic-seed
# Password must be a single unquoted hex value in the private file.
sed -n 's/^STAGING_WEB_PASSWORD=//p' "$STAGING_ENV_FILE" |
  "${dc[@]}" run --rm -T --no-deps \
    -v "$PWD/scripts:/review/scripts:ro" \
    -v "$PWD/backend/alembic/versions:/review/backend/alembic/versions:ro" \
    backend python /review/scripts/provision_staging_web_booking.py "$sha" setup-browser
# Prepare synthetic identities and loopback-only SMS simulator before startup.
"${web[@]}" up -d --no-build --wait backend frontend
```

Use only one-shot, unpublished fixture jobs for seeding. Bind the generated
synthetic-web-patient account to a test-only phone and set a generated
registrar password through the normal password hasher. Use an isolated SMS
simulator for synthetic login only. No real credentials or production traffic.
Use a restricted reminder/outbox job separately per Check 5. Keep the shell
open through browser checks. Verify the effective API role is staging_web_booking
without superuser, BYPASSRLS or patient UPDATE and check the served SHA.
Before booking, sign in as the synthetic registrar. Require HTTP 200 from
`/api/v1/registrar/{tabs,departments,services,queues/today,doctors}` individually.
Check the browser database for denied statements, including startup. The
background lab monitor can issue SELECT, but RLS must still expose no clinical
rows on this booking-only database. Do not add manual grants.
Exercise both booking modes, reload, resubmit, registrar inbox and confirmation
on this API. Fail if any request returns 503 or an unexpected 500. Check
teardown as above. The setup phase used by GitHub retains its smaller grants.

#### Staging frontend artifact

The GitHub staging frontend artifact workflow takes the dedicated frontend DSN
from `staging-integrations`. It verifies the destination and checks the
compiled release before publishing the artifact. Use an artifact from the
exact release with these checks. Pulling an existing artifact into Compose
keeps the Sentry release and destination that were compiled into it. The
browser canary and Sentry project readback are still required.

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

## Prerequisites

Before running environment-dependent checks:

1. **Own isolated staging is up.** For a full pre-release run, follow the
   [Cloud staging instructions](#cloud-staging-integrations) and start the
   owned project using [`ops/compose.staging.yml`](../../../ops/compose.staging.yml).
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
   startup. See [WSL_STAGING_SESSION.md](../WSL_STAGING_SESSION.md) for the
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

If a prerequisite fails, stop the dependent check and fix the prerequisite. Continue independent checks. Record dependent checks as `NOT_RUN` if a
prerequisite is unavailable. PostgreSQL-required suites need an explicit
isolated local DSN and a fresh absolute-path JUnit report with no skips; a
timeout followed by skipped tests is not a passing PostgreSQL check. The
helper's strict PG mode runs only the audited effective-settings suite via
`RQ23A_PG_ADMIN_URL`; other fixture routing needs a separate audit. Environment
health and mount/image IDs do not establish the served frontend revision or
mark any acceptance check as complete.

### GitHub-hosted staging baseline

The **Isolated cloud staging baseline** workflow runs on PRs and pushes to
main on a disposable Ubuntu runner, with no integration secrets. It validates
the checked-out SHA through the backend and service worker, migrations,
isolated synthetic PostgreSQL data, Nginx API routing, and Compose cleanup.
For web booking, `scripts/cloud_staging_baseline.sh` first runs the staging
entrypoint with `--prepare-only` in a one-shot job without published ports.
Only disposable setup jobs use the database owner. After Alembic, linkage
reconciliation, admin bootstrap and the eight synthetic patients, the job
provisions a separate API login and the booking lock capability. The
`ops/compose.staging.booking.yml` overlay is specific to this fixture. Start
only the services selected by the script. It does not provision a staff or
integration worker. Never apply these grants to an existing database.

The probe uses a short-lived pre-authenticated synthetic patient session
over container-local HTTP. For each mode it saves an attempt, submits,
checks the Redis response and replaces the API container while retaining
PostgreSQL and Redis. It verifies an identical replay, a 409 for a changed
body, recovery deletion and replay audit counts. The registrar request stays
pending without reserving a slot. Direct booking adds exactly one scheduled
20-minute appointment. The API must have no patient UPDATE privilege.
The exit trap removes the entire isolated project including its volumes.
A failure requires investigation and a fresh run. This probe does not check
OTP, staff processing, notification delivery or a production role rollout.

The existing Gate D workflow is independent. A baseline PASS is not a release
admission: full smoke and external delivery remain explicitly NOT_RUN.

## Sentry smoke

## Check 1 — Sentry smoke test (frontend + backend)

**Purpose**: prove Sentry is receiving events from both frontend and backend.

For Codex Cloud, follow [Cloud staging integrations](#cloud-staging-integrations)
for `environment=staging` and exact-SHA release evidence. The local example
below uses the staging environment and the checked-out release SHA.
A local event is not Cloud release evidence; verify the exact event in its staging project.

### Backend

Run from the root of the isolated staging checkout. The environment supplying
the DSN must be authorized for synthetic sends to the staging backend project.

```bash
(
 set -eu
 : "${STAGING_SENTRY_DSN:?Set a dedicated staging-only backend Sentry DSN}"
 export SENTRY_DSN="$STAGING_SENTRY_DSN"
 export SENTRY_ENV=staging
 export APP_VERSION="$(git rev-parse HEAD)"
 cd backend
 python - <<'PYTHON'
import sentry_sdk
from app.core.sentry import init_sentry

init_sentry()
event_id = sentry_sdk.capture_exception(
    RuntimeError("SYNTHETIC staging validation smoke - backend")
)
if not event_id:
    raise SystemExit("No backend event ID; check the staging Sentry SDK config")
sentry_sdk.get_client().flush(timeout=15)
print(f"Backend event ID: {event_id}; verify receipt in the staging project")
PYTHON
)
```

Find the exact event ID (not just the issue title) in
[kosmed-staging-backend](https://kosmed-clinic.sentry.io/projects/kosmed-staging-backend/).
Verify `environment=staging` and `release=<tested full SHA>`. Printing an ID
or flushing the SDK is not evidence of receipt.

### Frontend

Build and serve the isolated frontend with the frontend project's
`VITE_SENTRY_DSN`, `VITE_SENTRY_ENV=staging`, and `VITE_APP_VERSION` set to
the full tested SHA in the **Vite build environment**. Do not deploy to Vercel.
For a staging Compose build, set both `APP_VERSION` and
`VERCEL_GIT_COMMIT_SHA` to the same full, lowercase checked-out commit SHA
in the staging env file. These settings identify the Sentry release and the
service worker build, respectively. The builder validates the format of both
values when the build SHA is supplied; it does not enforce equality. For
an exact-release acceptance run, verify the Sentry event release and the
service-worker source separately against their expected SHAs. For a prebuilt
artifact, verify the values embedded at build time; setting environment
variables on Nginx cannot change them. If either value is missing or differs
from its expected value, report verification as `BLOCKED`, not PASS.

In published Cloud, launch the Python Playwright canary from the repository
root with the runner's HTTPS proxy. Chromium does not reliably inherit the
shell proxy. Keep localhost direct and preserve the runner's trusted CA.
Use only the synthetic canary in this browser. Never print launch options,
put proxy credentials in a build, disable TLS checks, or replay an envelope.

```python
from ops.scripts.prepare_cloud_staging import sentry_browser_options

# Inside async_playwright() as playwright, before the first navigation
browser = await playwright.chromium.launch(**sentry_browser_options())
context = await browser.new_context(service_workers="block")
```

Check the served revision via the service worker source URL. Verify reachability
of the dedicated frontend ingest host with a credential-free HTTPS GET before
triggering the error. Any HTTP response proves transport only. If the connection
fails, diagnose the runner proxy and CA first. Do not consume a canary on a
known broken route. Require the browser's own POST and hosted readback below.

1. Open the isolated loopback frontend in a fresh browser context with no
   real patient or user data. Confirm the service-worker SHA.
2. In DevTools Network, watch the Sentry envelope request for the error. In
   Console, run: `setTimeout(() => { throw new Error("SYNTHETIC staging validation smoke - frontend") }, 1000)`.
3. Record only the error event's `event_id` from its envelope, not the URL,
   full payload, screenshot or HAR. Distinguish the error from telemetry
   such as pageload or trace events.
4. Find the exact ID in
   [kosmed-staging-frontend](https://kosmed-clinic.sentry.io/projects/kosmed-staging-frontend/)
   and verify `environment=staging` and `release=<tested full SHA>`. Record
   the outcome for each project separately. Only mark receipt PASS when the
   event is present with the expected values.

### If it fails

- **No event in Sentry**: check the dedicated staging `STAGING_SENTRY_DSN` is configured correctly
- **Backend "sentry-sdk not installed"**: `pip install -r backend/requirements-monitoring.txt`
- **Frontend "VITE_SENTRY_DSN is undefined"**: the isolated staging frontend was not built with its staging DSN
- **Network error**: Sentry ingest URL blocked by firewall

See `docs/runbooks/SENTRY_SETUP.md` section 9 for full troubleshooting.
