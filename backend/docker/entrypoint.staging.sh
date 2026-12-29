#!/usr/bin/env bash
set -euo pipefail

: "${HOST:=0.0.0.0}"
: "${PORT:=18000}"
: "${APP_MODULE:=app.main:app}"
: "${WORKERS:=1}"
: "${RELOAD:=0}"
: "${DATABASE_URL:?DATABASE_URL must be set to a PostgreSQL connection string}"
: "${ENSURE_ADMIN:=1}"
: "${RUN_ALEMBIC_ON_START:=1}"

if [[ "${1:-}" == "--prepare-only" ]]; then
  [[ "${ENV:-}" == "staging" && "${RUN_ALEMBIC_ON_START}" == "1" &&
     "${ENSURE_ADMIN}" == "1" && "${ALLOW_ACTIVE_USERLESS_DOCTORS:-0}" == "0" ]] || exit 64
fi

mkdir -p /data
export DATABASE_URL

case "${DATABASE_URL,,}" in
  sqlite:*)
    echo "[entrypoint] Refusing SQLite DATABASE_URL. PostgreSQL + Alembic are the schema source of truth." >&2
    exit 1
    ;;
esac

if [[ "${RUN_ALEMBIC_ON_START}" == "1" ]]; then
  echo "[entrypoint] Running alembic upgrade head..."
  alembic upgrade head
else
  echo "[entrypoint] Alembic migration skipped because RUN_ALEMBIC_ON_START=${RUN_ALEMBIC_ON_START}"
fi

# Blocking pre-deploy reconciliation (decision #13 doctor-linkage
# contract, Codex round-8/round-9 P1): refuse to serve while pre-existing
# data contains active Doctor rows without a live doctor-role owner.
# Break-glass: ALLOW_ACTIVE_USERLESS_DOCTORS=1 (logged as a warning).
# The status is captured WITHOUT `!` negation so the original exit code
# reaches the container (an `if ! cmd` branch would see $? == 0).
if [[ "${ALLOW_ACTIVE_USERLESS_DOCTORS:-0}" == "1" ]]; then
  echo "[entrypoint] WARNING: ALLOW_ACTIVE_USERLESS_DOCTORS=1 — skipping the doctor-linkage reconciliation check"
elif [[ "${RUN_ALEMBIC_ON_START}" == "1" ]]; then
  echo "[entrypoint] Checking doctor-linkage reconciliation (decision #13)..."
  set +e
  python scripts/reconcile_userless_active_doctors.py
  rc=$?
  set -e
  if [[ "${rc}" -ne 0 ]]; then
    echo "[entrypoint] BLOCKED by doctor-linkage reconciliation (exit ${rc}). Resolve the inventory rows above or set ALLOW_ACTIVE_USERLESS_DOCTORS=1 explicitly." >&2
    exit "${rc}"
  fi
fi

if [[ "${ENSURE_ADMIN}" == "1" ]]; then
  echo "[entrypoint] Ensuring admin user..."
  if [[ "${1:-}" == "--prepare-only" ]]; then
    python app/scripts/ensure_admin.py
    exit 0
  fi
  python app/scripts/ensure_admin.py || echo "[entrypoint] Warning: Could not ensure admin user"
fi

echo "[entrypoint] Starting Uvicorn ${APP_MODULE} on ${HOST}:${PORT} (workers=${WORKERS}, reload=${RELOAD})"
exec uvicorn "${APP_MODULE}" \
  --host "${HOST}" \
  --port "${PORT}" \
  --workers "${WORKERS}" \
  $( [[ "${RELOAD}" == "1" ]] && echo --reload )
