"""Synthetic service price storage tests; no working database is used."""

from __future__ import annotations

import importlib.util
import os
from pathlib import Path
from uuid import uuid4

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy.schema import CreateSchema, DropSchema

REVISION = (
    Path(__file__).resolve().parents[2]
    / "alembic/versions/0182_service_price_revision.py"
)


def _apply(conn, schema, direction):
    spec = importlib.util.spec_from_file_location("synthetic_service_price_revision", REVISION)
    assert spec and spec.loader
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    opts = {"version_table_schema": schema} if schema is not None else {}
    with Operations.context(MigrationContext.configure(conn, opts=opts)):
        getattr(migration, direction)()


@pytest.fixture(params=["sqlite", "sqlite_recursive", "postgresql"])
def old_services(request):
    admin = schema = None
    if request.param == "postgresql":
        explicit = os.getenv("SERVICE_PRICE_REVISION_TEST_DATABASE_URL")
        url = sa.make_url(explicit or os.getenv("DATABASE_URL", "sqlite://"))
        if (
            url.get_backend_name() != "postgresql"
            or url.host not in ("127.0.0.1", "localhost", "::1")
            or not (url.database or "").startswith("clinic_test")
        ):
            if explicit:
                pytest.fail("requires an explicitly disposable loopback clinic_test PostgreSQL")
            pytest.skip("requires an explicitly disposable loopback clinic_test PostgreSQL")
        admin = sa.create_engine(url, hide_parameters=True)
        schema = "service_price_test_" + uuid4().hex
        with admin.begin() as conn:
            conn.execute(CreateSchema(schema))
        engine = sa.create_engine(
            url,
            connect_args={"options": f"-csearch_path={schema} -cstatement_timeout=15000 -clock_timeout=10000"},
            hide_parameters=True,
        )
    else:
        engine = sa.create_engine("sqlite:///:memory:")

    try:
        with engine.begin() as conn:
            if request.param == "sqlite_recursive":
                conn.exec_driver_sql("PRAGMA recursive_triggers=ON")
            conn.exec_driver_sql("""
                CREATE TABLE services (
                    id INTEGER PRIMARY KEY, name VARCHAR(256) NOT NULL,
                    price NUMERIC(12,2), currency VARCHAR(8)
                )
            """)
            conn.exec_driver_sql("""
                INSERT INTO services (id, name, price, currency)
                VALUES (1, 'SYNTHETIC service', 100, 'UZS'),
                       (2, 'SYNTHETIC nullable service', NULL, NULL)
            """)
            if schema is not None:
                conn.exec_driver_sql("ALTER TABLE services ENABLE ROW LEVEL SECURITY")
                conn.exec_driver_sql("ALTER TABLE services FORCE ROW LEVEL SECURITY")
                conn.exec_driver_sql("CREATE POLICY synthetic_price_visibility ON services USING (true)")
        yield engine, schema
    finally:
        engine.dispose()
        if admin is not None:
            with admin.begin() as conn:
                conn.execute(DropSchema(schema, cascade=True))
            admin.dispose()


def _state(conn, service_id=1):
    return conn.execute(
        sa.text("SELECT price, currency, price_revision FROM services WHERE id=:id"),
        {"id": service_id},
    ).one()


def _access_metadata(conn, schema):
    table = conn.execute(
        sa.text("""
            SELECT c.relowner, c.relacl::text, c.relrowsecurity, c.relforcerowsecurity
            FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname=:schema AND c.relname='services'
        """),
        {"schema": schema},
    ).one()
    policies = conn.execute(
        sa.text("""
            SELECT p.polname, p.polcmd, p.polpermissive, p.polroles::text,
                   pg_get_expr(p.polqual,p.polrelid), pg_get_expr(p.polwithcheck,p.polrelid)
            FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid
            JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname=:schema AND c.relname='services' ORDER BY p.polname
        """),
        {"schema": schema},
    ).all()
    return table, policies


def test_price_version_storage_upgrade_and_transitions(old_services):
    engine, schema = old_services
    with engine.begin() as conn:
        access_before = _access_metadata(conn, schema) if schema is not None else None
        _apply(conn, schema, "upgrade")
        assert _state(conn) == (100, "UZS", 1)
        assert _state(conn, 2) == (None, None, 1)
        conn.exec_driver_sql("INSERT INTO services (id,name,price,currency) VALUES (3,'SYNTHETIC new',0,'UZS')")
        assert _state(conn, 3) == (0, "UZS", 1)

        for statement, expected in (
            ("UPDATE services SET name='SYNTHETIC renamed' WHERE id=1", (100, "UZS", 1)),
            ("UPDATE services SET price=100,currency='UZS' WHERE id=1", (100, "UZS", 1)),
            ("UPDATE services SET price=0 WHERE id=1", (0, "UZS", 2)),
            ("UPDATE services SET price=100 WHERE id=1", (100, "UZS", 3)),
            ("UPDATE services SET currency='USD' WHERE id=1", (100, "USD", 4)),
            ("UPDATE services SET currency='UZS',price=NULL WHERE id=1", (None, "UZS", 5)),
            ("UPDATE services SET price=NULL,currency='UZS' WHERE id=1", (None, "UZS", 5)),
            ("UPDATE services SET price=0,currency=NULL WHERE id=1", (0, None, 6)),
            ("UPDATE services SET currency=NULL WHERE id=1", (0, None, 6)),
        ):
            conn.exec_driver_sql(statement)
            assert _state(conn) == expected
        assert _state(conn, 2) == (None, None, 1)

        attempt = conn.begin_nested()
        conn.exec_driver_sql("UPDATE services SET price=10 WHERE id=1")
        assert _state(conn) == (10, None, 7)
        attempt.rollback()
        assert _state(conn) == (0, None, 6)

        if schema is not None:
            assert _access_metadata(conn, schema) == access_before
            # Direct writes cannot forge, reset or skip a price version, even
            # in the same statement as an otherwise valid price update.
            for statement in (
                "UPDATE services SET price_revision=1 WHERE id=1",
                "UPDATE services SET price_revision=7,price=10 WHERE id=1",
                "UPDATE services SET price_revision=NULL WHERE id=1",
                "INSERT INTO services (id,name,price_revision) VALUES (4,'SYNTHETIC forged',2)",
            ):
                with pytest.raises(sa.exc.IntegrityError, match="service price_revision is database-managed"):
                    with conn.begin_nested():
                        conn.exec_driver_sql(statement)
                assert _state(conn) == (0, None, 6)
            privileges = conn.execute(
                sa.text("""
                    SELECT p.prosecdef, p.proconfig,
                           EXISTS (
                               SELECT 1 FROM aclexplode(
                                   coalesce(p.proacl, acldefault('f', p.proowner))
                               ) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'
                           ) AS public_execute
                    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
                    WHERE n.nspname=:schema AND p.proname='guard_service_price_revision'
                """),
                {"schema": schema},
            ).one()
            assert privileges.prosecdef is False
            assert "search_path=pg_catalog" in privileges.proconfig
            assert privileges.public_execute is False

        _apply(conn, schema, "downgrade")
        assert "price_revision" not in {
            column["name"] for column in sa.inspect(conn).get_columns("services", schema=schema)
        }
        assert conn.exec_driver_sql("SELECT price,currency FROM services WHERE id=1").one() == (0, None)
        if schema is not None:
            assert _access_metadata(conn, schema) == access_before


@pytest.mark.parametrize("recursive", [False, True])
def test_sqlite_model_metadata_price_version_defaults_and_bumps(recursive):
    # Import the registered models so all FK targets resolve in metadata.
    from app.db import base  # noqa: F401
    from app.models.service import Service

    engine = sa.create_engine("sqlite:///:memory:")
    try:
        with engine.begin() as conn:
            if recursive:
                conn.exec_driver_sql("PRAGMA recursive_triggers=ON")
            services = Service.__table__
            services.create(conn)
            row = conn.execute(services.insert().values(name="SYNTHETIC model", price=100))
            service_id = row.inserted_primary_key[0]
            assert _state(conn, service_id) == (100, "UZS", 1)
            conn.execute(services.update().where(services.c.id == service_id).values(price=0))
            assert _state(conn, service_id) == (0, "UZS", 2)
            conn.execute(services.update().where(services.c.id == service_id).values(currency=None))
            assert _state(conn, service_id) == (0, None, 3)
            conn.execute(services.update().where(services.c.id == service_id).values(currency=None))
            assert _state(conn, service_id) == (0, None, 3)
    finally:
        engine.dispose()
