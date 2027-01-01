"""Exercise the health response with an isolated router import and fake DB."""

import json
import runpy
from hashlib import sha256
from unittest.mock import MagicMock
from uuid import UUID

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.v1.endpoints import health
from app.core import frontend_release
from app.db import session as db_session
from app.db.windows_roles import DATABASE, PORT

REVISION = "0123456789abcdef0123456789abcdef01234567"
LAUNCH_ID = "abcdef0123456789" * 2
LAUNCH_SHA256 = sha256(LAUNCH_ID.encode("ascii")).hexdigest()
HEAD = "0180_synthetic"
DATABASE_ROW = ("127.0.0.1", PORT, DATABASE, "public", 123, 456, True, True, HEAD)
HEALTH_PATH = "/api/v1/health"
CHALLENGE = "1234567890abcdef" * 2
PROBE = f"{HEALTH_PATH}?frontend_release={CHALLENGE}"
NOW = 1_800_000_000


@pytest.fixture(autouse=True)
def receipt(monkeypatch, tmp_path):
    path = tmp_path / "frontend-release.json"
    monkeypatch.setattr(frontend_release, "RECEIPT_PATH", path)
    monkeypatch.setattr(frontend_release, "time", lambda: NOW)
    return path


def _connection(engine):
    return engine.connect.return_value.__enter__.return_value


def _health_client(monkeypatch, revision, engine, launch_id=LAUNCH_ID):
    if revision is None:
        monkeypatch.delenv("APP_GIT_REVISION", raising=False)
    else:
        monkeypatch.setenv("APP_GIT_REVISION", revision)
    if launch_id is None:
        monkeypatch.delenv("APP_FRONTEND_LAUNCH_ID", raising=False)
    else:
        monkeypatch.setenv("APP_FRONTEND_LAUNCH_ID", launch_id)
    conn = _connection(engine)
    conn.dialect.name = "postgresql"
    conn.exec_driver_sql.return_value.all.return_value = [DATABASE_ROW]
    monkeypatch.setattr(db_session, "engine", engine)
    # Load the router with fresh startup state, separate from the main app.
    namespace = runpy.run_path(health.__file__)
    app = FastAPI(openapi_url=None, docs_url=None, redoc_url=None)
    app.include_router(namespace["router"], prefix="/api/v1")
    return TestClient(app)


def test_health_reports_the_captured_revision(monkeypatch):
    engine = MagicMock()
    with _health_client(monkeypatch, REVISION, engine) as client:
        monkeypatch.setenv("APP_GIT_REVISION", "a" * 40)
        response = client.get(HEALTH_PATH)

    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    assert response.json() == {"ok": True, "db": "ok", "revision": REVISION}
    engine.connect.assert_called_once_with()
    (query,) = _connection(engine).execute.call_args.args
    assert str(query) == "SELECT 1"
    _connection(engine).exec_driver_sql.assert_not_called()


@pytest.mark.parametrize(
    "revision",
    [None, "", "unverified", REVISION[:-1], REVISION.upper(), f"{REVISION}\n"],
)
def test_health_omits_unverified_revision(monkeypatch, revision):
    with _health_client(monkeypatch, revision, MagicMock()) as client:
        response = client.get(HEALTH_PATH)
        assert client.get(PROBE).json() == response.json()

    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    assert response.json() == {"ok": True, "db": "ok"}


def test_database_failure_changes_readiness_only(monkeypatch):
    engine = MagicMock()
    engine.connect.side_effect = RuntimeError("synthetic connection details")
    with _health_client(monkeypatch, REVISION, engine) as client:
        response = client.get(HEALTH_PATH)
        assert client.get(PROBE).json() == response.json()
        live = client.get("/api/v1/status")

    assert live.status_code == 200
    assert live.json() == {"status": "ok"}
    assert response.status_code == 503
    assert response.headers["Cache-Control"] == "no-store"
    assert response.json() == {
        "ok": False,
        "db": "unavailable",
        "revision": REVISION,
    }


@pytest.mark.parametrize(
    "launch",
    [None, "", "unverified", LAUNCH_ID[:-1], LAUNCH_ID.upper(), LAUNCH_ID + "\n"],
)
def test_unpinned_launch_never_produces_evidence(monkeypatch, launch):
    engine = MagicMock()
    with _health_client(monkeypatch, REVISION, engine, launch) as client:
        monkeypatch.setenv("APP_FRONTEND_LAUNCH_ID", LAUNCH_ID)
        assert client.get(PROBE).json() == client.get(HEALTH_PATH).json()
        _connection(engine).exec_driver_sql.assert_not_called()


def test_release_challenge_works_with_public_docs_disabled(monkeypatch):
    engine = MagicMock()
    with _health_client(monkeypatch, REVISION, engine) as client:
        monkeypatch.setenv("APP_FRONTEND_LAUNCH_ID", "a" * 32)
        assert client.get("/openapi.json").status_code == 404
        schema = client.app.openapi()
        assert "parameters" not in schema["paths"][HEALTH_PATH]["get"]
        canonical = {k: v for k, v in schema.items() if k not in {"info", "servers"}}
        expected = sha256(
            json.dumps(
                canonical, sort_keys=True, ensure_ascii=False, separators=(",", ":")
            ).encode("utf-8")
        ).hexdigest()
        response = client.get(PROBE)
        assert response.status_code == 200
        assert response.headers["Cache-Control"] == "no-store"
        proof = response.json()["frontend_release"]
        assert UUID(hex=proof["instance"]).version == 4
        engine.connect.assert_called_once_with()
        conn = _connection(engine)
        conn.exec_driver_sql.assert_called_once()
        assert LAUNCH_ID not in response.text
        assert HEAD not in response.text
        assert DATABASE not in response.text
        database = frontend_release.database_digest(conn, expected_head=HEAD)
        assert proof == {
            "challenge": CHALLENGE,
            "instance": UUID(hex=proof["instance"]).hex,
            "schema_sha256": expected,
            "database_sha256": database,
            "launch_sha256": LAUNCH_SHA256,
            "ready": False,
        }


def test_only_a_single_lowercase_hex_challenge_opts_in(monkeypatch):
    engine = MagicMock()
    with _health_client(monkeypatch, REVISION, engine) as client:
        client.app.openapi = MagicMock()
        for query in (
            "",
            "?frontend_release=",
            f"?frontend_release={CHALLENGE[:-1]}",
            f"?frontend_release={CHALLENGE.upper()}",
            f"?frontend_release={CHALLENGE}%0A",
            f"?frontend_release={CHALLENGE}&frontend_release={CHALLENGE}",
        ):
            response = client.get(HEALTH_PATH + query)
            assert response.json() == {"ok": True, "db": "ok", "revision": REVISION}
        client.app.openapi.assert_not_called()
        _connection(engine).exec_driver_sql.assert_not_called()


def _receipt(proof):
    return {
        "revision": REVISION,
        "instance": proof["instance"],
        "schema_sha256": proof["schema_sha256"],
        "database_sha256": proof["database_sha256"],
        "launch_sha256": proof["launch_sha256"],
        "verified_at": NOW,
    }


def test_release_proof_caches_only_runtime_schema_and_instance(monkeypatch, receipt):
    with _health_client(monkeypatch, REVISION, MagicMock()) as client:
        client.app.openapi = MagicMock(wraps=client.app.openapi)
        initial = client.get(PROBE).json()["frontend_release"]
        assert initial["ready"] is False
        assert "verified_at" not in initial
        receipt.write_text(json.dumps(_receipt(initial)), encoding="utf-8-sig")
        other = "a" * 32
        response = client.get(HEALTH_PATH, params={"frontend_release": other})
        assert response.json()["frontend_release"] == {
            **initial,
            "ready": True,
            "challenge": other,
            "verified_at": NOW,
        }
        assert "frontend_release" not in client.get(HEALTH_PATH).json()
        receipt.unlink()
        assert client.get(PROBE).json()["frontend_release"] == initial
        client.app.openapi.assert_called_once_with()


def test_receipt_cannot_follow_a_restart_of_the_same_revision(monkeypatch, receipt):
    with _health_client(monkeypatch, REVISION, MagicMock()) as client:
        first = client.get(PROBE).json()["frontend_release"]
        receipt.write_text(json.dumps(_receipt(first)), encoding="utf-8")
        assert client.get(PROBE).json()["frontend_release"]["ready"] is True
    with _health_client(monkeypatch, REVISION, MagicMock()) as client:
        next_proof = client.get(PROBE).json()["frontend_release"]
        assert first["instance"] != next_proof["instance"]
        assert first["schema_sha256"] == next_proof["schema_sha256"]
        assert next_proof["ready"] is False
        assert "verified_at" not in next_proof


def test_release_requires_an_exact_current_receipt(monkeypatch, receipt):
    with _health_client(monkeypatch, REVISION, MagicMock()) as client:
        proof = client.get(PROBE).json()["frontend_release"]
        valid = _receipt(proof)
        for change in (
            {"revision": "a" * 40},
            {"instance": "a" * 32},
            {"schema_sha256": "a" * 64},
            {"database_sha256": "a" * 64},
            {"launch_sha256": "a" * 64},
            {"verified_at": NOW + 1},
            {"verified_at": NOW - 86400},
            {"verified_at": 10**400},
            {"verified_at": float(NOW)},
            {"verified_at": str(NOW)},
            {"verified_at": True},
            {"unexpected": "SYNTHETIC-PRIVATE-VALUE"},
        ):
            receipt.write_text(json.dumps(valid | change), encoding="utf-8")
            assert client.get(PROBE).json()["frontend_release"] == proof


def test_receipt_is_invalid_after_runtime_database_changes(monkeypatch, receipt):
    engine = MagicMock()
    with _health_client(monkeypatch, REVISION, engine) as client:
        conn = _connection(engine)
        proof = client.get(PROBE).json()["frontend_release"]
        receipt.write_text(json.dumps(_receipt(proof)), encoding="utf-8")
        assert client.get(PROBE).json()["frontend_release"]["ready"] is True
        for index, value in ((0, "::1"), (4, 987), (5, 654), (8, "0181_synthetic")):
            changed = list(DATABASE_ROW)
            changed[index] = value
            conn.exec_driver_sql.return_value.all.return_value = [changed]
            result = client.get(PROBE).json()["frontend_release"]
            assert result["database_sha256"] != proof["database_sha256"]
            assert result["ready"] is False
            assert "verified_at" not in result


def test_database_evidence_checks_actual_target_and_public_revision(monkeypatch):
    engine = MagicMock()
    with _health_client(monkeypatch, REVISION, engine) as client:
        conn = _connection(engine)
        digest = frontend_release.database_digest(conn, expected_head=HEAD)
        assert len(digest) == 64 and bytes.fromhex(digest).hex() == digest
        (sql,) = conn.exec_driver_sql.call_args.args
        for fragment in (
            "inet_server_addr()",
            "inet_server_port()",
            "current_database()",
            "current_schema()",
            "to_regclass('alembic_version')",
            "to_regclass('public.alembic_version')",
            "FROM public.alembic_version",
            "NOT pg_catalog.pg_is_in_recovery()",
            "LIMIT 2",
        ):
            assert fragment in sql
        with pytest.raises(ValueError):
            frontend_release.database_digest(conn, expected_head="0181_synthetic")
        ordinary = client.get(HEALTH_PATH).json()
        for index, value in (
            (0, "192.0.2.1"),
            (0, None),
            (1, 25432),
            (2, "synthetic_recovery"),
            (3, "alternate"),
            (4, None),
            (5, None),
            (6, False),
            (7, False),
            (8, None),
            (8, "  "),
        ):
            invalid = list(DATABASE_ROW)
            invalid[index] = value
            conn.exec_driver_sql.return_value.all.return_value = [invalid]
            assert client.get(PROBE).json() == ordinary
        for rows in ([], [DATABASE_ROW, DATABASE_ROW]):
            conn.exec_driver_sql.return_value.all.return_value = rows
            assert client.get(PROBE).json() == ordinary
        conn.exec_driver_sql.return_value.all.return_value = [DATABASE_ROW]
        conn.dialect.name = "sqlite"
        assert client.get(PROBE).json() == ordinary


def test_hidden_or_unreadable_head_holds_release_without_breaking_health(monkeypatch):
    engine = MagicMock()
    with _health_client(monkeypatch, REVISION, engine) as client:
        conn = _connection(engine)
        conn.exec_driver_sql.side_effect = PermissionError("SYNTHETIC-PRIVATE-DETAIL")
        response = client.get(PROBE)
        assert response.status_code == 200
        assert response.json() == {"ok": True, "db": "ok", "revision": REVISION}
        assert client.get(HEALTH_PATH).json() == response.json()
        conn.exec_driver_sql.assert_called_once()


def test_release_timestamp_tracks_the_receipt_until_it_expires(monkeypatch, receipt):
    with _health_client(monkeypatch, REVISION, MagicMock()) as client:
        initial = client.get(PROBE).json()["frontend_release"]
        receipt.write_text(json.dumps(_receipt(initial)), encoding="utf-8")
        monkeypatch.setattr(frontend_release, "time", lambda: NOW + 86399)
        proof = client.get(PROBE).json()["frontend_release"]
        assert proof == {**initial, "ready": True, "verified_at": NOW}
        assert type(proof["verified_at"]) is int
        monkeypatch.setattr(frontend_release, "time", lambda: NOW + 86400)
        expired = client.get(PROBE).json()["frontend_release"]
        assert expired["ready"] is False
        assert "verified_at" not in expired


def test_malformed_receipts_fail_closed_without_disclosing_details(monkeypatch, receipt):
    with _health_client(monkeypatch, REVISION, MagicMock()) as client:
        original = client.get(PROBE).json()
        valid = json.dumps(_receipt(original["frontend_release"])).encode()
        for raw in (
            b"",
            b"[]",
            b"{}",
            b"\xff",
            b'{"instance":"ambiguous",' + valid[1:],
            b" " * 4096 + valid,
        ):
            receipt.write_bytes(raw)
            assert client.get(PROBE).json() == original
        receipt.unlink()
        receipt.mkdir()
        assert client.get(PROBE).json() == original


def test_schema_probe_error_is_private_and_retryable(monkeypatch):
    with _health_client(monkeypatch, REVISION, MagicMock()) as client:
        client.app.openapi = MagicMock(
            side_effect=[RuntimeError("SYNTHETIC-PRIVATE-DETAIL"), client.app.openapi()]
        )
        response = client.get(PROBE)
        assert response.status_code == 200
        assert response.json() == {"ok": True, "db": "ok", "revision": REVISION}
        assert client.get(PROBE).json()["frontend_release"]["ready"] is False


def test_contract_digest_ignores_only_top_level_info_and_servers():
    schema = {"openapi": "3.1.0", "paths": {"/sample": {"get": {"summary": "Тест"}}}}
    digest = frontend_release.schema_digest(schema)
    assert frontend_release.schema_digest(
        {"servers": [], "info": {"version": "2"}, **schema}
    ) == digest
    assert frontend_release.schema_digest(dict(reversed(schema.items()))) == digest
    for change in (
        {"openapi": "3.0.0"},
        {"paths": {"/sample": {"get": {"summary": "Тест", "servers": []}}}},
        {"components": {"schemas": {}}},
        {"security": []},
    ):
        assert frontend_release.schema_digest(schema | change) != digest
