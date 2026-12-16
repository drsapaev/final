# CLINIC_HOST_AVAILABILITY_RUNBOOK

**Single-origin reality:** `api.finalclinic.fyi` terminates on ONE Windows host
(`C:\final`). Cloudflare/Vercel/Supabase are external, but the API itself is
only as available as this machine. Everything below is an **availability
dependency**, not a preference. This host = controlled-pilot origin;
"not high-availability production" is an explicit, accepted limitation (#2772).

## 1. Power settings — availability dependency (owner decision 2026-08-27)

The machine must never sleep on mains. Sleep = tunnel down = API down for
every clinic user, and missed nightly backups (RPO breach).

Mandatory values (re-apply after any Windows power-plan change):

```bat
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
powercfg /setacvalueindex SCHEME_CURRENT SUB_SLEEP UNATTENDSLEEP 0
powercfg /setactive SCHEME_CURRENT
```

`UNATTENDSLEEP` is the hidden timeout (default 2 min) that overrides the
visible one after an unattended wake — it silently slept the host at
02:33 on 2026-08-28 even with `standby-timeout-ac 0` set.

Verification:

```bat
powercfg /query SCHEME_CURRENT SUB_SLEEP STANDBYIDLE   → AC index 0x00000000
powercfg /query SCHEME_CURRENT SUB_SLEEP UNATTENDSLEEP → AC index 0x00000000
```

## 2. Autostart chain (survives reboot; tunnel via Windows Service since 2026-09-06)

- **Tunnel ownership (2026-09-06 cutover, incident
  2026-09-06-cloudflared-tunnel-cutover-530-window): the `cloudflared`
  Windows Service owns the tunnel — binPath
  `"C:\Program Files (x86)\cloudflared\cloudflared.exe" tunnel run`,
  StartType=Automatic, SCM recovery restart/5000/50000/300000, config from
  `C:\Windows\System32\config\systemprofile\.cloudflared\config.yml`.
  DO NOT start a login-session `cloudflared tunnel run` alongside it — a
  second connector under the SAME tunnel id is the dual-ownership this
  cutover removed. Boot evidence (pre-login): `tools/boot_tunnel_check.log`
  (SYSTEM task `CloudflaredBootTunnelCheck`, AtStartup).
  **`protocol: http2`** stays mandatory (QUIC died under UDP loss,
  2026-08-27). `--logfile` is a TOP-LEVEL flag and must precede
  `tunnel run` in any manual invocation.
- Backend headless start: SYSTEM task `ClinicBackendBootAutostart` runs
  `scripts/run_uvicorn_prod.ps1` at boot (persistent log
  `tools/uvicorn_backend.log`). The Startup-folder `.cmd` keeps only the
  netstat-guarded backend fallback for interactive logons.
- Runbook rule for any future tunnel cutover: keep the serving connector up
  until the replacement PROVES registration (fresh `Registered tunnel
  connection` lines attributable to the new process), then retire the old
  one, then verify external health. Never trust `Status=Running` alone —
  a remote-managed agent runs "Running" without serving the named tunnel.

## 3. Nightly backup chain (armed 2026-08-28)

`AUTO_BACKUP_ENABLED=true` in `backend/.env` (was the silent blocker —
scheduler never armed without it), `BACKUP_HOUR=2 BACKUP_MINUTE=0`
(**local time**, UTC+5 → 21:00Z). Chain per night, all five steps must hold
for the #2773 mutation-window counter:

`scheduler fires` → `pg_dump` → `non-zero artifact` → `SHA256` →
`R2 upload` → `R2 verify (HEAD digest)`.

Evidence strings in `tools/uvicorn_restart.log`:
`⏰ Next backup scheduled for:` (arming) · `🔄 Starting scheduled backup...`
(wake) · `✅ Scheduled backup completed:` (chain done; artifact auto-uploads
to R2 `daily/`). A missing ⏰ line after any restart means the scheduler did
NOT arm — check `AUTO_BACKUP_ENABLED` first.

### External task attempt diagnostics

The separate Windows task `Final Supabase Backup` runs
`backups/backup_supabase.py`, whose host wrapper must delegate to the tracked
`ops/scripts/backup_local_to_r2.py`. The external task has its own schedule,
independent of `AUTO_BACKUP_ENABLED`. That runner writes
`last_backup_attempt.json` inside its selected `--backup-dir` (default
`C:\final\backups`). The record contains only UTC timestamps, a generated run
identifier, fixed stage/state names, an exit code and a fixed failure category.
It never contains command arguments, connection strings, raw output, exception
messages or patient data. Keep this directory private to the backup account,
SYSTEM and administrators; do not serve it over HTTP.

The latest attempt replaces the previous record atomically. `failed` identifies
the last stage reached; for example, `success_manifest` can fail after a verified
cloud upload. `succeeded` with exit code `0` records runner completion.
A `running` record without a finish timestamp can indicate a still-running or
terminated process; compare its timestamp with Task Scheduler before deciding.
The report does not prove that Task Scheduler launched or finished the process:
startup/import/argument-parsing failures and forced termination can prevent a
final record. Concurrent manual runs can replace each other's latest record.

Attempt-report I/O failure prints only `BACKUP ATTEMPT REPORT UNAVAILABLE` and
preserves the backup's own exit status. A missing or stale record therefore
requires checking the task result and storage permissions. The health endpoint
continues to use only `last_backup_report.json`, written after successful R2
verification; an attempt record never replaces that success evidence.
No task settings change is required, but diagnostics become active only after
the tracked runner reaches the Windows host. This does not explain historical
task errors that were not recorded.

### Windows PostgreSQL archive coverage

Before changing the application's database login, follow
[Windows PostgreSQL role separation](WINDOWS_POSTGRES_ROLE_SEPARATION.md).
A split installation uses its own scheduled reader and separate profile.
The backend scheduler and in-process dump and restore cannot use that login.

For local public backups the runner checks read access in a read-only,
repeatable-read transaction. Where RLS applies it requires a literal
unconditional permissive SELECT policy for this login and rejects filtering
restrictive policies. It exports the snapshot to pg_dump, compares each
table's row count against the archive COPY stream in memory and checks all
sequence entries before encryption. The counts include empty tables.
Unproven visibility, unsupported relation types, missing schemas or mismatched
coverage stop publication. Investigate the fixed stage in the attempt report.
Never add a bare --enable-row-security to work around a failed dump.

Check the actual Task Scheduler action and installed script before manual recovery.
Pass both local executables together with --pg-dump and --pg-restore. Use
--preserve-existing for scheduled and manual recovery runs. This retains all
local encrypted files and records an independent report for each run. Without
this flag a successful offsite run rotates local archives to the most recent 14.
Monitor free space before running the job.

The original --source local --schema public command remains public only.
When private capabilities exist, public by itself cannot restore their
cross-schema dependencies. Use --include-capabilities with those two options
to select exactly public and its derived capability namespace. First test
locally without --offsite-r2. With approval for this expanded offsite scope,
add --offsite-r2 and check the verified public+capabilities manifest,
local_prod_paired_ archive and daily/encrypted-paired/ key. These archives
have separate retention. To roll back the scope, remove the opt-in flag
and preserve the last verified paired archive. Do not treat public-only
success as proof of full recovery.

Run backend/tests/integration/test_windows_backup_restore_scope_pg.py with
BACKUP_SCOPE_PG_BIN set to the PostgreSQL bin directory for an isolated
synthetic rehearsal. Check role provisioning and restore dependencies
separately before a recovery. Sequence values are nontransactional.
The snapshot proves table visibility and counts, not a global freeze of
sequence values or a complete disaster-recovery rehearsal.

## 4. Morning-after checklist

1. `curl https://api.finalclinic.fyi/api/v1/health` → `{"ok":true,"db":"ok"}`.
2. `curl https://api.finalclinic.fyi/api/v1/health/detailed` →
   `checks.backup.status == "ok"` (the manifest-based check: the scheduled
   task writes `backups/last_backup_report.json` only after the full chain
   — dump → archive verify → encrypt → R2 upload with SHA-256 — succeeded;
   the archive name matches the configured public or paired scope).
3. R2 bucket `finalclinic-db-backups` lists the same key under
   `daily/encrypted-public/`.
4. `tools/cloudflared.log` tail shows 4× `Registered tunnel connection`
   without repeated `Serve tunnel error` bursts.
5. If any step fails: machine awake? backend process alive (`netstat :18000`)?
   cloudflared alive (`tasklist`)? Then apply §1/§2 and re-check.

## 5. Known operational boundaries

- Host sleep/hibernate on AC = **forbidden** (§1).
- The Windows launcher runs `app.windows_server` on 127.0.0.1:18000. A
  disconnect during AcceptEx (WinError 64) gets up to four retries, 50 ms
  apart. Other accept errors propagate immediately. If the listener closes,
  Uvicorn drains requests and exits with a failure code. Its graceful
  connection drain has a 30 second timeout.
- Verify the scheduled watchdog is active. The recovery path in
  `ops/windows/watchdog_runtime.ps1` uses the deployment mutex and
  `-RestartRuntime` after consecutive failures. Check the listener and
  `/api/v1/health` locally and through the public API. Record a continued
  outage if either check fails. A running Python process alone is insufficient.
- Validate changes on an ephemeral loopback port using
  `scripts/tests/test_windows_uvicorn_accept.py` and the launcher harness.
  Roll out only via the guarded main deployment. To roll back this fix,
  revert the launcher and entry point together and revalidate the release.
- Offsite copies live in R2 (`daily/` ×30d, `weekly/` ×84d lifecycle,
  owner-managed). Local copies are convenience, not the backup of record.
