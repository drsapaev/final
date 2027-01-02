"""No-DB source-backed checks of RQ24b's inherited libpq target boundary."""

import importlib.util
import socket
import subprocess
import sys
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
import sqlalchemy


FIXTURE_PATH = (
    Path(__file__).resolve().parents[1] / "integration/test_rq24b_cross_panel_s21_pg.py"
)
ADMIN = "postgresql://synthetic_admin:synthetic@127.0.0.1:25492/postgres"
SCRATCH = "rq24b_check_0123456789ab"


def load_mock_rq24b_fixture(monkeypatch, *, env, fake_psycopg, create_engine, scratch_name):
    """Import the fixed repository fixture under explicit fake dependencies.

    The private module is never collected as a real integration test. In
    particular its cashier runtime import is stubbed before module loading;
    no application/session initialization or database engine is permitted.
    """
    def forbidden(*args, **kwargs):
        raise AssertionError("cashier runtime is forbidden in the mock fixture")

    monkeypatch.syspath_prepend(str(FIXTURE_PATH.parents[2]))
    monkeypatch.setitem(sys.modules, "psycopg", fake_psycopg)
    monkeypatch.setitem(
        sys.modules, "tests._rq_cashier_runtime", SimpleNamespace(cashier_request=forbidden)
    )
    monkeypatch.setattr(sqlalchemy, "create_engine", create_engine)
    spec = importlib.util.spec_from_file_location("_rq24b_private_mock_fixture", FIXTURE_PATH)
    assert spec is not None and spec.loader is not None
    fixture_module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, spec.name, fixture_module)
    spec.loader.exec_module(fixture_module)

    scope = vars(fixture_module)
    # Replace only the private module's inputs, not the real functions or
    # pytest's globally registered integration fixture.
    scope.update({
        "os": SimpleNamespace(environ=env, getenv=env.get),
        "sys": SimpleNamespace(executable="synthetic-python"),
        "text": lambda statement: statement,
        "SCRATCH_DB": scratch_name,
        "pg_engine": fixture_module.pg_engine.__wrapped__,
    })
    return scope

def _fixture(monkeypatch, ambient, *, late_statement=None, late_child=False):
    """Execute whole fixture functions with fake DB/process and blocked networking."""
    def forbidden(*args, **kwargs):
        raise AssertionError("external process or network forbidden in mock fixture test")

    monkeypatch.setattr(subprocess, "Popen", forbidden)
    monkeypatch.setattr(socket.socket, "connect", forbidden)
    monkeypatch.setattr(socket.socket, "connect_ex", forbidden)
    monkeypatch.setattr(socket, "create_connection", forbidden)
    monkeypatch.setattr(socket, "getaddrinfo", forbidden)

    env = dict(ambient)
    env.setdefault("RQ24B_PG_ADMIN_URL", ADMIN)
    def fake_sql(statement, *args, **kwargs):
        if late_statement and statement.startswith(late_statement):
            env["PGHOSTADDR"] = "192.0.2.5"

    fake_connection = Mock()
    fake_connection.execute.side_effect = fake_sql
    connect = Mock(return_value=nullcontext(fake_connection))
    fake_psycopg = SimpleNamespace(connect=connect)
    monkeypatch.setitem(sys.modules, "psycopg", fake_psycopg)

    def fake_child(*args, **kwargs):
        if late_child:
            env["PGSERVICE"] = "synthetic-service"
        return SimpleNamespace(returncode=0, stderr="")

    process = Mock(side_effect=fake_child)
    monkeypatch.setattr(subprocess, "run", process)
    parent_connection = Mock()
    parent_connection.execute.return_value.scalar.side_effect = ["0181_cart_rls_visibility", "PostgreSQL"]
    parent_engine = Mock()
    parent_engine.connect.return_value = nullcontext(parent_connection)
    create_engine = Mock(return_value=parent_engine)
    scope = load_mock_rq24b_fixture(
        monkeypatch, env=env, fake_psycopg=fake_psycopg,
        create_engine=create_engine, scratch_name=SCRATCH,
    )
    return SimpleNamespace(
        scope=scope, env=env, connect=connect, sql=fake_connection.execute,
        process=process, engine=create_engine,
    )


@pytest.mark.parametrize("key", ["PGHOSTADDR", "PGSERVICE"])
def test_explicit_admin_does_not_bypass_ambient_redirection(monkeypatch, key):
    fixture = _fixture(monkeypatch, {key: "synthetic-override"})
    assert fixture.scope["_candidate_admin_urls"]() == []
    fixture.connect.assert_not_called()
    fixture.process.assert_not_called()


@pytest.mark.parametrize("key", ["PGHOSTADDR", "PGSERVICE"])
def test_fixture_refuses_redirect_before_first_connection(monkeypatch, key):
    fixture = _fixture(monkeypatch, {key: "synthetic-override"})
    # Even an overriding caller that supplies an explicit URL cannot bypass
    # the fixture's own admission independent of its candidate resolver.
    fixture.scope["_candidate_admin_urls"] = lambda: [ADMIN]
    generator = fixture.scope["pg_engine"]()
    try:
        with pytest.raises(RuntimeError, match="libpq redirect"):
            next(generator)
        fixture.connect.assert_not_called()
        fixture.sql.assert_not_called()
        fixture.process.assert_not_called()
        fixture.engine.assert_not_called()
    finally:
        generator.close()


def test_clean_explicit_admin_and_empty_variables_keep_only_scratch_child(monkeypatch):
    fixture = _fixture(monkeypatch, {"PGHOSTADDR": "", "PGSERVICE": ""})
    assert fixture.scope["_candidate_admin_urls"]() == [ADMIN]
    generator = fixture.scope["pg_engine"]()
    try:
        next(generator)
        fixture.process.assert_called_once()
        env = fixture.process.call_args.kwargs["env"]
        assert "PGHOSTADDR" not in env and "PGSERVICE" not in env
        assert env["DATABASE_URL"] == (
            f"postgresql+psycopg://synthetic_admin:synthetic@127.0.0.1:25492/{SCRATCH}"
        )
        assert env["TESTING"] == "1"
    finally:
        generator.close()


def test_redirect_introduced_after_probe_refuses_create(monkeypatch):
    fixture = _fixture(monkeypatch, {}, late_statement="SELECT 1")
    generator = fixture.scope["pg_engine"]()
    try:
        with pytest.raises(RuntimeError, match="libpq redirect"):
            next(generator)
        fixture.connect.assert_called_once()
        fixture.sql.assert_called_once_with("SELECT 1")
        fixture.process.assert_not_called()
        fixture.engine.assert_not_called()
    finally:
        generator.close()


def test_redirect_introduced_during_scratch_setup_refuses_child_and_cleanup(monkeypatch):
    fixture = _fixture(monkeypatch, {}, late_statement="ALTER SCHEMA")
    generator = fixture.scope["pg_engine"]()
    try:
        with pytest.raises(RuntimeError, match="libpq redirect"):
            next(generator)
        assert fixture.connect.call_count == 3
        assert not any("DROP DATABASE" in call.args[0] for call in fixture.sql.call_args_list)
        fixture.process.assert_not_called()
        fixture.engine.assert_not_called()
    finally:
        generator.close()


def test_redirect_after_child_refuses_parent_engine_and_cleanup(monkeypatch):
    fixture = _fixture(monkeypatch, {}, late_child=True)
    generator = fixture.scope["pg_engine"]()
    try:
        with pytest.raises(RuntimeError, match="libpq redirect"):
            next(generator)
        fixture.process.assert_called_once()
        assert fixture.connect.call_count == 3
        assert not any("DROP DATABASE" in call.args[0] for call in fixture.sql.call_args_list)
        fixture.engine.assert_not_called()
    finally:
        generator.close()


def test_redirect_after_yield_refuses_cleanup_reconnection(monkeypatch):
    fixture = _fixture(monkeypatch, {})
    generator = fixture.scope["pg_engine"]()
    next(generator)
    fixture.env["PGSERVICE"] = "synthetic-override"
    try:
        with pytest.raises(RuntimeError, match="libpq redirect"):
            generator.close()
        assert fixture.connect.call_count == 3
        assert not any("DROP DATABASE" in call.args[0] for call in fixture.sql.call_args_list)
    finally:
        generator.close()
