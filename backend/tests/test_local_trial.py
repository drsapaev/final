"""Hermetic policy tests; never import app.main, open a socket or touch a DB."""

import asyncio
import importlib.util
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from sqlalchemy.engine import make_url

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location(
    "trial_policy", ROOT / "app/core/local_trial.py"
)
trial = importlib.util.module_from_spec(spec)
spec.loader.exec_module(trial)


def settings():
    return {
        "TRIAL_ISOLATION_CONFIRMED": "1",
        "TRIAL_SOURCE_SHA": "a" * 40,
        "TRIAL_DB_PASSWORD": "temporary@/only",
        "TRIAL_SECRET_KEY": "s" * 48,
        "TRIAL_ENCRYPTION_KEY": "k" * 44,
    }


def test_fixed_profile_and_normal_auth(tmp_path):
    env = settings()
    env.update(
        DATABASE_URL="ignored",
        REDIS_URL="ignored",
        SENTRY_DSN="ignored",
        AUTO_BACKUP_ENABLED="true",
        CORS_ALLOW_ALL="true",
        FCM_ENABLED="true",
    )
    profile = trial._profile(env, tmp_path / "backend")
    url = make_url(profile["DATABASE_URL"])
    assert (url.host, url.port, url.database, url.username) == (
        "127.0.0.1",
        55027,
        "clinic_test_final_d2ed4485f",
        "finalclinic_trial_runtime",
    )
    assert not trial.active()
    assert profile["CSRF_ENABLED"] == "1"
    assert "TESTING" not in profile and "SENTRY_DSN" not in profile
    assert profile["BACKEND_CORS_ORIGINS"] == '["http://127.0.0.1:5178"]'
    for key in (
        "AUTO_BACKUP_ENABLED",
        "FCM_ENABLED",
        "CORS_ALLOW_ALL",
        "ENABLE_FALLBACK_AUTH",
    ):
        assert profile[key] == "false"
    for key in ("ARQ_REDIS_URL", "REDIS_URL", "IDEMPOTENCY_REDIS_URL"):
        assert profile[key] == "redis://127.0.0.1:16327/0"


@pytest.mark.parametrize("key", list(settings()))
def test_missing_input_stops(tmp_path, key):
    env = settings()
    del env[key]
    with pytest.raises(RuntimeError):
        trial._profile(env, tmp_path / "backend")


@pytest.mark.parametrize(
    "extra",
    [
        {"TESTING": "0"},
        {"TESTING": "1"},
        {"ENV": "production"},
        {"TRIAL_ISOLATION_CONFIRMED": "0"},
        {"TRIAL_SOURCE_SHA": "latest"},
    ],
)
def test_wrong_environment_stops(tmp_path, extra):
    with pytest.raises(RuntimeError):
        trial._profile({**settings(), **extra}, tmp_path / "backend")


def test_dotenv_not_loaded(tmp_path):
    (tmp_path / ".env").touch()
    with pytest.raises(RuntimeError):
        trial._profile(settings(), tmp_path / "backend")


def connection():
    conn = MagicMock()
    cur = conn.cursor.return_value.__enter__.return_value
    cur.fetchone.return_value = (
        trial.DB_NAME,
        trial.HOST,
        55027,
        trial.ROLE,
        trial.ROLE,
        "170009",
        True,
        True,
        True,
        True,
        True,
        True,
        "on",
    )
    cur.fetchall.return_value = [("0181_cart_rls_visibility",)]
    return conn, cur


def test_read_only_identity():
    conn, cur = connection()
    trial._verify_identity(conn)
    assert cur.execute.call_args_list[0].args[0] == "SET TRANSACTION READ ONLY"
    assert "public.alembic_version" in cur.execute.call_args.args[0]
    conn.rollback.assert_called_once()
    conn.commit.assert_not_called()


@pytest.mark.parametrize("column", range(13))
def test_identity_or_privileges_differ(column):
    conn, cur = connection()
    row = list(cur.fetchone.return_value)
    row[column] = False
    cur.fetchone.return_value = tuple(row)
    with pytest.raises(RuntimeError):
        trial._verify_identity(conn)
    conn.rollback.assert_called_once()


@pytest.mark.parametrize(
    "versions", [[], [("0167",)], [(trial.REVISION,), (trial.REVISION,)]]
)
def test_single_revision_required(versions):
    conn, cur = connection()
    cur.fetchall.return_value = versions
    with pytest.raises(RuntimeError):
        trial._verify_identity(conn)
    conn.rollback.assert_called_once()


def http(method, path):
    return {
        "type": "http",
        "method": method,
        "path": "/api/v1" + path,
        "client": ("127.0.0.1", 12345),
        "headers": [
            (b"host", b"127.0.0.1:18027"),
            (b"origin", b"http://127.0.0.1:5178"),
        ],
    }


def test_auth_and_roster_pass_to_real_middleware():
    for path in ("/authentication/login", "/2fa/verify", "/authentication/logout"):
        assert trial._allowed(http("POST", path))
    for path in (
        "/registrar/doctors",
        "/registrar/services",
        "/registrar/departments",
        "/setup/status",
        "/auth/me",
        "/auth/csrf-token",
    ):
        assert trial._allowed(http("GET", path))
        assert not trial._allowed(http("PUT", path))
    assert not trial._allowed({**http("GET", "/auth/me"), "headers": []})
    assert not trial._allowed({**http("GET", "/auth/me"), "client": None})


def test_surface_blocks_unrelated_routes():
    async def check():
        called = []

        async def app(scope, receive, send):
            called.append(scope["type"])

        surface = trial.TrialSurface(app)
        sent = []

        async def send(event):
            sent.append(event)

        await surface({"type": "lifespan"}, None, send)
        await surface(http("GET", "/registrar/services"), None, send)
        for path in (
            "/registrar/cart",
            "/payments",
            "/notifications",
            "/print",
            "/graphql",
        ):
            await surface(http("POST", path), None, send)
            assert sent[-2]["status"] == 403
        await surface({"type": "websocket"}, None, send)
        assert sent[-1]["type"] == "websocket.close"
        assert called == ["lifespan", "http"]

    asyncio.run(check())


def test_network_policy_without_io():
    for port in (55027, 16327):
        trial._network_policy("socket.connect", (None, (trial.HOST, port)))
    for port in (5432, 25432, 18000, 6379):
        with pytest.raises(PermissionError):
            trial._network_policy("socket.connect", (None, (trial.HOST, port)))
    with pytest.raises(PermissionError):
        trial._network_policy("socket.bind", (None, ("0.0.0.0", 18027)))
    with pytest.raises(PermissionError):
        trial._network_policy("socket.sendto", ())


def test_trial_startup_order_without_importing_application():
    import ast

    source = (ROOT / "app/main.py").read_text(encoding="utf-8")
    module = ast.parse(source)
    startup = next(
        n
        for n in module.body
        if isinstance(n, ast.AsyncFunctionDef) and n.name == "_startup_tasks"
    )
    warm = next(
        n
        for n in startup.body
        if isinstance(n, ast.If) and ast.unparse(n.test) == "not local_trial.active()"
    )
    assert "_warm_table_reflection()" in ast.unparse(warm)
    stop = next(
        n
        for n in startup.body
        if isinstance(n, ast.If) and ast.unparse(n.test) == "local_trial.active()"
    )
    assert isinstance(stop.body[0], ast.Return)
    assert warm.lineno < stop.lineno
    lines = source.splitlines()
    assert "get_settings()" in "\n".join(lines[startup.lineno : stop.lineno - 1])
    for name in (
        "AUTO_BACKUP_ENABLED",
        "PUBLIC_SITE_MEDIA_ROOT",
        "LAB_SCHEDULER_FORCE_START",
    ):
        assert name in "\n".join(lines[stop.end_lineno : startup.end_lineno])
    assert "app.add_middleware(SecurityMiddleware)" in source
    assert "app.add_middleware(CSRFMiddleware, enabled=True)" in source


def test_default_import_inert_and_trial_never_uses_lan_probe():
    import ast

    module = ast.parse((ROOT / "app/main.py").read_text(encoding="utf-8"))
    value = next(
        n.value
        for n in module.body
        if isinstance(n, ast.Assign)
        and any(isinstance(t, ast.Name) and t.id == "CORS_ORIGINS" for t in n.targets)
    )
    assert isinstance(value, ast.IfExp)
    assert ast.unparse(value.test) == "local_trial.active()"
    assert ast.unparse(value.body) == "[local_trial.ORIGIN]"
    assert "_with_dev_lan_cors_origins" in ast.unparse(value.orelse)
    assert not trial.active()


def test_preflight_requires_exact_method():
    scope = http("OPTIONS", "/registrar/services")
    assert not trial._allowed(scope)
    scope["headers"].append((b"access-control-request-method", b"POST"))
    assert not trial._allowed(scope)
    scope["headers"][-1] = (b"access-control-request-method", b"GET")
    assert trial._allowed(scope)
    login = http("POST", "/authentication/login")
    login["headers"].append((b"idempotency-key", b"unrelated"))
    assert not trial._allowed(login)


def test_compare_host_without_postgresql_inet_prefix():
    conn, cur = connection()
    trial._verify_identity(conn)
    statement = cur.execute.call_args_list[1].args[0]
    assert "pg_catalog.host(pg_catalog.inet_server_addr())" in statement
    assert "inet_server_addr()::text" not in statement


def test_native_profile_is_mandatory_before_engine_import(monkeypatch):
    import sys
    from types import ModuleType

    package = ModuleType("app")
    package.windows_native = MagicMock()
    package.windows_native.configure.return_value = False
    monkeypatch.setitem(sys.modules, "app", package)
    with pytest.raises(RuntimeError, match="Local trial prerequisites"):
        trial._configure_native()
    package.windows_native.configure.assert_called_once_with()


@pytest.mark.parametrize(
    "started,lost,result", [(False, False, 1), (True, True, 1), (True, False, 0)]
)
def test_launcher_reports_failed_start_or_listener_loss(started, lost, result):
    runner, server = MagicMock(), MagicMock()
    server.started, server.listener_lost = started, lost
    assert trial._run_server(runner, server) == result
    runner.run.assert_called_once_with(server.serve.return_value)
