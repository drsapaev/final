# Isolated operational checks

Use [the release table](../STAGING_VALIDATION.md) and [owned setup](CLOUD.md) before running these procedures. Run each block in its own shell from the checkout root. Use only generated synthetic data. Never use the clinic checkout, default database or a shared Redis.

## Check 0 — Doctor-linkage reconciliation

Blocked upgrade / blocked service is the expected outcome when
pre-existing data violates the linkage contract, so this check runs
as the first acceptance check. Prepare only the isolated target first.

### Run

```bash
cd backend
python scripts/reconcile_userless_active_doctors.py
```

### Expected output

- `OK: no active Doctor rows violate the linkage contract ...` — pass;
- `BLOCKED` means stop serving and reconcile each violation through its approved administrative flow. Never delete or auto-link a row.

The canonical deployment entrypoint (`ops/backend.entrypoint.sh`) runs
this same check automatically after `alembic upgrade head` and refuses
to start uvicorn on violations. An emergency bypass cannot provide acceptance evidence. Never set it for this check.

### If it fails

Operational failures (missing `DATABASE_URL`, unreachable DB) exit with
code 2 and also block — fix the environment before retrying.

## Check 2 — DR drill (backup restore)

Use a disposable local PostgreSQL cluster and the reviewed client version. Confirm the source is the project's synthetic database with an enrolled synthetic admin and the expected migration head. Start with a fresh, private shell, no production or R2 credentials, no inherited retention settings, and a private temporary directory. Use a new synthetic custom-format archive for this run. Use only the dedicated staging login, a private PGPASSFILE for pg_dump and its matching explicit DATABASE_URL for the drill. Verify the source independently. Never print credentials or read defaults from the clinic environment.

```bash
set -euo pipefail
: "${DATABASE_URL:?explicit synthetic loopback source required}"
unset PGSERVICE PGSERVICEFILE PGPASSWORD
: "${PGPASSFILE:?private staging-only password file required}" "${POSTGRES_USER:?}"
[[ "$POSTGRES_DB" =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]]
: "${STAGING_POSTGRES_HOST_PORT:?expected loopback port required}" "${POSTGRES_DB:?}"
export STAGING_POSTGRES_HOST_PORT POSTGRES_USER POSTGRES_DB PGPASSFILE DATABASE_URL
cd backend
python - <<'PY'
import os
from urllib.parse import urlsplit, unquote
url = urlsplit(os.environ["DATABASE_URL"])
if not (url.scheme in ("postgresql", "postgresql+psycopg") and url.hostname == "127.0.0.1"
        and url.port == int(os.environ["STAGING_POSTGRES_HOST_PORT"])
        and url.username == os.environ["POSTGRES_USER"]
        and unquote(url.path) == "/" + os.environ["POSTGRES_DB"]
        and not url.query and not url.fragment):
    raise SystemExit("Refusing unverified source")
PY
umask 077
scratch=$(mktemp -d)
trap 'rm -f -- "$scratch/probe.dump" && rmdir -- "$scratch"' EXIT
export DRILL_DB_NAME="staging_dr_$(python -c 'import secrets; print(secrets.token_hex(10))')"
export DRILL_DB_DROP_ON_START=0 DRILL_KEEP_DB=0
export BACKUP_FILE="$scratch/probe.dump"
pg_dump --no-password -U "$POSTGRES_USER" -h 127.0.0.1 -p "$STAGING_POSTGRES_HOST_PORT" -d "$POSTGRES_DB" -F c -f "$BACKUP_FILE"
test -s "$BACKUP_FILE"
python -m app.scripts.dr_drill
```

Verify the actual source and target independently. The random scratch name must be unused. Check users, appointments, services, audit_logs, admin presence and verified removal. Preserve the first failure and final exit code. Do not ignore any nonzero pg_restore result, even if its text resembles a warning. Never upgrade or alter a failed archive to manufacture a pass.

| Exit | Decision |
| --- | --- |
| 0 | Accept this synthetic drill only after cleanup is verified. |
| 1 | Failure in provisioning, restore or checks. Inspect the first failed step. |
| 2 | Prerequisite unavailable. No restore proof. |
| 3 | Cleanup failed. Block admission, isolate the leftover and arrange verified removal with its owner. Check the earlier restore verdict independently. |

The [weekly workflow](../../../.github/workflows/dr-drill.yml) normally restores a fresh synthetic archive in its own CI PostgreSQL service. Record the PostgreSQL major version. A different target version requires separate evidence. Distinguish **creation**, **encrypted R2 upload and hash verification**, **scheduled execution**, and **restore of a named archive**. Each needs independent evidence. Production archives stay out of staging. See the [separate recovery rehearsal](../CLINIC_BACKUP_RESTORE_REHEARSAL_RUNBOOK.md) for authorized recovery work.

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
does not satisfy Check 6. Use only the current restricted worker procedure for a release. No manual recipient substitution.

## Check 6 — Protected Telegram delivery

Read [the protected environment and destination rules](CLOUD.md#cloud-staging-integrations). Transport to the approved staging alerts group says nothing about receipt by a synthetic patient. The private flow needs a verified positive one-to-one staging chat, an opted-in synthetic patient and explicit authorization for this recipient, scenario and one attempt. Never seek a recipient with getUpdates, clear pending messages or change webhook policy to unblock a test.

Review the current trusted dispatcher and reusable workflow, exact source, ownership, bot identity, private destination, webhook and queue state, isolated database grants, temporary menu restoration, worker preflight, concurrency and teardown. Use only a reviewed mode whose complete preconditions hold for the current candidate. If there is none, mark live delivery BLOCKED and keep working offline. Existing credentials confer no permission. A private worker must use the restricted login and the reviewed private connection. The Cloud proxy token stays host-only.

Record separately the signed linkage and audit, versioned ARQ attempt, provider acceptance, reminder_sent_at, operator observation of one receipt, restoration and cleanup. Never publish message contents, raw IDs or credentials. Resolve uncertainty from the existing evidence without another attempt. A missing external dependency is not an implicit exemption.

## Check 7 — PII scrubbing (3 layers)

Start with Python objects. Then prove log filtering and hosted Sentry masking separately.

Use only generated synthetic data. Run backend/tests/unit/test_pii_masker.py including logging filters and check hosted masking using [exact event IDs](CLOUD.md#verify-sentry-canaries-without-asking-the-owner). Record each result separately.

### Run

```bash
cd backend
python -c "
if not __debug__: raise SystemExit(1)
from app.core.pii_masker import mask_pii, mask_phone, mask_email, mask_name

# Test per-field maskers
assert mask_phone('+000000000000') == '•••000', mask_phone('+000000000000')
assert mask_email('synthetic@example.invalid') == 's•••@example.invalid', mask_email('synthetic@example.invalid')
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
assert masked['first_name'] == 'S.'
assert masked['last_name'] == 'C.'
assert masked['phone'] == '•••000'
assert masked['iin'] == '[REDACTED]'
assert masked['diagnosis'] == '[REDACTED]'
assert masked['id'] == 42  # untouched

print('Python object masking passed.')
"
```

### Expected

```

Python object masking passed.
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
# This positive control must end at the word boundary required by the repo rule.
secret = "".join(secrets.choice(alphabet) for _ in range(34))
secret += secrets.choice(string.ascii_letters + string.digits)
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
