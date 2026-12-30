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
