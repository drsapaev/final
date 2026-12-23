"""Provision financial triggers only in a fresh Nightly Chaos service database."""

from __future__ import annotations

import os
import sys
from pathlib import Path

from sqlalchemy import create_engine, text
from sqlalchemy.engine import URL, Engine, make_url
from sqlalchemy.exc import SQLAlchemyError

RUNTIME = "chaos_seed_runtime"
CAPABILITY = "chaos_finance_capability"
OWNER = "pg_database_owner"


def _target() -> URL:
    url = make_url(os.environ["DATABASE_URL"])
    if not (
        os.environ.get("GITHUB_ACTIONS") == "true"
        and os.environ.get("GITHUB_JOB") == "chaos-real"
        and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
        and os.environ.get("TESTING") == "1"
        and url.drivername == "postgresql+psycopg"
        and url.host == "localhost"
        and url.port == 5432
        and url.database == "clinicdb"
        and url.username == "clinic"
        and not url.query
    ):
        raise RuntimeError("Expected the isolated chaos job")
    return url


def _prepare(engine: Engine) -> None:
    from scripts import (
        provision_all_free_backend_role,
        provision_encounter_benefit_role,
        provision_encounter_financial_role,
    )

    with engine.begin() as db:
        db.execute(text("SET LOCAL search_path = pg_catalog"))
        fresh = db.scalar(
            text(
                """
                SELECT current_database() = 'clinicdb'
                  AND current_user = 'clinic' AND session_user = current_user
                  AND inet_server_port() = 5432
                  AND current_setting('server_version_num')::int BETWEEN 160000 AND 169999
                  AND (SELECT pg_get_userbyid(nspowner) FROM pg_namespace
                       WHERE nspname = 'public') = 'pg_database_owner'
                  AND NOT EXISTS (SELECT FROM public.patients)
                  AND NOT EXISTS (SELECT FROM public.visits)
                  AND NOT EXISTS (SELECT FROM public.telegram_users)
                  AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN (:runtime, :cap))
                """
            ),
            {"runtime": RUNTIME, "cap": CAPABILITY},
        )
        if fresh is not True:
            raise RuntimeError("Expected a fresh chaos service database")
        db.exec_driver_sql(
            "CREATE ROLE chaos_seed_runtime LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS PASSWORD NULL"
        )
        db.exec_driver_sql(
            "CREATE ROLE chaos_finance_capability NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS"
        )

    # Same reviewed order as the isolated Lab fixture. Never grant the seed
    # login membership in the function owner or bypass row security.
    provision_all_free_backend_role.provision(
        engine, "public", RUNTIME, expected_owner=OWNER
    )
    provision_encounter_financial_role.provision(
        engine,
        schema="public",
        backend_role=RUNTIME,
        capability_role=CAPABILITY,
        expected_owner=OWNER,
    )
    provision_encounter_benefit_role.provision(
        engine,
        schema="public",
        backend_role=RUNTIME,
        capability_role=CAPABILITY,
        expected_owner=OWNER,
        enable_registrar_decisions=False,
    )


def main() -> None:
    engine = create_engine(
        _target(),
        connect_args={"hostaddr": "127.0.0.1", "connect_timeout": 5},
        hide_parameters=True,
    )
    try:
        _prepare(engine)
    finally:
        engine.dispose()


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    try:
        main()
    except (SQLAlchemyError, RuntimeError, KeyError, ValueError, OSError) as exc:
        raise SystemExit(
            f"Chaos financial setup failed ({type(exc).__name__})"
        ) from None
