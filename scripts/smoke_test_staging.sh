#!/usr/bin/env bash
# Staging smoke test — runs the automated subset of the checks in
# docs/runbooks/STAGING_VALIDATION.md.
#
# Usage:
#   bash scripts/smoke_test_staging.sh [--strict]
#
# Exit codes:
#   0 = all runnable checks passed (skipped checks are reported loudly)
#   1 = at least one check failed
#   2 = checks skipped in --strict mode
#  64 = invalid arguments
#
# Honesty contract:
#   Each check puts its substantive command last or explicitly propagates
#   failure before printing coverage notes.
#   Check functions return: 0 = pass, 1 = fail, 2 = skipped (missing
#   prerequisite such as SENTRY_DSN / DATABASE_URL / optional dependency).
#   Skipped checks are counted and listed in the summary so incomplete
#   coverage cannot be mistaken for a full pass.
#   Coverage honesty: some checks are wiring-only or reduced subsets of the
#   corresponding runbook items. Each such check prints a NOTE stating
#   exactly what it does NOT prove; the uncovered part stays manual or in
#   nightly CI (see docs/runbooks/STAGING_VALIDATION.md).
#
# Only run in an owned disposable synthetic project. A configured Sentry
# probe sends an event. The drill creates and drops a scratch database.
# Verify authorization and targets before each run.

set -uo pipefail

STRICT=0
if [ "$#" -eq 1 ] && [ "$1" = "--strict" ]; then
    STRICT=1
elif [ "$#" -ne 0 ]; then
    echo "Usage: bash scripts/smoke_test_staging.sh [--strict]" >&2
    exit 64
fi

# Colors for output
GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

# Counters
PASS=0
FAIL=0
SKIP=0
FAILURES=()
SKIPPED=()

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT" || exit 1

echo -e "${BLUE}═══════════════════════════════════════════════════════════════════════${NC}"
echo -e "${BLUE}  Staging Smoke Test — $(date -u +"%Y-%m-%dT%H:%M:%SZ")${NC}"
echo -e "${BLUE}  Repo: $REPO_ROOT${NC}"
echo -e "${BLUE}═══════════════════════════════════════════════════════════════════════${NC}"
echo ""

# Helper: run a check, print ✓ / ✗ / ⊘
# The check function's return code decides: 0 pass, 1 fail, 2 skip.
run_check() {
    local num=$1
    local name=$2
    local cmd=$3 id=$4 rc verdict
    echo -e "${BLUE}Probe $num: $name${NC}"
    "$cmd" 2>&1 | sed 's/^/    /'
    rc=$?
    if [ "$rc" -eq 0 ]; then
        echo -e "  ${GREEN}✓ Probe $num passed${NC}"
        verdict=PASS
        PASS=$((PASS + 1))
    elif [ "$rc" -eq 2 ]; then
        echo -e "  ${YELLOW}⊘ Probe $num skipped${NC}"
        verdict=SKIP
        SKIP=$((SKIP + 1))
        SKIPPED+=("Probe $num: $name")
    else
        echo -e "  ${RED}✗ Probe $num failed${NC}"
        verdict=FAIL
        FAIL=$((FAIL + 1))
        FAILURES+=("Probe $num: $name")
    fi
    printf 'SMOKE_JSON {"id":"%s","scope":"smoke","result":"%s"}\n' "$id" "$verdict" || exit 1
    echo ""
}

# ---------------------------------------------------------------------------
# Smoke probe 1: Sentry backend smoke test
# ---------------------------------------------------------------------------
sentry_backend_check() {
    if [ -z "${SENTRY_DSN:-}" ]; then
        echo "    SENTRY_DSN not set — skipping backend Sentry test"
        return 2
    fi
    (
        cd backend || exit 1
        local event_id
        event_id=$(python -c "
import sys
import sentry_sdk
from app.core.sentry import init_sentry
init_sentry()
try:
    raise RuntimeError('staging validation smoke test - backend')
except RuntimeError as e:
    event_id = sentry_sdk.capture_exception(e)
if not event_id:
    print('    ERROR: event was not captured (Sentry client disabled?)', file=sys.stderr)
    raise SystemExit(1)
sentry_sdk.get_client().flush(timeout=15)
print(event_id)
") || exit 1
        printf '    Backend event id: %s\n' "$event_id"
        echo "    SDK capture returned an event ID and the flush call returned."
        echo "    Verify this exact event ID in the staging backend project."
        echo "    Hosted readback and frontend smoke are covered in STAGING_VALIDATION.md."
    )
}

run_check 1 "Sentry backend smoke test" sentry_backend_check SENTRY_CAPTURE

# ---------------------------------------------------------------------------
# Smoke probe 2: DR drill (backup restore)
# ---------------------------------------------------------------------------
dr_drill_check() {
    if [ -z "${DATABASE_URL:-}" ]; then
        echo "    DATABASE_URL not set — skipping DR drill"
        return 2
    fi
    if [ -z "${BACKUP_FILE:-}" ]; then
        echo "    Explicit synthetic BACKUP_FILE missing — skipping DR drill"
        return 2
    fi
    # dr_drill otherwise discovers the latest backup. Never let this probe
    # select a file implicitly or inherit a different PostgreSQL target.
    if ! python3 -I - <<'PY'
import os
import re
from pathlib import Path
from urllib.parse import unquote, urlsplit

try:
    raw = os.environ["BACKUP_FILE"]
    archive = Path(raw)
    url = urlsplit(os.environ["DATABASE_URL"])
    db = os.environ["POSTGRES_DB"]
    user = os.environ["POSTGRES_USER"]
    valid = (
        raw.strip() == raw and archive.is_absolute() and not archive.is_symlink()
        and archive.is_file() and archive.stat().st_size > 0 and os.access(archive, os.R_OK)
        and url.scheme in {"postgresql", "postgresql+psycopg"}
        and url.hostname == "127.0.0.1" and url.port
        and url.port == int(os.environ["STAGING_POSTGRES_HOST_PORT"])
        and user and url.username == user and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", db)
        and unquote(url.path) == "/" + db and not url.query and not url.fragment
    )
except (KeyError, OSError, ValueError):
    valid = False
raise SystemExit(0 if valid else 1)
PY
    then
        echo "    Refusing unverified restore archive or database target"
        return 1
    fi
    (
        cd backend || exit 1
        unset PGSERVICE PGSERVICEFILE PGPASSWORD
        export DRILL_DB_DROP_ON_START=0 DRILL_KEEP_DB=0 DRILL_DB_NAME="staging_dr_${BASHPID}_${RANDOM}"
        python -m app.scripts.dr_drill 2>&1 | tail -10 || exit 1
    )
}

run_check 2 "DR drill (backup restore)" dr_drill_check DR_RESTORE

# ---------------------------------------------------------------------------
# Smoke probe 3: AI feature flag kill-switch
# ---------------------------------------------------------------------------
feature_flag_check() {
    if [ -z "${DATABASE_URL:-}" ]; then
        echo "    DATABASE_URL not set — skipping feature flag test"
        return 2
    fi

    (
        cd backend || exit 1
        # Check if seed_ai_feature_flags has been run
        python -c "
import os
from sqlalchemy import create_engine, text
e = create_engine(os.environ['DATABASE_URL'])
with e.connect() as c:
    count = c.execute(text(\"SELECT COUNT(*) FROM feature_flags WHERE key = 'ai_smart_template'\")).scalar()
    if count == 0:
        print('    ai_smart_template flag not found. Run: python -m app.scripts.seed_ai_feature_flags')
        exit(1)
    print(f'    Found {count} ai_smart_template flag(s).')
" 2>&1 || exit 1

        # Verify the endpoint exists and is gated
        python -c "
from app.services.ai_feature_gating import RequireAiFeature
dep = RequireAiFeature('ai_smart_template')
print('    RequireAiFeature dependency instantiated correctly.')
" 2>&1 || exit 1
        echo "    NOTE: proves wiring only (flag row + dependency class)."
        echo "    Behavioral toggle->503 is manual (runbook Check 3)."
    )
}

run_check 3 "AI feature flag kill-switch wiring" feature_flag_check AI_WIRING

# ---------------------------------------------------------------------------
# Smoke probe 4: AI safety contract tests
# ---------------------------------------------------------------------------
ai_safety_check() {
    if [ ! -d backend/tests ]; then
        echo "    No tests directory — skipping"
        return 2
    fi
    # Run a subset of safety-related tests
    (
        cd backend || exit 1
        python -m pytest tests/unit/test_pii_masker.py -v --tb=short 2>&1 | tail -20 || exit 1
        echo "    NOTE: PII masker subset only."
        echo "    requires_doctor_confirmation Playwright contract runs in nightly"
        echo "    CI (ai-safety-guardrails.yml), not here; full proof is manual"
        echo "    (runbook Check 4)."
    )
}

run_check 4 "PII masker unit tests (AI-safety subset)" ai_safety_check PII_UNIT

# ---------------------------------------------------------------------------
# Smoke probe 5: arq worker setup
# ---------------------------------------------------------------------------
arq_check() {
    (
        cd backend || exit 1
        if ! python -c "import arq; print(f'    arq version: {arq.__version__}')" 2>&1; then
            echo "    arq not installed — run: pip install arq>=0.26.0"
            exit 2
        fi
        # Verify worker module imports
        python -c "
from app.tasks.worker import WorkerSettings, send_visit_reminder, run_data_retention
print(f'    Worker functions: {len(WorkerSettings.functions)} defined')
print(f'    Cron jobs: {len(WorkerSettings.cron_jobs)} defined')
" 2>&1 || exit 1
        if [ -n "${ARQ_TEST_REDIS_URL:-}${REDIS_URL:-}" ]; then
            echo "    Live enqueue+process proof on scratch queue..."
            python -m app.scripts.arq_enqueue_process_check 2>&1 || exit 1
        else
            echo "    NOTE: proves module wiring only."
            echo "    Set ARQ_TEST_REDIS_URL (or REDIS_URL) to run the live"
            echo "    enqueue+process proof; otherwise it stays manual (runbook Check 5)."
            exit 2
        fi
    )
}

run_check 5 "arq worker wiring (+ live enqueue/process when Redis URL set)" arq_check ARQ_PIPELINE

# ---------------------------------------------------------------------------
# Smoke probe 6: PII scrubbing
# ---------------------------------------------------------------------------
pii_check() {
    (
        cd backend || exit 1
        python -c "
if not __debug__: raise SystemExit(1)
from app.core.pii_masker import mask_pii, mask_pii_text, mask_phone, mask_email, mask_name

phone = '+000000000000'
assert mask_phone(phone) == '•••000'
assert mask_pii_text('phone: ' + phone) == 'phone: •••000'
assert mask_email('synthetic@example.invalid') == 's•••@example.invalid'
assert mask_name('SYNTHETIC CHECK') == 'S.C.'

patient = {
    'first_name': 'SYNTHETIC', 'last_name': 'CHECK',
    'phone': '+000000000000', 'iin': '00000000000000',
    'diagnosis': 'SYNTHETIC', 'id': 42,
}
masked = mask_pii(patient)
assert masked['first_name'] == 'S.'
assert masked['phone'] == '•••000'
assert masked['iin'] == '[REDACTED]'
assert masked['diagnosis'] == '[REDACTED]'
assert masked['id'] == 42

print('    PII scrubbing: all assertions passed.')
" 2>&1
    ) || return 1
}

run_check 6 "PII masker (fields and free text)" pii_check PII_FIELDS

# ---------------------------------------------------------------------------
# Smoke probe 7: Pre-commit hooks installed
# ---------------------------------------------------------------------------
precommit_check() {
    # Resolve the hook through Git instead of assuming .git is a directory.
    # Linked worktrees store a .git file and share the common hooks directory.
    local precommit_hook
    precommit_hook="$(git rev-parse --git-path hooks/pre-commit 2>/dev/null || true)"
    if [ -z "$precommit_hook" ] || [ ! -f "$precommit_hook" ]; then
        echo "    pre-commit hook not installed — run: bash scripts/setup-dev.sh"
        return 1
    fi
    if [ ! -f .pre-commit-config.yaml ]; then
        echo "    .pre-commit-config.yaml not found"
        return 1
    fi
    echo "    pre-commit hook installed"
    echo "    .pre-commit-config.yaml exists"
    # Try running pre-commit on a single file to verify it works.
    # This pipeline is the last statement, so its exit status (pipefail
    # included) is the check's verdict.
    if command -v pre-commit >/dev/null 2>&1; then
        pre-commit run --files README.md 2>&1 | tail -5 | sed 's/^/    /' || return 1
    else
        echo "    pre-commit command not in PATH (but hook is installed)"
        return 2
    fi
}

run_check 7 "Pre-commit hooks installed" precommit_check HOOK_INSTALL

# ---------------------------------------------------------------------------
# Smoke probe 8: Backend unit tests
# ---------------------------------------------------------------------------
backend_tests_check() {
    if [ ! -d backend/tests/unit ]; then
        echo "    No tests/unit directory"
        return 2
    fi
    # Run a quick subset (full suite takes 5+ min)
    (
        cd backend || exit 1
        # The recovery archive belongs to DR_RESTORE. Unit tests create
        # their own files and must never target that archive.
        unset BACKUP_FILE
        python -m pytest tests/unit/ -x --tb=line -q 2>&1 | tail -15 || exit 1
    )
}

run_check 8 "Backend unit tests" backend_tests_check BACKEND_UNIT

# ---------------------------------------------------------------------------
# Smoke probe 9: Bandit security scan
# ---------------------------------------------------------------------------
bandit_check() {
    if ! command -v bandit >/dev/null 2>&1; then
        echo "    bandit not installed — run: pip install bandit"
        return 2
    fi
    # Bandit exits non-zero when it finds MEDIUM+ issues; this is the last
    # statement, so the verdict is bandit's own.
    bandit -r backend -ll 2>&1 | tail -10 | sed 's/^/    /' || return 1
}

run_check 9 "Bandit security scan (MEDIUM+)" bandit_check BANDIT

# ---------------------------------------------------------------------------
# Smoke probe 10: Frontend build + unit tests (if node available)
# ---------------------------------------------------------------------------
frontend_check() {
    if [ ! -d frontend/node_modules ]; then
        echo "    frontend/node_modules not found — run: cd frontend && npm ci"
        return 2
    fi
    (
        cd frontend || exit 1
        npm run build 2>&1 | tail -5 | sed 's/^/    /' || exit 1
        echo "    Build OK — running frontend unit tests (vitest)..."
        npm run test:run 2>&1 | tail -15 || exit 1
    )
}

run_check 10 "Frontend build + unit tests" frontend_check FRONTEND_BUILD_TEST

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
echo -e "${BLUE}═══════════════════════════════════════════════════════════════════════${NC}"
echo -e "${BLUE}  Summary${NC}"
echo -e "${BLUE}═══════════════════════════════════════════════════════════════════════${NC}"
echo -e "  ${GREEN}Passed: $PASS${NC}"
echo -e "  ${RED}Failed: $FAIL${NC}"
echo -e "  ${YELLOW}Skipped: $SKIP${NC}"
echo ""

if [ $FAIL -gt 0 ]; then
    echo -e "${RED}Failed checks:${NC}"
    for f in "${FAILURES[@]}"; do
        echo -e "  ${RED}✗${NC} $f"
    done
    echo ""
    echo -e "${RED}System is NOT ready for production. Fix the failures above.${NC}"
    echo -e "See docs/runbooks/STAGING_VALIDATION.md for troubleshooting."
    exit 1
fi

if [ $SKIP -gt 0 ]; then
    echo -e "${YELLOW}Skipped checks (coverage incomplete):${NC}"
    for s in "${SKIPPED[@]}"; do
        echo -e "  ${YELLOW}⊘${NC} $s"
    done
    echo ""
    echo -e "${YELLOW}All runnable checks passed, but $SKIP check(s) were skipped.${NC}"
    echo -e "See docs/runbooks/STAGING_VALIDATION.md for the skipped items."
    if [ "$STRICT" -eq 1 ]; then
        exit 2
    fi
    exit 0
fi

echo -e "${GREEN}✓ All automated smoke checks passed at their stated coverage.${NC}"
echo "This is not full staging validation or a production release decision."
echo -e "See docs/runbooks/STAGING_VALIDATION.md for the full checklist."
exit 0
