"""The external publisher must hold on stale, failed, or ambiguous inputs."""
import subprocess
from unittest.mock import Mock

import pytest

from scripts import check_frontend_cutover as gate

SHA = "b" * 40
LIVE = "a" * 40
TIME = 1_800_000_000
UPDATED = (TIME - 60) * 1000
NONCE = "d" * 32


@pytest.fixture
def inputs(monkeypatch):
    run = {"id": 1, "head_sha": SHA, "head_branch": "main", "event": "push",
           "head_repository": {"full_name": "drsapaev/final"}, "status": "completed", "conclusion": "success"}
    jobs = [{"name": name, "conclusion": "success", "status": "completed"} for name in gate.JOBS]
    release = {"challenge": NONCE, "instance": "f" * 32, "schema_sha256": gate.schema_digest({"paths": {}}),
               "ready": True, "verified_at": TIME}
    monkeypatch.setattr(gate.time, "time", lambda: TIME)
    monkeypatch.setattr(gate.secrets, "token_hex", lambda size: NONCE)
    monkeypatch.setattr(gate, "git", Mock(side_effect=[SHA.encode(), b"", b"", b'{"paths":{}}']))
    monkeypatch.setattr(gate, "github", Mock(side_effect=[{"workflow_runs": [run]}, {"jobs": jobs}]))
    monkeypatch.setattr(gate, "read_health", Mock(return_value={
        "ok": True, "db": "ok", "revision": SHA, "frontend_release": release,
    }))
    return run, jobs, release


def test_pass_proof_is_bound_to_origin_previous_alias_ci_and_process(inputs):
    result = gate.check(SHA, LIVE, UPDATED)
    assert result == {"revision": SHA, "previous": LIVE, "alias_updated_ms": UPDATED,
                      "ci_run": 1, "instance": "f" * 32, "verified_at": TIME,
                      "schema_sha256": inputs[2]["schema_sha256"]}
    assert gate.git.call_args_list[2].args == ("merge-base", "--is-ancestor", LIVE, SHA)
    assert gate.git.call_args.args == ("show", SHA + ":backend/openapi.json")
    gate.read_health.assert_called_once_with(public=True, challenge=NONCE)


@pytest.mark.parametrize("field,wrong", [
    ("ready", False), ("ready", 1), ("verified_at", TIME + 1), ("verified_at", TIME - 86400),
    ("verified_at", None), ("verified_at", str(TIME)), ("schema_sha256", "1" * 64),
    ("instance", None), ("challenge", "stale"),
])
def test_missing_or_stale_proof_holds(inputs, field, wrong):
    inputs[2][field] = wrong
    with pytest.raises(ValueError):
        gate.check(SHA, LIVE, 1)


@pytest.mark.parametrize("updated", [0, TIME * 1000, TIME * 1000 + 1])
def test_alias_rollback_or_missing_timestamp_consumes_proof(inputs, updated):
    with pytest.raises(ValueError):
        gate.check(SHA, LIVE, updated)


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
        gate.check("f" if issue == "bad-sha" else SHA, SHA if issue == "same" else LIVE, UPDATED)
    gate.read_health.assert_not_called()
