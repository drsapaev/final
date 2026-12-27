# Agent Session Worktrees & Production Deploy

Operational mechanics for the **Multi-Session Worktree & Deploy Convention**
(see `AGENTS.md`). This host runs production (uvicorn :18000 → Cloudflare
Tunnel) from the same checkout agents work in, so the main tree is a
deploy surface, not a workspace.

## Rules (short form)

1. Production deploys only from the main tree (`C:\final`) on `main`,
   clean and synced with `origin/main`.
2. Sessions work in their own worktree; never switch branches in the
   main tree.
3. A session never needs to switch the main tree. Production-main synchronization
   may remain pending while independent isolated work continues.

## Isolated Linux staging on this host

The separate test environment runs in WSL2 Ubuntu 24.04 with Docker Compose
on this same Windows computer; it is not a VPS. Its executable configuration
is `ops/compose.staging.yml`. Run it from the worktree containing the commit
under test, not from an old staging worktree snapshot. The Compose project,
Postgres/Redis volumes, database credentials, and host ports must be separate
from production. Staging can be stopped between tests; check its state first
using the worktree's Windows-to-WSL launcher:

```powershell
.\ops\scripts\wsl_staging.ps1 -Action Preflight -EnvFile ops/staging.env
.\ops\scripts\wsl_staging.ps1 -Action Start -EnvFile ops/staging.env
```

Set an explicit unique `COMPOSE_PROJECT_NAME` in that ignored env file.
`Preflight` checks prerequisites before the first build and reports runtime
readiness `NOT_RUN`; use `Check` for an already-started healthy stack.
Use `-Action Session -CommandArgs @(...)` around the complete long-running
test/browser script, so the WSL keeper lasts until validation ends rather
than expiring after a fixed sleep. `Start` holds the keeper only during
startup. Stop only your project with `-Action Stop`. Full recipes, strict
PostgreSQL result checks, and recurring failure handling are in
[WSL_STAGING_SESSION.md](WSL_STAGING_SESSION.md). Do not shut down the shared
distribution or fall back to legacy host staging on production's port.

### Staging lifecycle contract (mandatory)

Every Compose project started from `ops/compose.staging.yml` is an
**ephemeral test environment**, not a deployment. The historical failure
mode this prevents: creation is automated and per-PR isolated, but
teardown was optional, so forgotten stacks accumulated (containers +
volumes + ~2.4 GB of project images per run), re-occupied the standard
18001/18080/55432 contour through `restart: unless-stopped`, and blocked
the next validation session. The contract:

1. **Create** with a unique `COMPOSE_PROJECT_NAME` and the lifecycle
   labels (`CLINIC_OWNER`, `CLINIC_EXPIRES_AT`) from the compose file.
   The canonical launcher requires a specific owner and a timezone-aware ISO
   expiry (e.g. now + 4 hours, at most 7 days). Keep the same owner/expiry
   until teardown; matching resource labels are checked before deletion.
2. **Validate.** If a failure needs the live stack preserved, set
   `KEEP_STAGING=1` and record it in the task checkpoint; this is the
   ONLY accepted reason to leave a stack running.
3. **Teardown is mandatory.** The canonical `Session` now removes its verified
   project's containers, networks, volumes and local images automatically
   after successful validation, and verifies that no project-labeled
   containers, volumes or networks remain. Failed `Start`/`Session` attempts
   also clean up once the exact project and its owner/expiry labels are
   verified, unless `KEEP_STAGING=1` was explicitly requested for failure
   diagnosis. Thus later public-origin or Linux-storage validation failures
   do not leave verified resources behind. A successful run is removed even
   if that variable was inherited. Ownership conflicts or WSL session loss
   stop cleanup and must be reported as teardown `NOT_RUN`.
   A successful `Start` alone leaves teardown pending; continue with `Session`.

   For preserved failures or older launchers, confirm the exact project and
   ownership before explicitly running:

   ```powershell
   powershell -File scripts/staging_down.ps1 -ProjectName <name> [-EnvFile ops/staging.env]
   ```

   This runs `docker compose down -v --remove-orphans --rmi local`
   (containers, networks, named volumes, locally built images) and refuses
   to run while `KEEP_STAGING=1` is set unless `-Force` is passed.
   `Stop` is only a temporary stop and retains data/images. Shared BuildKit
   cache is outside project teardown; inspect and review its retention
   separately. Linux deletion and Windows VHDX compaction are separate steps.
4. **Disposable test containers** (scratch PostgreSQL for PG-backed tests)
   always run with `--rm`, or are removed in the test's own teardown.
5. **Session-start/end GC** sweeps forgotten leftovers — it removes ONLY
   resources labeled `clinic.lifecycle=ephemeral` whose
   `clinic.expires_at` has passed; unlabeled resources are never touched,
   and there is deliberately no global `docker system prune`:

   ```powershell
   powershell -File scripts/staging_gc.ps1 -DryRun   # list
   powershell -File scripts/staging_gc.ps1           # remove expired
   ```

   A stack with no `CLINIC_EXPIRES_AT` is report-only (KEEP) — set the
   label when starting a stack so GC can eventually reclaim it.

Both scripts detect whether `docker.exe` exists on Windows PATH and
otherwise wrap `wsl -d Ubuntu-24.04 -- docker`, converting paths.

Current local staging uses backend `127.0.0.1:18001`, frontend
`127.0.0.1:18080`, and a loopback-bound Postgres port. Windows production uses
backend `:18000`. Compose binds the staging Postgres, backend, and frontend
host ports to `127.0.0.1`; the app ports are not available to LAN clients.
Set `STAGING_BACKEND_PORT=18001` (or another free port) and
`STAGING_POSTGRES_HOST_PORT` explicitly in the untracked staging env file before
starting Compose. The sample Postgres port is `15432`; the current local
staging contour may use `55432`. Keep the sample's public host, base URL,
WebSocket URL/host, and CORS origins aligned with the loopback frontend address
and its selected port. Check the effective project name and port bindings with
the helper's compact result, then check staging backend health at
`http://127.0.0.1:18001/api/v1/health`. The helper also checks access from
Windows through WSL forwarding. Do not print the env file or interpolated
Compose configuration into logs because it contains secrets.

Use synthetic staging fixtures only. Never restore or copy production
patient data into this environment. Role-by-role checks live in
`docs/runbooks/LOCAL_STAGING_ACCEPTANCE_RUNBOOK.md`; the full pre-deploy
checklist remains `docs/runbooks/STAGING_VALIDATION.md`.

## Session worktree setup

```powershell
cd C:\final
git worktree add C:\final\_wt_<topic> -b <branch> origin/main
cd C:\final\_wt_<topic>
```

- In Codex, default branch names use `codex/<topic>`; honor an explicit user branch choice.
- `_wt*/` is gitignored; scratch files (profiles, dumps, PR bodies) stay
  inside your worktree.
- `/.scratch/` and `/.gate_artifacts/` are generated-only roots ignored in each
  checkout. Preserve foreign artifacts already present; never put tracked code
  or required durable evidence there. Other untracked paths still block deploy.
- Fetch `origin` before selecting the base. A dirty or stale production tree is
  not a prerequisite failure for creating or using a clean session worktree.

## Running backend tests from a worktree

The worktree has no `.venv`. Point the launchers at the main tree's
interpreter (same app, same dependency set):

```powershell
cd C:\final\_wt_<topic>
$env:REPO_PYTHON = 'C:\final\backend\.venv\Scripts\python.exe'
.\scripts\run_backend_pytest.ps1 tests\test_something.py
```

Alternatively, junction the venv into the worktree (read-write — installs
affect production, so prefer `REPO_PYTHON`):

```powershell
cmd /c mklink /J C:\final\_wt_<topic>\backend\.venv C:\final\backend\.venv
```

The launcher derives the repository root from its own path: always use the
worktree's script, even when reusing the main tree's interpreter. Do not
install packages into the production venv. PostgreSQL-required tests need an
explicit isolated DSN and fresh results with no skipped cases. The helper's
strict `Session -PgAdminEnv RQ23A_PG_ADMIN_URL -Junit <absolute-path>` mode runs
only its audited effective-settings suite. Other fixtures need separate
connection-routing audit; see `WSL_STAGING_SESSION.md`.

Frontend checks: junction `frontend\node_modules` the same way if dependencies
match, or install dependencies in the worktree. Run checks from the worktree.

## PR flow from a worktree

Standard cyclic workflow (`AGENT_CYCLIC_WORKFLOW.md`): branch from fresh
`origin/main`, small scope, evidence in the PR body, green CI, merge.
Squash-merge is the repo default.

## Synchronizing production main after your merge

Inspect the checkout's branch, tracked/untracked status and evidence of another
session's operation before synchronization. Do not ask for another confirmation
when existing authorization and a clean, idle checkout already permit the
action. Do not switch branches, stash, move or delete another session's work.
If synchronization is unsafe, record it as pending and continue authorized
implementation and validation in a fresh isolated worktree.

Read-only inspection:

```powershell
cd C:\final
git branch --show-current      # must already be main for production operations
git status --porcelain         # must be empty, including ordinary untracked files
git rev-list --left-right --count HEAD...origin/main
```

For an authorized production update, use `scripts/deploy_restart.ps1 -Deploy`:
it holds the production mutex, checks the tree, fetches and fast-forwards before
the guarded migration/restart sequence. The operator must observe the deployment
window below; the script does not enforce it. A clean git status alone does not grant deployment authorization or prove
that no other operation is active. For synchronization without deployment, use
`git pull --ff-only origin main` only when the clean main checkout is known idle
and the action is authorized. Never use `git switch main` as a recovery shortcut.

When adopting a reviewed ignore-rule change for the first time, the old
checkout may still report only `?? .scratch/` and `?? .gate_artifacts/`.
Do not wait indefinitely for those generated files to disappear. An already
authorized sync of an idle `main` may proceed with `git merge --ff-only origin/main`
after fetching and confirming all of the following: there are no tracked
changes, every untracked path is under those exact reserved roots, the fetched
ignore rules reserve both roots, neither the current index nor the incoming
diff tracks any path inside them, and `HEAD` is an ancestor of `origin/main`.
Inspect actual untracked paths with `git ls-files --others --exclude-standard`,
the index with `git ls-files -- .scratch .gate_artifacts`, and incoming paths
with `git diff --name-only HEAD..origin/main -- .scratch .gate_artifacts`.
Preserve the files and let Git refuse any collision. Any other dirt, divergence
or uncertain operation ownership stops this sync. Then rerun normal cleanliness
checks; this exception permits only that initial fast-forward, never a deploy
with a dirty tree. Do not use force, autostash, deletion or local blanket
excludes to bypass the production guard.

If another task owns tracked changes or ordinary untracked files, or the
checkout is not on `main`, stop only that production-checkout operation. Record its exact prerequisite and resume
independent work from current `origin/main`; do not wait for another chat to
finish when a safe isolated path exists.

## Production deploy / restart

Always through the guard script (refuses to deploy anything but merged
`main` from a clean synced main tree):

```powershell
C:\final\scripts\deploy_restart.ps1 -CheckOnly   # guards only, no restart
C:\final\scripts\deploy_restart.ps1 -Deploy      # authorized sync, migrations, restart
C:\final\scripts\deploy_restart.ps1 -Deploy -ExpectedRevision $reviewedSha
```

The script verifies branch == `main` and a clean tracked/untracked tree.
`-Deploy` fetches and fast-forwards `main` when behind, then applies pending
migrations before starting the runtime. No arguments also selects `-Deploy`;
it is not a restart-only invocation. `-CheckOnly` fetches remote refs and checks
the branch, cleanliness and synchronization without updating checkout files or
restarting. The production mutex covers the sequence.

For a deploy with migrations, the script checks `backend/alembic.ini` and
`backend/alembic/env.py`, then runs the following from `C:\final\backend`
before stopping the listener on :18000. The command can also be used on
its own to check the selected interpreter without connecting to the database.

```powershell
.\.venv\Scripts\python.exe -I -B -m alembic -c alembic.ini --version
```

A missing file, failed launch, nonzero exit or unexpected version response
aborts the deploy with the listener untouched. A completed Git fast-forward
remains in place. Verify the selected checkout and venv before retrying.
The probe checks CLI availability only. Database credentials, connectivity
and revision compatibility require separate release checks.

After confirming the listener is stopped, the script runs the same command
with `upgrade head` in place of `--version`. If that fails, keep the service
stopped pending operator review. Never skip migrations to clear a failed
probe. Neither `-RestartRuntime` nor `-CheckOnly` invokes Alembic.
On success, the script starts a detached uvicorn from `backend\.venv` with
a hidden window, then polls `/api/v1/health` (90s budget).

Set `$reviewedSha` to the full commit tested in release staging. With
`-ExpectedRevision`, a different fetched main stops the deploy before
fast-forward, stopping the listener, or running migrations. The new loopback
listener must report `db: "ok"` and the selected Git SHA in `revision`.

The common Uvicorn launcher records the revision when Git can verify a clean
`main` checkout. The health response omits `revision` when the launcher
cannot establish it. `-RestartRuntime` uses the existing liveness signal.
Use the authorized idle synchronization procedure above to install the updated
guard before the first invocation with `-ExpectedRevision`. A deploy script
loaded before a fast-forward continues with its original checks for that
invocation. After rollout, independently read `/api/v1/health` over loopback
and at the API's public origin and compare both revisions with the selected SHA.

Deploy window: after clinic hours (~18:00+) unless the operator says
otherwise. A restart drops active sessions — doctors/cashiers get kicked
to login.

### Automatic frontend switch for finalclinic.fyi

Keep automatic production domain assignment **off** in Vercel. Every
`main` push, including a backend-only change, should produce a staged
production build. A push alone cannot release it. The external hourly
ChatGPT task **Автопубликация finalclinic.fyi** uses the connected GitHub
and Vercel accounts. The clinic host needs no Vercel token.

Before the first release, install the updated launcher and verification
scripts using the authorized idle sync above. An old, already loaded
`deploy_restart.ps1` cannot emit a release receipt. Complete staging and
[candidate acceptance](../plans/2026-12-19-kosmed-public-site-completion-plan.md)
**before** authorizing the pinned deploy. Confirm that the Windows venv
reproduces the committed OpenAPI schema. Even a dependency change can
alter field constraints. This workflow does not enable public booking.

From the authorized production checkout, use the existing command:

```powershell
.\scripts\deploy_restart.ps1 -Deploy -ExpectedRevision $reviewedSha
```

1. After `upgrade head` and verified startup, the launcher retains the deploy
   lock while `verify_frontend_release.py` reads the clinic database's
   Alembic heads through the same environment. Exactly one head must match
   the checkout. A restart, unpinned deployment or skipped migrations
   cannot issue a receipt.
2. Fresh loopback and public API challenges must reach the same process
   at the reviewed SHA. Its generated OpenAPI digest must match
   `backend/openapi.json` at that SHA, ignoring only top-level `info` and
   `servers`. The helper atomically writes a local, ignored
   `.scratch/runtime/frontend-release.json` valid for that instance for
   24 hours. An API restart invalidates it. Do not copy or edit receipts.
   A failed check leaves a healthy API running and holds the frontend.
3. The task reads `/api/v1/health?frontend_release=<32 random lowercase hex digits>`
   on `api.finalclinic.fyi`. Only a fresh echo with `ready=true` qualifies.
   It checks the existing direct alias and the production Git deployment
   of `drsapaev/final` in Vercel project `v0-final`. From an isolated clean
   checkout at the API SHA with full history and read-only GitHub CLI
   access, run the gate before smoke and immediately before assignment:

   ```sh
   python3 -I -B scripts/check_frontend_cutover.py --candidate "$api_sha" --live "$live_sha" --alias-updated-ms "$alias_updated_ms"
   ```

   The alias timestamp comes from Vercel `get_alias.updatedAt`. Both
   calls must exit zero with identical JSON. The gate checks forward
   ancestry, the exact successful Unified main push including API parity,
   the checked-in schema and a fresh live receipt. Never substitute the
   latest build. A later alias change, including rollback, consumes a receipt.
4. Confirm the candidate `/sw.js` build SHA and anonymous RU/UZ and clinic
   routes. Recheck both deployment IDs and the unchanged alias immediately
   before assigning **only** `finalclinic.fyi`. Verify the alias, served SHA,
   API and anonymous routes after propagation. On confirmed failure restore
   only the previous verified deployment if the new assignment still owns
   the alias. Never overwrite a concurrent reassignment.

To hold future switches, pause the external task and check for an active
run before intervening. Missing checks, expired evidence or unavailable
integrations must leave the domain in place. Investigate the hold and use
a newly authorized pinned rollout when a new receipt is needed.

### Trusted capability-owner allowlist

Capability migrations (`0107_all_free_requests`, `0112_doctor_price_context`,
`0120_all_free_decision_capability`) fail closed unless the application schema
is owned by a NOLOGIN role (or a superuser) and every non-superuser login member
of that owner is explicitly allowlisted. On a host where the runtime login role
is such a member, put the reviewed list in `backend/.env`:

```text
TRUSTED_CAPABILITY_OWNER_MEMBERS=["<runtime_login_role>"]
```

Alembic passes the value as the `trusted_capability_owner_members` context
option; the migration still validates every name, role attributes and
membership and raises when they do not match. When the setting is empty,
behaviour is unchanged and `-x capability_owner_members=...` remains the
manual fallback. Never list `public`, `anon` or `authenticated`, and never
grant schema `CREATE` to a role outside the owner.

## Nightly functional smoke

The Windows task `ClinicNightlyFunctionalSmoke` runs
`scripts/run_nightly_smoke.cmd` from the production checkout. The wrapper
pins `SMOKE_MODE=safe` for its child process. Check the exit code and the
timestamped results under `output/nightly_smoke`. A worktree rehearsal
does not update the scheduled copy.

- **Production** requires successful synthetic logins, a linked inactive
  doctor profile, and a populated registrar roster containing neither its
  user ID nor its doctor ID. The four clinical writes are skipped. An active
  test doctor, a placeholder profile, a failed lookup, an empty or malformed
  directory or a visible synthetic doctor fails the check.
- **Isolated staging** uses an explicit `SMOKE_MODE=deep` invocation of
  `scripts/nightly_functional_smoke.py` with synthetic credentials and an
  isolated target. The linked doctor must be active. Exactly one roster
  entry must match both identities before any clinical write.

On failure, inspect the login, profile and directory results separately.
Do not publish a test doctor, run `ensure_smoke_users.py` on production,
or enable deep writes to clear a production failure. Keep clinical
payloads and account identifiers out of incident reports.

## Historical note

Before this convention (2026-09-01) two sessions shared the main tree:
branch switches under a live session caused phantom file reverts, a PR
branch carried another session's feature commits, and a restart could
have deployed an unmerged feature branch. The worktree rule exists
because of that afternoon.
