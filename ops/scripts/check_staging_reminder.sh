#!/usr/bin/env bash
# Check 5 runs on a new Postgres + Redis pair with only a shared loopback.
set -euo pipefail
set +x
umask 077
cd "$(dirname "$0")/../.."
[[ $# == 1 && $1 =~ ^(sha256:)?[a-f0-9]{12,64}$ ]] || exit 2
git diff --quiet HEAD -- backend scripts ops/scripts
docker=(env -u DOCKER_HOST -u DOCKER_CONTEXT docker --host unix:///var/run/docker.sock)
image=$("${docker[@]}" image inspect --format '{{.Id}}' "$1")
mkdir -p .scratch
work=$(mktemp -d "$PWD/.scratch/check5.XXXXXXXX")
pg=
redis=
cleanup() {
    local failed=0
    if [[ -n $redis ]]; then "${docker[@]}" rm -fv "$redis" >/dev/null || failed=1; fi
    if [[ -n $pg ]]; then "${docker[@]}" rm -fv "$pg" >/dev/null || failed=1; fi
    rm -rf -- "$work" || failed=1
    if ((failed)); then echo 'Check 5 cleanup failed' >&2; exit 1; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

git archive HEAD backend ops/scripts/{check_staging_reminder,staging_lab_arq_worker}.py \
    scripts/provision_{all_free_backend_role,encounter_financial_role,encounter_benefit_role,capability_namespace}.py \
    | tar -x -C "$work"
mkdir -p "$work"/backend/{storage,uploads,logs}
owner_key=$(openssl rand -hex 32)
worker_key=$(openssl rand -hex 32)
pg=$(POSTGRES_PASSWORD="$owner_key" "${docker[@]}" run -d --pull=never --network none \
    -e POSTGRES_USER=miniapp_synthetic -e POSTGRES_DB=miniapp_synthetic -e POSTGRES_PASSWORD \
    -e POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 \
    postgres:17-alpine -c listen_addresses=127.0.0.1)
net=(--network "container:$pg" --pull=never)
redis=$("${docker[@]}" run -d "${net[@]}" redis:7-alpine redis-server --bind 127.0.0.1)
for attempt in {1..60}; do
    if "${docker[@]}" exec "$pg" pg_isready -q -h 127.0.0.1 -U miniapp_synthetic &&
       [[ $("${docker[@]}" exec "$redis" redis-cli ping) == PONG ]]; then break; fi
    if ((attempt == 60)); then exit 1; fi
    sleep 1
done

phase() {
    echo "Check 5: $1"
    "${docker[@]}" run --rm -i "${net[@]}" --user "$(id -u):$(id -g)" \
        --cap-drop ALL --security-opt no-new-privileges \
        --mount "type=bind,source=$work,target=/check,readonly" \
        --tmpfs /check/backend/storage --tmpfs /check/backend/uploads --tmpfs /check/backend/logs \
        -w /check/backend -e ENV=staging --entrypoint python "$image" \
        -I -B /check/ops/scripts/check_staging_reminder.py "$1"
}
printf '%s\n%s\n' "$owner_key" "$worker_key" | phase prepare
printf '%s\n' "$worker_key" | phase worker
printf '%s\n' "$owner_key" | phase verify
echo 'Check 5 PASS: restricted ARQ, one mock delivery, one stamp, no lease, empty queue.'
