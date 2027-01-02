"""Advisory PR and linked-worktree overlap report. Never checkout PR code.

Only path coverage determines completeness. Blob equality, hunk coordinates and
symbol names are advisory hints, not proof of a merge conflict or tests passing.
"""

import argparse
import ast
import itertools
import json
import os
import re
import subprocess
import sys
import time
from collections import defaultdict
from functools import lru_cache
from http.client import HTTPException
from pathlib import Path
from urllib.request import HTTPRedirectHandler, Request, build_opener

SHA = re.compile(r"[0-9a-f]{40}")
HUNK = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@(.*)")
SYMBOL = re.compile(
    r"^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:def|function)\s+([a-zA-Z_$][\w$]*)"
)
ERRORS = (OSError, HTTPException, subprocess.SubprocessError, TypeError, ValueError,
          KeyError, IndexError, AttributeError, RecursionError)


def git(root, *args):
    # Do not refresh an index, use a pager, run an external diff or fetch blobs.
    env = {k: v for k, v in os.environ.items() if k not in ("GITHUB_TOKEN", "GH_TOKEN")}
    env.update(GIT_NO_LAZY_FETCH="1", GIT_TERMINAL_PROMPT="0", GIT_LITERAL_PATHSPECS="1")
    return subprocess.check_output(
        ["git", "--no-optional-locks", "--no-pager", "-c", "core.fsmonitor=false", *args],
        cwd=root, env=env, stderr=subprocess.DEVNULL, timeout=30,
    ).decode("utf-8", "surrogateescape")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def request(repo, path):
    if not re.fullmatch(r"[\w-]+/[\w.-]+", repo, re.ASCII):
        raise ValueError("Invalid repository")
    req = Request(f"https://api.github.com/repos/{repo}/{path}")
    req.add_header("Accept", "application/vnd.github+json")
    if token := os.environ.get("GITHUB_TOKEN"):
        req.add_header("Authorization", f"Bearer {token}")
    with build_opener(NoRedirect).open(req, timeout=20) as response:
        return json.load(response)


def pages(repo, path):
    sep = "&" if "?" in path else "?"
    for n in itertools.count(1):
        rows = request(repo, f"{path}{sep}per_page=100&page={n}")
        if not isinstance(rows, list):
            raise ValueError("Invalid page")
        yield from rows
        if len(rows) < 100:
            break


def github(repo, warnings):
    for item in pages(repo, "pulls?state=open&sort=created&direction=asc"):
        number = int(item["number"])
        try:
            path = f"pulls/{number}"
            files = list(pages(repo, f"{path}/files"))
            meta = request(repo, path)
            head, target = item["head"]["sha"], item["base"]["sha"]
            if (not SHA.fullmatch(head) or not SHA.fullmatch(target)
                    or meta["state"] != "open" or meta["head"]["sha"] != head
                    or meta["base"]["sha"] != target or meta["changed_files"] != len(files)):
                warnings.append(f"PR#{number} changed or files incomplete, retry")
                continue
            # pull.base.sha is the target tip, not the old-side diff coordinate.
            try:
                # Subsequent pages include the merge base without the large file list.
                comparison = request(repo, f"compare/{target}...{head}?per_page=1&page=2")
                base = comparison["merge_base_commit"]["sha"]
                if not SHA.fullmatch(base):
                    raise ValueError("Invalid merge base")
            except ERRORS:
                warnings.append(f"PR#{number} merge base unavailable, keeping verified paths")
                base = None
            yield {"number": number, "head": head, "base": base, "files": files}
        except ERRORS:
            warnings.append(f"PR#{number} could not be read, check API access and rate limits")


DIFF = ("diff", "--no-renames", "--no-ext-diff", "--no-textconv")


def worktrees(base, warnings):
    target = git(".", "rev-parse", "--verify", "--end-of-options", f"{base}^{{commit}}").strip()
    seen = set()
    for n, record in enumerate(git(".", "worktree", "list", "--porcelain", "-z").split("\0\0")):
        if not record:
            continue
        info = dict(field.partition(" ")[::2] for field in record.split("\0"))
        if "bare" in info:
            continue
        try:
            root, head = info["worktree"], info["HEAD"]
            branch = info.get("branch", f"detached-{head[:10]}-{n}").removeprefix("refs/heads/")
            if branch in seen:
                branch = f"{branch} (WT {n + 1})"
            seen.add(branch)
            before = git(root, "merge-base", target, head).strip()
            committed = git(root, *DIFF, "--name-only", "-z", before, head, "--")
            files = {path: False for path in committed.split("\0") if path}
            dirty = git(root, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all")
            for change in dirty.split("\0"):
                if change:
                    files[change[3:]] = True
                    if change[:2] in {"DD", "AU", "UD", "UA", "DU", "AA", "UU"}:
                        warnings.append(f"Worktree {n + 1} contains unresolved changes")
            if git(root, "rev-parse", "HEAD").strip() != head:
                raise ValueError("HEAD changed")
            yield f"WT:{branch}", head, before, root, files
        except ERRORS:
            warnings.append(f"Worktree {n + 1} unavailable, unmerged or changed during scan")


def pulls(records):
    for item in records:
        files = {}
        for entry in item["files"]:
            path = entry["filename"]
            if path in files or not isinstance(entry.get("patch"), (str, type(None))):
                raise ValueError("Duplicate filename or invalid patch")
            # GitHub's file SHA is a postimage for ordinary added/modified files.
            # Removed and renamed entries can describe preimages or path transitions;
            # keep both paths visible, but do not claim postimage equality.
            sha = entry.get("sha")
            if (entry["status"] not in {"added", "modified"}
                    or not isinstance(sha, str) or not SHA.fullmatch(sha)
                    or sha == "0" * 40):
                sha = None
            files[path] = (entry.get("patch"), sha)
        for entry in item["files"]:
            if entry["status"] == "renamed":
                files.setdefault(entry["previous_filename"], (None, None))
        yield f'PR#{int(item["number"])}', item["head"], item["base"], None, files


def edits(patch):
    """Read old-side changed ranges only, ignoring context lines in GitHub patches."""
    lines, names = [], set()
    if not patch:
        return None, names
    old = new = 0
    seen = False
    for line in patch.split("\n"):
        if match := HUNK.match(line):
            if old or new:
                return None, names
            seen = True
            old, new = int(match[2] or 1), int(match[3] or 1)
            pos = int(match[1]) + int(old == 0)
            if name := SYMBOL.match(match[4]):
                names.add(name[1])
            deleted = False
        elif seen and line.startswith(" "):
            old -= 1
            new -= 1
            pos += 1
            deleted = False
        elif seen and line.startswith("-"):
            old -= 1
            if deleted:
                lines[-1][1] = pos
            else:
                lines.append([pos, pos])
            pos += 1
            deleted = True
        elif seen and line.startswith("+"):
            new -= 1
            if not deleted:
                anchor = max(1, pos - 1)
                lines.append([anchor, anchor])
                deleted = True
    return (lines if lines and old == new == 0 else None), names


@lru_cache(maxsize=128)
def functions(base, path):
    """Trusted base blobs only, never import the project or read a PR checkout."""
    try:
        source = git(".", "cat-file", "blob", f"{base}:{path}")
        if len(source) <= 1_000_000:
            return [(node.lineno, node.end_lineno, node.name) for node in ast.walk(ast.parse(source))
                    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))]
    except (*ERRORS, SyntaxError):
        pass
    return []


def intersections(left, right):
    result = []
    i = j = 0
    while i < len(left) and j < len(right):
        a, b = left[i]
        c, d = right[j]
        if max(a, c) <= min(b, d):
            result.append([max(a, c), min(b, d)])
        if b < d:
            i += 1
        else:
            j += 1
    return result


def scan(sources, warnings):
    paths, inventory = defaultdict(list), {}
    for key, head, base, root, files in sources:
        if key in inventory or not SHA.fullmatch(head) or (base is not None and not SHA.fullmatch(base)):
            raise ValueError("Duplicate source or invalid revision")
        if base is None and not warnings:
            warnings.append(f"{key} merge base unavailable, keeping verified paths")
        inventory[key] = {"id": key, "head": head, "base": base, "files": len(files)}
        for path, delta in files.items():
            if not path or path.startswith("/") or ".." in path.split("/") or "\0" in path:
                raise ValueError("Invalid path")
            paths[path].append((key, root, base, head, delta))

    results = []
    for path, changes in sorted(paths.items()):
        if len(changes) < 2:
            continue
        details = []
        for key, root, base, head, delta in changes:
            dirty = delta is True
            postimage = None
            if not root:
                delta, postimage = delta
            if root:
                delta = None
                try:
                    delta = git(root, *DIFF, "-U3", base, "--", path)
                    # Only stable, committed regular-file blobs are comparable.
                    # Dirty, missing, untracked and non-blob paths stay unknown.
                    if not dirty:
                        entry = git(root, "ls-tree", "-z", head, "--", path)
                        meta, sep, actual = entry.partition("\t")
                        fields = meta.split()
                        if (sep and actual == path + "\0" and len(fields) == 3
                                and fields[0] in {"100644", "100755"}
                                and fields[1] == "blob" and SHA.fullmatch(fields[2])):
                            postimage = fields[2]
                except ERRORS:
                    warnings.append(f"{key} could not read local delta")
            lines, names = edits(delta)
            if lines and base and path.endswith(".py"):
                functions_here = functions(base, path)
                if functions_here:
                    names = {name for start, end, name in functions_here
                             if any(a <= end and b >= start for a, b in lines)}
            details.append((key, base, head, lines, names, dirty, postimage))
        for (a, ba, ha, la, fa, da, pa), (b, bb, hb, lb, fb, db, pb) in itertools.combinations(details, 2):
            own_pr = ha == hb and a.startswith("PR#") != b.startswith("PR#")
            if own_pr and not (da or db):
                continue
            # The WT diff includes the PR itself. Do not count its identical lines twice.
            comparable = not own_pr and ba is not None and ba == bb and la and lb
            symbols = sorted(fa & fb) if not own_pr else []
            state = "unknown" if pa is None or pb is None else (
                "identical" if pa == pb else "divergent")
            results.append({
                "postimage": state,
                "left": a, "right": b, "path": path,
                "lines": intersections(la, lb) if comparable else None,
                "symbols": symbols, "file_only": not comparable and not symbols,
            })
    counts = {state: sum(row["postimage"] == state for row in results)
              for state in ("identical", "divergent", "unknown")}
    return {"complete": not warnings, "warnings": warnings,
            "sources": list(inventory.values()), "overlaps": results,
            "postimage_counts": counts}


def run(args):
    warnings, sources = [], []
    try:
        if args.github:
            sources.extend(pulls(github(args.github, warnings)))
        elif args.snapshot:
            records = json.loads(args.snapshot.read_text(encoding="utf-8"))
            if not isinstance(records, list):
                raise ValueError("Expected list")
            sources.extend(pulls(records))
        elif args.no_worktrees:
            raise ValueError("No input")
    except ERRORS:
        warnings.append("PR inputs unavailable or invalid, check API access or snapshot")
    if not args.no_worktrees:
        try:
            sources.extend(worktrees(args.base, warnings))
        except ERRORS:
            warnings.append("Worktree inventory unavailable, check base and repository")
    try:
        report = scan(sources, warnings)
    except ERRORS:
        warnings.append("Invalid or duplicate source, refresh input")
        report = scan([], warnings)
    if args.json:
        print(json.dumps(report))
    else:
        state = "INCOMPLETE" if warnings else "ADVISORY"
        print(f"{state} {len(report['sources'])} sources, {len(report['overlaps'])} shared paths by pair")
        print(json.dumps(report["postimage_counts"]))
        for warning in warnings:
            print(json.dumps(warning))
        for row in report["overlaps"]:
            print(json.dumps(row))
    return 2 if warnings else 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    inputs = parser.add_mutually_exclusive_group()
    inputs.add_argument("--github", metavar="OWNER/REPO", help="Read all open PRs, using GITHUB_TOKEN")
    inputs.add_argument("--snapshot", type=Path, help="Use an offline PR snapshot")
    parser.add_argument("--no-worktrees", action="store_true", help="PRs only")
    parser.add_argument("--base", default="origin/main", help="Local worktree comparison ref")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--watch", type=int, metavar="SECONDS", help="Repeat local scan until Ctrl+C")
    args = parser.parse_args()
    if args.watch is None:
        return run(args)
    minimum = 300 if args.github else 5
    if args.no_worktrees or os.environ.get("CI") or os.environ.get("GITHUB_ACTIONS"):
        parser.error("--watch requires local worktrees outside CI")
    if not minimum <= args.watch <= 86400:
        parser.error(f"--watch must be between {minimum} and 86400 seconds")
    status = 130
    try:
        while True:
            status = run(args)
            sys.stdout.flush()
            time.sleep(args.watch)
    except KeyboardInterrupt:
        return status


if __name__ == "__main__":
    sys.exit(main())
