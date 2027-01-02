"""Contract tests for the Alembic environment's context option wiring."""

import runpy
import sys
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import alembic
import pytest
import sqlalchemy


ENV_PATH = Path(__file__).resolve().parents[2] / "alembic" / "env.py"
SYNTHETIC_URL = "postgresql://synthetic@127.0.0.1:1/synthetic_no_connect"


@pytest.mark.parametrize("offline", [True, False], ids=["offline", "online"])
@pytest.mark.parametrize(
    "members", [("synthetic_owner_member",), ()], ids=["configured", "empty"]
)
def test_capability_members_reach_context_options(
    monkeypatch: pytest.MonkeyPatch, offline: bool, members: tuple[str, ...]
) -> None:
    """Exercise both env.py entry paths without an actual database connection."""
    metadata = sqlalchemy.MetaData()
    connection = Mock()
    engine = Mock()
    engine.connect.return_value = nullcontext(connection)
    create_engine = Mock(return_value=engine)
    context = SimpleNamespace(
        config=SimpleNamespace(config_file_name=None),
        is_offline_mode=lambda: offline,
        configure=Mock(),
        begin_transaction=Mock(side_effect=nullcontext),
        run_migrations=Mock(),
    )

    # Isolate settings, model registration and role helpers from the real app.
    monkeypatch.syspath_prepend(str(ENV_PATH.parents[1]))
    monkeypatch.setenv("DATABASE_URL", SYNTHETIC_URL)
    monkeypatch.setitem(
        sys.modules,
        "app.core.config",
        SimpleNamespace(
            settings=SimpleNamespace(
                TRUSTED_CAPABILITY_OWNER_MEMBERS=members,
                WINDOWS_POSTGRES_ROLE_SPLIT=False,
            )
        ),
    )
    monkeypatch.setitem(
        sys.modules,
        "app.db.base",
        SimpleNamespace(Base=SimpleNamespace(metadata=metadata)),
    )
    monkeypatch.setitem(
        sys.modules,
        "app.db.windows_roles",
        SimpleNamespace(
            RECOVERY_RUNTIME="synthetic_recovery",
            guard_engine=Mock(),
            migration_url=Mock(),
            migrator_for=Mock(),
            split_enabled=Mock(return_value=False),
            verify_recovery_migration_revision=Mock(),
        ),
    )
    monkeypatch.setattr(alembic, "context", context)
    monkeypatch.setattr(sqlalchemy, "create_engine", create_engine)

    runpy.run_path(str(ENV_PATH))

    context.configure.assert_called_once()
    args = context.configure.call_args.kwargs
    assert args["trusted_capability_owner_members"] == (members or None)
    assert "opts" not in args
    assert args["target_metadata"] is metadata
    assert args["compare_type"] is True
    assert args["compare_server_default"] is True
    if offline:
        assert args["url"] == SYNTHETIC_URL
        assert args["literal_binds"] is True
        assert args["dialect_opts"] == {"paramstyle": "named"}
        create_engine.assert_not_called()
    else:
        assert args["connection"] is connection
        create_engine.assert_called_once_with(
            SYNTHETIC_URL, poolclass=sqlalchemy.pool.NullPool
        )
        engine.connect.assert_called_once_with()
    context.begin_transaction.assert_called_once_with()
    context.run_migrations.assert_called_once_with()


def _rq24b_child_harness(monkeypatch, *, ambient):
    """Load only exact harness callables; never import its app/DB fixtures."""
    import ast
    import os
    import socket
    import subprocess

    def forbidden(*args, **kwargs):
        raise AssertionError("external process or network forbidden in mock test")

    monkeypatch.setattr(subprocess, "Popen", forbidden)
    monkeypatch.setattr(socket.socket, "connect", forbidden)
    monkeypatch.setattr(socket.socket, "connect_ex", forbidden)
    monkeypatch.setattr(socket, "create_connection", forbidden)
    monkeypatch.setattr(socket, "getaddrinfo", forbidden)

    backend = ENV_PATH.parents[1]
    monkeypatch.syspath_prepend(str(backend))
    path = backend / "tests/integration/test_rq24b_cross_panel_s21_pg.py"
    names = {"_dsn_parts", "_scratch_urls", "pg_engine"}
    source = ast.parse(path.read_text(encoding="utf-8"))
    functions = [
        node for node in source.body
        if isinstance(node, ast.FunctionDef) and node.name in names
    ]
    assert {node.name for node in functions} == names
    # Keep the entire fixture generator body, replacing only pytest's wrapper.
    for node in functions:
        node.decorator_list = []

    scratch_name = "rq24b_check_0123456789ab"
    admin_url = "postgresql://synthetic_admin:synthetic@127.0.0.1:25492/postgres"
    scratch_url = f"postgresql+psycopg://synthetic_admin:synthetic@127.0.0.1:25492/{scratch_name}"
    stale_url = "postgresql+psycopg://synthetic_stale:synthetic@127.0.0.1:25592/stale"
    parent_env = {"DATABASE_URL": stale_url, "TESTING": "0", **ambient}
    # Execute the real source-level role guard, but never read a migration profile.
    roles = SimpleNamespace(**runpy.run_path(str(backend / "app/db/windows_roles.py")))
    roles.migration_url = Mock(side_effect=AssertionError("migration profile must not be read"))
    child_context = SimpleNamespace(
        config=SimpleNamespace(config_file_name=None, get_main_option=Mock(return_value=stale_url)),
        is_offline_mode=lambda: False,
        configure=Mock(),
        begin_transaction=Mock(side_effect=nullcontext),
        run_migrations=Mock(),
    )
    child_engine = Mock()
    child_engine.connect.return_value = nullcontext(Mock())
    child_create_engine = Mock(return_value=child_engine)

    def child(command, **kwargs):
        assert command == ["synthetic-python", "-m", "alembic", "-c", "alembic.ini", "upgrade", "head"]
        assert kwargs["cwd"] == str(backend)
        actual_env = kwargs["env"]
        with monkeypatch.context() as patched:
            # This is an in-process simulated child with a fabricated environment;
            # no real OS process is started, no inherited process secrets are read.
            patched.setattr(os, "environ", dict(actual_env))
            patched.setitem(sys.modules, "app.core.config", SimpleNamespace(
                settings=SimpleNamespace(
                    DATABASE_URL=stale_url,
                    WINDOWS_POSTGRES_ROLE_SPLIT=(actual_env.get("WINDOWS_POSTGRES_ROLE_SPLIT") == "true"),
                    TRUSTED_DB_RUNTIME_ROLE=roles.RUNTIME,
                    TRUSTED_CAPABILITY_OWNER_MEMBERS=(),
                )
            ))
            patched.setitem(sys.modules, "app.db.base", SimpleNamespace(
                Base=SimpleNamespace(metadata=sqlalchemy.MetaData())
            ))
            patched.setitem(sys.modules, "app.db.windows_roles", roles)
            patched.setattr(alembic, "context", child_context)
            patched.setattr(sqlalchemy, "create_engine", child_create_engine)
            try:
                runpy.run_path(str(ENV_PATH))
            except roles.RoleBoundaryError as exc:
                return SimpleNamespace(returncode=1, stderr=str(exc))
        return SimpleNamespace(returncode=0, stderr="")

    child_process = Mock(side_effect=child)
    monkeypatch.setattr(subprocess, "run", child_process)
    # Fake all fixture-side DB connections/SQL as call records only.
    admin_connection = Mock()
    fake_psycopg = SimpleNamespace(connect=Mock(return_value=nullcontext(admin_connection)))
    monkeypatch.setitem(sys.modules, "psycopg", fake_psycopg)
    parent_connection = Mock()
    parent_connection.execute.return_value.scalar.side_effect = ["0181_cart_rls_visibility", "PostgreSQL"]
    parent_engine = Mock()
    parent_engine.connect.return_value = nullcontext(parent_connection)
    fake_parent_engine = Mock(return_value=parent_engine)
    monkeypatch.setattr(sqlalchemy, "create_engine", fake_parent_engine)
    scope = {
        "os": SimpleNamespace(environ=parent_env),
        "sys": SimpleNamespace(executable="synthetic-python"),
        "psycopg": fake_psycopg,
        "pytest": pytest,
        "create_engine": fake_parent_engine,
        "text": lambda statement: statement,
        "BACKEND_DIR": backend,
        "SCRATCH_DB": scratch_name,
        "_candidate_admin_urls": lambda: [admin_url],
    }
    exec(compile(ast.Module(body=functions, type_ignores=[]), str(path), "exec"), scope)
    return SimpleNamespace(
        generator=scope["pg_engine"](), process=child_process,
        expected_url=scratch_url, child_engine=child_create_engine,
        child_context=child_context, profile=roles.migration_url,
        parent_engine=scope["create_engine"],
    )


def test_rq24b_child_uses_explicit_scratch_url_over_stale_settings(monkeypatch):
    harness = _rq24b_child_harness(monkeypatch, ambient={})
    try:
        next(harness.generator)
        harness.process.assert_called_once()
        env = harness.process.call_args.kwargs["env"]
        assert env["DATABASE_URL"] == harness.expected_url
        assert env["TESTING"] == "1"
        harness.child_engine.assert_called_once_with(
            harness.expected_url, poolclass=sqlalchemy.pool.NullPool
        )
        harness.child_context.run_migrations.assert_called_once_with()
        harness.profile.assert_not_called()
    finally:
        harness.generator.close()


def test_rq24b_child_split_mode_rejects_scratch_before_engine(monkeypatch):
    harness = _rq24b_child_harness(
        monkeypatch, ambient={"WINDOWS_POSTGRES_ROLE_SPLIT": "true"}
    )
    try:
        with pytest.raises(AssertionError, match="Invalid local PostgreSQL role or target"):
            next(harness.generator)
        harness.process.assert_called_once()
        env = harness.process.call_args.kwargs["env"]
        assert env["DATABASE_URL"] == harness.expected_url
        assert env["TESTING"] == "1"
        assert env["WINDOWS_POSTGRES_ROLE_SPLIT"] == "true"
        harness.child_engine.assert_not_called()
        harness.child_context.configure.assert_not_called()
        harness.child_context.run_migrations.assert_not_called()
        harness.profile.assert_not_called()
        harness.parent_engine.assert_not_called()
    finally:
        harness.generator.close()
