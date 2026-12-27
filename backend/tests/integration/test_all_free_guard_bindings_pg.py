"""PostgreSQL-only catalog drift checks for the opt-in 0180 bindings."""

import importlib.util
import os
from pathlib import Path
from uuid import uuid4

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session

from app.db.capability_namespace import capability_schema_name
from app.services.all_free_guard import _free_bindings_match


@pytest.mark.integration
def test_exact_free_visit_bindings_reject_catalog_drift():
    dsn = os.getenv("DOCTOR_PRICE_TEST_DATABASE_URL") or os.getenv("DATABASE_URL")
    if not dsn or make_url(dsn).get_backend_name() != "postgresql":
        pytest.skip("requires disposable PostgreSQL")
    if not (make_url(dsn).database or "").startswith("clinic_test"):
        pytest.skip("requires an explicitly disposable test database")

    path = (
        Path(__file__).resolve().parents[2]
        / "alembic/versions/0180_free_visit_guard.py"
    )
    spec = importlib.util.spec_from_file_location("synthetic_guard_0180", path)
    assert spec and spec.loader
    revision = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(revision)
    schema = "test_free_" + uuid4().hex
    private = capability_schema_name(schema)
    engine = create_engine(dsn)
    try:
        # Keep all DDL inside one uncommitted connection. No roles or grants.
        with engine.connect() as conn, Session(bind=conn) as db:
            execute = conn.exec_driver_sql
            execute(f"CREATE SCHEMA {schema}")
            execute(f"CREATE SCHEMA {private}")
            execute(
                f"CREATE TABLE {schema}.visits (discount_mode varchar(16), source varchar(20), approval_status varchar(16))"
            )
            execute(
                f"CREATE TABLE {schema}.all_free_requests (status text, other text)"
            )
            with Operations.context(
                MigrationContext.configure(conn, opts={"version_table_schema": schema})
            ):
                revision.upgrade()

            def matches():
                return _free_bindings_match(db, schema=schema, private=private)

            cart = (
                f"CREATE CONSTRAINT TRIGGER test_cart AFTER INSERT ON {schema}.visits "
                "DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ({predicate}) "
                f"EXECUTE FUNCTION {private}.check_free_cart()"
            )
            decision = (
                f"CREATE TRIGGER test_decision BEFORE UPDATE OF {{column}} ON {schema}.all_free_requests "
                f"FOR EACH ROW EXECUTE FUNCTION {private}.free_visit_decision()"
            )
            predicate = "NEW.discount_mode='all_free' AND NEW.source='desk' AND NEW.approval_status='pending'"
            execute(cart.format(predicate=predicate))
            execute(decision.format(column="status"))
            assert matches()

            execute(f"DROP TRIGGER test_cart ON {schema}.visits")
            execute(cart.format(predicate=predicate + " AND false"))
            assert not matches()
            execute(f"DROP TRIGGER test_cart ON {schema}.visits")
            execute(cart.format(predicate=predicate))
            execute(f"DROP TRIGGER test_decision ON {schema}.all_free_requests")
            execute(decision.format(column="other"))
            assert not matches()
            execute(f"DROP TRIGGER test_decision ON {schema}.all_free_requests")
            execute(decision.format(column="status"))
            assert matches()

            # Keep the name and result type but change the argument signature.
            execute(f"DROP FUNCTION {private}.lock_free_lines(integer)")
            conn.execute(
                text(
                    f"""
                CREATE FUNCTION {private}.lock_free_lines(bigint) RETURNS integer[]
                LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on
                AS 'SELECT ARRAY[]::integer[]'
            """
                )
            )
            execute(
                f"REVOKE ALL ON FUNCTION {private}.lock_free_lines(bigint) FROM PUBLIC"
            )
            assert not matches()
    finally:
        engine.dispose()
