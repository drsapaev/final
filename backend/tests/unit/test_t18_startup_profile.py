"""T18 profile tests use only synthetic configuration and mocked connections."""
from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, Mock

import pytest
from sqlalchemy.engine import make_url

from app.t18_acceptance import (
    create_app,
    validate_t18_environment,
    verify_t18_database_identity,
)

SHA = "a" * 40
RUN = "b" * 32
DATABASE = "clinic_test_t18_" + RUN
ROLE = "synthetic_api"


def configuration():
    url = "postgresql+psycopg://synthetic_api:fixture@127.0.0.1:25432/" + DATABASE
    env = {
        "ENV": "staging",
        "CSRF_ENABLED": "1",
        "APP_VERSION": SHA,
        "T18_ACCEPTANCE_SHA": SHA,
        "T18_ACCEPTANCE_RUN_ID": RUN,
        "DATABASE_URL": url,
    }
    settings = SimpleNamespace(
        ENV="staging",
        APP_VERSION=SHA,
        DATABASE_URL=url,
        TESTING=False,
        ENABLE_FALLBACK_AUTH=False,
        CORS_DISABLE=False,
        CORS_ALLOW_ALL=False,
    )
    return env, settings


@pytest.mark.unit
def test_explicit_profile_accepts_only_matching_effective_connection():
    env, settings = configuration()
    profile = validate_t18_environment(env, settings, make_url(env["DATABASE_URL"]))
    assert (profile.run_id, profile.sha, profile.database, profile.role) == (
        RUN,
        SHA,
        DATABASE,
        ROLE,
    )


@pytest.mark.unit
@pytest.mark.parametrize(
    "updates",
    [
        {"ENV": "production"},
        {"ENV": "dev"},
        {"ENV": ""},
        {"TESTING": "1"},
        {"TESTING": "0"},
        {"TESTING": "false"},
        {"CSRF_ENABLED": ""},
        {"CSRF_ENABLED": "0"},
        {"LAB_SCHEDULER_FORCE_START": "1"},
        {"T18_ACCEPTANCE_RUN_ID": ""},
        {"T18_ACCEPTANCE_RUN_ID": "wrong"},
        {"T18_ACCEPTANCE_SHA": "a" * 39},
        {"APP_VERSION": "c" * 40},
        {"DATABASE_URL": ""},
        {"DATABASE_URL": "sqlite:///fixture"},
        {"PGHOSTADDR": "192.0.2.10"},
        {"PGSERVICE": "fixture"},
        {"PGOPTIONS": "-c search_path=fixture"},
    ],
)
def test_reject_wrong_explicit_inputs(updates):
    env, settings = configuration()
    env.update(updates)
    with pytest.raises(RuntimeError, match="T18 startup admission refused"):
        validate_t18_environment(env, settings)


@pytest.mark.unit
@pytest.mark.parametrize(
    "updates",
    [
        {"ENV": "production"},
        {"TESTING": True},
        {"ENABLE_FALLBACK_AUTH": True},
        {"CORS_DISABLE": True},
        {"CORS_ALLOW_ALL": True},
        {"APP_VERSION": "c" * 40},
        {"DATABASE_URL": "postgresql://synthetic_api:fixture@127.0.0.1:25432/wrong"},
    ],
)
def test_reject_wrong_effective_configuration(updates):
    env, settings = configuration()
    for key, value in updates.items():
        setattr(settings, key, value)
    with pytest.raises(RuntimeError, match="T18 startup admission refused"):
        validate_t18_environment(env, settings)


@pytest.mark.unit
@pytest.mark.parametrize(
    "url_changes",
    [
        {"host": "localhost"},
        {"host": "192.0.2.10"},
        {"host": "127.0.0.1,192.0.2.10"},
        {"port": 5432},
        {"port": None},
        {"database": "t18_synthetic"},
        {"username": "postgres"},
        {"password": None},
        {"query": {"hostaddr": "192.0.2.10"}},
        {"query": {"service": "fixture"}},
    ],
)
def test_reject_wrong_database_target_even_if_settings_agree(url_changes):
    env, settings = configuration()
    url = make_url(env["DATABASE_URL"]).set(**url_changes)
    if "port" in url_changes and url_changes["port"] is None:
        url = url._replace(port=None)
    if "password" in url_changes and url_changes["password"] is None:
        url = url._replace(password=None)
    raw = url.render_as_string(hide_password=False)
    env["DATABASE_URL"] = settings.DATABASE_URL = raw
    with pytest.raises(RuntimeError, match="T18 startup admission refused"):
        validate_t18_environment(env, settings, url)


@pytest.mark.unit
def test_reject_engine_mismatch_without_leaking_credentials():
    env, settings = configuration()
    url = make_url(env["DATABASE_URL"]).set(database="other")
    with pytest.raises(RuntimeError, match="effective engine target differs") as exc:
        validate_t18_environment(env, settings, url)
    assert "fixture" not in str(exc.value)


def identity_row():
    return dict(
        database_name=DATABASE,
        current_role=ROLE,
        session_role=ROLE,
        server_version_num=170012,
        nonprivileged=True,
        non_owner=True,
    )


def mock_engine(url=None, row=None):
    connection = Mock()
    connection.execute.return_value.mappings.return_value.one.return_value = (
        identity_row() if row is None else row
    )
    engine = Mock()
    engine.url = url
    engine.connect.return_value = MagicMock()
    engine.connect.return_value.__enter__.return_value = connection
    return engine, connection


@pytest.mark.unit
def test_identity_verification_uses_one_readonly_catalog_query():
    env, settings = configuration()
    profile = validate_t18_environment(env, settings)
    engine, conn = mock_engine()
    verify_t18_database_identity(profile, engine)
    conn.execute.assert_called_once()
    statement = str(conn.execute.call_args.args[0])
    assert "pg_catalog.pg_roles" in statement and "pg_catalog.pg_has_role" in statement
    assert "pg_catalog.pg_namespace" in statement and "pg_catalog.pg_class" in statement
    assert statement.lstrip().startswith("SELECT")
    engine.connect.return_value.__exit__.assert_called_once()


@pytest.mark.unit
@pytest.mark.parametrize(
    "updates",
    [
        {"database_name": "other"},
        {"current_role": "postgres"},
        {"session_role": "postgres"},
        {"server_version_num": 160016},
        {"nonprivileged": False},
        {"non_owner": False},
        {"nonprivileged": 1},
    ],
)
def test_identity_fails_closed(updates):
    env, settings = configuration()
    profile = validate_t18_environment(env, settings)
    row = identity_row()
    row.update(updates)
    engine, _ = mock_engine(row=row)
    with pytest.raises(RuntimeError, match="restricted role mismatch"):
        verify_t18_database_identity(profile, engine)


@pytest.mark.unit
def test_identity_connection_error_redacted():
    env, settings = configuration()
    profile = validate_t18_environment(env, settings)
    engine, _ = mock_engine()
    engine.connect.side_effect = RuntimeError("fixture-secret-error")
    with pytest.raises(RuntimeError, match="identity unavailable") as exc:
        verify_t18_database_identity(profile, engine)
    assert "fixture-secret-error" not in str(exc.value)


def mock_factory_inputs(monkeypatch, *, row=None):
    import app

    env, settings = configuration()
    for key in (
        "TESTING", "LAB_SCHEDULER_FORCE_START", "PGHOST", "PGHOSTADDR",
        "PGPORT", "PGDATABASE", "PGUSER", "PGSERVICE", "PGSERVICEFILE",
        "PGSYSCONFDIR", "PGOPTIONS",
    ):
        monkeypatch.delenv(key, raising=False)
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    engine, conn = mock_engine(make_url(env["DATABASE_URL"]), row)
    main = SimpleNamespace(
        app=AsyncMock(),
        _startup_tasks=AsyncMock(),
        _shutdown_background_tasks=AsyncMock(),
        log=Mock(),
        settings=settings,
        ENV="staging",
        TESTING=False,
        CSRF_ENABLED=True,
        CORS_DISABLE=False,
        CORS_ALLOW_ALL=False,
    )
    original_router = SimpleNamespace(lifespan_context=object())
    main.app.router = original_router
    monkeypatch.setitem(
        sys.modules, "app.core.config", SimpleNamespace(get_settings=lambda: settings)
    )
    monkeypatch.setitem(sys.modules, "app.db.session", SimpleNamespace(engine=engine))
    monkeypatch.setitem(sys.modules, "app.main", main)
    monkeypatch.setattr(app, "main", main, raising=False)
    return main, engine, conn, original_router


async def drive_lifespan(asgi):
    messages = iter([{"type": "lifespan.startup"}, {"type": "lifespan.shutdown"}])
    received = AsyncMock(side_effect=lambda: next(messages))
    sent = AsyncMock()
    await asgi({"type": "lifespan", "state": {}}, received, sent)
    return [call.args[0]["type"] for call in sent.await_args_list]


@pytest.mark.unit
def test_explicit_factory_only_owns_lifespan_and_delegates_requests(monkeypatch):
    main, engine, conn, original_router = mock_factory_inputs(monkeypatch)
    original_context = original_router.lifespan_context
    candidate = create_app()
    main._startup_tasks.assert_not_called()
    engine.connect.assert_not_called()
    async def exercise():
        for request_type in ("http", "websocket"):
            scope, receive, send = {"type": request_type}, AsyncMock(), AsyncMock()
            await candidate(scope, receive, send)
            messages = [call.args[0] for call in send.await_args_list]
            if request_type == "http":
                assert messages[0]["status"] == 503
            else:
                assert messages == [{"type": "websocket.close", "code": 1013}]
        main.app.assert_not_called()

        async def receive():
            if not sent.await_args_list:
                return {"type": "lifespan.startup"}
            # Actual forwarded requests only after startup.complete.
            for request_type in ("http", "websocket"):
                scope, recv, send = {"type": request_type}, AsyncMock(), AsyncMock()
                await candidate(scope, recv, send)
                main.app.assert_awaited_with(scope, recv, send)
            return {"type": "lifespan.shutdown"}

        sent = AsyncMock()
        await candidate({"type": "lifespan", "state": {}}, receive, sent)
        assert [call.args[0]["type"] for call in sent.await_args_list] == [
            "lifespan.startup.complete", "lifespan.shutdown.complete",
        ]
        main.app.reset_mock()
        after = AsyncMock()
        await candidate({"type": "http"}, AsyncMock(), after)
        assert after.await_args_list[0].args[0]["status"] == 503
        main.app.assert_not_called()

    asyncio.run(exercise())
    conn.execute.assert_called_once()
    main._startup_tasks.assert_awaited_once_with(
        skip_lab_seed=True, skip_lab_scheduler=True
    )
    main._shutdown_background_tasks.assert_awaited_once()
    assert main.app.router is original_router
    assert main.app.router.lifespan_context is original_context


@pytest.mark.unit
def test_failed_factory_admission_does_not_touch_ordinary_app(monkeypatch):
    main, engine, _, original_router = mock_factory_inputs(monkeypatch)
    monkeypatch.setenv("ENV", "production")
    with pytest.raises(RuntimeError, match="explicit staging required"):
        create_app()
    main._startup_tasks.assert_not_called()
    engine.connect.assert_not_called()
    assert main.app.router is original_router


@pytest.mark.unit
@pytest.mark.parametrize(
    "field,value",
    [
        ("ENV", "dev"),
        ("TESTING", True),
        ("CSRF_ENABLED", False),
        ("CORS_DISABLE", True),
        ("CORS_ALLOW_ALL", True),
    ],
)
def test_cached_ordinary_app_flags_must_match_admission(monkeypatch, field, value):
    main, engine, _, original_router = mock_factory_inputs(monkeypatch)
    setattr(main, field, value)
    with pytest.raises(RuntimeError, match="ordinary app configuration differs"):
        create_app()
    engine.connect.assert_not_called()
    main._startup_tasks.assert_not_called()
    assert main.app.router is original_router


@pytest.mark.unit
def test_cached_ordinary_app_settings_must_match_admission(monkeypatch):
    main, engine, _, _ = mock_factory_inputs(monkeypatch)
    _, different = configuration()
    different.APP_VERSION = "c" * 40
    main.settings = different
    with pytest.raises(RuntimeError, match="candidate identity mismatch"):
        create_app()
    engine.connect.assert_not_called()
    main._startup_tasks.assert_not_called()


@pytest.mark.unit
def test_failed_identity_refuses_lifespan_before_any_startup(monkeypatch):
    row = identity_row()
    row["nonprivileged"] = False
    main, _, _, original_router = mock_factory_inputs(monkeypatch, row=row)
    candidate = create_app()
    with pytest.raises(RuntimeError, match="restricted role mismatch"):
        asyncio.run(drive_lifespan(candidate))
    main._startup_tasks.assert_not_called()
    main._shutdown_background_tasks.assert_not_called()
    assert main.app.router is original_router


@pytest.mark.unit
def test_changed_environment_refuses_lifespan_before_connection(monkeypatch):
    main, engine, _, _ = mock_factory_inputs(monkeypatch)
    candidate = create_app()
    monkeypatch.setenv("PGSERVICE", "unexpected")
    with pytest.raises(RuntimeError, match="libpq connection override present"):
        asyncio.run(drive_lifespan(candidate))
    engine.connect.assert_not_called()
    main._startup_tasks.assert_not_called()


@pytest.mark.unit
@pytest.mark.parametrize("skip", [False, True])
def test_startup_keeps_backup_media_and_only_skips_lab_scheduler(monkeypatch, skip):
    from app import main
    from app.core import config
    from app.db import session

    settings = SimpleNamespace(
        SECRET_KEY="synthetic-test-only-value-at-least-32",
        AUTO_BACKUP_ENABLED=True,
        PUBLIC_SITE_MEDIA_ROOT=Path("/synthetic/no-file-access"),
        PUBLIC_SITE_MEDIA_CLEANUP_HOUR=2,
        PUBLIC_SITE_MEDIA_CLEANUP_MINUTE=3,
    )
    monkeypatch.setattr(config, "get_settings", lambda: settings)
    monkeypatch.delenv("TESTING", raising=False)
    monkeypatch.setattr(main, "TESTING", False)
    monkeypatch.setattr(main, "_warm_table_reflection", Mock())
    monkeypatch.setattr(main, "_background_tasks", set())
    monkeypatch.setattr(main, "_scheduled_backup_service", None)
    monkeypatch.setattr(main, "_public_site_media_cleanup_scheduler", None)
    monkeypatch.setattr(session, "SessionLocal", Mock(return_value=Mock()))
    backup = SimpleNamespace(start_daily_backups=AsyncMock())
    media = SimpleNamespace(start=AsyncMock())
    monkeypatch.setitem(
        sys.modules,
        "app.services.scheduled_backup",
        SimpleNamespace(ScheduledBackupService=Mock(return_value=backup)),
    )
    monkeypatch.setitem(
        sys.modules,
        "app.services.public_site_media_cleanup",
        SimpleNamespace(PublicSiteMediaCleanupScheduler=Mock(return_value=media)),
    )
    lab_job = AsyncMock()
    monkeypatch.setitem(
        sys.modules,
        "app.services.lab_notification_service",
        SimpleNamespace(run_lab_notifications=lab_job),
    )
    tasks = []

    def fake_task(coro):
        tasks.append(coro.cr_code.co_name)
        coro.close()
        return object()

    monkeypatch.setattr(asyncio, "create_task", fake_task)
    if skip:
        asyncio.run(main._startup_tasks(skip_lab_seed=True, skip_lab_scheduler=True))
        main._warm_table_reflection.assert_called_once_with(skip_lab_seed=True)
        assert tasks == []
        lab_job.assert_not_called()
    else:
        asyncio.run(main._startup_tasks())
        main._warm_table_reflection.assert_called_once_with()
        assert tasks == ["_run_lab_notifications_periodically"]
    assert len(main._background_tasks) == (0 if skip else 1)
    backup.start_daily_backups.assert_awaited_once()
    media.start.assert_awaited_once()


@pytest.mark.unit
@pytest.mark.parametrize("skip", [False, True])
def test_warmup_preserves_table_reflection_and_orm_touch(monkeypatch, skip):
    import threading
    import sqlalchemy
    from app import main
    from app.db import session
    from app.models.clinic import Doctor
    from app.models.patient import Patient
    from app.models.user import User
    from app.services import lab_reporting_service

    monkeypatch.delenv("TESTING", raising=False)
    db = Mock()
    monkeypatch.setattr(session, "SessionLocal", Mock(return_value=db))
    reflection = Mock()
    monkeypatch.setattr(sqlalchemy, "Table", reflection)
    select = Mock()
    monkeypatch.setattr(sqlalchemy, "select", select)
    lab = Mock()
    monkeypatch.setattr(lab_reporting_service, "LabReportingService", lab)

    class ImmediateThread:
        def __init__(self, *, target, **_kwargs):
            self.target = target

        def start(self):
            self.target()

    monkeypatch.setattr(threading, "Thread", ImmediateThread)
    main._warm_table_reflection(skip_lab_seed=skip)
    assert [c.args[0] for c in reflection.call_args_list] == [
        "visits",
        "visit_services",
        "patients",
        "doctors",
        "users",
    ]
    assert [c.args[0] for c in select.call_args_list] == [User, Patient, Doctor]
    assert db.execute.call_count == 3
    db.close.assert_called_once()
    if skip:
        lab.assert_not_called()
    else:
        lab.return_value.list_templates.assert_called_once()
