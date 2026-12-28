"""The external publisher must hold on stale, failed, or ambiguous inputs."""
import json
import subprocess
import sys
from unittest.mock import Mock

import pytest

from scripts import check_frontend_cutover as gate

SHA = "b" * 40
LIVE = "a" * 40
TIME = 1_800_000_000
UPDATED = (TIME - 86400 - 60) * 1000
NONCE = "d" * 32
MARKER = f"// FinalClinic-API {SHA} https://api.finalclinic.fyi/api/v1"
CLI = ["check_frontend_cutover.py", "--candidate", SHA, "--live", LIVE, "--alias-updated-ms"]


@pytest.fixture
def inputs(monkeypatch):
    run = {"id": 1, "head_sha": SHA, "head_branch": "main", "event": "push",
           "head_repository": {"full_name": "drsapaev/final"}, "status": "completed", "conclusion": "success"}
    jobs = [{"name": name, "conclusion": "success", "status": "completed"} for name in gate.JOBS]
    release = {"challenge": NONCE, "instance": "f" * 32, "schema_sha256": gate.schema_digest({"paths": {}}),
               "database_sha256": "e" * 64, "launch_sha256": "c" * 64,
               "ready": True, "verified_at": TIME}
    monkeypatch.setattr(gate.time, "time", lambda: TIME)
    monkeypatch.setattr(gate.secrets, "token_hex", lambda size: NONCE)
    monkeypatch.setattr(gate, "git", Mock(side_effect=[SHA.encode(), b"", b"", b'{"paths":{}}']))
    monkeypatch.setattr(gate, "github", Mock(side_effect=[{"workflow_runs": [run]}, {"jobs": jobs}]))
    monkeypatch.setattr(gate, "read_health", Mock(return_value={
        "ok": True, "db": "ok", "revision": SHA, "frontend_release": release,
    }))
    return run, jobs, release


def test_pass_proof_is_bound_to_origin_previous_alias_ci_and_process(inputs, monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", [*CLI, str(UPDATED), "--worker-marker", MARKER])
    assert gate.main() == 0
    output = capsys.readouterr()
    expected = {"revision": SHA, "previous": LIVE, "alias_updated_ms": UPDATED,
                "ci_run": 1, "instance": "f" * 32, "verified_at": TIME,
                "database_sha256": "e" * 64, "launch_sha256": "c" * 64,
                "schema_sha256": inputs[2]["schema_sha256"]}
    assert output.out == json.dumps(expected, sort_keys=True) + "\n"
    assert output.err == ""
    assert gate.git.call_args_list[2].args == ("merge-base", "--is-ancestor", LIVE, SHA)
    assert gate.git.call_args.args == ("show", SHA + ":backend/openapi.json")
    gate.read_health.assert_called_once_with(public=True, challenge=NONCE)


def test_cli_requires_worker_marker(inputs, monkeypatch):
    monkeypatch.setattr(sys, "argv", [*CLI, str(UPDATED)])
    with pytest.raises(SystemExit) as exit_info:
        gate.main()
    assert exit_info.value.code == 2
    gate.git.assert_not_called()


@pytest.mark.parametrize("marker", [
    "", MARKER.replace(SHA, LIVE), MARKER.replace(SHA, SHA.upper()),
    MARKER.replace("https:", "http:"), MARKER.replace("api.finalclinic.fyi", "staging.invalid"),
    MARKER.replace("/api/v1", "/api/v2"), MARKER + "/", MARKER + "\n", MARKER + "\n" + MARKER,
])
def test_unexpected_worker_marker_blocks_before_git_or_public_calls(inputs, marker):
    with pytest.raises(ValueError, match="worker"):
        gate.check(SHA, LIVE, UPDATED, marker)
    gate.git.assert_not_called()
    gate.read_health.assert_not_called()


@pytest.mark.parametrize("timestamp", [
    str(TIME + 1), f"+{UPDATED}", f"0{UPDATED}", f"{UPDATED} ", f"{UPDATED:_}", f"{UPDATED}.0",
])
def test_cli_rejects_noncanonical_alias_milliseconds(inputs, monkeypatch, capsys, timestamp):
    monkeypatch.setattr(sys, "argv", [*CLI, timestamp, "--worker-marker", MARKER])
    assert gate.main() == 1
    assert capsys.readouterr().out == ""
    gate.git.assert_not_called()


@pytest.mark.parametrize("field,wrong", [
    ("ready", False), ("ready", 1), ("verified_at", TIME + 1), ("verified_at", TIME - 86400),
    ("verified_at", None), ("verified_at", str(TIME)), ("schema_sha256", "1" * 64),
    ("instance", None), ("challenge", "stale"),
    ("database_sha256", "f" * 63), ("database_sha256", 1),
    ("launch_sha256", "G" * 64), ("launch_sha256", None),
])
def test_missing_or_stale_proof_holds(inputs, field, wrong):
    inputs[2][field] = wrong
    with pytest.raises(ValueError):
        gate.check(SHA, LIVE, UPDATED, MARKER)


@pytest.mark.parametrize("field", ["database_sha256", "launch_sha256"])
def test_missing_host_identity_blocks_release(inputs, field):
    del inputs[2][field]
    with pytest.raises(ValueError):
        gate.check(SHA, LIVE, UPDATED, MARKER)


@pytest.mark.parametrize("updated", [
    0, TIME + 1, 10**12 - 1, 10**13, str(UPDATED), float(UPDATED), True, TIME * 1000, TIME * 1000 + 1,
])
def test_alias_rollback_or_missing_timestamp_consumes_proof(inputs, updated):
    with pytest.raises(ValueError):
        gate.check(SHA, LIVE, updated, MARKER)


@pytest.mark.parametrize("system", ["ubuntu-24.04", "windows-latest"])
@pytest.mark.parametrize("outcome", ["missing", "skipped", "failure"])
def test_each_release_matrix_job_is_mandatory(inputs, system, outcome):
    jobs = inputs[1]
    release_job = next(job for job in jobs if job["name"] == f"Frontend release ({system})")
    if outcome == "missing":
        jobs.remove(release_job)
    else:
        release_job["conclusion"] = outcome
    with pytest.raises(ValueError, match="CI"):
        gate.check(SHA, LIVE, UPDATED, MARKER)
    gate.read_health.assert_not_called()


@pytest.mark.parametrize("issue", ["downgrade", "same", "dirty", "checkout", "sha", "push", "fork",
                                   "failed", "pending", "skipped", "missing", "bad-sha"])
def test_checks_fail_before_live_probe(inputs, issue):
    run, jobs, _ = inputs
    if issue == "downgrade":
        gate.git.side_effect = [SHA.encode(), b"", subprocess.CalledProcessError(1, "merge-base")]
    elif issue == "dirty":
        gate.git.side_effect = [SHA.encode(), b"unreviewed"]
    elif issue == "checkout":
        gate.git.side_effect = [LIVE.encode()]
    elif issue == "sha":
        run["head_sha"] = LIVE
    elif issue == "push":
        run["event"] = "pull_request"
    elif issue == "fork":
        run["head_repository"]["full_name"] = "other/final"
    elif issue == "failed":
        run["conclusion"] = "failure"
    elif issue == "pending":
        run["status"] = "in_progress"
    elif issue == "skipped":
        jobs[0]["conclusion"] = "skipped"
    elif issue == "missing":
        jobs.clear()
    with pytest.raises((ValueError, subprocess.CalledProcessError)):
        gate.check("f" if issue == "bad-sha" else SHA, SHA if issue == "same" else LIVE, UPDATED, MARKER)
    gate.read_health.assert_not_called()
