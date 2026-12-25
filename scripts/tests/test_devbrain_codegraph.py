"""Tests use synthetic files and never run an indexer or read the shared task store."""

from __future__ import annotations

import importlib
import json
import sqlite3
from pathlib import Path

import pytest


@pytest.fixture
def adapter(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1]))
    return importlib.import_module("devbrain_codegraph")


@pytest.mark.parametrize(
    "value,allowed",
    [
        ("exact", True),
        ("other", False),
        ("*", False),
        ("glob", False),
        ("reset", False),
        ("", False),
    ],
)
def test_archify_only_inherits_exact_git_directory(
    tmp_path, monkeypatch, adapter, value, allowed
):
    # A Windows subprocess may lose an originally empty Git config value
    # if pytest restores it through the native process environment.
    monkeypatch.setattr(adapter.os, "environ", {})
    root = tmp_path.resolve()
    paths = {"exact": str(root), "other": str(root.parent), "glob": f"{root}/*"}
    monkeypatch.setenv("GIT_CONFIG_COUNT", "4")
    monkeypatch.setenv("GIT_CONFIG_KEY_0", "credential.helper")
    monkeypatch.setenv("GIT_CONFIG_VALUE_0", "not-forwarded")
    monkeypatch.setenv("GIT_CONFIG_KEY_1", "safe.directory")
    monkeypatch.setenv("GIT_CONFIG_VALUE_1", paths.get(value, value))
    monkeypatch.setenv("GIT_CONFIG_KEY_2", "safe.directory")
    monkeypatch.setenv("GIT_CONFIG_VALUE_2", str(root) if value == "reset" else "*")
    monkeypatch.setenv("GIT_CONFIG_KEY_3", "safe.directory")
    monkeypatch.setenv("GIT_CONFIG_VALUE_3", "" if value == "reset" else "*")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", "not-forwarded")
    monkeypatch.setenv("NODE_OPTIONS", "not-forwarded")
    env = adapter._archify_env(root)
    git = {k: v for k, v in env.items() if k.startswith("GIT_")}
    assert "NODE_OPTIONS" not in env
    assert git == (
        {
            "GIT_CONFIG_COUNT": "1",
            "GIT_CONFIG_KEY_0": "safe.directory",
            "GIT_CONFIG_VALUE_0": root.as_posix(),
        }
        if allowed
        else {}
    )
    assert "GIT_CONFIG_COUNT" not in adapter.index.local_env()


@pytest.mark.parametrize("count", ["-1", "malformed", "99999999999"])
def test_archify_rejects_invalid_git_count(adapter, tmp_path, monkeypatch, count):
    monkeypatch.setattr(adapter.os, "environ", {})
    monkeypatch.setenv("GIT_CONFIG_COUNT", count)
    assert adapter._archify_env(tmp_path) == adapter.index.local_env()


@pytest.fixture
def project(tmp_path, monkeypatch, adapter):
    idx = adapter.index
    monkeypatch.setattr(idx, "revision", lambda root: "a" * 40)
    monkeypatch.setattr(idx, "dirty", lambda root: False)
    monkeypatch.setattr(idx, "git", lambda root, *args: "src.py\0tests.py\0")
    monkeypatch.setattr(adapter, "context_records", lambda *a: {"state": "ok"})
    monkeypatch.setattr(adapter, "js", lambda *a: None)
    (tmp_path / "src.py").write_text("def sample(): pass\n", encoding="utf-8")
    (tmp_path / "tests.py").write_text("def check(): sample()\n", encoding="utf-8")
    return tmp_path


def create_graph(root, head, tmp):
    path = tmp / "fixture.db"
    conn = sqlite3.connect(path)
    try:
        conn.executescript("""
            CREATE TABLE files (path TEXT);
            INSERT INTO files VALUES ('src.py'), ('tests.py');
            CREATE TABLE nodes (id INTEGER PRIMARY KEY, name TEXT, kind TEXT, file_path TEXT,
                                start_line INTEGER);
            INSERT INTO nodes VALUES (1,'sample','function','src.py',1),
                (2,'check','function','tests.py',1),
                (3,'POST /items','route','src.py',2),
                (4,'sample','function','tests.py',3);
            CREATE TABLE edges (source INTEGER,target INTEGER,kind TEXT,line INTEGER);
            INSERT INTO edges VALUES (2,1,'calls',1), (2,3,'calls',7), (3,1,'references',2);
        """)
    finally:
        conn.close()
    return path


def run(adapter, root, *args):
    return adapter.execute(root, adapter.options(list(args)))


def test_only_foreground_index_builds(project, adapter, monkeypatch):
    idx = adapter.index
    calls = []

    def build(*args):
        calls.append(1)
        return create_graph(*args)

    monkeypatch.setattr(idx, "build_database", build)
    assert run(adapter, project, "status")["index"]["state"] == "missing"
    assert not (project / idx.CACHE).exists()
    args = ("lookup", "--symbol", "sample", "--file", "src.py")
    assert run(adapter, project, *args)["result"]["state"] == "text_only"
    assert not calls
    assert run(adapter, project, "index")["index"]["built"]
    cache = project / idx.CACHE
    before = {p.name: p.stat().st_mtime_ns for p in cache.iterdir()}
    result = run(adapter, project, *args)
    definitions = result["result"]["definitions"]
    assert len(definitions) == 1
    assert definitions[0]["callers"] == [
        {"path": "tests.py", "line": 1, "name": "check"}
    ]
    assert result["archify"]["state"] == "unavailable"
    assert not run(adapter, project, "index")["index"]["built"]
    assert len(calls) == 1
    assert {p.name: p.stat().st_mtime_ns for p in cache.iterdir()} == before
    assert run(adapter, project, "index", "--force")["index"]["built"]
    assert len(calls) == 2


@pytest.mark.parametrize(
    ("field", "value", "state"),
    [
        ("version", "unsupported", "incompatible"),
        ("revision", "b" * 40, "stale"),
        ("worktree", "another", "stale"),
        ("sha256", "0" * 64, "invalid"),
        ("format", 99, "incompatible"),
        ("size", -1, "invalid"),
    ],
)
def test_mismatched_cache_is_never_used(
    project, adapter, monkeypatch, field, value, state
):
    idx = adapter.index
    monkeypatch.setattr(idx, "build_database", create_graph)
    run(adapter, project, "index")
    manifest = project / idx.CACHE / "index.json"
    data = json.loads(manifest.read_bytes())
    data[field] = value
    manifest.write_text(json.dumps(data), encoding="utf-8")
    monkeypatch.setattr(idx, "build", lambda *a: pytest.fail("implicit indexing"))
    result = run(adapter, project, "lookup", "--symbol", "sample", "--file", "src.py")
    assert result["index"]["state"] == state
    assert result["result"]["state"] == "text_only"


def test_dirty_tree_has_no_pinned_claims(project, adapter, monkeypatch):
    monkeypatch.setattr(adapter.index, "dirty", lambda root: True)
    status = run(adapter, project, "status")
    assert status["index"]["state"] == "dirty"
    result = run(adapter, project, "lookup", "--symbol", "sample", "--file", "src.py")
    assert result["archify"]["state"] == "worktree_only"
    assert result["result"]["state"] == "text_only"
    for args in [("index",), ("route", "--method", "GET", "--path", "/api/items")]:
        with pytest.raises(adapter.AdapterError, match="tracked_changes"):
            run(adapter, project, *args)


def test_rejects_changed_revision_and_keeps_last_snapshot(
    project, adapter, monkeypatch
):
    idx = adapter.index
    monkeypatch.setattr(idx, "build_database", create_graph)
    run(adapter, project, "index")
    before = (project / idx.CACHE / "index.json").read_bytes()
    with pytest.raises(adapter.AdapterError, match="checkout_changed"):
        idx.build(project, "b" * 40)
    assert (project / idx.CACHE / "index.json").read_bytes() == before
    assert idx.inspect(project, "a" * 40)["state"] == "ready"
    with (
        idx.writer(project / idx.CACHE),
        pytest.raises(adapter.AdapterError, match="index_busy"),
    ):
        idx.build(project, "a" * 40)


def test_invalid_manifest(project, adapter, monkeypatch):
    monkeypatch.setattr(adapter.index, "build_database", create_graph)
    run(adapter, project, "index")
    (project / adapter.index.CACHE / "index.json").write_bytes(b"{")
    assert run(adapter, project, "status")["index"]["state"] == "invalid"


def test_safe_paths_reject_escapes(project, adapter):
    with pytest.raises(adapter.AdapterError, match="unsafe_local_path"):
        adapter.index.local_path(project, "../external")
    for file in ("..\\private.py", "other.py", ".env"):
        with pytest.raises(adapter.AdapterError, match="expected_tracked_source"):
            run(adapter, project, "lookup", "--symbol", "sample", "--file", file)


@pytest.mark.parametrize(
    "args",
    [
        ["index", "--symbol", "sample"],
        ["lookup", "--symbol", "a/b"],
        ["lookup", "--symbol", "-x"],
        ["route", "--method", "post", "--path", "/api/items?key=REDACT_ME"],
        ["route", "--method", "bad", "--path", "/api/items"],
        ["client", "--file", "x.ts", "--line", "0"],
        ["status", "--force"],
        ["lookup", "--symbol", "test", "--limit", "500"],
    ],
)
def test_rejects_invalid_input_without_echo(adapter, args, capsys):
    assert adapter.main(args) == 2
    out = capsys.readouterr()
    assert "REDACT_ME" not in out.out + out.err
    assert "error" in json.loads(out.out)


def test_graph_conflict_is_not_a_verified_edge(adapter, tmp_path):
    db = adapter.index.connect(create_graph(None, None, tmp_path))
    try:
        source = {"path": "tests.py", "line": 7}
        op = {
            "method": "POST",
            "handler": {"path": "src.py", "line": 1, "name": "sample", "decorator": 2},
        }
        assert adapter.edge_state(db, source, op) == "confirmed"
        assert adapter.edge_state(db, dict(source, line=9), op) == "missing"
        assert adapter.edge_state(db, source, dict(op, method="GET")) == "conflict"
        op["handler"]["path"] = "tests.py"
        assert adapter.edge_state(db, source, op) == "conflict"
        assert adapter.edge_state(None, source, op) == "unavailable"
        with pytest.raises(sqlite3.OperationalError):
            db.execute("DELETE FROM edges")
    finally:
        db.close()


@pytest.fixture
def contract(tmp_path, adapter):
    contracts = importlib.import_module("devbrain_contracts")
    url = "/api/v1/items/{item_id}"
    operation = "read_item_api_v1_items__item_id__get"
    schema = {"paths": {url: {"get": {"operationId": operation}}}}
    sources = {
        contracts.SPEC: json.dumps(schema),
        contracts.GENERATED: 'export type paths = {\n    "' + url + '": {\n'
        '        get: operations["' + operation + '"];\n    };\n};\n',
        contracts.MAIN: 'API_V1_STR = os.getenv("API_V1_STR", "/api/v1")\n'
        "app.include_router(v1_router, prefix=API_V1_STR)\n",
        contracts.ROUTERS: "from app.api.v1.endpoints import items as item_api\n"
        'api_router.include_router(item_api.router, prefix="/items")\n',
        contracts.ENDPOINTS
        + "items.py": 'router = APIRouter()\n@router.get("/{item_id}")\n'
        "def read_item(): pass\n",
    }
    for file, body in sources.items():
        path = tmp_path / file
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_text(body, encoding="utf-8")
    return contracts.ContractMap(tmp_path, set(sources))


def test_template_matches_complete_segments_only(contract):
    op = contract.match("get", "/api/v1/items/{another_name}")
    assert op["state"] == "source_matched"
    assert op["handler"]["line"] == 3 and op["handler"]["mount"] == 2
    for method, path in [
        ("get", "/items/{}"),
        ("get", "/api/v1/items/{id}/"),
        ("get", "/api/v1/items/static"),
        ("post", "/api/v1/items/{}"),
    ]:
        assert contract.match(method, path)["state"] == "unknown_operation"


@pytest.mark.parametrize(
    "failure",
    [
        "ambiguous_path",
        "ambiguous_operation_id",
        "ambiguous_handler",
        "generated_contract_mismatch",
        "handler_contract_mismatch",
    ],
)
def test_no_auto_link_on_ambiguity(contract, failure):
    key = "get", "/api/v1/items/{}"
    path, oid = contract.operations[key][0]
    if failure == "ambiguous_path":
        contract.operations[key].append((path, oid))
    if failure == "ambiguous_operation_id":
        contract.ids[oid] += 1
    if failure == "ambiguous_handler":
        contract.sources["get", path] *= 2
    if failure == "generated_contract_mismatch":
        contract.generated["get", path] = ["another"]
    if failure == "handler_contract_mismatch":
        contract.sources["get", path] = [("another", {})]
    result = contract.match(*key)
    assert result["state"] == failure and "handler" not in result


def test_duplicate_spec_key(adapter):
    contracts = importlib.import_module("devbrain_contracts")
    with pytest.raises(adapter.AdapterError, match="ambiguous_spec"):
        json.loads(
            '{"paths": {}, "paths": {}}', object_pairs_hook=contracts.unique_keys
        )


def test_memory_only_returns_current_matching_sources(adapter, monkeypatch, tmp_path):
    mem = adapter.memory
    records = [
        {"anchors": [{"path": p}], "scope": "repo", "kind": "fact", "summary": "item"}
        for p in ["src.py", "old.py", "other.py"]
    ]
    monkeypatch.setattr(mem, "curated_records", lambda root: (records, []))
    monkeypatch.setattr(mem, "clean_catalog_paths", lambda *a: set())
    monkeypatch.setattr(
        mem,
        "source_state",
        lambda _, a, **kw: (
            "source_changed" if a["path"] == "old.py" else "sources_match"
        ),
    )
    result = adapter.context_records(
        tmp_path, None, "item", {"src.py", "old.py"}, {"src.py", "old.py", "other.py"}
    )
    assert result == {"state": "ok", "mode": "curated", "paths": ["src.py"]}


def test_exact_memory_omits_checkpoint_and_conflicts(adapter, monkeypatch, tmp_path):
    mem = adapter.memory
    monkeypatch.setattr(mem, "context", lambda: (tmp_path, tmp_path))
    response = {
        "status": "OK",
        "revision": 1,
        "conflicts": [],
        "checkpoint": {"goal": "NOT_OUTPUT"},
        "knowledge": [
            {
                "current_assertion": True,
                "provenance_state": "sources_match",
                "anchors": [{"path": "src.py"}],
            }
        ],
    }
    monkeypatch.setattr(
        mem, "recall", lambda root, base, q: response if q["task_id"] == "exact" else {}
    )
    args = (tmp_path, "exact", "sample", {"src.py"}, {"src.py"})
    assert adapter.context_records(*args) == {
        "state": "ok",
        "mode": "exact_task",
        "paths": ["src.py"],
    }
    response["conflicts"].append("sample")
    assert adapter.context_records(*args) == {"state": "degraded"}


@pytest.fixture
def symbol_records(adapter, monkeypatch, tmp_path):
    mem = adapter.memory
    monkeypatch.setattr(mem, "context", lambda: (tmp_path, tmp_path))
    monkeypatch.setattr(mem, "curated_records", lambda root: ([], []))
    monkeypatch.setattr(mem, "source_state", lambda _, a, **kw: a["state"])

    def fact(name, path, summary, state="sources_match"):
        return {
            "id": name,
            "key": name,
            "kind": "fact",
            "scope": "repo",
            "summary": summary,
            "anchors": [{"path": path, "state": state}],
        }

    goal = "warehouse allocation stock report inventory"
    items = [fact(f"noise-{i}", f"dummy{i}.py", goal + " Item") for i in range(7)]
    items.append(fact("target", "target.py", "Verified declaration"))
    rows = [
        {
            "task_id": "exact",
            "revision": 1,
            "checkpoint": {"goal": goal},
            "knowledge": [],
        },
        {"task_id": "external", "revision": 1, "knowledge": items},
    ]
    monkeypatch.setattr(mem, "records", lambda base: (rows, []))
    return items


@pytest.mark.parametrize("symbol", ["Item", "X", "list_entries"])
def test_lookup_prioritizes_verified_paths_before_cutoff(
    adapter, tmp_path, symbol_records, symbol
):
    tracked = {"target.py", "dummy0.py"}
    result = adapter.context_records(tmp_path, "exact", symbol, {"target.py"}, tracked)
    assert result == {"state": "ok", "mode": "exact_task", "paths": ["target.py"]}
    assert not adapter.context_records(tmp_path, "exact", symbol, {"target.py"}, set())[
        "paths"
    ]
    assert adapter.context_records(
        tmp_path, "unknown", symbol, {"target.py"}, tracked
    ) == {"state": "unknown_task"}


@pytest.mark.parametrize("state", ["source_changed", "source_missing", "worktree_only"])
def test_path_evidence_does_not_bypass_freshness(
    adapter, tmp_path, symbol_records, state
):
    symbol_records[-1]["anchors"][0]["state"] = state
    result = adapter.context_records(
        tmp_path, "exact", "Item", {"target.py"}, {"target.py"}
    )
    assert result["paths"] == []


def test_source_priority_keeps_conflicts_and_supersession(
    adapter, tmp_path, symbol_records
):
    source = symbol_records[-1]
    other = dict(source, id="other", summary="Conflicting alternative")
    symbol_records.append(other)
    args = (tmp_path, "exact", "Item", {"target.py"}, {"target.py"})
    assert adapter.context_records(*args) == {"state": "degraded"}
    symbol_records.append(dict(source, id="new", supersedes=["other", "target"]))
    assert adapter.context_records(*args)["paths"] == ["target.py"]


@pytest.mark.parametrize(
    ("path", "declaration"),
    [("z.py", "class Item: pass"), ("z.ts", "export interface Item {}")],
)
def test_short_lookup_keeps_declaration_file_before_reference_limit(
    adapter, tmp_path, path, declaration
):
    import subprocess

    subprocess.run(["git", "init", "--quiet", "--template="], cwd=tmp_path, check=True)
    (tmp_path / "a.py").write_text("from z import Item\nclass ItemInfo: pass\n")
    (tmp_path / path).write_text(declaration + "\n")
    subprocess.run(["git", "add", "--", "a.py", path], cwd=tmp_path, check=True)

    def lookup(file):
        return adapter.references(tmp_path, "Item", file, 1, {"a.py", path})

    assert lookup(None) == [{"path": path, "line": 1}]
    assert lookup("a.py") == [{"path": "a.py", "line": 1}]


def test_verified_target_survives_path_output_limit(adapter, tmp_path, symbol_records):
    paths = {"target.py"}
    for i in range(3):
        anchors = [{"path": f"a{i}-{j}.py", "state": "sources_match"} for j in range(7)]
        paths.update(a["path"] for a in anchors)
        symbol_records.append(
            dict(
                symbol_records[-1],
                id=f"part{i}",
                key=f"part{i}",
                anchors=[{"path": "target.py", "state": "sources_match"}, *anchors],
            )
        )
    result = adapter.context_records(tmp_path, "exact", "Item", {"target.py"}, paths)
    assert len(result["paths"]) == 12
    assert result["paths"][0] == "target.py"


def test_archify_does_not_issue_unverified_citations(adapter, monkeypatch, tmp_path):
    monkeypatch.setattr(adapter, "js", lambda *a: {"state": "verified", "count": 0})
    assert adapter.evidence(tmp_path, "a" * 40, {("src.py", 1)}) == {
        "state": "rejected"
    }
    assert adapter.evidence(tmp_path, "a" * 40, set()) == {"state": "no_sources"}


def test_client_ast_keeps_import_and_discards_shadowed_calls(tmp_path, adapter):
    import subprocess

    idx = adapter.index
    node = adapter.ROOT / idx.BUNDLE / idx.NODE
    if not (node.is_file() and (adapter.ROOT / idx.TOOLS / "typescript").is_dir()):
        pytest.skip("Optional client parser is not installed")
    path = "frontend/src/hooks/Example.ts"
    target = tmp_path / path
    target.parent.mkdir(parents=True)
    target.write_text(
        "import { api as gateway } from '@/api/client';\n"
        "gateway.get(`/items/${id}?filter=NOT_OUTPUT`);\n"
        "function other(gateway) {gateway.get('/shadow');}\n"
        "gateway.post(unknownUrl);\n"
        "gateway.get('/first'); gateway.get('/second');\n",
        encoding="utf-8",
    )

    def parse(line):
        raw = subprocess.check_output(
            [str(node), str(adapter.ROOT / "scripts/devbrain_clients.mjs")],
            cwd=tmp_path,
            env=idx.local_env(),
            input=json.dumps({"files": [path], "line": line}).encode(),
            timeout=30,
        )
        assert b"NOT_OUTPUT" not in raw
        return json.loads(raw)["matches"]

    assert parse(2) == [
        {"path": path, "line": 2, "url": "/api/v1/items/{}", "method": "get"}
    ]
    assert parse(3) == []
    assert parse(4)[0]["url"] is None
    assert [m["ambiguousLine"] for m in parse(5)] == [True, True]


def test_http_keeps_contract_when_graph_offline(adapter, contract, monkeypatch):
    monkeypatch.setattr(adapter, "ContractMap", lambda *args: contract)
    contract.client_prefix = True
    call = {
        "path": "frontend/src/example.ts",
        "line": 2,
        "method": "get",
        "url": "/api/v1/items/{}",
    }
    monkeypatch.setattr(adapter, "js", lambda *args: {"matches": [call], "skipped": 0})
    points = set()
    args = adapter.options(["route", "--method", "get", "--path", "/api/v1/items/{id}"])
    result = adapter.http(None, None, args, set(), points)
    assert result["state"] == "source_matched"
    assert result["clients"][0]["graph"] == "unavailable"
    assert (call["path"], 2) in points
    assert result["service_candidates"] == []


@pytest.fixture
def split_router(tmp_path, adapter):
    """Two decorators on a shared router. Only the published paths include /teams."""
    mod = importlib.import_module("devbrain_contracts")
    fixed = "/api/v1/teams/current/settings"
    template = "/api/v1/teams/teams/{team_id}/settings"
    operations = {fixed: "current_settings", template: "team_settings"}
    schema = {p: {"get": {"operationId": oid}} for p, oid in operations.items()}
    ts = "".join(
        f'    "{p}": {{\n        get: operations["{oid}"];\n    }};\n'
        for p, oid in operations.items()
    )
    a = mod.ENDPOINTS + "teams/_current.py"
    b = mod.ENDPOINTS + "teams/_by_id.py"
    files = {
        mod.SPEC: json.dumps({"paths": schema}),
        mod.GENERATED: "export type paths = {\n" + ts + "};\n",
        mod.MAIN: 'API_V1_STR = os.getenv("API_V1_STR", "/api/v1")\n'
        "app.include_router(v1_router, prefix=API_V1_STR)\n",
        mod.RUNTIME: "const apiBaseUrl = `${apiOrigin}/api/v1`",
        mod.ROUTERS: "from app.api.v1.endpoints import teams\n"
        'api_router.include_router(teams.router, prefix="/teams")\n',
        mod.ENDPOINTS + "teams/_shared.py": "router = APIRouter()\n",
        a: '@router.get("/current/settings", operation_id="current_settings")\n'
        "def current(): pass\n",
        b: '@router.get("/teams/{team_id}/settings", operation_id="team_settings")\n'
        "def other(): pass\n",
    }
    for path, text in files.items():
        file = tmp_path / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text, encoding="utf-8")
    contracts = mod.ContractMap(tmp_path, set(files))
    call = {"path": "tests.py", "line": 7, "url": fixed, "method": "get"}
    db = sqlite3.connect(create_graph(None, None, tmp_path))
    try:
        db.execute("DELETE FROM nodes WHERE id IN (1,3,4)")
        db.executemany(
            "INSERT INTO nodes VALUES (?,?,?,?,?)",
            [
                (1, "other", "function", b, 2),
                (3, "GET /teams/{team_id}/settings", "route", b, 1),
                (4, "GET /current/settings", "route", a, 1),
                (5, "current", "function", a, 2),
            ],
        )
        db.execute("INSERT INTO edges VALUES (4,5,'references',1)")
        db.commit()
        yield db, contracts, call, template
    finally:
        db.close()


@pytest.mark.parametrize("action", ["route", "client"])
def test_mounted_literal_resolves_only_at_read_time(adapter, split_router, monkeypatch, action):
    db, contracts, call, _ = split_router
    db.execute("PRAGMA query_only=ON")
    monkeypatch.setattr(adapter, "ContractMap", lambda *args: contracts)
    monkeypatch.setattr(adapter, "js", lambda *args: {"matches": [call], "skipped": 0})
    flags = (
        ["--method", "get", "--path", call["url"]]
        if action == "route"
        else ["--file", call["path"], "--line", str(call["line"])]
    )
    points = set()
    op = adapter.http(None, db, adapter.options([action, *flags]), set(), points)
    assert op["state"] == "source_matched" and op["handler"]["name"] == "current"
    assert op["clients"] == [
        {"path": "tests.py", "line": 7, "graph": "resolved_static", "raw_graph": "conflict"}
    ]
    assert (op["handler"]["path"], 2) in points
    assert all(not path.endswith("_by_id.py") for path, _ in points)
    assert db.execute("SELECT target FROM edges WHERE line=7").fetchall() == [(3,)]


@pytest.mark.parametrize(
    "change",
    [
        "DELETE FROM nodes WHERE id=4",
        "DELETE FROM edges WHERE source=4",
        "UPDATE nodes SET name='PUT /current/settings' WHERE id=4",
        "UPDATE nodes SET name='wrong' WHERE id=5",
        "UPDATE nodes SET name='GET /teams/{id}/settings' WHERE id=3",
        "UPDATE nodes SET name='GET /teams/{team_id}/other' WHERE id=3",
        "UPDATE nodes SET name='POST /teams/{team_id}/settings' WHERE id=3",
        "UPDATE nodes SET start_line=3 WHERE id=1",
        "INSERT INTO edges VALUES (2,4,'calls',7)",
        "INSERT INTO edges VALUES (4,1,'references',1)",
        "INSERT INTO nodes SELECT 9,name,kind,file_path,start_line FROM nodes WHERE id=4",
    ],
)
def test_mounted_literal_rejects_incomplete_graph(adapter, split_router, change):
    db, contracts, call, _ = split_router
    db.execute(change)
    op = contracts.match("get", call["url"])
    assert adapter.edge_state(db, call, op, contracts) == "conflict"


@pytest.mark.parametrize("issue", ["client", "method", "same_line", "mount", "types", "prefix", "extra"])
def test_mounted_literal_requires_unique_evidence(adapter, split_router, issue):
    db, contracts, call, template = split_router
    op = contracts.match("get", call["url"])
    if issue == "client":
        call["url"] = "/api/v1/teams/{}/settings"
    if issue == "method":
        call["method"] = "put"
    if issue == "same_line":
        call["ambiguousLine"] = True
    if issue == "mount":
        contracts.sources["get", template][0][1]["mount"] += 1
    if issue == "types":
        contracts.generated["get", template] = ["wrong"]
    if issue == "prefix":
        contracts.client_prefix = False
    if issue == "extra":
        contracts.operations["get", "/api/v1/teams/{}/settings"].append((template, "extra"))
    assert adapter.edge_state(db, call, op, contracts) == "conflict"


def test_mounted_literal_preserves_actual_parameter_and_direct_edges(adapter, split_router):
    db, contracts, call, template = split_router
    param = contracts.match("get", template)
    dynamic = dict(call, url=adapter.shape(template))
    assert adapter.edge_state(db, dynamic, param, contracts) == "confirmed"
    db.execute("UPDATE edges SET target=4 WHERE line=7")
    literal = contracts.match("get", call["url"])
    assert adapter.edge_state(db, call, literal, contracts) == "confirmed"
    assert adapter.edge_state(db, dynamic, param, contracts) == "conflict"


def test_exact_paths_and_plain_string_parameters_are_distinct(split_router):
    _, contracts, call, template = split_router
    literal = template.replace("{team_id}", "west")
    assert contracts.client_match("get", literal)["state"] == "unknown_operation"
    assert contracts.client_match("get", call["url"] + "/") == {
        "state": "trailing_slash_mismatch", "canonical_path": call["url"]
    }
    contracts.templates["get", len(template.split("/"))] = [(template, {"team_id"})]
    resolved = contracts.client_match("get", literal)
    assert resolved["path"] == template and resolved["path_match"] == "string_parameter"
    assert contracts.client_match("get", literal.replace("west", "bad%2Fvalue"))["state"] == "unknown_operation"
    assert contracts.client_match("post", literal)["state"] == "unknown_operation"
    contracts.templates["get", len(template.split("/"))].append((template, set()))
    assert contracts.client_match("get", literal)["state"] == "unknown_operation"


def test_hidden_route_does_not_borrow_another_method(tmp_path, contract):
    mod = importlib.import_module("devbrain_contracts")
    file = tmp_path / mod.ENDPOINTS / "items.py"
    source = file.read_text(encoding="utf8")
    file.write_text(source + '@router.post("/special", include_in_schema=False)\n'
                    'def internal(): pass\n', encoding="utf8")
    tracked = {p.relative_to(tmp_path).as_posix() for p in tmp_path.rglob("*") if p.is_file()}
    contracts = mod.ContractMap(tmp_path, tracked)
    assert contracts.client_match("post", "/api/v1/items/special") == {"state": "excluded_from_schema"}
    assert contracts.client_match("get", "/api/v1/items/special") == {"state": "unknown_operation"}


def test_mount_collision_needs_two_published_handlers(adapter, split_router):
    db, contracts, call, template = split_router
    op = contracts.match("get", call["url"])
    # Raw template omitted a mount, exactly matching a different router's public URL.
    shadow = "/api/v1/archive/teams/current/settings"
    key = "get", shadow
    contracts.operations[key] = [(shadow, "team_settings")]
    contracts.generated[key] = ["team_settings"]
    contracts.bases[key] = "/api/v1/archive"
    contracts.sources[key] = contracts.sources["get", template]
    other = contracts.sources[key][0][1]
    contracts.by_decorator["get", other["path"], other["decorator"]] = [shadow]
    db.execute("UPDATE nodes SET name='GET /teams/current/settings' WHERE id=3")
    assert adapter.edge_state(db, call, op, contracts) == "resolved_mount"
    assert adapter.edge_state(db, dict(call, ambiguousLine=True), op, contracts) == "conflict"
    contracts.generated[key] = ["unrelated"]
    assert adapter.edge_state(db, call, op, contracts) == "conflict"
    contracts.generated[key] = ["team_settings"]
    db.execute("DELETE FROM edges WHERE source=4")
    assert adapter.edge_state(db, call, op, contracts) == "conflict"


def test_lost_prefix_requires_the_original_http_suffix(adapter, split_router):
    db, contracts, call, template = split_router
    db.execute("ALTER TABLE edges ADD COLUMN metadata TEXT")
    site = dict(call, url="/api/v1/work/{}/labs/{}/review", derivedPrefix=True)
    meta = {"method": "GET", "channel": "http", "synthesizedBy": "http-client",
            "href": "/labs/${\u2026}/review"}
    pattern = "/other/{category}/{id}/review"
    db.execute("UPDATE edges SET metadata=? WHERE line=7", (json.dumps(meta),))
    assert adapter._shortened_href(db, site, 3, pattern)
    assert not adapter._shortened_href(db, site, 3, "/other/{cat}/{id}/else")
    assert not adapter._shortened_href(db, dict(site, method="put"), 3, pattern)
    assert not adapter._shortened_href(db, dict(site, url="/api/v1/labs/{}/review"), 3, pattern)
    db.execute("UPDATE edges SET metadata='not-json' WHERE line=7")
    assert not adapter._shortened_href(db, site, 3, pattern)


def test_client_ast_constant_prefix_helper_request_and_fetch(adapter, tmp_path):
    file = "frontend/src/api/Example.ts"
    target = tmp_path / file
    target.parent.mkdir(parents=True)
    target.write_text(
        "import { api } from './client';\n"
        "import { getApiBaseUrl } from './runtime';\n"
        "const base = getApiBaseUrl();\n"
        "const path = '/requests';\n"
        "function prefix(id: string) {return `/work/${id}/desk`;}\n"
        "api.get(`${path}/${encodeURIComponent(id)}/notes`);\n"
        "api.post(`${prefix(id)}/labs/${testId}/review`);\n"
        "api.request({method:'POST',url:'/apply',data:body});\n"
        "fetch(`${base}/samples?ignored=NEVER_ECHO`, {method:'DELETE'});\n"
        "fetch('/files/statistics');\n"
        "function example(base: string) {fetch(`${base}/files/preview`);}\n"
        "function fake(api: any) {api.get('/wrong');}\n"
        "api.request({method:'POST',url:'/ambiguous',...more});\n"
        "function unsafe(id: string) {return make(id);}\n"
        "api.get(`${unsafe(id)}/review`);\n"
        "function nested(fetch:any) {fetch('/api/v1/wrong');}\n",
        encoding="utf8",
    )
    data = adapter.js(tmp_path, "devbrain_clients.mjs", {"files": [file], "all": True})
    assert data and not data["skipped"] and "NEVER_ECHO" not in str(data)
    hits = {c["line"]: c for c in data["matches"]}
    assert set(hits) == {6, 7, 8, 9, 10, 11, 15}
    assert hits[6]["url"] == "/api/v1/requests/{}/notes"
    assert hits[7]["url"] == "/api/v1/work/{}/desk/labs/{}/review" and hits[7]["derivedPrefix"]
    assert hits[8]["method"] == "post" and hits[8]["url"] == "/api/v1/apply"
    assert hits[9]["method"] == "delete" and hits[9]["url"] == "/api/v1/samples"
    assert hits[10]["reason"] == "outside_api_prefix" and hits[10]["url"] is None
    assert hits[11]["reason"] == "unverified_client_prefix" and hits[11]["url"] is None
    assert hits[15]["url"] is None


def test_multiple_calls_on_same_line_do_not_guess(adapter, contract, monkeypatch):
    monkeypatch.setattr(adapter, "ContractMap", lambda *args: contract)
    contract.client_prefix = True
    monkeypatch.setattr(adapter, "js", lambda *args: {"matches": [{}, {}]})
    args = adapter.options(
        ["client", "--file", "frontend/src/example.ts", "--line", "3"]
    )
    assert adapter.http(None, None, args, set(), set()) == {
        "state": "unresolved_client_call"
    }


def test_failed_rebuild_keeps_working_index(adapter, project, monkeypatch):
    idx = adapter.index
    monkeypatch.setattr(idx, "build_database", create_graph)
    run(adapter, project, "index")

    def fail(*args):
        raise idx.AdapterError("codegraph_bundle_missing")

    monkeypatch.setattr(idx, "build_database", fail)
    with pytest.raises(idx.AdapterError, match="codegraph_bundle_missing"):
        run(adapter, project, "index", "--force")
    assert run(adapter, project, "status")["index"]["state"] == "ready"


@pytest.mark.parametrize(
    "name", [".env", ".env.local", "../outside.py", "storage/ignored.py", "src/link"]
)
def test_snapshot_rejects_unsafe_entries(adapter, monkeypatch, tmp_path, name):
    import tarfile

    def make_archive(*args):
        with tarfile.open(tmp_path / "source.tar", "w") as stream:
            entry = tarfile.TarInfo(name)
            if name == "src/link":
                entry.type = tarfile.SYMTYPE
                entry.linkname = "../outside.py"
            stream.addfile(entry)

    monkeypatch.setattr(adapter.index, "git", make_archive)
    with pytest.raises(adapter.AdapterError, match="unsupported_snapshot_entry"):
        adapter.index.export_revision(tmp_path, "a" * 40, tmp_path)


def test_index_uses_only_local_foreground_cli(adapter, monkeypatch, tmp_path):
    idx = adapter.index
    monkeypatch.setenv("SYNTHETIC_PRIVATE_VALUE", "do_not_forward")
    monkeypatch.setattr(idx, "bundle", lambda: ("node", "codegraph.js"))
    monkeypatch.setattr(idx, "export_revision", lambda *args: tmp_path)
    invocations = []

    def capture(argv, **kwargs):
        invocations.append(argv)
        assert "SYNTHETIC_PRIVATE_VALUE" not in kwargs["env"]
        assert kwargs["env"]["CODEGRAPH_NO_DAEMON"] == "1"
        assert kwargs["env"]["CODEGRAPH_TELEMETRY"] == "0"
        assert kwargs["env"]["CODEGRAPH_NO_DOWNLOAD"] == "1"
        assert not kwargs.get("shell")
        if "init" in argv and argv[0] == "node":
            (tmp_path / ".codegraph").mkdir()
            (tmp_path / ".codegraph/codegraph.db").touch()

    monkeypatch.setattr(idx.subprocess, "run", capture)
    idx.build_database(tmp_path, "a" * 40, tmp_path)
    commands = [argv for argv in invocations if argv[0] == "node"]
    assert len(commands) == 1
    assert commands[0][-4:] == ["init", ".", "--local-only", "--yes"]


def test_two_roots_same_revision_independent_defaults(adapter, project, monkeypatch):
    idx = adapter.index
    sibling = project.parent / "other checkout"
    sibling.mkdir()
    monkeypatch.setattr(idx, "build", lambda *a: pytest.fail("implicit indexing"))
    paths = []
    for root in (project, sibling):
        status = run(adapter, root, "status")
        assert status["worktree"] == str(root)
        assert status["revision"] == "a" * 40
        assert status["index"]["state"] == "missing"
        assert status["indexing"] == "explicit_only"
        assert status["index_path"] == str(root / idx.CACHE / "index.db")
        paths.append(status["index_path"])
        assert not (root / idx.CACHE).exists()
    assert paths[0] != paths[1]


def test_checkout_accepts_only_expected_clone_and_registered_root(
    adapter, monkeypatch, tmp_path
):
    idx = adapter.index
    main = tmp_path / "main"
    common = main / ".git"
    admin = common / "worktrees" / "linked"
    admin.mkdir(parents=True)
    linked = tmp_path / "linked path"
    nested = linked / "subdir"
    nested.mkdir(parents=True)
    pointer = linked / ".git"
    pointer.touch()
    backlink = admin / "gitdir"
    backlink.write_text(str(pointer) + "\n", encoding="utf-8")
    monkeypatch.setattr(idx, "COMMON", common)
    identity = (common, linked, admin)
    registered = [main, linked]

    def get_git(root, *args):
        if args[0] == "rev-parse":
            return "\n".join(str(p) for p in identity)
        assert root == main and args == ("worktree", "list", "--porcelain", "-z")
        return "".join(f"worktree {p}\0HEAD {'a' * 40}\0\0" for p in registered)

    monkeypatch.setattr(idx, "git", get_git)
    assert idx.checkout(nested) == linked
    registered.remove(linked)
    with pytest.raises(idx.AdapterError, match="unregistered_worktree"):
        idx.checkout(linked)
    registered.append(linked)
    backlink.write_text(str(common), encoding="utf-8")
    with pytest.raises(idx.AdapterError, match="invalid_worktree"):
        idx.checkout(linked)
    identity = (common, main, common)
    assert idx.checkout(main) == main
    identity = (tmp_path, main, common)
    with pytest.raises(idx.AdapterError, match="outside_clone"):
        idx.checkout(main)


@pytest.mark.parametrize(
    "name", ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]
)
def test_git_overrides_fail_before_worktree_access(
    adapter, tmp_path, monkeypatch, name
):
    monkeypatch.setenv(name, str(tmp_path))
    with pytest.raises(adapter.AdapterError, match="git_environment_override"):
        adapter.index.checkout(tmp_path)


def test_unavailable_target_cannot_fall_back_to_callers_directory(adapter, tmp_path):
    for arg in ("", tmp_path / "missing"):
        with pytest.raises(adapter.AdapterError, match="invalid_worktree"):
            adapter.index.checkout(arg)


def test_executables_and_modules_come_from_installation(adapter, tmp_path, monkeypatch):
    from types import SimpleNamespace

    idx = adapter.index
    node, cli = idx.bundle()
    assert (node, cli) == (
        adapter.ROOT / idx.BUNDLE / idx.NODE,
        adapter.ROOT / idx.BUNDLE / "lib/dist/bin/codegraph.js",
    )

    def check(argv, **kwargs):
        assert Path(argv[0]) == node
        assert Path(argv[-1]) == adapter.ROOT / "scripts/devbrain_archify.mjs"
        assert kwargs["cwd"] == tmp_path
        assert "NODE_OPTIONS" not in kwargs["env"]
        return SimpleNamespace(stdout=b'{"state":"verified","count":1}')

    monkeypatch.setenv("NODE_OPTIONS", "not_forwarded")
    monkeypatch.setattr(adapter.subprocess, "run", check)
    assert adapter.js(tmp_path, "devbrain_archify.mjs", {})["state"] == "verified"
