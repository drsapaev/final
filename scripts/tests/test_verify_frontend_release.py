"""Synthetic probes for the post-migration handoff. Never contact a clinic host."""
import importlib.util
import json
import os
import shutil
import subprocess
import sys
from email.message import Message
from hashlib import sha256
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
DATABASE = "e" * 64
LAUNCH_ID = "f" * 32
LAUNCH = sha256(LAUNCH_ID.encode("ascii")).hexdigest()
ID_ENV = "FINALCLINIC_CF_ACCESS_CLIENT_ID"
SECRET_ENV = "FINALCLINIC_CF_ACCESS_CLIENT_SECRET"


def payload():
    return {
        "ok": True, "db": "ok", "revision": SHA,
        "frontend_release": {
            "challenge": NONCE, "instance": INSTANCE, "schema_sha256": DIGEST, "ready": False,
            "database_sha256": DATABASE, "launch_sha256": LAUNCH,
        },
    }


@pytest.mark.parametrize("key,value", [
    ("ok", 1), ("ok", "true"), ("ok", False), ("db", "unavailable"),
    ("revision", "b" * 40), ("challenge", "stale"), ("schema_sha256", "0" * 64),
    ("instance", ""), ("instance", 123), ("instance", "x" * 32),
    ("database_sha256", None), ("database_sha256", "A" * 64), ("database_sha256", "9" * 63),
    ("launch_sha256", None), ("launch_sha256", LAUNCH_ID), ("launch_sha256", 123),
])
def test_wrong_contract_revision_or_freshness_blocks(key, value):
    data = payload()
    target = data if key in data else data["frontend_release"]
    target[key] = value
    with pytest.raises(ValueError):
        release.validate_probe(data, SHA, DIGEST, NONCE)


@pytest.fixture
def transport(monkeypatch):
    # Exercise urllib's real proxy selection and redirect handling, stopping
    # before any network operation. Never inherit a developer's credentials.
    monkeypatch.delenv(ID_ENV, raising=False)
    monkeypatch.delenv(SECRET_ENV, raising=False)
    monkeypatch.setattr("socket.create_connection", lambda *a, **kw: pytest.fail("Unexpected network"))
    monkeypatch.setattr(release.urllib.request, "getproxies", lambda: {"https": "http://proxy.invalid:8080"})
    monkeypatch.setattr(release.urllib.request, "proxy_bypass", lambda host: False)
    response = MagicMock()
    response.__enter__.return_value = response
    response.code = response.status = 200
    response.headers = response.info.return_value = Message()
    response.headers["Content-Type"] = "application/json"
    response.read.return_value = json.dumps(payload()).encode()
    send = Mock(return_value=response)
    monkeypatch.setattr(release.urllib.request.HTTPSHandler, "https_open", send)
    return send, response


@pytest.mark.parametrize("authenticated", [True, False])
def test_public_https_uses_system_proxy_and_optional_access_pair(transport, monkeypatch, authenticated):
    send, response = transport
    if authenticated:
        monkeypatch.setenv(ID_ENV, "synthetic-id")
        monkeypatch.setenv(SECRET_ENV, "synthetic-secret")
    assert release.read_health(public=True, challenge=NONCE) == payload()
    send.assert_called_once()
    request = send.call_args.args[0]
    assert request.full_url == "https://api.finalclinic.fyi/api/v1/health?frontend_release=" + NONCE
    assert request.host == "proxy.invalid:8080"
    assert request.timeout == 10
    headers = {key.lower(): value for key, value in request.header_items()}
    assert headers["user-agent"] == "FinalClinic-Release/1.0"
    assert headers["cache-control"] == "no-cache"
    if authenticated:
        assert headers["cf-access-client-id"] == "synthetic-id"
        assert headers["cf-access-client-secret"] == "synthetic-secret"
    else:
        assert not any(name.startswith("cf-access-") for name in headers)
    response.read.assert_called_once_with(8193)


@pytest.mark.parametrize("client_id,secret", [
    ("synthetic", None), (None, "synthetic"), ("", "synthetic"), ("synthetic", "bad\nheader"),
])
def test_invalid_access_pair_stops_before_request(transport, monkeypatch, client_id, secret):
    if client_id is not None:
        monkeypatch.setenv(ID_ENV, client_id)
    if secret is not None:
        monkeypatch.setenv(SECRET_ENV, secret)
    with pytest.raises(ValueError, match="configuration"):
        release.read_health(public=True, challenge=NONCE)
    transport[0].assert_not_called()


@pytest.mark.parametrize("status", [301, 302, 303, 307, 308, 403])
def test_public_probe_never_follows_redirects_or_reads_error_bodies(transport, monkeypatch, status):
    send, response = transport
    monkeypatch.setenv(ID_ENV, "synthetic-id")
    monkeypatch.setenv(SECRET_ENV, "synthetic-secret")
    response.code = response.status = status
    response.headers["Location"] = "https://other.invalid/"
    with pytest.raises(ValueError, match="^Health probe unavailable$"):
        release.read_health(public=True, challenge=NONCE)
    send.assert_called_once()
    response.read.assert_not_called()
    response.close.assert_called_once()


@pytest.mark.parametrize("content_type,body", [
    ("text/html", b"{}"), ("application/json", b" " * 8193),
    ("application/json", b'{"ok":false,"ok":true}'),
])
def test_public_probe_rejects_invalid_body(transport, content_type, body):
    _, response = transport
    response.headers.replace_header("Content-Type", content_type)
    response.read.return_value = body
    with pytest.raises(ValueError):
        release.read_health(public=True, challenge=NONCE)


def test_loopback_is_direct_without_access_headers(transport, monkeypatch):
    send, response = transport
    monkeypatch.setenv(ID_ENV, "synthetic-id")
    monkeypatch.setenv(SECRET_ENV, "synthetic-secret")
    http = Mock()
    monkeypatch.setattr(release.http.client, "HTTPConnection", http)
    conn = http.return_value
    conn.getresponse.return_value = response
    assert release.read_health(public=False, challenge=NONCE) == payload()
    http.assert_called_once_with("127.0.0.1", 18000, timeout=60)
    assert conn.request.call_args.args == ("GET", "/api/v1/health?frontend_release=" + NONCE)
    assert not any(name.lower().startswith("cf-") for name in conn.request.call_args.kwargs["headers"])
    conn.close.assert_called_once()
    send.assert_not_called()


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
    fingerprint = Mock(wraps=release._shared["database_digest"])
    monkeypatch.setitem(release._shared, "database_digest", fingerprint)
    with pytest.raises(ValueError):
        release.verify_migrations()
    script.get_heads.assert_not_called()
    assert ctx.call_args.kwargs["dont_mutate"] is True

    migration = Mock()
    migration.connection.dialect.name = "postgresql"
    rows = migration.connection.exec_driver_sql.return_value
    identity = ("127.0.0.1", 5432, "clinic_prod_local", "public", 12, 34, True, True)
    rows.all.return_value = [(*identity, "0180")]

    def run():
        callback = ctx.call_args.kwargs["fn"]
        assert callback(("0180",), migration) == []

    script.run_env.side_effect = run
    digest = release.verify_migrations()
    script.get_heads.assert_called_once()
    fingerprint.assert_called_once_with(migration.connection, expected_head="0180")
    assert digest == fingerprint(migration.connection)
    # Alembic reported the expected head but the actual public revision differs.
    rows.all.return_value = [(*identity, "0179")]
    with pytest.raises(ValueError):
        release.verify_migrations()


@pytest.mark.parametrize("field", ["dialect", "host", "port", "database", None])
def test_only_clinic_production_database_url_qualifies(monkeypatch, field):
    roles = SimpleNamespace(DATABASE="clinic_prod_local", PORT=5432)
    monkeypatch.setitem(sys.modules, "app.db.windows_roles", roles)
    conn = Mock()
    conn.dialect.name = "sqlite" if field == "dialect" else "postgresql"
    conn.engine.url = SimpleNamespace(host="127.0.0.1", port=roles.PORT, database=roles.DATABASE)
    if field in ("host", "port", "database"):
        setattr(conn.engine.url, field, "other")
    if field:
        with pytest.raises(ValueError):
            release.check_database(conn)
    else:
        release.check_database(conn)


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


def test_vercel_ignore_command_fits_schema():
    command = json.loads((ROOT / "vercel.json").read_text(encoding="utf-8"))["ignoreCommand"]
    assert isinstance(command, str) and 0 < len(command) <= 256


@pytest.mark.skipif(not shutil.which("sh"), reason="Vercel runs the ignore command in sh")
@pytest.mark.parametrize("branch,env,change,exit_code", [
    ("main", "production", "backend.txt", 1),
    ("main", "", "backend.txt", 1),
    ("", "production", "backend.txt", 1),
    ("preview/example", "preview", "backend.txt", 0),
    ("preview/example", "preview", "frontend/index.html", 1),
    ("preview/example", "preview", "vercel.json", 1),
    ("preview/example", "preview", ".vercelignore", 1),
    ("preview/example", "preview", None, 1),  # No HEAD^ in a shallow checkout.
])
def test_vercel_build_decision(tmp_path, branch, env, change, exit_code):
    def git(*args):
        subprocess.run(["git", *args], cwd=tmp_path, check=True)

    git("init", "-q")
    for i, path in enumerate(("backend.txt", change)):
        if path is None:
            break
        (tmp_path / path).parent.mkdir(exist_ok=True)
        (tmp_path / path).write_text(str(i))
        git("add", path)
        git("-c", "user.name=CI", "-c", "user.email=ci@example.invalid", "-c", "commit.gpgsign=false",
            "commit", "-qm", "synthetic change")
    command = json.loads((ROOT / "vercel.json").read_text(encoding="utf-8"))["ignoreCommand"]
    result = subprocess.run(["sh", "-c", command], cwd=tmp_path,
                            env=dict(os.environ, VERCEL_GIT_COMMIT_REF=branch, VERCEL_ENV=env))
    assert result.returncode == exit_code


@pytest.fixture
def rig(tmp_path, monkeypatch):
    path = tmp_path / "runtime" / "frontend-release.json"
    monkeypatch.setattr(release, "RECEIPT_PATH", path)
    monkeypatch.setattr(release, "verify_checkout", Mock(return_value=DIGEST))
    monkeypatch.setattr(release, "verify_migrations", Mock(return_value=DATABASE))
    monkeypatch.setattr(release, "read_health", Mock(side_effect=lambda **kw: payload()))
    monkeypatch.setattr(release.secrets, "token_hex", lambda size: NONCE)
    return path


@pytest.mark.parametrize("launch_id", ["", "f" * 31, "F" * 32, "x" * 32, LAUNCH_ID + "\n"])
def test_invalid_launch_id_blocks_before_probes(rig, launch_id):
    with pytest.raises(ValueError):
        release.verify_and_publish(SHA, launch_id)
    release.verify_migrations.assert_not_called()
    release.read_health.assert_not_called()
    assert not rig.exists()


def test_only_verified_checkout_migrations_and_same_live_process_publish(rig, monkeypatch):
    # A post-commit cleanup error must never report a failed publication.
    monkeypatch.setattr(release.tempfile, "TemporaryDirectory", Mock(side_effect=AssertionError))
    monkeypatch.setattr(Path, "unlink", Mock(side_effect=AssertionError))
    release.verify_and_publish(SHA, LAUNCH_ID)
    release.verify_migrations.assert_called_once()
    assert [call.kwargs["public"] for call in release.read_health.call_args_list] == [False, True, False]
    record = json.loads(rig.read_text("utf-8"))
    assert type(record.pop("verified_at")) is int
    assert record == {
        "revision": SHA, "instance": INSTANCE, "schema_sha256": DIGEST,
        "database_sha256": DATABASE, "launch_sha256": LAUNCH,
    }
    assert list(rig.parent.iterdir()) == [rig]


def test_api_accepts_only_the_receipt_for_this_database_and_launch(rig, monkeypatch):
    release.verify_and_publish(SHA, LAUNCH_ID)
    verified_at = release._shared["verified_at"]
    monkeypatch.setitem(verified_at.__globals__, "RECEIPT_PATH", rig)
    identity = dict(revision=SHA, instance=INSTANCE, schema_sha256=DIGEST,
                    database_sha256=DATABASE, launch_sha256=LAUNCH)
    assert verified_at(**identity) == json.loads(rig.read_text("utf-8"))["verified_at"]
    for field in ("database_sha256", "launch_sha256"):
        assert verified_at(**{**identity, field: "0" * 64}) is None


@pytest.mark.parametrize("failure", ["open", "write", "replace"])
def test_failed_atomic_write_leaves_no_partial_evidence(rig, monkeypatch, failure):
    rig.parent.mkdir(parents=True)
    rig.write_text("previous-instance")
    if failure == "open":
        monkeypatch.setattr(release.os, "fdopen", Mock(side_effect=PermissionError))
    elif failure == "write":
        monkeypatch.setattr(release.json, "dump", Mock(side_effect=PermissionError))
    else:
        monkeypatch.setattr(release.os, "replace", Mock(side_effect=PermissionError))
    with pytest.raises(PermissionError):
        release.verify_and_publish(SHA, LAUNCH_ID)
    assert rig.read_text() == "previous-instance"
    assert list(rig.parent.iterdir()) == [rig]


@pytest.mark.parametrize("field", ["database_sha256", "launch_sha256"])
@pytest.mark.parametrize("position", [0, 1, 2, "all"])
def test_each_probe_must_match_migration_target_and_exact_launch(rig, field, position):
    answers = [payload(), payload(), payload()]
    for index, answer in enumerate(answers):
        if position == "all" or position == index:
            answer["frontend_release"][field] = "0" * 64
    release.read_health.side_effect = answers
    with pytest.raises(ValueError):
        release.verify_and_publish(SHA, LAUNCH_ID)
    assert not rig.exists()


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
        release.verify_and_publish(SHA, LAUNCH_ID)
    assert not rig.exists()
