# PostgreSQL schema rebuild rehearsal (disposable development only)

This legacy filename is kept for links. Choose the procedure by the evidence you need.

| Goal | Procedure |
| --- | --- |
| First development setup | [Local onboarding](LOCAL_DEV_ONBOARDING.md) |
| Prove a backup restores data | [Isolated backup and restore rehearsal](CLINIC_BACKUP_RESTORE_REHEARSAL_RUNBOOK.md) |
| Check schema creation from migrations on a throwaway instance | Restricted rehearsal below |

## What the legacy script proves

[postgres_dr_test.ps1](../../ops/scripts/postgres_dr_test.ps1) attempts a dump, disconnects sessions, drops and recreates the selected database and runs Alembic. **It does not restore the dump.** It prints the current revision without comparing it to the expected head. File existence and the final success message cannot establish that the dump is usable or that each native command succeeded.

## Preconditions and stop conditions

- Keep this destructive rehearsal out of onboarding, routine tests and release recovery. Use only a separately authorized, disposable PostgreSQL instance with synthetic data that can be discarded entirely. Its administration role must have no access to shared systems.
- Independently verify the host, port, database, role, working directory and paths. Never rely on the script defaults or an inherited confirmation. Stop on any ambiguous target, active use by another session, protected data or need to recover the original contents.
- Preserve the script's explicit confirmation requirement. Keep secrets out of command history. Do not use the script where a safe invocation or independent checks cannot be guaranteed.
- Inspect the reviewed heads and migration history first. Require successful command exits, a fresh schema and an independently verified match between `alembic current` and the single expected head. Record only sanitized evidence tied to the tested commit. Treat any unverified step as incomplete.

## Recovery evidence

Use a separate restore target and verify the restored data and the application's binding to that target. A health check alone cannot establish database identity. Follow the [release checklist](CLINIC_PRE_RELEASE_CHECKLIST.md) for candidate-specific evidence and rollback decisions.
