"""Read-only navigation for local DevBrain. Only the explicit 'index' action can build."""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import re
import sqlite3
import subprocess
import sys
from pathlib import Path

import devbrain_index as index
import devbrain_memory as memory
from devbrain_contracts import MAIN, METHODS, PREFIX, ROUTERS, ContractMap, shape
from devbrain_index import AdapterError

ROOT = index.PACKAGE
IDENTIFIER = re.compile(r"[A-Za-z_$][A-Za-z0-9_$]{0,127}")
EXCLUDE = re.compile(
    r"/(?:__tests__|__mocks__|tests?|fixtures|generated|test-utils|testing)/"
    r"|\.(?:d|spec|test|stories)\.tsx?$"
)


class Parser(argparse.ArgumentParser):
    def error(self, message):
        # Never echo raw input (for instance an accidentally pasted URL with a query string).
        raise AdapterError("invalid_arguments")


def options(argv):
    parser = Parser(allow_abbrev=False)
    parser.add_argument(
        "action", choices=["status", "index", "lookup", "route", "client"]
    )
    for key in ("symbol", "file", "path", "method", "task-id"):
        parser.add_argument("--" + key)
    parser.add_argument("--worktree", default=".")
    parser.add_argument("--line", type=int)
    parser.add_argument("--limit", type=int, default=6)
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args(argv)
    if not 1 <= args.limit <= 15 or (args.force and args.action != "index"):
        raise AdapterError("invalid_arguments")
    expected = {
        "index": set(),
        "status": set(),
        "lookup": {"symbol", "file", "task_id"},
        "client": {"file", "line", "task_id"},
        "route": {"method", "path", "task_id"},
    }
    supplied = {
        key
        for key in ("file", "line", "symbol", "method", "path", "task_id")
        if getattr(args, key) is not None
    }
    if not supplied <= expected[args.action]:
        raise AdapterError("invalid_arguments")
    if args.action == "lookup" and not IDENTIFIER.fullmatch(args.symbol or ""):
        raise AdapterError("expected_symbol_name")
    if args.action == "client" and (not args.file or not args.line or args.line < 1):
        raise AdapterError("expected_client_location")
    if args.action == "route":
        args.method = (args.method or "").lower()
        if (
            args.method not in METHODS
            or not args.path
            or len(args.path) > 400
            or not re.fullmatch(
                r"/(?:[A-Za-z0-9_.~-]+|\{[A-Za-z_]\w*\})"
                r"(?:/(?:[A-Za-z0-9_.~-]+|\{[A-Za-z_]\w*\}))*/?",
                args.path,
            )
            or ".." in args.path
        ):
            raise AdapterError("expected_method_and_path_template")
    if args.task_id is not None:
        memory.ident(args.task_id, "task")
    return args


def _archify_env(root):
    """Keep only an existing Git trust entry for this verified checkout."""
    env = index.local_env()
    count = os.environ.get("GIT_CONFIG_COUNT", "")
    if not re.fullmatch(r"[0-9]{1,3}", count):
        return env
    trusted = False
    for i in range(int(count)):
        if os.environ.get(f"GIT_CONFIG_KEY_{i}", "").lower() != "safe.directory":
            continue
        value = os.environ.get(f"GIT_CONFIG_VALUE_{i}", "")
        if not value:
            trusted = False  # Git resets prior entries at an empty value.
        elif value in (str(root), root.as_posix()):
            trusted = True
    if trusted:
        env.update(
            GIT_CONFIG_COUNT="1",
            GIT_CONFIG_KEY_0="safe.directory",
            GIT_CONFIG_VALUE_0=root.as_posix(),
        )
    return env


def js(root, module, payload):
    try:
        executable = index.local_path(ROOT, index.BUNDLE / index.NODE)
        proc = subprocess.run(
            [
                executable,
                "--max-old-space-size=384",
                str(index.local_path(ROOT, Path("scripts") / module)),
            ],
            input=json.dumps(payload).encode(),
            cwd=root,
            env=_archify_env(root) if module == "devbrain_archify.mjs" else index.local_env(),
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=90,
            check=True,
        )
        return json.loads(proc.stdout)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def evidence(root, head, points):
    sources = [{"path": p, "line": n} for p, n in sorted(points)]
    if not sources:
        return {"state": "no_sources"}
    check = js(root, "devbrain_archify.mjs", {"revision": head, "sources": sources})
    if not check:
        return {"state": "unavailable"}
    if check["state"] == "verified" and check["count"] == len(sources):
        return dict(check, sources=sources)
    return {"state": "rejected"}


def context_records(root, task_id, query, files, tracked, matches=None):
    """Return source anchors only. No local task text, summaries or inferred task IDs."""
    terms = memory.search_terms(query)
    preferred = (files if matches is None else files & matches) & tracked

    def related(item):
        paths = {a["path"] for a in item["anchors"]}
        return bool(
            files.intersection(paths)
            or (len(terms) >= 2 and memory.ranking(item, terms) == len(terms))
        )

    try:
        if task_id:
            with contextlib.chdir(root):
                actual, base = memory.context()
            if actual != root:
                return {"state": "wrong_checkout"}
            result = memory.recall(
                root,
                base,
                {"task_id": task_id, "query": query, "source_paths": preferred},
            )
            if result["status"] != "OK" or result["conflicts"]:
                return {"state": "degraded"}
            if not result.get("revision"):
                return {"state": "unknown_task"}
            items = [
                k
                for k in result["knowledge"]
                if k.get("current_assertion")
                and k.get("provenance_state") == "sources_match"
            ]
        else:
            records, errors = memory.curated_records(root)
            if errors:
                return {"state": "degraded"}
            records = [item for item in records if related(item)]
            clean = memory.clean_catalog_paths(root, records)
            items = [
                k
                for k in records
                if k["kind"] in {"fact", "lesson"}
                and k["scope"] == "repo"
                and k["anchors"]
                and all(
                    memory.source_state(root, a, catalog_paths=clean) == "sources_match"
                    for a in k["anchors"]
                )
            ]
        anchors = {
            a["path"]
            for item in items
            if related(item)
            for a in item["anchors"]
            if a["path"] in tracked
        }
        return {
            "state": "ok",
            "mode": "exact_task" if task_id else "curated",
            "paths": sorted(anchors, key=lambda p: (p not in preferred, p))[:12],
        }
    except (OSError, ValueError, KeyError, memory.MemError):
        return {"state": "unavailable"}


def _matching_files(root, flags, expression):
    # Only paths reach stdout. A textual reference is never a graph edge.
    found = subprocess.run(
        [
            "git",
            "grep",
            "--no-color",
            flags,
            "-e",
            expression,
            "--",
            "*.py",
            "*.ts",
            "*.tsx",
            "*.js",
            "*.jsx",
        ],
        cwd=root,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        timeout=45,
        check=False,
    )
    if found.returncode not in (0, 1):
        raise AdapterError("text_search_failed")
    return [p for p in found.stdout.decode().split("\0") if p]


def references(root, symbol, file, limit, tracked):
    if file:
        paths = [file]
    else:
        paths = _matching_files(root, "-IlzwF", symbol)
        if len(paths) > limit:
            # Keep a declaration file in the shortlist when imports sort first.
            declaration = (
                r"^[[:blank:]]*((export|default|declare|abstract|async)[[:blank:]]+)*"
                r"(class|def|function|interface|enum|type|const|let|var)[[:blank:]]+"
                + re.escape(symbol)
                + r"([^[:alnum:]_$]|$)"
            )
            preferred = set(_matching_files(root, "-IlzE", declaration))
            paths.sort(key=lambda p: p not in preferred)
    pattern = re.compile(r"(?<!\w)" + re.escape(symbol) + r"(?!\w)")
    result = []
    for path in paths:
        if path not in tracked or not path.endswith(
            (".py", ".ts", ".tsx", ".js", ".jsx")
        ):
            continue
        source = index.local_path(root, path)
        if not source.is_file():
            continue
        with source.open(encoding="utf-8-sig", errors="replace") as f:
            for number, line in enumerate(f, 1):
                if pattern.search(line):
                    result.append({"path": path, "line": number})
                    break
        if len(result) >= limit:
            break
    return result


def lookup(root, db, args, tracked, points):
    rows = []
    if db is not None:
        rows = db.execute(
            """
            SELECT id, file_path AS path, start_line AS line, name, kind FROM nodes
            WHERE name=? AND (? IS NULL OR file_path=?) AND kind IN
                ('function','method','class','interface','type','variable','constant','enum')
            ORDER BY file_path, start_line LIMIT ?
        """,
            (args.symbol, args.file, args.file, args.limit),
        ).fetchall()
    if not rows:
        refs = references(root, args.symbol, args.file, args.limit, tracked)
        points.update((item["path"], item["line"]) for item in refs)
        return {"state": "text_only" if refs else "not_found", "references": refs}
    definitions = []
    for row in rows:
        if row["path"] not in tracked:
            continue
        entry = {k: row[k] for k in ("path", "line", "name", "kind")}
        points.add((entry["path"], entry["line"]))
        # Keep the caller site distinct from the callee definition.
        related = db.execute(
            """
            SELECT 'caller' AS role, s.file_path AS path, e.line AS line, s.name
              FROM edges e JOIN nodes s ON s.id=e.source
              WHERE e.target=? AND e.kind='calls'
            UNION
            SELECT 'callee', t.file_path, t.start_line, t.name
              FROM edges e JOIN nodes t ON t.id=e.target
              WHERE e.source=? AND e.kind='calls' AND t.kind!='route'
            ORDER BY 1,2,3,4
        """,
            (row["id"], row["id"]),
        )
        for role in ("caller", "callee"):
            entry[role + "s"] = []
        for role, path, line, name in related:
            group = entry[role + "s"]
            if (
                path in tracked
                and line
                and line > 0
                and len(group) < args.limit
                and IDENTIFIER.fullmatch(name or "")
            ):
                group.append({"path": path, "line": line, "name": name})
                points.add((path, line))
        definitions.append(entry)
    return {"state": "graph_candidates", "definitions": definitions}


def _route_identity(handler):
    return (
        handler["path"], handler["decorator"],
        handler["path"], handler["line"], handler["name"],
    )


def _unique_route(db, handler, names):
    rows = db.execute(
        """
        SELECT r.name, h.file_path, h.start_line, h.name
        FROM nodes r
        LEFT JOIN edges e ON e.source=r.id AND e.kind='references'
        LEFT JOIN nodes h ON h.id=e.target
        WHERE r.kind='route' AND r.file_path=? AND r.start_line=?
        LIMIT 2
        """,
        (handler["path"], handler["decorator"]),
    ).fetchall()
    return (
        len(rows) == 1 and rows[0][0] in names
        and tuple(rows[0][1:]) == (handler["path"], handler["line"], handler["name"])
    )


def _shortened_href(db, source, route_id, pattern):
    """Prove that the heuristic lost a statically recovered leading expression."""
    records = db.execute(
        """
        SELECT e.metadata FROM edges e JOIN nodes s ON s.id=e.source
        WHERE s.file_path=? AND e.line=? AND e.target=? AND e.kind='calls' LIMIT 2
        """, (source["path"], source["line"], route_id)
    ).fetchall()
    if len(records) != 1:
        return False
    try:
        meta = json.loads(records[0][0] or "{}")
    except (TypeError, ValueError):
        return False
    if not isinstance(meta, dict) or meta.get("channel") != "http" or (
        meta.get("method") != source["method"].upper()
        or meta.get("synthesizedBy") != "http-client"
    ):
        return False
    href = meta.get("href")
    if not isinstance(href, str) or not href.startswith("/"):
        return False
    suffix = href.replace("${\u2026}", "{}")
    full = source["url"].removeprefix(PREFIX)
    if suffix == full or not full.endswith(suffix):
        return False
    tail = suffix.split("/")[1:]
    route = shape(pattern).split("/")[1:]
    return (
        2 <= len(tail) <= len(route) <= len(tail) + 2
        and any(seg != "{}" and seg for seg in tail)
        and all(a == "{}" or a == b for a, b in zip(route[-len(tail):], tail))
    )


def _reconcile(db, source, op, contracts, row):
    """Only report a correction when both route nodes have independent evidence."""
    method, _, pattern = row[1].partition(" ")
    if (
        op.get("state") != "source_matched" or method != op["method"]
        or source.get("method") != method.lower()
        or source.get("url") != shape(op["path"])
        or source.get("ambiguousLine") or not contracts.client_prefix
        or not op["path"].startswith(PREFIX + "/")
    ):
        return "conflict"
    h = op["handler"]
    pair = contracts.mounted_shadow(op, pattern)
    if pair:
        local, other = pair
        if tuple(row[2:]) == _route_identity(other) and _unique_route(db, h, {method + " " + local}):
            return "resolved_static"
        return "conflict"

    # A bare literal can collide with the entire mounted path of another router.
    # A folded template can lose its leading helper and become a suffix match.
    verb = method.lower()
    other = contracts.indexed_operation(verb, row[2], row[3])
    if (
        other.get("state") != "source_matched" or other["path"] == op["path"]
        or tuple(row[2:]) != _route_identity(other["handler"])
        or not other["handler"]["mount"] or not h["mount"]
    ):
        return "conflict"
    relative = op["path"].removeprefix(PREFIX)
    local = op["path"].removeprefix(contracts.bases[verb, op["path"]])
    other_local = other["path"].removeprefix(contracts.bases[verb, other["path"]])
    if (
        "{" not in relative and pattern == relative == other_local
        and other["path"] != PREFIX + pattern
    ):
        state = "resolved_mount"
    elif (
        source.get("derivedPrefix") and "{" in relative
        and other["path"] == PREFIX + pattern
        and _shortened_href(db, source, row[0], pattern)
    ):
        state = "resolved_template"
    else:
        return "conflict"
    names = {method + " " + p for p in (relative, local)}
    return state if _unique_route(db, h, names) else "conflict"


def edge_state(db, source, op, contracts=None):
    if db is None:
        return "unavailable"
    found = db.execute(
        """
        SELECT DISTINCT r.id,r.name,r.file_path,r.start_line,h.file_path,h.start_line,h.name
        FROM nodes s JOIN edges e ON e.source=s.id AND e.kind='calls'
        JOIN nodes r ON r.id=e.target AND r.kind='route'
        LEFT JOIN edges link ON link.source=r.id AND link.kind='references'
        LEFT JOIN nodes h ON h.id=link.target
        WHERE s.file_path=? AND e.line=?
    """,
        (source["path"], source["line"]),
    ).fetchall()
    if not found:
        return "missing"
    if len(found) != 1 or source.get("ambiguousLine"):
        return "conflict"
    row = found[0]
    if row[1].startswith(op["method"] + " ") and tuple(row[2:]) == _route_identity(op["handler"]):
        return "confirmed"
    if contracts is not None:
        return _reconcile(db, source, op, contracts, row)
    return "conflict"


def service_calls(db, handler, tracked, limit, points):
    if db is None:
        return []
    rows = db.execute(
        """
        SELECT DISTINCT t.file_path, t.start_line, t.name, e.line
        FROM nodes s JOIN edges e ON e.source=s.id AND e.kind='calls'
        JOIN nodes t ON t.id=e.target
        WHERE s.file_path=? AND s.start_line=? AND s.name=?
          AND t.file_path LIKE 'backend/app/services/%' AND t.kind IN ('method', 'function')
        ORDER BY e.line, t.file_path LIMIT ?
    """,
        (handler["path"], handler["line"], handler["name"], limit),
    )
    candidates = []
    for path, line, name, call in rows:
        if path in tracked and IDENTIFIER.fullmatch(name or "") and call and line:
            points.update([(handler["path"], call), (path, line)])
            candidates.append(
                {"path": path, "line": line, "name": name, "called_at": call}
            )
    return candidates


def http(root, db, args, tracked, points):
    contracts = ContractMap(root, tracked)
    if args.action == "client":
        if not contracts.client_prefix:
            return {"state": "unknown_client_prefix"}
        response = js(
            root, "devbrain_clients.mjs",
            {"files": [args.file], "line": args.line, "apiBarrel": contracts.api_barrel},
        )
        if not response:
            return {"state": "client_parser_unavailable"}
        calls = response["matches"]
        if len(calls) != 1:
            return {"state": "unresolved_client_call"}
        if not calls[0]["url"]:
            return {"state": calls[0].get("reason", "unresolved_client_call")}
        method, path = calls[0]["method"], calls[0]["url"]
    else:
        method, path = args.method, args.path
    op = contracts.client_match(method, path)
    if op["state"] != "source_matched":
        return op
    handler = op["handler"]
    points.update(
        [(handler["path"], handler["line"]), (handler["path"], handler["decorator"])]
    )
    op["service_candidates"] = service_calls(db, handler, tracked, args.limit, points)
    if handler["mount"]:
        points.update([(ROUTERS, handler["mount"]), (MAIN, contracts.main_line)])
    if args.action == "route":
        files = sorted(
            p
            for p in tracked
            if p.startswith("frontend/src/")
            and p.endswith((".ts", ".tsx"))
            and not EXCLUDE.search(p)
        )
        response = None
        if contracts.client_prefix:
            response = js(
                root,
                "devbrain_clients.mjs",
                {"files": files, "method": method, "shape": shape(path),
                 "apiBarrel": contracts.api_barrel},
            )
        if not response:
            return dict(op, client_scan="unavailable")
        calls = []
        for call in response["matches"]:
            if call.get("url") == shape(path):
                calls.append(call)
            elif call.get("url"):
                resolved = contracts.client_match(method, call["url"])
                if resolved.get("path") == op["path"] and resolved["state"] == "source_matched":
                    calls.append(call)
    op["client_scan"] = "partial" if response["skipped"] else "direct_imports"
    op["total_clients"] = len(calls)
    op["clients"] = []
    for call in calls[: args.limit]:
        points.add((call["path"], call["line"]))
        graph = edge_state(db, call, op, contracts)
        client = {"path": call["path"], "line": call["line"], "graph": graph}
        if call.get("url") and call["url"] != shape(op["path"]):
            client["path_match"] = "string_parameter"
        if graph in {"resolved_static", "resolved_mount", "resolved_template"}:
            client["raw_graph"] = "conflict"
        op["clients"].append(client)
    return op


def execute(root, args):
    head = index.revision(root)
    changed = index.dirty(root)
    database = index.local_path(root, index.CACHE / "index.db")
    output = {
        "worktree": str(root),
        "index_path": str(database),
        "revision": head,
        "snapshot": "tracked_HEAD",
        "dirty": changed,
    }
    if args.action == "index":
        if changed:
            raise AdapterError("tracked_changes")
        return dict(output, index=index.build(root, head, args.force))
    state = {"state": "dirty"} if changed else index.inspect(root, head)
    output["index"] = state
    if args.action == "status":
        try:
            index.bundle()
            builder = "ready"
        except AdapterError as exc:
            builder = str(exc)
        return dict(output, builder=builder, indexing="explicit_only")
    if changed and args.action != "lookup":
        raise AdapterError("tracked_changes")
    tracked = set(
        index.git(root, "ls-tree", "-rz", "--name-only", head).split("\0")
    ) - {""}
    if args.file is not None:
        args.file = args.file.replace("\\", "/")
        if args.file not in tracked or not args.file.endswith(
            (".py", ".ts", ".tsx", ".js", ".jsx")
        ):
            raise AdapterError("expected_tracked_source")
        index.local_path(root, args.file)
    if args.action == "client" and not (
        args.file.startswith("frontend/src/") and args.file.endswith((".ts", ".tsx"))
    ):
        raise AdapterError("expected_client_location")
    points = set()
    search = lookup if args.action == "lookup" else http
    try:
        with contextlib.ExitStack() as stack:
            db = None
            if state["state"] == "ready":
                db = stack.enter_context(contextlib.closing(index.connect(database)))
            result = search(root, db, args, tracked, points)
    except sqlite3.Error:
        output["index"] = {"state": "invalid"}
        points.clear()
        result = search(root, None, args, tracked, points)
    output["result"] = result
    query = args.symbol or result.get("handler", {}).get("name", "")
    # Rank the symbol's own locations ahead of callers, callees or linked clients.
    matches = None
    if args.action == "lookup":
        locations = result.get("definitions") or result.get("references", [])
        matches = {entry["path"] for entry in locations}
    elif result.get("handler"):
        matches = {result["handler"]["path"]}
    output["devbrain"] = context_records(
        root, args.task_id, query, {p for p, _ in points}, tracked, matches
    )
    output["archify"] = (
        {"state": "worktree_only"} if changed else evidence(root, head, points)
    )
    if index.revision(root) != head or index.dirty(root) != changed:
        raise AdapterError("checkout_changed")
    return output


def main(argv):
    try:
        args = options(argv)
        payload = execute(index.checkout(args.worktree), args)
    except AdapterError as exc:
        payload = {"error": str(exc)}
    except memory.MemError:
        payload = {"error": "invalid_task_id"}
    except (
        OSError,
        KeyError,
        TypeError,
        ValueError,
        SyntaxError,
        AttributeError,
        subprocess.SubprocessError,
        sqlite3.Error,
    ):
        payload = {"error": "local_check_failed"}
    print(json.dumps(payload, separators=(",", ":")))
    return 2 if "error" in payload else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
