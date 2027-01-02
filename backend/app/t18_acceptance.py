"""Dedicated ASGI factory for a disposable, synthetic T18 registrar stand.

The ordinary app.main:app entrypoint never selects this profile. Admission
is intentionally restrictive and fail-closed; independent infrastructure
isolation and candidate/seed provenance must still be verified by operators.
No authorization, database grants or request middleware are replaced.
"""
from __future__ import annotations

import os
import re
from collections.abc import Mapping
from contextlib import asynccontextmanager
from dataclasses import dataclass

from sqlalchemy import text
from sqlalchemy.engine import Engine, URL, make_url
from starlette.routing import Router


@dataclass(frozen=True)
class T18StartupProfile:
    run_id: str
    sha: str
    database: str
    role: str


def _require(condition: bool, reason: str) -> None:
    if not condition:
        raise RuntimeError("T18 startup admission refused: " + reason)


def _parse_url(value: str | URL) -> URL:
    try:
        return make_url(value)
    except Exception:
        raise RuntimeError(
            "T18 startup admission refused: invalid database URL"
        ) from None


def validate_t18_environment(
    environ: Mapping[str, str], settings, engine_url: str | URL | None = None
) -> T18StartupProfile:
    """Pure admission check; never connects or emits a URL/secret."""
    _require(
        environ.get("ENV") == "staging" and settings.ENV == "staging",
        "explicit staging required",
    )
    _require(
        not environ.get("TESTING")
        and settings.TESTING is False,
        "TESTING is not a T18 profile",
    )
    _require(
        environ.get("CSRF_ENABLED") == "1",
        "explicit ordinary CSRF protection required",
    )
    _require(
        settings.ENABLE_FALLBACK_AUTH is False
        and settings.CORS_DISABLE is False
        and settings.CORS_ALLOW_ALL is False,
        "ordinary authorization and CORS must stay enabled",
    )
    _require(
        environ.get("LAB_SCHEDULER_FORCE_START", "") != "1",
        "lab scheduler force-start is contradictory",
    )
    run_id = environ.get("T18_ACCEPTANCE_RUN_ID", "")
    sha = environ.get("T18_ACCEPTANCE_SHA", "")
    _require(
        bool(re.fullmatch(r"[0-9a-f]{32}", run_id)),
        "disposable run identifier required",
    )
    _require(
        bool(re.fullmatch(r"[0-9a-f]{40}", sha))
        and environ.get("APP_VERSION") == sha
        and settings.APP_VERSION == sha,
        "candidate identity mismatch",
    )
    database = "clinic_test_t18_" + run_id
    role = "synthetic_api"
    _require(
        not any(
            environ.get(name)
            for name in (
                "PGHOST",
                "PGHOSTADDR",
                "PGPORT",
                "PGDATABASE",
                "PGUSER",
                "PGSERVICE",
                "PGSERVICEFILE",
                "PGSYSCONFDIR",
                "PGOPTIONS",
            )
        ),
        "libpq connection override present",
    )
    raw = environ.get("DATABASE_URL", "")
    _require(bool(raw), "explicit database URL required")
    url = _parse_url(raw)
    _require(
        url.drivername in {"postgresql", "postgresql+psycopg", "postgresql+psycopg2"}
        and url.host in {"127.0.0.1", "::1"}
        and url.port is not None
        and 1024 <= url.port <= 65535
        and url.port != 5432
        and url.database == database
        and url.username == role
        and bool(url.password)
        and not url.query,
        "disposable loopback database identity required",
    )
    _require(_parse_url(settings.DATABASE_URL) == url, "configured database differs")
    if engine_url is not None:
        _require(_parse_url(engine_url) == url, "effective engine target differs")
    return T18StartupProfile(run_id, sha, database, role)


# PostgreSQL identity and privilege catalogue inspection is read-only.
# Dedicated synthetic API role must have only direct grants: even predefined
# broad-access roles can confer privileges without role-attribute flags.
# Checks include indirect memberships and owning roles; no grant,
# DDL, application table read or role switch is performed by this guard.
_IDENTITY = text("""
SELECT pg_catalog.current_database() AS database_name,
       current_user AS current_role,
       session_user AS session_role,
       pg_catalog.current_setting('server_version_num')::integer AS server_version_num,
       me.rolcanlogin
         AND NOT EXISTS (
             SELECT 1 FROM pg_catalog.pg_roles AS r
             WHERE (r.rolsuper OR r.rolbypassrls OR r.rolcreatedb
                    OR r.rolcreaterole OR r.rolreplication)
               AND pg_catalog.pg_has_role(me.oid, r.oid, 'MEMBER')
         ) AND NOT EXISTS (
             SELECT 1 FROM pg_catalog.pg_roles AS r
             WHERE r.oid <> me.oid
               AND pg_catalog.pg_has_role(me.oid, r.oid, 'MEMBER')
         ) AS nonprivileged,
       NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_database AS d
           WHERE d.datname = pg_catalog.current_database()
             AND pg_catalog.pg_has_role(me.oid, d.datdba, 'MEMBER')
       ) AND NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_namespace AS n
           WHERE n.nspname = 'public'
             AND pg_catalog.pg_has_role(me.oid, n.nspowner, 'MEMBER')
       ) AND NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_class AS c
           JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public'
             AND pg_catalog.pg_has_role(me.oid, c.relowner, 'MEMBER')
       ) AS non_owner
FROM pg_catalog.pg_roles AS me
WHERE me.rolname = current_user
""")


def verify_t18_database_identity(profile: T18StartupProfile, engine: Engine) -> None:
    """Recheck actual database/role before starting any ordinary startup task."""
    try:
        with engine.connect() as connection:
            row = connection.execute(_IDENTITY).mappings().one()
    except Exception:
        raise RuntimeError(
            "T18 startup admission refused: database identity unavailable"
        ) from None
    _require(
        row["database_name"] == profile.database
        and row["current_role"] == profile.role
        and row["session_role"] == profile.role
        and row["server_version_num"] == 170012
        and row["nonprivileged"] is True
        and row["non_owner"] is True,
        "database identity or restricted role mismatch",
    )


def create_app():
    """Uvicorn factory: app.t18_acceptance:create_app --factory.

    Admission is never selected by the ordinary app's environment. This
    wrapper leaves the original FastAPI app, router and request middleware
    untouched; only the explicit wrapper's lifespan selects the two skips.
    """
    environ = dict(os.environ)
    from app.core.config import get_settings

    settings = get_settings()
    profile = validate_t18_environment(environ, settings)
    from app.db.session import engine

    validate_t18_environment(environ, settings, engine.url)
    from app import main

    def verify_application() -> T18StartupProfile:
        current = validate_t18_environment(os.environ, main.settings, engine.url)
        _require(
            current == profile
            and main.ENV == "staging"
            and main.TESTING is False
            and main.CSRF_ENABLED is True
            and main.CORS_DISABLE is False
            and main.CORS_ALLOW_ALL is False,
            "ordinary app configuration differs",
        )
        return current

    verify_application()
    ready = False

    @asynccontextmanager
    async def t18_lifespan(_app):
        nonlocal ready
        admitted = verify_application()
        verify_t18_database_identity(admitted, engine)
        await main._startup_tasks(skip_lab_seed=True, skip_lab_scheduler=True)
        ready = True
        try:
            yield
        finally:
            ready = False
            await main._shutdown_background_tasks()
            main.log.info("Application shutdown complete")

    lifespan_router = Router(lifespan=t18_lifespan)

    async def t18_app(scope, receive, send):
        if scope["type"] == "lifespan":
            # Only our independent router receives lifespan events. All
            # request middleware/routes are still owned by main.app.
            await lifespan_router.lifespan({**scope, "app": main.app}, receive, send)
        elif not ready:
            # A factory is not admitted by merely importing it, including
            # when an ASGI server is misconfigured with lifespan disabled.
            if scope["type"] == "http":
                await send(
                    {
                        "type": "http.response.start",
                        "status": 503,
                        "headers": [(b"content-type", b"text/plain")],
                    }
                )
                await send(
                    {"type": "http.response.body", "body": b"T18 startup not admitted"}
                )
            elif scope["type"] == "websocket":
                await send({"type": "websocket.close", "code": 1013})
            else:
                raise RuntimeError("T18 startup not admitted")
        else:
            await main.app(scope, receive, send)

    return t18_app
