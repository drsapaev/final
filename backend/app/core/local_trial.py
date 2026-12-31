"""Opt-in FINALCLINIC rehearsal. Run only as an isolated, single-use process."""

from __future__ import annotations

import asyncio
import os
import re
import sys
from pathlib import Path

HOST = "127.0.0.1"
PORT = 18027
ORIGIN = "http://127.0.0.1:5178"
DB_PORT = 55027
DB_NAME = "clinic_test_final_d2ed4485f"
ROLE = "finalclinic_trial_runtime"
REVISION = "0181_cart_rls_visibility"
BROKER = "redis://127.0.0.1:16327/0"
_active = False


def active() -> bool:
    return _active


def _require(condition: bool) -> None:
    if not condition:
        raise RuntimeError("Local trial prerequisites not satisfied")


def _profile(env, root: Path) -> dict[str, str]:
    # No application defaults, production profile, libpq options or inherited DSNs.
    _require(env.get("ENV", "local") == "local" and "TESTING" not in env)
    _require(not any((folder / ".env").exists() for folder in (root, root.parent)))
    _require(env.get("TRIAL_ISOLATION_CONFIRMED") == "1")
    sha = env.get("TRIAL_SOURCE_SHA", "")
    _require(re.fullmatch("[a-f0-9]{40}", sha) is not None)
    secret = env.get("TRIAL_SECRET_KEY", "")
    key = env.get("TRIAL_ENCRYPTION_KEY", "")
    password = env.get("TRIAL_DB_PASSWORD", "")
    _require(len(secret) >= 32 and len(key) >= 32 and bool(password))
    from sqlalchemy.engine import URL

    url = URL.create(
        "postgresql+psycopg",
        username=ROLE,
        password=password,
        host=HOST,
        port=DB_PORT,
        database=DB_NAME,
    )
    result = {
        k: env[k]
        for k in ("SYSTEMROOT", "WINDIR", "TEMP", "TMP", "LOCALAPPDATA")
        if k in env
    }
    result.update(
        ENV="local",
        SECRET_KEY=secret,
        ENCRYPTION_KEY=key,
        DATABASE_URL=url.render_as_string(hide_password=False),
        TRUSTED_DB_SCHEMA="public",
        TRUSTED_DB_RUNTIME_ROLE=ROLE,
        APP_GIT_REVISION=sha,
        DB_POOL_SIZE="2",
        DB_POOL_OVERFLOW="0",
        BACKEND_CORS_ORIGINS='["' + ORIGIN + '"]',
        CSRF_ENABLED="1",
        REDIS_URL=BROKER,
        IDEMPOTENCY_REDIS_URL=BROKER,
        ARQ_REDIS_URL=BROKER,
        PRINTER_TYPE="none",
        SMS_DEFAULT_PROVIDER="mock",
        PYTHON_DOTENV_DISABLED="1",
    )
    for name in (
        "CORS_ALLOW_ALL",
        "CORS_DISABLE",
        "ENABLE_FALLBACK_AUTH",
        "AUTO_BACKUP_ENABLED",
        "FCM_ENABLED",
        "CLICK_ENABLED",
        "PAYME_ENABLED",
        "KASPI_ENABLED",
        "ENABLE_TEST_PAYMENT_INIT",
        "CLOUD_PRINTING_ENABLED",
        "MCP_ENABLED",
        "MCP_FALLBACK_TO_DIRECT",
        "PUBLIC_SITE_ANALYTICS_ENABLED",
    ):
        result[name] = "false"
    return result


def _permit(ok):
    if not ok:
        raise PermissionError("Unavailable in local trial")


def _network_policy(event, args):
    # Defense in depth for this dedicated Python process, NOT an OS firewall.
    if event == "socket.connect":
        _permit(args[1] in ((HOST, DB_PORT), (HOST, 16327)))
    elif event == "socket.bind":
        _permit(args[1] == (HOST, PORT))
    elif event == "socket.getaddrinfo":
        _permit(args[0] == HOST and args[1] in (DB_PORT, 16327, PORT))
    elif event in (
        "socket.sendto",
        "socket.sendmsg",
        "socket.gethostbyname",
        "socket.gethostbyaddr",
        "subprocess.Popen",
        "os.system",
    ):
        raise PermissionError("Unavailable in local trial")


def _verify_identity(connection, *_):
    # Recheck physical identity on checkout, not just the incoming DSN.
    try:
        with connection.cursor() as cur:
            cur.execute("SET TRANSACTION READ ONLY")
            cur.execute("""
                SELECT current_database(), pg_catalog.host(pg_catalog.inet_server_addr()), inet_server_port(),
                       session_user, current_user, current_setting('server_version_num'),
                       NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication
                            OR rolbypassrls OR NOT rolcanlogin),
                       NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member=r.oid),
                       NOT EXISTS (SELECT 1 FROM pg_catalog.pg_database
                                   WHERE datname=current_database() AND datdba=r.oid),
                       NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspowner=r.oid),
                       NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE relowner=r.oid),
                       NOT has_schema_privilege(current_user,'public','CREATE'),
                       current_setting('row_security')
                  FROM pg_catalog.pg_roles r WHERE rolname=current_user
            """)
            _require(
                cur.fetchone()
                == (
                    DB_NAME,
                    HOST,
                    DB_PORT,
                    ROLE,
                    ROLE,
                    "170009",
                    True,
                    True,
                    True,
                    True,
                    True,
                    True,
                    "on",
                )
            )
            cur.execute("SELECT version_num FROM public.alembic_version LIMIT 2")
            _require(cur.fetchall() == [(REVISION,)])
    finally:
        connection.rollback()


_GET = frozenset(
    (
        "/setup/status",
        "/auth/csrf-token",
        "/auth/me",
        "/registrar/departments",
        "/registrar/doctors",
        "/registrar/services",
        "/status",
        "/health",
    )
)
_POST = frozenset(
    (
        "/authentication/login",
        "/authentication/logout",
        "/authentication/refresh",
        "/2fa/verify",
    )
)


def _allowed(scope) -> bool:
    if scope["type"] != "http" or (scope.get("client") or (None,))[0] != HOST:
        return False
    headers = scope.get("headers", ())
    hosts = [v for k, v in headers if k.lower() == b"host"]
    origins = [v for k, v in headers if k.lower() == b"origin"]
    if hosts != [f"{HOST}:{PORT}".encode()] or origins != [ORIGIN.encode()]:
        return False
    path = scope["path"]
    method = scope["method"]
    if method == "OPTIONS":
        requested = [
            v for k, v in headers if k.lower() == b"access-control-request-method"
        ]
        if len(requested) != 1 or requested[0] not in (b"GET", b"POST"):
            return False
        method = requested[0].decode("ascii")
    if any(k.lower() == b"idempotency-key" for k, _ in headers):
        return False
    return any(
        method == verb and path in {"/api/v1" + x for x in paths}
        for verb, paths in (("GET", _GET), ("POST", _POST))
    )


class TrialSurface:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "lifespan" or _allowed(scope):
            await self.app(scope, receive, send)
        elif scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008})
        else:
            await send({"type": "http.response.start", "status": 403, "headers": []})
            await send({"type": "http.response.body", "body": b""})


def _launch():
    _require(sys.flags.isolated == 1 and sys.platform == "win32")
    root = Path(__file__).resolve().parents[2]
    _require(Path.cwd().resolve() == root and "app.main" not in sys.modules)
    profile = _profile(os.environ, root)
    os.environ.clear()
    os.environ.update(profile)
    # Create the Windows event loop (including its local wake-up pair) before
    # fencing application network calls. Never widen the permitted API ports.
    sys.path.insert(0, str(root))
    from app.windows_server import create_loop

    with asyncio.Runner(loop_factory=create_loop) as runner:
        runner.get_loop()
        return _serve(runner, profile)


def _configure_native():
    from app import windows_native

    _require(windows_native.configure() is True)


def _serve(runner, profile):
    sys.addaudithook(_network_policy)

    _configure_native()

    import uvicorn
    from sqlalchemy import event

    from app.core import local_trial
    from app.db.session import engine
    from app.windows_server import WindowsServer

    _require("app.main" not in sys.modules)
    _require(
        engine.url.render_as_string(hide_password=False) == profile["DATABASE_URL"]
    )
    event.listen(engine, "checkout", _verify_identity)
    with engine.connect():
        pass
    local_trial._active = True
    from app.main import app, settings

    _require(
        not settings.TESTING
        and not settings.CORS_ALLOW_ALL
        and not settings.CORS_DISABLE
    )
    _require(os.environ.get("CSRF_ENABLED") == "1" and local_trial.active())

    config = uvicorn.Config(
        TrialSurface(app),
        host=HOST,
        port=PORT,
        proxy_headers=False,
        access_log=False,
        timeout_graceful_shutdown=30,
        lifespan="on",
        workers=1,
        reload=False,
        ws="none",
    )
    return _run_server(runner, WindowsServer(config))


def _run_server(runner, server):
    runner.run(server.serve())
    return 0 if server.started and not server.listener_lost else 1


if __name__ == "__main__":
    raise SystemExit(_launch())
