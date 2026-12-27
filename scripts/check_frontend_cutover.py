"""Read-only finalclinic.fyi gate for the external, single-alias publisher.

Run twice from the approved commit, before smoke and immediately before
assignment. Requires git and read-only GitHub access via gh. No Vercel token.
"""
from __future__ import annotations

import argparse
import json
import re
import secrets
import subprocess
import sys
import time
from pathlib import Path

if __name__ == "__main__":
    # Support isolated Python (-I) from a clean checkout.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from verify_frontend_release import git, read_health, schema_digest, validate_probe
else:
    from scripts.verify_frontend_release import git, read_health, schema_digest, validate_probe

REPO = "drsapaev/final"
JOBS = {
    "Frontend lint", "Frontend build", "Frontend unit tests", "Frontend e2e",
    "🐍 Backend тесты", "📚 Генерация документации", "🔄 Frontend-Backend Parity",
    "🔗 Интеграционные тесты", "Production readiness report",
}


def github(path: str) -> dict:
    return json.loads(subprocess.check_output(
        ["gh", "api", f"repos/{REPO}/actions/{path}"],
        timeout=30, stderr=subprocess.DEVNULL,
    ))


def check_ci(revision: str) -> int:
    runs = github("workflows/ci-cd-unified.yml/runs?branch=main&event=push"
                  f"&head_sha={revision}&per_page=1")["workflow_runs"]
    run = runs[0] if runs else {}
    if (
        run.get("head_sha") != revision or run.get("head_branch") != "main"
        or run.get("event") != "push" or run.get("head_repository", {}).get("full_name") != REPO
        or run.get("status") != "completed" or run.get("conclusion") != "success"
        or type(run.get("id")) is not int
    ):
        raise ValueError("No successful main run")
    jobs = github(f"runs/{run['id']}/jobs?filter=latest&per_page=100")["jobs"]
    passed = {j["name"] for j in jobs if j["conclusion"] == "success" and j["status"] == "completed"}
    if not JOBS.issubset(passed):
        raise ValueError("Missing mandatory CI evidence")
    return run["id"]


def check(candidate: str, live: str, alias_updated_ms: int) -> dict:
    if not all(re.fullmatch("[a-f0-9]{40}", sha) for sha in (candidate, live)):
        raise ValueError("Invalid revision")
    if candidate == live or git("rev-parse", "--verify", "HEAD").strip() != candidate.encode():
        raise ValueError("No new matching candidate")
    if git("status", "--porcelain", "--untracked-files=all"):
        raise ValueError("Unclean release checkout")
    # The public backend can trail main. Require an actual main push for its
    # exact SHA and never take the alias backwards or pick the newest build.
    git("merge-base", "--is-ancestor", live, candidate)
    digest = schema_digest(json.loads(git("show", candidate + ":backend/openapi.json")))
    run_id = check_ci(candidate)
    challenge = secrets.token_hex(16)
    data = read_health(public=True, challenge=challenge)
    instance = validate_probe(data, candidate, digest, challenge)
    probe = data["frontend_release"]
    verified = probe.get("verified_at")
    if (
        probe.get("ready") is not True or type(verified) is not int
        or not 0 <= time.time() - verified < 86400
        # A later reassignment (including rollback) consumes the receipt.
        or not 0 < alias_updated_ms < verified * 1000
    ):
        raise ValueError("Missing, expired or already consumed release")
    return {
        "revision": candidate, "instance": instance, "schema_sha256": digest,
        "verified_at": verified, "ci_run": run_id, "previous": live,
        "alias_updated_ms": alias_updated_ms,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--candidate", required=True)
    parser.add_argument("--live", required=True)
    parser.add_argument("--alias-updated-ms", type=int, required=True)
    args = parser.parse_args()
    try:
        proof = check(args.candidate, args.live, args.alias_updated_ms)
    except Exception:
        print("Hold finalclinic.fyi. Release checks did not pass.", file=sys.stderr)
        return 1
    print(json.dumps(proof, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
