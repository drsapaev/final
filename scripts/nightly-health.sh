#!/usr/bin/env bash
# scripts/nightly-health.sh — Reliability R3: nightly health evidence.
#
# Collects the minimal observable metric set for the reliability milestone:
#   mutation backend/frontend, api contract, release gate, security scans,
#   weekly load/chaos/DR — status, duration, artifact existence, mutation scores.
#
# Output: markdown table to stdout and to $GITHUB_STEP_SUMMARY (if set).
# Exit code: 0 always (observability, not enforcement — R1 handles alerting).
#
# Usage (from repo root, GITHUB_TOKEN + GITHUB_REPOSITORY in env):
#   bash scripts/nightly-health.sh
set -uo pipefail

REPO="${GITHUB_REPOSITORY:-drsapaev/final}"
API="https://api.github.com/repos/${REPO}"

# HTTP/transport failures must not look like an empty, successful REST response.
# Keep diagnostics categorical: do not echo tokens, response bodies or raw errors.
api() {
  [ -n "${GITHUB_TOKEN:-}" ] || return 1
  curl --fail --silent --show-error --connect-timeout 10 --max-time 30 -H "Authorization: Bearer ${GITHUB_TOKEN}" \
    -H "Accept: application/vnd.github+json" "$1" 2>/dev/null
}

# jq is preinstalled on GitHub runners; fail early with a clear message if not.
command -v jq >/dev/null || { echo "jq is required"; exit 1; }

# workflow_file | display name | required-event filter | cadence | expected artifacts (comma-sep)
WORKFLOWS=(
  "mutation.yml|mutation (backend+frontend)|schedule|daily|mutmut-report,stryker-report"
  "ci-cd-unified.yml|unified CI (incl. api-contract gates)|schedule|daily|-"
  "security-scan.yml|security scan|schedule|daily|security-reports"
  "gitleaks.yml|gitleaks|schedule|daily|-"
  "release-gate.yml|release gate|workflow_dispatch|on-release|-"
  "ai-safety-guardrails.yml|AI safety guardrails|schedule|daily|-"
  "dr-drill.yml|DR drill|schedule|weekly|-"
  "load.yml|load testing (real stack)|schedule|weekly|-"
  # Mock-based by design (route-injection, no backend) — do NOT read this
  # row as production-like resilience; real failure injection is a separate
  # future contract (docs/runbooks/LOAD_CHAOS_ENVIRONMENT.md §2).
  "chaos.yml|chaos testing (mock-based)|schedule|weekly|-"
  "weekly-maintenance.yml|weekly maintenance|schedule|weekly|-"
)

# Empty output means a confirmed empty collection, not failed evidence retrieval.
latest_run() {
  local response selected
  response="$(api "${API}/actions/workflows/$1/runs?status=completed&event=$2&per_page=5")" || return 1
  jq -e 'type == "object" and (.workflow_runs | type == "array") and
    all(.workflow_runs[]; type == "object" and (.event | type == "string") and
      has("head_branch") and (.head_branch | type == "string" or type == "null"))' <<<"$response" >/dev/null 2>&1 || return 1
  selected="$(jq -c '[.workflow_runs[] | select(.head_branch == "main" or .event == "workflow_dispatch")][0] // empty' <<<"$response" 2>/dev/null)" || return 1
  [ -n "$selected" ] || return 0
  jq -e '(.id | type == "number" and . > 0) and
    (.run_number | type == "number" and . > 0) and
    (.conclusion | type == "string" and length > 0) and
    (.created_at | type == "string") and (.updated_at | type == "string")' \
    <<<"$selected" >/dev/null 2>&1 || return 1
  printf '%s\n' "$selected"
}

artifact_names() {
  local response
  response="$(api "${API}/actions/runs/$1/artifacts?per_page=100")" || return 1
  jq -e 'type == "object" and (.artifacts | type == "array") and
    (.total_count | type == "number" and . >= 0) and
    (.total_count == (.artifacts | length)) and
    all(.artifacts[]; type == "object" and (.name | type == "string"))' \
    <<<"$response" >/dev/null 2>&1 || return 1
  jq -r '.artifacts[].name' <<<"$response" 2>/dev/null
}

# Human duration from run timestamps (n/a on any parse failure).
# Deliberately plain: single-field jq extracts + GNU date arithmetic — the
# earlier multi-line jq program failed silently on the runner (rendered n/a).
run_duration() {
  local start end start_secs end_secs secs
  start=$(jq -r '.created_at // empty' <<<"$1")
  end=$(jq -r '.updated_at // empty' <<<"$1")
  if [ -z "$start" ] || [ -z "$end" ]; then echo "n/a"; return; fi
  start_secs="$(date -u -d "$start" +%s 2>/dev/null)" || { echo "n/a"; return; }
  end_secs="$(date -u -d "$end" +%s 2>/dev/null)" || { echo "n/a"; return; }
  secs=$(( end_secs - start_secs ))
  if [ "$secs" -lt 0 ]; then echo "n/a"; return; fi
  if [ "$secs" -ge 3600 ]; then
    echo "$(( secs / 3600 ))h $(( (secs % 3600) / 60 ))m"
  elif [ "$secs" -ge 60 ]; then
    echo "$(( secs / 60 ))m $(( secs % 60 ))s"
  else
    echo "${secs}s"
  fi
}

# Mutation scores, best-effort: parse steps' conclusions + log grep is heavy,
# so scores come from step names being green plus artifact presence; the exact
# percentages stay in the run artifacts (linked from the table).

{
  echo "# Nightly health — $(date -u '+%Y-%m-%d %H:%M UTC')"
  echo
  echo "| Workflow | Cadence | Last run (event) | Status | Duration | Artifacts | Link |"
  echo "|---|---|---|---|---|---|---|"

  for entry in "${WORKFLOWS[@]}"; do
    IFS='|' read -r file name event cadence artifacts <<<"$entry"
    if ! run_json="$(latest_run "$file" "$event")"; then
      echo "| ${name} | ${cadence} | — | ⚠️ API UNAVAILABLE | — | — | — |"
      continue
    fi
    if [ -z "$run_json" ]; then
      echo "| ${name} | ${cadence} | — | ⚠️ NO COMPLETED RUN | — | — | — |"
      continue
    fi
    conclusion=$(jq -r .conclusion <<<"$run_json")
    run_number=$(jq -r .run_number <<<"$run_json")
    run_id=$(jq -r .id <<<"$run_json")
    created=$(jq -r .created_at <<<"$run_json")
    duration=$(run_duration "$run_json")

    icon="❓ ${conclusion}"
    [ "$conclusion" = "success" ] && icon="✅ PASS"
    [ "$conclusion" = "failure" ] && icon="❌ FAIL"
    [ "$conclusion" = "cancelled" ] && icon="⛔ cancelled"

    art_cell="—"
    if [ "$artifacts" != "-" ]; then
      art_cell=""
      IFS=',' read -ra expected <<<"$artifacts"
      if got="$(artifact_names "$run_id")"; then
        for want in "${expected[@]}"; do
          if grep -Fqx -- "$want" <<<"$got"; then art_cell+="✅ ${want}<br>"; else art_cell+="❌ ${want} MISSING<br>"; fi
        done
      else
        art_cell="⚠️ ARTIFACT EVIDENCE UNAVAILABLE"
      fi
    fi

    echo "| ${name} | ${cadence} | #${run_number} (${created%%T*}, ${event}) | ${icon} | ${duration} | ${art_cell} | [run ${run_id}](https://github.com/${REPO}/actions/runs/${run_id}) |"
  done

  echo
  echo "## Mutation score evidence"
  echo "Exact percentages are recorded in each run's artifacts (\`mutmut-report\`, \`stryker-report\`) and in the parse-step logs of the linked run."
  echo "Baseline at enforcement start (2026-08-14): backend 34.5% (floor 30, do not raise until several green nightlies), frontend 83.15% (floor 70)."
  echo
  echo "## Alerting"
  echo "Failed scheduled runs open a \`ci-failure\` issue automatically (R1, \`.github/actions/notify-failure\`). This report is observability, not alerting."
} | tee /tmp/nightly-health.md

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  cat /tmp/nightly-health.md >> "$GITHUB_STEP_SUMMARY"
fi
