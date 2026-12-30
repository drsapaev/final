"""Outbound Windows poller. Install a protected copy outside the changing checkout.

Only deploy_restart.ps1 can advance main, run Alembic or start the API. Its
mutex covers the second admission, durable interlock and receipt verification.
"""
from __future__ import annotations

import argparse
import ast
import json
import os
import re
import secrets
import subprocess
import sys
import time
from datetime import datetime
from hashlib import sha256
from pathlib import Path

ROOT = Path(r"C:\final")
STATE = Path(r"C:\ProgramData\FinalClinicDelivery")
SHELL = Path(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe")
REPO = "drsapaev/final"
ORIGINS = {p + suffix for p in ("https://github.com/", "git@github.com:")
           for suffix in (REPO, REPO + ".git")}
# Same five blobs as the approved Cloud publisher, checked on both revisions.
PINS = {
    "scripts/frontend_cutover_state.py": "0b6483a860bb5dcb5c758f8a5b4ceb84b280bd3d9260506d1d96d144ef6e3f5d",
    "scripts/vercel_alias_bridge.mjs": "f9fe7f811933f790e11402f7c9538549e59baeccf245cb9d35f861efcec2c9d5",
    "scripts/verify_frontend_release.py": "105928fd4e718c283ef22f87dfd4bfab9db37fb27c7c9164ef894b1ed5bf0954",
    "backend/app/core/frontend_release.py": "6b217b815cc4eb1841c93038d9572d6298c0f948f8a84bbda5b237ffe0a51ba5",
    "scripts/check_frontend_cutover.py": "97123467012b19109625e8d9b322e966b4d0888d48fae942daf6055745dd8d6f",
}
MANUAL = {
    "scripts/deploy_restart.ps1", "scripts/run_uvicorn_prod.ps1",
    "scripts/windows_release.py", "ops/windows/release_site.ps1",
    "backend/alembic.ini", "backend/alembic/env.py", "backend/pyproject.toml",
    "backend/requirements.txt", "backend/app/db/windows_roles.py",
    "backend/app/windows_server.py",
    "ops/scripts/backup_local_to_r2.py", "backend/app/db/capability_namespace.py",
}
HOST_TEST = "Verify the host and publisher with synthetic data"
STEPS = {
    "Frontend release (ubuntu-24.04)": {HOST_TEST},
    "Frontend release (windows-latest)": {HOST_TEST},
    "Frontend lint": {"🔒 Type-check frontend (Phase 0 TS migration gate)",
                      "🔒 Generated API types freshness (backend/openapi.json → src/types/generated/api.ts)"},
    "📚 Генерация документации": {"🔬 OpenAPI spec freshness (app code → backend/openapi.json)"},
    "🔄 Frontend-Backend Parity": {"🚦 Enforce parity gate"},
}


class Hold(Exception):
    """Only fixed, non-sensitive reason codes may be shown by the CLI."""


def require(ok, code):
    if not ok:
        raise Hold(code)


def revision(value):
    require(isinstance(value, str) and re.fullmatch("[a-f0-9]{40}", value), "revision")
    return value


def git(*args):
    return subprocess.check_output(["git", "--no-optional-locks", "-C", str(ROOT), *args],
                                   stderr=subprocess.DEVNULL, timeout=90)


def remote():
    data = git("ls-remote", "--exit-code", "origin", "refs/heads/main").decode().split()
    require(len(data) == 2 and data[1] == "refs/heads/main", "remote")
    return revision(data[0])


def checkout():
    require(Path(git("rev-parse", "--show-toplevel").decode().strip()).resolve() == ROOT,
            "checkout_root")
    require(git("remote", "get-url", "--all", "origin").decode().strip() in ORIGINS, "origin")
    require(git("symbolic-ref", "--quiet", "HEAD").strip() == b"refs/heads/main", "branch")
    require(not git("status", "--porcelain", "--untracked-files=all"), "dirty")
    return revision(git("rev-parse", "--verify", "HEAD").decode().strip())


def pins(sha):
    for path, digest in PINS.items():
        require(sha256(git("show", sha + ":" + path)).hexdigest() == digest, "publisher_version")
        require(sha256((ROOT / path).read_bytes().replace(b"\r\n", b"\n")).hexdigest() == digest,
                "publisher_checkout")


def ci(gate, sha):
    try:
        run = gate.check_ci(sha)
        evidence = gate.github(f"runs/{run}/jobs?filter=latest&per_page=100")
        jobs = evidence["jobs"]
        require(len(jobs) == evidence["total_count"], "incomplete_jobs")
        for job, steps in STEPS.items():
            matches = [j for j in jobs if j["name"] == job]
            require(len(matches) == 1 and matches[0]["conclusion"] == "success"
                    and matches[0]["status"] == "completed"
                    and matches[0]["head_sha"] == sha and matches[0]["run_id"] == run,
                    "ci_job")
            passed = {s["name"] for s in matches[0]["steps"]
                      if s["status"] == "completed" and s["conclusion"] == "success"}
            require(steps <= passed, "ci_step")
        return run
    except (ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        raise Hold("ci_unconfirmed") from exc


def window(site, now):
    def minutes(value):
        require(isinstance(value, str) and re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", value),
                "window_config")
        return int(value[:2]) * 60 + int(value[3:])
    start, end = minutes(site["window_start"]), minutes(site["window_end"])
    require(start != end, "window_config")
    return (now.hour * 60 + now.minute - start) % 1440 < (end - start) % 1440


def migration(source):
    # Read literal metadata only. Never import or execute a candidate pre-approval.
    require(b"# windows-release: automatic" in source.splitlines()[:30], "migration_review")
    fields = {}
    for statement in ast.parse(source).body:
        if isinstance(statement, (ast.Assign, ast.AnnAssign)):
            targets = statement.targets if isinstance(statement, ast.Assign) else [statement.target]
            for target in targets:
                if isinstance(target, ast.Name) and target.id in (
                        "revision", "down_revision", "branch_labels", "depends_on"):
                    require(target.id not in fields, "migration_metadata")
                    fields[target.id] = ast.literal_eval(statement.value)
    require(fields.get("depends_on") is None and fields.get("branch_labels") is None
            and all(isinstance(fields.get(k), str) and fields[k] for k in ("revision", "down_revision")),
            "migration_graph")
    return fields["down_revision"], fields["revision"]


def candidate(old, new, head, installed):
    require(old != new, "same_revision")
    git("merge-base", "--is-ancestor", old, new)
    pins(new)
    change = git("diff", "--no-renames", "--name-status", "-z", old, new, "--").split(b"\0")
    require(change.pop() == b"" and len(change) % 2 == 0, "diff")
    chain = {}
    for status, raw in zip(change[::2], change[1::2]):
        path = raw.decode("utf-8")
        require(path not in MANUAL, "host_update_required")
        if path.startswith("backend/alembic/versions/"):
            require(status == b"A" and re.fullmatch(r"backend/alembic/versions/[\w-]+\.py", path),
                    "migration_history")
            parent, child = migration(git("show", new + ":" + path))
            require(parent not in chain and child not in installed and child not in chain.values(),
                    "migration_branch")
            chain[parent] = child
    while head in chain:
        head = chain.pop(head)
    require(not chain, "migration_gap")
    return head


def database(verifier):
    # Runs the approved read-only Alembic inspection against the installed
    # checkout, including the Windows role, target and singleton DB checks.
    from alembic.config import Config
    from alembic.script import ScriptDirectory
    os.chdir(ROOT / "backend")
    digest = verifier.verify_migrations()
    script = ScriptDirectory.from_config(Config("alembic.ini"))
    head, = script.get_heads()
    return digest, head, {rev.revision for rev in script.walk_revisions()}


def observe(verifier, sha, *, local_only=False):
    """Read the running version without authorizing a release or writing a receipt."""
    schema = verifier.schema_digest(json.loads(git("show", sha + ":backend/openapi.json")))
    results = []
    proofs = []
    for public in ((False,) if local_only else (False, True, False)):
        challenge = secrets.token_hex(16)
        try:
            data = verifier.read_health(public=public, challenge=challenge)
        except Exception:
            results.append("unavailable")
            continue
        if not isinstance(data, dict) or data.get("ok") is not True or data.get("db") != "ok":
            results.append("unhealthy")
        elif "revision" not in data:
            results.append("no_revision")
        elif data["revision"] != sha:
            results.append("revision_mismatch")
        elif "frontend_release" not in data:
            results.append("no_proof")
        else:
            try:
                verifier.validate_probe(data, sha, schema, challenge)
            except ValueError:
                results.append("invalid_proof")
                continue
            proof = dict(data["frontend_release"])
            del proof["challenge"]
            proofs.append(proof)
            stamp = proof.get("verified_at")
            if proof.get("ready") is True and type(stamp) is int and 0 <= time.time() - stamp < 86400:
                results.append("fresh")
            elif proof.get("ready") is False and "verified_at" not in proof:
                results.append("no_receipt")
            else:
                results.append("invalid_receipt")
    if local_only:
        # A watchdog restart or the normal 24h expiry must never cause a redeploy.
        if results[0] in ("no_proof", "no_receipt"):
            return "current_without_receipt"
        require(results == ["fresh"], "local_" + results[0])
        return "current"
    require(results == ["fresh"] * 3, "local_public_local " + " ".join(results))
    require(proofs[0] == proofs[1] == proofs[2], "origin_mismatch")
    require(checkout() == sha, "changed")
    return "matching_api_receipt"


def probe(verifier, sha, database_digest, *, fresh):
    schema = verifier.schema_digest(json.loads(git("show", sha + ":backend/openapi.json")))
    prior = None
    for public in (False, True, False) if fresh else (False,):
        challenge = secrets.token_hex(16)
        data = verifier.read_health(public=public, challenge=challenge)
        # Watchdog/logon starts deliberately have no launch receipt. For the
        # OLD listener only, require its pinned local health and the separately
        # verified production database. Never use this for a new release.
        if not fresh and "frontend_release" not in data:
            require(data.get("revision") == sha and data.get("ok") is True
                    and data.get("db") == "ok", "previous_listener")
            continue
        verifier.validate_probe(data, sha, schema, challenge)
        evidence = dict(data["frontend_release"])
        del evidence["challenge"]
        require(evidence["database_sha256"] == database_digest, "database_identity")
        if fresh:
            stamp = evidence.get("verified_at")
            require(evidence.get("ready") is True and type(stamp) is int
                    and 0 <= time.time() - stamp < 86400, "receipt")
            require(prior is None or prior == evidence, "origin_mismatch")
            prior = evidence


def write(path, value, *, create=False):
    dest = path if create else path.with_suffix(".next")
    with dest.open("x", encoding="utf-8") as stream:
        stream.write(value)
        stream.flush()
        os.fsync(stream.fileno())
    if not create:
        os.replace(dest, path)


def child(script, args, timeout=None):
    return subprocess.run([str(SHELL), "-NoProfile", "-NonInteractive", "-File",
                           str(ROOT / script), *args], cwd=ROOT, timeout=timeout,
                          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL).returncode


def site_check(old, new):
    require(child("ops/windows/release_site.ps1",
                  ["-Phase", "Check", "-Previous", old, "-Revision", new], 120) == 0,
            "site_check")


def run(args, gate, verifier):
    current = STATE / "current.txt"
    pending = STATE / "pending.json"
    old = checkout()
    if args.diagnose:
        return observe(verifier, old)
    if args.finish:
        previous, target = map(revision, args.finish)
        require(old == target and current.read_text() == previous and
                json.loads(pending.read_bytes()) == {"previous": previous, "revision": target},
                "pending_mismatch")
        digest, _, _ = database(verifier)
        probe(verifier, target, digest, fresh=True)
        write(current, target)
        pending.unlink()
        return "verified"

    require(not pending.exists(), "recovery_required")
    site = json.loads((STATE / "site.json").read_text(encoding="utf-8-sig"))
    in_window = window(site, datetime.now())
    if args.bootstrap:
        require(not current.exists() and revision(args.bootstrap) == old == remote(), "baseline")
        ci(gate, old)
        site_check(old, old)
        digest, _, _ = database(verifier)
        probe(verifier, old, digest, fresh=True)
        require(checkout() == old == remote(), "changed")
        write(current, old, create=True)
        return "initialized"

    require(current.read_text() == old, "baseline_mismatch")
    new = remote()
    if args.arm:
        require([old, new] == args.arm and old != new and
                git("rev-parse", "--verify", "origin/main").decode().strip() == new, "stale")
    if old == new:
        if args.apply:
            return observe(verifier, old, local_only=True)
        if args.check:
            ci(gate, old)
            site_check(old, new)
            digest, _, _ = database(verifier)
            probe(verifier, old, digest, fresh=True)
        return "current"
    if args.apply and not in_window:
        return "outside_window"
    ci(gate, new)
    if args.apply:
        status = child("scripts/deploy_restart.ps1", [
            "-Deploy", "-ExpectedRevision", new, "-AutomaticFrom", old])
        require(status == 0 and not pending.exists() and current.read_text() == new
                and checkout() == new, "deploy_held")
        return "verified"
    site_check(old, new)
    digest, head, installed = database(verifier)
    probe(verifier, old, digest, fresh=False)
    candidate(old, new, head, installed)
    if args.check:
        return "eligible" if in_window else "outside_window"
    require(args.arm and window(site, datetime.now()) and checkout() == old
            and remote() == new, "changed")
    write(pending, json.dumps({"previous": old, "revision": new}), create=True)
    return "armed"


def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--diagnose", action="store_true",
                      help="compare API receipts with local HEAD without installation or deployment")
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--apply", action="store_true")
    mode.add_argument("--bootstrap")
    mode.add_argument("--arm", nargs=2)
    mode.add_argument("--finish", nargs=2)
    args = parser.parse_args()
    try:
        source = ROOT / "scripts/windows_release.py"
        required_path = source if args.diagnose else STATE / "windows_release.py"
        require(os.name == "nt" and sys.flags.isolated and
                Path(__file__).resolve() == required_path and
                Path(__file__).read_bytes() == source.read_bytes(),
                "installation")
        require(not any(k in os.environ for k in (
            "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_CONFIG_COUNT",
            "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES")), "git_environment")
        # Use the scheduled identity's read-only credential store at every
        # stage, including bootstrap. Never pass GitHub tokens to uvicorn.
        for key in ("GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"):
            os.environ.pop(key, None)
        os.environ.update(GH_HOST="github.com", GH_PROMPT_DISABLED="1", GIT_TERMINAL_PROMPT="0",
                          GIT_NO_REPLACE_OBJECTS="1")
        pins(checkout())
        sys.path.insert(0, str(ROOT))
        from scripts import check_frontend_cutover, verify_frontend_release
        for module in (check_frontend_cutover, verify_frontend_release):
            require(Path(module.__file__).resolve().parent == ROOT / "scripts", "helper_path")
        result = run(args, check_frontend_cutover, verify_frontend_release)
    except Hold as exc:
        result = f"hold {exc}"
    except Exception:
        result = "hold verification_unavailable"
    print(result)
    if args.apply and os.name == "nt" and Path(__file__).resolve() == STATE / "windows_release.py":
        # Local diagnostics only. The scheduler disregards stdout. Never
        # serialize exceptions, command output, URLs, receipts or identities.
        status = STATE / "last-result.txt"
        try:
            if not status.exists() or status.read_text() != result:
                status.write_text(result, encoding="ascii")
        except OSError:
            return 1
    return int(result.startswith("hold "))


if __name__ == "__main__":
    sys.exit(main())
