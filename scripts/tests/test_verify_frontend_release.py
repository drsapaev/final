"""Synthetic probes for the post-migration handoff. Never contact a clinic host."""
import importlib.util
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock

import pytest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("verify_frontend_release", ROOT / "scripts/verify_frontend_release.py")
release = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(release)

SHA = "a" * 40
DIGEST = "b" * 64
INSTANCE = "c" * 32
NONCE = "d" * 32


def payload():
    return {
        "ok": True, "db": "ok", "revision": SHA,
        "frontend_release": {
            "challenge": NONCE, "instance": INSTANCE, "schema_sha256": DIGEST, "ready": False,
        },
    }


@pytest.mark.parametrize("key,value", [
    ("ok", 1), ("ok", "true"), ("ok", False), ("db", "unavailable"),
    ("revision", "b" * 40), ("challenge", "stale"), ("schema_sha256", "0" * 64),
    ("instance", ""), ("instance", 123), ("instance", "x" * 32),
])
def test_wrong_contract_revision_or_freshness_blocks(key, value):
    data = payload()
    target = data if key in data else data["frontend_release"]
    target[key] = value
    with pytest.raises(ValueError):
        release.validate_probe(data, SHA, DIGEST, NONCE)


def test_request_uses_only_the_expected_origins_and_rejects_redirects(monkeypatch):
    https = Mock()
    monkeypatch.setattr(release.http.client, "HTTPSConnection", https)
    conn = https.return_value
    response = conn.getresponse.return_value
    response.status = 302
    with pytest.raises(ValueError):
        release.read_health(public=True, challenge=NONCE)
    https.assert_called_once_with("api.finalclinic.fyi", timeout=10)
    assert conn.request.call_args.args == ("GET", "/api/v1/health?frontend_release=" + NONCE)
    response.read.assert_not_called()
    conn.close.assert_called_once()


@pytest.mark.parametrize("heads,observed", [
    ([], []), (["001", "002"], ["001", "002"]), (["002"], []),
    (["002"], ["001"]), (["002"], ["001", "002"]),
])
def test_migration_proof_requires_one_matching_head(heads, observed):
    with pytest.raises(ValueError):
        release.check_heads(heads, observed)


def test_migration_proof_runs_read_only_against_guarded_environment(monkeypatch):
    script = Mock()
    script.get_heads.return_value = ["0180"]
    monkeypatch.setattr("alembic.script.ScriptDirectory", SimpleNamespace(from_config=lambda cfg: script))
    ctx = MagicMock()
    monkeypatch.setattr("alembic.runtime.environment.EnvironmentContext", ctx)
    monkeypatch.setattr(release, "check_database", lambda connection: None)
    with pytest.raises(ValueError):
        release.verify_migrations()
    script.get_heads.assert_not_called()
    assert ctx.call_args.kwargs["dont_mutate"] is True

    def run():
        callback = ctx.call_args.kwargs["fn"]
        assert callback(("0180",), Mock()) == []

    script.run_env.side_effect = run
    release.verify_migrations()
    script.get_heads.assert_called_once()


@pytest.mark.parametrize("field", ["dialect", "host", "port", "database", "actual_db", None])
def test_only_clinic_production_database_qualifies(monkeypatch, field):
    roles = SimpleNamespace(DATABASE="clinic_prod_local", PORT=5432)
    monkeypatch.setitem(sys.modules, "app.db.windows_roles", roles)
    conn = Mock()
    conn.dialect.name = "sqlite" if field == "dialect" else "postgresql"
    conn.engine.url = SimpleNamespace(host="127.0.0.1", port=roles.PORT, database=roles.DATABASE)
    if field in ("host", "port", "database"):
        setattr(conn.engine.url, field, "other")
    conn.exec_driver_sql.return_value.scalar_one.return_value = (
        "recovery" if field == "actual_db" else roles.DATABASE
    )
    if field:
        with pytest.raises(ValueError):
            release.check_database(conn)
    else:
        release.check_database(conn)
        conn.exec_driver_sql.assert_called_once_with("SELECT current_database()")


@pytest.mark.parametrize("drift", ["branch", "head", "remote", "dirty", None])
def test_only_clean_main_at_selected_revision(monkeypatch, drift):
    values = {"branch": b"refs/heads/main", "head": SHA.encode(), "remote": SHA.encode(), "dirty": b""}
    if drift:
        values[drift] = b"unexpected"
    git = Mock(side_effect=[*values.values(), b'{"paths":{}}'])
    monkeypatch.setattr(release, "git", git)
    if drift:
        with pytest.raises(ValueError):
            release.verify_checkout(SHA)
    else:
        assert release.verify_checkout(SHA) == release.schema_digest({"paths": {}})
        assert git.call_args.args == ("show", SHA + ":backend/openapi.json")


@pytest.mark.skipif(not shutil.which("sh"), reason="Vercel runs the ignore command in sh")
@pytest.mark.parametrize("branch,env,exit_code", [
    ("main", "production", 1), ("main", "", 1), ("", "production", 1),
    ("preview/example", "preview", 0),
])
def test_build_even_for_backend_only_production_commits(tmp_path, branch, env, exit_code):
    def git(*args):
        subprocess.run(["git", *args], cwd=tmp_path, check=True)

    git("init", "-q")
    for i in range(2):
        (tmp_path / "backend.txt").write_text(str(i))
        git("add", "backend.txt")
        git("-c", "user.name=CI", "-c", "user.email=ci@example.invalid", "-c", "commit.gpgsign=false",
            "commit", "-qm", "backend only")
    command = json.loads((ROOT / "vercel.json").read_text(encoding="utf-8"))["ignoreCommand"]
    result = subprocess.run(["sh", "-c", command], cwd=tmp_path,
                            env=dict(os.environ, VERCEL_GIT_COMMIT_REF=branch, VERCEL_ENV=env))
    assert result.returncode == exit_code


@pytest.fixture
def rig(tmp_path, monkeypatch):
    path = tmp_path / "runtime" / "frontend-release.json"
    monkeypatch.setattr(release, "RECEIPT_PATH", path)
    monkeypatch.setattr(release, "verify_checkout", Mock(return_value=DIGEST))
    monkeypatch.setattr(release, "verify_migrations", Mock())
    monkeypatch.setattr(release, "read_health", Mock(side_effect=lambda **kw: payload()))
    monkeypatch.setattr(release.secrets, "token_hex", lambda size: NONCE)
    return path


def test_only_verified_checkout_migrations_and_same_live_process_publish(rig):
    release.verify_and_publish(SHA)
    release.verify_migrations.assert_called_once()
    assert [call.kwargs["public"] for call in release.read_health.call_args_list] == [False, True, False]
    record = json.loads(rig.read_text("utf-8"))
    assert type(record.pop("verified_at")) is int
    assert record == {"revision": SHA, "instance": INSTANCE, "schema_sha256": DIGEST}
    assert list(rig.parent.iterdir()) == [rig]


def test_failed_atomic_write_leaves_no_partial_evidence(rig, monkeypatch):
    rig.parent.mkdir(parents=True)
    rig.write_text("previous-instance")
    monkeypatch.setattr(release.os, "replace", Mock(side_effect=PermissionError))
    with pytest.raises(PermissionError):
        release.verify_and_publish(SHA)
    assert rig.read_text() == "previous-instance"
    assert list(rig.parent.iterdir()) == [rig]


@pytest.mark.parametrize("failure", ["db", "git", "public-revision", "different-instance", "restart", "api"])
def test_no_receipt_after_failure(rig, failure):
    answers = [payload(), payload(), payload()]
    if failure == "db":
        release.verify_migrations.side_effect = ValueError
    elif failure == "git":
        release.verify_checkout.side_effect = ValueError
    elif failure == "public-revision":
        answers[1]["revision"] = "b" * 40
    elif failure == "api":
        answers[1]["frontend_release"]["schema_sha256"] = "f" * 64
    else:
        answers[2 if failure == "restart" else 1]["frontend_release"]["instance"] = "f" * 32
    release.read_health.side_effect = answers
    with pytest.raises(ValueError):
        release.verify_and_publish(SHA)
    assert not rig.exists()
