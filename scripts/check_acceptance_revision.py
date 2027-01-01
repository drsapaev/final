"""Compare immutable candidate and observed test-environment revision evidence.

No database/network calls or migration execution. The caller must obtain
observed revisions from the exact isolated execution target, not a checkout
or a previously saved report. PASS is revision compatibility only.
"""

import argparse
import ast
import configparser
import json
import re
import subprocess
from pathlib import Path
from typing import Sequence

SHA = re.compile(r"[0-9a-f]{40}")
REVISION = re.compile(r"[A-Za-z0-9_]{1,128}")


def verify_schema_evidence(
    *, declared_head: str, source_heads: Sequence[str], observed_heads: Sequence[str]
) -> dict:
    """Compare the manifest, source graph and independently observed schema."""
    if not isinstance(source_heads, (list, tuple)) or not isinstance(
        observed_heads, (list, tuple)
    ):
        raise ValueError("migration rows must be a sequence")
    heads = (declared_head, *source_heads, *observed_heads)
    if not all(isinstance(value, str) and REVISION.fullmatch(value) for value in heads):
        raise ValueError("invalid migration identity")
    blockers = []
    if len(source_heads) != 1:
        blockers.append("SOURCE_HEAD_NOT_SINGLE")
    if len(observed_heads) != 1:
        blockers.append("DATABASE_HEAD_NOT_SINGLE")
    if len(source_heads) == 1:
        if declared_head != source_heads[0]:
            blockers.append("STALE_DECLARED_HEAD")
        if len(observed_heads) == 1 and observed_heads[0] != source_heads[0]:
            blockers.append("DATABASE_HEAD_MISMATCH")
    return {
        "schema": 1,
        "result": "BLOCKED" if blockers else "PASS",
        "scope": "schema_revision_compatibility_only",
        "declared_head": declared_head,
        "expected_heads": list(source_heads),
        "observed_heads": list(observed_heads),
        "blockers": blockers,
    }


def verify_evidence(
    *,
    target_sha: str,
    candidate_sha: str,
    executed_sha: str,
    declared_head: str,
    source_heads: Sequence[str],
    observed_heads: Sequence[str],
) -> dict:
    """Check selected target, manifest, execution and actual schema separately."""
    if not all(
        isinstance(value, str) and SHA.fullmatch(value)
        for value in (target_sha, candidate_sha, executed_sha)
    ):
        raise ValueError("invalid commit identity")
    report = verify_schema_evidence(
        declared_head=declared_head,
        source_heads=source_heads,
        observed_heads=observed_heads,
    )
    blockers = report["blockers"]
    if candidate_sha != target_sha:
        blockers.append("STALE_CANDIDATE")
    if executed_sha != target_sha:
        blockers.append("EXECUTION_REVISION_MISMATCH")
    return {
        **report,
        "result": "BLOCKED" if blockers else "PASS",
        "scope": "revision_compatibility_only",
        "target_sha": target_sha,
        "candidate_sha": candidate_sha,
        "executed_sha": executed_sha,
    }


def source_evidence(root: Path, target_sha: str) -> list[str]:
    """Get literal Alembic source heads from a clean selected checkout."""
    if not SHA.fullmatch(target_sha):
        raise ValueError("invalid target commit identity")

    def git(*args: str) -> str:
        return subprocess.check_output(
            ["git", *args], cwd=root, text=True, stderr=subprocess.DEVNULL
        ).strip()

    if Path(git("rev-parse", "--show-toplevel")).resolve() != root.resolve():
        raise ValueError("not a repository root")
    if git("rev-parse", "--verify", "HEAD") != target_sha:
        raise ValueError("checkout is not the selected target")
    if git("status", "--porcelain", "--untracked-files=all"):
        raise ValueError("checkout is not clean")

    backend = root / "backend"
    config = configparser.ConfigParser(interpolation=None)
    ini = backend / "alembic.ini"
    if backend.is_symlink() or (backend / "alembic").is_symlink() or ini.is_symlink():
        raise ValueError("invalid migration configuration path")
    if not config.read(ini, encoding="utf-8"):
        raise ValueError("missing migration configuration")
    section = config["alembic"]
    if (
        section.get("script_location") != "alembic"
        or section.get("version_locations")
        or section.getboolean("recursive_version_locations", fallback=False)
    ):
        raise ValueError("unsupported migration source layout")
    versions = backend / "alembic" / "versions"
    tracked = set(
        git(
            "ls-files", "--", "backend/alembic.ini", "backend/alembic/versions"
        ).splitlines()
    )
    if "backend/alembic.ini" not in tracked:
        raise ValueError("untracked migration configuration")
    tracked_sources = {name for name in tracked if name.endswith(".py")}
    actual_sources = {
        path.relative_to(root).as_posix() for path in versions.glob("*.py")
    }
    if tracked_sources != actual_sources:
        raise ValueError("tracked and actual migration sources differ")
    return literal_source_heads(versions)


def literal_source_heads(versions: Path) -> list[str]:
    """Read this repo's literal revision graph without importing migrations.

    Unsupported metadata or graph layouts fail closed; the actual Alembic
    runtime independently computes its heads in the isolated CI baseline.
    """
    graph = {}
    if versions.is_symlink() or not versions.is_dir():
        raise ValueError("invalid migration directory")
    for path in sorted(versions.glob("*.py")):
        if path.name == "__init__.py":
            continue
        if path.is_symlink() or not path.is_file():
            raise ValueError("invalid migration source")
        values = {}
        for node in ast.parse(path.read_text(encoding="utf-8")).body:
            if isinstance(node, ast.Assign):
                targets = node.targets
            elif isinstance(node, ast.AnnAssign):
                targets = [node.target]
            else:
                continue
            for target in targets:
                if not isinstance(target, ast.Name) or target.id not in {
                    "revision",
                    "down_revision",
                    "depends_on",
                }:
                    continue
                if target.id in values:
                    raise ValueError("duplicate revision metadata")
                values[target.id] = ast.literal_eval(node.value)
        revision = values["revision"]
        parents = values["down_revision"]
        if parents is None:
            parents = ()
        elif isinstance(parents, str):
            parents = (parents,)
        if (
            values.get("depends_on") is not None
            or not isinstance(revision, str)
            or not REVISION.fullmatch(revision)
            or revision in graph
            or not isinstance(parents, tuple)
            or not all(
                isinstance(parent, str) and REVISION.fullmatch(parent)
                for parent in parents
            )
            or len(set(parents)) != len(parents)
        ):
            raise ValueError("unsupported or duplicated migration metadata")
        graph[revision] = set(parents)
    if not graph or any(not parents <= graph.keys() for parents in graph.values()):
        raise ValueError("empty or incomplete migration graph")

    visited = set()
    remaining = set(graph)
    while remaining:
        ready = {revision for revision in remaining if graph[revision] <= visited}
        if not ready:
            raise ValueError("cyclic migration graph")
        visited.update(ready)
        remaining.difference_update(ready)
    return sorted(graph.keys() - set().union(*graph.values()))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--repo", type=Path, default=Path(__file__).resolve().parents[1]
    )
    parser.add_argument("--target-sha", required=True)
    parser.add_argument("--candidate-sha", required=True)
    parser.add_argument("--executed-sha", required=True)
    parser.add_argument("--declared-head", required=True)
    parser.add_argument("--observed-head", action="append", default=[])
    args = parser.parse_args()
    try:
        report = verify_evidence(
            target_sha=args.target_sha,
            candidate_sha=args.candidate_sha,
            executed_sha=args.executed_sha,
            declared_head=args.declared_head,
            source_heads=source_evidence(args.repo, args.target_sha),
            observed_heads=args.observed_head,
        )
    except Exception:
        # An import/driver/git error may contain local configuration or paths.
        # Fail closed instead of echoing raw errors or claiming comparison.
        report = {
            "schema": 1,
            "result": "BLOCKED",
            "scope": "revision_compatibility_only",
            "blockers": ["UNVERIFIED_SOURCE_OR_INVALID_EVIDENCE"],
        }
    print(json.dumps(report, sort_keys=True))
    return 0 if report["result"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
