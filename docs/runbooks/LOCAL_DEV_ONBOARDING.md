# Local Dev Onboarding (Postgres-First)

## Choose the environment before writing anything

- **Clinic Windows host** — `C:\final` and port 18000 serve the deployed application. Use [session worktrees](AGENT_SESSION_WORKTREES.md) for edits. Follow [staging validation](STAGING_VALIDATION.md) for isolated tests, including its approval requirements for a full WSL run. Skip the workstation launcher on this host.
- **Cloud or isolated staging** — use the provisioned checkout and the [staging preflight](STAGING_VALIDATION.md). Keep fixtures synthetic and clean up the stack after validation.
- **Dedicated development workstation** — follow the steps below from the root of your own clean worktree. Use Python 3.11+, Node.js 20+ and PostgreSQL 17+. Use a private shell and a project virtual environment.

Stop before migrations, seeding or starting services if you cannot confirm the checkout, server, port, database, role and intended use. A name such as `clinic_dev` or a successful health probe alone cannot identify the target.

## Prepare the workstation

1. Use a separate local PostgreSQL instance and a development-only role. Prepare an empty disposable `clinic_dev` following the [dev database guide](../dev/POSTGRES_DEV_DATABASE.md). Resolve paths relative to your worktree. Never copy clinic data or its environment file.
2. Configure `DATABASE_URL` privately for this process and the worktree's ignored `backend/.env`. Both must point to the same verified disposable target. The launcher reads the file, retains its host and port and changes the database name for the backend process. Keep credentials out of commands, logs and commits.
3. Confirm development mode, the effective target of the migration configuration and that the development ports are free. The launcher can reuse existing listeners. Stop on any mismatch or unknown listener. Never stop another session to free a port.

From the worktree root, install the required packages in isolation.

```powershell
.\scripts\run_python.ps1 -m pip install -r backend/requirements.txt
if ($LASTEXITCODE) { throw "Backend installation failed" }
Push-Location frontend
try {
    npm.cmd ci
    if ($LASTEXITCODE) { throw "Frontend installation failed" }
} finally { Pop-Location }
```

## Migrations and synthetic fixtures

On the verified empty development database only, inspect the migration heads and history from `backend`. Stop on multiple heads, unexpected existing tables or an unsafe migration. With a single reviewed head and the verified empty target, run `..\scripts\run_python.ps1 -m alembic upgrade head` from `backend`. Stop on failure. Use only the seed-only path in the [dev database guide](../dev/POSTGRES_DEV_DATABASE.md) if synthetic data is needed. A reset is a separate destructive operation outside onboarding.

From `backend` check `..\scripts\run_python.ps1 -m alembic current` against the reviewed head. For role smoke, use only authorized synthetic accounts from the test environment and keep access material private.

## Launcher and checks

From the worktree root on the dedicated workstation only, start the development services and check their health.

```powershell
.\scripts\start_dev_clinic.ps1
.\scripts\check_dev_clinic.ps1
```

The default backend and frontend ports are 18000 and 5173. The launcher does not migrate, reset or seed the database. Check the target again before running tests. Use a separate disposable test database for database-backed tests.

```powershell
.\scripts\run_backend_pytest.ps1 tests/test_openapi_contract.py -q
if ($LASTEXITCODE) { throw "Backend contract checks failed" }
Push-Location frontend
try {
    npm.cmd run test:run -- src/pages/__tests__/Login.accessibility.test.tsx src/pages/__tests__/QueueJoin.accessibility.test.tsx src/test/accessibility/keyFlowContrast.test.ts
    if ($LASTEXITCODE) { throw "Accessibility checks failed" }
} finally { Pop-Location }
```

Stop only your own launcher-managed services with `.\scripts\stop_dev_clinic.ps1`. Confirm PID ownership first. The launcher uses `%TEMP%\final-dev-clinic.pids.json` and logs under `%TEMP%\final-*-dev.*.log`.
