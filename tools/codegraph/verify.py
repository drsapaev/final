"""Replay the 30 pinned HTTP controls from within a read-only sandbox."""

import argparse
import json
import subprocess
import sys
from pathlib import Path

if not __debug__:
    raise SystemExit("Assertions required")
parser = argparse.ArgumentParser()
parser.add_argument("--worktree", type=Path, default=Path.cwd())
parser.add_argument("--task-id", required=True)
options = parser.parse_args()
root = options.worktree.resolve(strict=True)
adapter = Path(__file__).resolve().parents[2] / "scripts/devbrain_codegraph.py"


def run(*args):
    return json.loads(
        subprocess.check_output(
            [
                sys.executable,
                "-B",
                "-E",
                "-s",
                "-S",
                str(adapter),
                *args,
                "--worktree",
                str(root),
            ],
            cwd=root,
        )
    )


d = run("status")
head = subprocess.check_output(
    ["git", "rev-parse", "HEAD"], cwd=root, text=True
).strip()
assert d["revision"] == head and not d["dirty"] and d["index"]["state"] == "ready"
assert (
    Path(d["worktree"]) == root
    and Path(d["index_path"]) == root / ".scratch/devbrain-codegraph/index.db"
)
prefix = "/api/v1"
spec = json.loads((root / "backend/openapi.json").read_text(encoding="utf8"))["paths"]
cases = {}


def route(name, m, p, graph, client_sites, via=True):
    url = prefix + p
    assert spec[url][m.lower()]["operationId"]
    lst = [("frontend/src/" + f, n) for f, n in client_sites]
    if via:
        cases[name + "_route"] = (m, url, None, 0, "source_matched", graph, lst)
    for i, (f, n) in enumerate(lst):
        cases[name + "_client" + str(i + 1)] = (
            m,
            url,
            f,
            n,
            "source_matched",
            graph,
            [(f, n)],
        )


route(
    "mount",
    "POST",
    "/password-reset/confirm",
    "resolved_mount",
    [("components/auth/ForgotPassword.tsx", 237), ("pages/ResetPasswordPage.tsx", 135)],
)
route(
    "helper",
    "POST",
    "/v2/emr/{visit_id}/workspace/labs/{instance_id}/review",
    "resolved_template",
    [("api/emrWorkspace.ts", 234)],
)
route(
    "me",
    "GET",
    "/users/me/preferences",
    "resolved_static",
    [("components/admin/UnifiedSettings.tsx", 64), ("contexts/ThemeContext.tsx", 522)],
)
route(
    "update",
    "PUT",
    "/users/me/preferences",
    "resolved_static",
    [("components/admin/UnifiedSettings.tsx", 89), ("contexts/ThemeContext.tsx", 600)],
)
route(
    "users",
    "GET",
    "/users/users",
    "resolved_static",
    [
        ("components/admin/GroupPermissionsManager.tsx", 183),
        ("components/admin/UserManagement.tsx", 247),
        ("hooks/useUsers.ts", 40),
    ],
)
route(
    "specialty",
    "GET",
    "/doctor/{specialty}/queue/today",
    "confirmed",
    [
        ("pages/CardiologistPanelUnified.tsx", 874),
        ("pages/dentist/useDentistWorklistData.ts", 148),
    ],
)
route(
    "const",
    "POST",
    "/admin/public-booking-requests/{request_id}/request-new-time",
    "confirmed",
    [("api/adminPublicBookingRequests.ts", 86)],
)
route(
    "payments",
    "POST",
    "/billing/payments",
    "confirmed",
    [("components/admin/BillingManager.tsx", 227)],
)
for key, method, path, f, n, out in [
    (
        "excluded",
        "GET",
        "/2fa/devices",
        "components/security/TwoFactorManager.tsx",
        393,
        "excluded_from_schema",
    ),
    (
        "slash",
        "GET",
        "/patients",
        "components/common/ScheduleNextModal.tsx",
        200,
        "trailing_slash_mismatch",
    ),
    (
        "base",
        "GET",
        None,
        "components/files/FileManager.tsx",
        242,
        "outside_api_prefix",
    ),
    (
        "unknownbase",
        "GET",
        None,
        "utils/patientFilePreview.ts",
        66,
        "unverified_client_prefix",
    ),
    ("unknown", "GET", "/users/{user_id}/preferences", None, 0, "unknown_operation"),
]:
    if path:
        cases[key + "_route"] = (method, prefix + path, None, 0, out, None, [])
    if f:
        cases[key + "_client"] = (method, None, "frontend/src/" + f, n, out, None, [])
route("param", "GET", "/users/users/{user_id}/preferences", None, [])


def check_one(name):
    method, path, client, line, state, graph, sites = cases[name]
    flags = (
        ["client", "--file", client, "--line", str(line)]
        if client
        else ["route", "--method", method, "--path", path]
    )
    out = run(*flags, "--task-id", options.task_id, "--limit", "15")
    assert (
        out["revision"] == head
        and out["worktree"] == d["worktree"]
        and out["index_path"] == d["index_path"]
        and out["index"]["state"] == "ready"
        and not out["dirty"]
    )
    assert (
        out["devbrain"]["mode"] == "exact_task" and out["devbrain"]["state"] == "ok"
    ), ("memory", out["devbrain"]["state"])
    op = out["result"]
    assert op["state"] == state, ("state", op["state"])
    evidence = out["archify"]["state"]
    if state == "source_matched":
        assert evidence == "verified" and op["client_scan"] == "direct_imports", (
            evidence,
            op.get("client_scan"),
        )
        assert (op["method"], op["path"], op["operationId"]) == (
            method,
            path,
            spec[path][method.lower()]["operationId"],
        ), ("op mismatch", op.get("path"))
        actual = {(c["path"], c["line"]): c for c in op["clients"]}
        for site in sites:
            assert site in actual, ("site", site, op["total_clients"])
            c = actual[site]
            assert c["graph"] == graph and c.get("raw_graph") == (
                "conflict" if graph.startswith("resolved_") else None
            ), ("unresolved", c.get("graph"))
            if name.startswith("specialty"):
                assert c["path_match"] == "string_parameter"
        if client:
            assert len(actual) == op["total_clients"] == 1
        if name.startswith("param"):
            assert not actual and op["handler"]["name"] == "get_user_preferences"
    else:
        assert (
            "handler" not in op and not op.get("clients") and evidence == "no_sources"
        )
        if state == "trailing_slash_mismatch":
            assert op.get("canonical_path") == prefix + "/patients/"


assert len(cases) == 30
for name in cases:
    check_one(name)
    print("PASS", name, flush=True)
