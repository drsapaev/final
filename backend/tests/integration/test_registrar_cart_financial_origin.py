"""Real 0134 constraints on synthetic registrar-cart invoice identities."""

from __future__ import annotations

import os
from uuid import uuid4

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError
from sqlalchemy.schema import DropSchema

from tests.integration.test_encounter_migration_pg import _migration

pytestmark = pytest.mark.integration
_ORIGIN = "registrar_encounter_id_snapshot"
_GENERATION = "registrar_encounter_generation_snapshot"
_IMMUTABLE = "registrar cart origin is immutable"
_MISMATCH = "registrar cart invoice membership does not match its origin"


def _migrate(conn, schema, *, direction="upgrade"):
    migration = _migration("0134_registrar_cart_origin.py")
    migration.op = Operations(
        MigrationContext.configure(conn, opts={"version_table_schema": schema})
    )
    getattr(migration, direction)()


def _predecessor(conn):
    for statement in (
        "CREATE TABLE encounters (id INTEGER PRIMARY KEY, patient_id INTEGER, generation BIGINT, provenance TEXT)",
        "CREATE TABLE visits (id INTEGER PRIMARY KEY, patient_id INTEGER, encounter_id INTEGER REFERENCES encounters)",
        "CREATE TABLE payment_invoices (id INTEGER PRIMARY KEY, patient_id INTEGER, total_amount INTEGER NOT NULL)",
        "CREATE TABLE payment_invoice_visits (invoice_id INTEGER NOT NULL REFERENCES payment_invoices, "
        "visit_id INTEGER NOT NULL REFERENCES visits)",
        "INSERT INTO encounters VALUES (10,1,51,'new'), (11,1,52,'new'), (12,2,53,'new')",
        "INSERT INTO visits VALUES (101,1,10),(102,1,10),(110,1,11),(120,2,12)",
        "INSERT INTO payment_invoices VALUES (1,1,200)",
        "INSERT INTO payment_invoice_visits VALUES (1,101),(1,102)",
    ):
        conn.exec_driver_sql(statement)


@pytest.fixture
def origin_db(kind, tmp_path):
    if kind == "sqlite":
        engine = sa.create_engine(f"sqlite:///{tmp_path / 'registrar-origin.sqlite'}")
        try:
            with engine.begin() as conn:
                conn.exec_driver_sql("PRAGMA foreign_keys=ON")
                _predecessor(conn)
                _migrate(conn, None)
            yield engine, None, None
        finally:
            engine.dispose()
        return

    url = make_url(os.environ.get("DATABASE_URL", "sqlite://"))
    if url.get_backend_name() != "postgresql" or not (url.database or "").startswith(
        "clinic_test"
    ):
        pytest.skip("requires an explicitly disposable clinic_test PostgreSQL database")
    suffix = uuid4().hex
    schema, owner, runtime = (
        prefix + suffix for prefix in ("cart_", "owner_", "runtime_")
    )
    password = "synthetic_" + uuid4().hex
    connect_args = {
        "options": f"-csearch_path={schema} -cstatement_timeout=15000 -clock_timeout=10000"
    }
    engine = sa.create_engine(url, connect_args=connect_args, hide_parameters=True)
    client = sa.create_engine(
        url.set(username=runtime, password=password),
        connect_args=connect_args,
        hide_parameters=True,
    )
    try:
        with engine.begin() as conn:
            conn.exec_driver_sql(f"CREATE ROLE {owner} NOLOGIN NOSUPERUSER NOBYPASSRLS")
            conn.exec_driver_sql(
                f"CREATE ROLE {runtime} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '{password}'"
            )
            conn.exec_driver_sql(f"CREATE SCHEMA {schema} AUTHORIZATION {owner}")
            conn.exec_driver_sql(f"SET LOCAL ROLE {owner}")
            _predecessor(conn)
            _migrate(conn, schema)
            conn.exec_driver_sql("ALTER TABLE encounters ENABLE ROW LEVEL SECURITY")
            conn.exec_driver_sql(
                "ALTER TABLE payment_invoices ENABLE ROW LEVEL SECURITY"
            )
            conn.exec_driver_sql(f"GRANT USAGE ON SCHEMA {schema} TO {runtime}")
            conn.exec_driver_sql(
                f"GRANT SELECT,INSERT,UPDATE ON payment_invoices TO {runtime}"
            )
            conn.exec_driver_sql(f"GRANT INSERT ON payment_invoice_visits TO {runtime}")
            conn.exec_driver_sql(
                f"CREATE POLICY synthetic_invoice ON payment_invoices TO {runtime} USING(true) WITH CHECK(true)"
            )
        yield engine, schema, client
    finally:
        client.dispose()
        with engine.begin() as conn:
            conn.execute(DropSchema(schema, cascade=True, if_exists=True))
            conn.exec_driver_sql(f"DROP ROLE IF EXISTS {runtime}, {owner}")
        engine.dispose()


def _insert_cart_invoice(
    conn,
    *,
    invoice_id=2,
    patient_id=1,
    encounter_id=10,
    generation=51,
    links=(101, 102),
):
    conn.execute(
        sa.text(
            f"""
        INSERT INTO payment_invoices (id,patient_id,total_amount,{_ORIGIN},{_GENERATION})
        VALUES (:invoice,:patient,200,:encounter,:generation)
    """
        ),
        {
            "invoice": invoice_id,
            "patient": patient_id,
            "encounter": encounter_id,
            "generation": generation,
        },
    )
    if links:
        conn.execute(
            sa.text("INSERT INTO payment_invoice_visits VALUES (:invoice,:visit)"),
            [{"invoice": invoice_id, "visit": visit_id} for visit_id in links],
        )


@pytest.mark.parametrize("kind", ["sqlite", "postgresql"])
def test_origin_is_creation_evidence_and_legacy_invoice_is_unmarked(origin_db):
    engine, schema, client = origin_db
    with engine.begin() as conn:
        _migrate(conn, schema, direction="downgrade")
        _migrate(conn, schema)
        assert tuple(
            conn.exec_driver_sql(
                f"SELECT {_ORIGIN},{_GENERATION} FROM payment_invoices WHERE id=1"
            ).one()
        ) == (None, None)
        with pytest.raises(DBAPIError, match=_IMMUTABLE), conn.begin_nested():
            conn.exec_driver_sql(
                f"UPDATE payment_invoices SET {_ORIGIN}=10,{_GENERATION}=51 WHERE id=1"
            )
    with (client or engine).begin() as conn:
        _insert_cart_invoice(conn)
        assert tuple(
            conn.exec_driver_sql(
                f"SELECT {_ORIGIN},{_GENERATION} FROM payment_invoices WHERE id=2"
            ).one()
        ) == (10, 51)
        conn.exec_driver_sql("UPDATE payment_invoices SET total_amount=150 WHERE id=2")
        for fields in (f"{_ORIGIN}=NULL,{_GENERATION}=NULL", "patient_id=2", "id=40"):
            with pytest.raises(DBAPIError, match=_IMMUTABLE), conn.begin_nested():
                conn.exec_driver_sql(f"UPDATE payment_invoices SET {fields} WHERE id=2")
    with (
        pytest.raises(
            DBAPIError, match=r"origin prevents downgrade|CHECK constraint failed"
        ),
        engine.begin() as conn,
    ):
        _migrate(conn, schema, direction="downgrade")


@pytest.mark.parametrize("kind", ["sqlite", "postgresql"])
def test_origin_rejects_wrong_patient_generation_and_duplicate_group(origin_db):
    engine, _, client = origin_db
    target = client or engine
    for fields in ({"patient_id": 2}, {"generation": 50}):
        with pytest.raises(DBAPIError, match=_MISMATCH), target.begin() as conn:
            _insert_cart_invoice(conn, **fields)
    with (
        pytest.raises(
            DBAPIError,
            match="ck_payment_invoice_registrar_origin|membership does not match",
        ),
        target.begin() as conn,
    ):
        _insert_cart_invoice(conn, encounter_id=None)
    with target.begin() as conn:
        _insert_cart_invoice(conn)
    with (
        pytest.raises(
            DBAPIError, match=_IMMUTABLE + "|uq_payment_invoice_registrar_encounter"
        ),
        target.begin() as conn,
    ):
        _insert_cart_invoice(conn, invoice_id=3)


@pytest.mark.parametrize("kind", ["postgresql"])
def test_postgres_rejects_incomplete_mixed_or_duplicate_links_at_commit(origin_db):
    engine, _, client = origin_db
    with client.connect() as conn:
        assert (
            conn.exec_driver_sql(
                "SELECT pg_catalog.has_table_privilege(CURRENT_USER,'encounters','SELECT')"
            ).scalar_one()
            is False
        )
        assert (
            conn.exec_driver_sql(
                "SELECT pg_catalog.has_function_privilege(CURRENT_USER,'protect_registrar_cart_origin()','EXECUTE')"
            ).scalar_one()
            is False
        )
    for links in ((), (101,), (101, 110), (101, 102, 120), (101, 101, 102)):
        with pytest.raises(DBAPIError, match=_MISMATCH), client.begin() as conn:
            _insert_cart_invoice(conn, links=links)
        with engine.connect() as conn:
            assert (
                conn.exec_driver_sql(
                    "SELECT count(*) FROM payment_invoices WHERE id=2"
                ).scalar_one()
                == 0
            )
            assert (
                conn.exec_driver_sql(
                    "SELECT count(*) FROM payment_invoice_visits WHERE invoice_id=2"
                ).scalar_one()
                == 0
            )


def _total_migration(conn, schema, direction="upgrade"):
    migration = _migration("0179_registrar_cart_total.py")
    migration.op = Operations(
        MigrationContext.configure(conn, opts={"version_table_schema": schema})
    )
    getattr(migration, direction)()


@pytest.mark.parametrize("kind", ["postgresql"])
def test_deferred_cart_total_checks_stored_allocations_on_creation(origin_db):
    engine, schema, client = origin_db
    with engine.begin() as conn:
        conn.exec_driver_sql(
            "ALTER TABLE payment_invoices ALTER total_amount TYPE numeric(12,2)"
        )
        conn.exec_driver_sql(
            "ALTER TABLE payment_invoice_visits ADD visit_amount numeric(12,2) NOT NULL DEFAULT 15"
        )

    def create(total, final=None):
        with client.begin() as conn:
            # No link SELECT permission on this connection.
            conn.execute(
                sa.text(
                    f"""
                INSERT INTO payment_invoices(id,patient_id,total_amount,{_ORIGIN},{_GENERATION})
                VALUES (2,1,:total,10,51)
            """
                ),
                {"total": total},
            )
            conn.exec_driver_sql(
                """
                INSERT INTO payment_invoice_visits(invoice_id,visit_id,visit_amount)
                VALUES (2,101,15),(2,102,15)
            """
            )
            if final is not None:
                conn.execute(
                    sa.text(
                        "UPDATE payment_invoices SET total_amount=:total WHERE id=2"
                    ),
                    {"total": final},
                )

    # Reproduce the gap on the original 0134 contract.
    create(31)
    with engine.begin() as conn:
        conn.exec_driver_sql("DELETE FROM payment_invoice_visits WHERE invoice_id=2")
        conn.exec_driver_sql("DELETE FROM payment_invoices WHERE id=2")
        _total_migration(conn, schema)
        _total_migration(conn, schema, "downgrade")
        _total_migration(conn, schema)
    with client.connect() as conn:
        assert not conn.exec_driver_sql(
            "SELECT has_function_privilege(current_user,'verify_registrar_cart_total()','EXECUTE')"
        ).scalar_one()
        assert not conn.exec_driver_sql(
            "SELECT has_table_privilege(current_user,'payment_invoice_visits','SELECT')"
        ).scalar_one()

    for total, final in [(31, None), ("29.99", None), (30, "30.01")]:
        with pytest.raises(
            DBAPIError, match="total does not match visit allocations"
        ) as error:
            create(total, final)
        assert error.value.orig.sqlstate == "23514"
        with engine.connect() as conn:
            assert (
                conn.exec_driver_sql(
                    "SELECT count(*) FROM payment_invoices WHERE id=2"
                ).scalar_one()
                == 0
            )
            assert (
                conn.exec_driver_sql(
                    "SELECT count(*) FROM payment_invoice_visits WHERE invoice_id=2"
                ).scalar_one()
                == 0
            )

    # A same-transaction adjustment must be checked at its final value.
    create(31, final=30)
    with client.begin() as conn:
        conn.exec_driver_sql(
            "INSERT INTO payment_invoices(id,patient_id,total_amount) VALUES (3,1,31)"
        )
    with engine.connect() as conn:
        assert (
            conn.exec_driver_sql(
                "SELECT total_amount FROM payment_invoices WHERE id=2"
            ).scalar_one()
            == 30
        )


@pytest.fixture
def forced_cart(origin_db):
    engine, schema, client = origin_db
    owner = "owner_" + schema.removeprefix("cart_")
    runtime = client.url.username
    with engine.begin() as conn:
        conn.exec_driver_sql(f"SET LOCAL ROLE {owner}")
        conn.exec_driver_sql(
            "ALTER TABLE payment_invoice_visits ADD visit_amount numeric(12,2) "
            "NOT NULL DEFAULT 100"
        )
        _total_migration(conn, schema)
        conn.exec_driver_sql(
            "CREATE POLICY synthetic_link ON payment_invoice_visits "
            f"FOR INSERT TO {runtime} WITH CHECK (true)"
        )
        for table in (
            "payment_invoices",
            "payment_invoice_visits",
            "encounters",
            "visits",
        ):
            conn.exec_driver_sql(f"ALTER TABLE {table} ENABLE ROW LEVEL SECURITY")
            conn.exec_driver_sql(f"ALTER TABLE {table} FORCE ROW LEVEL SECURITY")
            conn.exec_driver_sql(
                f"CREATE POLICY owner_read ON {table} FOR SELECT TO {owner} USING (true)"
            )
            assert conn.exec_driver_sql(
                f"SELECT pg_catalog.row_security_active('{table}')"
            ).scalar_one()
    return engine, schema, client, owner


def _visibility_migration(conn, schema, direction="upgrade"):
    migration = _migration("0181_cart_rls_visibility.py")
    migration.op = Operations(
        MigrationContext.configure(conn, opts={"version_table_schema": schema})
    )
    getattr(migration, direction)()


@pytest.mark.parametrize("kind", ["postgresql"])
def test_forced_rls_preserves_cart_invariants_and_acl(forced_cart):
    engine, schema, client, owner = forced_cart
    with engine.begin() as conn:
        conn.exec_driver_sql(f"SET LOCAL ROLE {owner}")

        def bindings():
            return conn.exec_driver_sql(
                """
                SELECT t.oid, t.tgname, t.tgdeferrable, t.tginitdeferred,
                       p.oid, p.proowner, p.prosecdef, p.proacl::text
                FROM pg_catalog.pg_trigger t
                JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid
                WHERE t.tgrelid='payment_invoices'::regclass
                  AND p.proname IN ('protect_registrar_cart_origin','verify_registrar_cart_total')
                ORDER BY t.tgname
            """
            ).all()

        before = bindings()
        assert len(before) == 3
        for direction in ("upgrade", "downgrade", "upgrade"):
            _visibility_migration(conn, schema, direction)
            assert bindings() == before

    with client.connect() as conn:
        assert conn.exec_driver_sql(
            """
            SELECT NOT has_table_privilege('payment_invoice_visits','SELECT')
               AND NOT has_table_privilege('encounters','SELECT')
               AND NOT has_function_privilege('protect_registrar_cart_origin()','EXECUTE')
               AND NOT has_function_privilege('verify_registrar_cart_total()','EXECUTE')
        """
        ).scalar_one()
    with pytest.raises(DBAPIError, match=_MISMATCH), client.begin() as conn:
        _insert_cart_invoice(conn, links=(101, 110))
    with (
        pytest.raises(DBAPIError, match="total does not match") as error,
        client.begin() as conn,
    ):
        _insert_cart_invoice(conn)
        conn.exec_driver_sql("UPDATE payment_invoices SET total_amount=201 WHERE id=2")
    assert error.value.orig.sqlstate == "23514"
    with client.begin() as conn:
        _insert_cart_invoice(conn)
    with pytest.raises(DBAPIError, match=_IMMUTABLE), client.begin() as conn:
        conn.exec_driver_sql("UPDATE payment_invoices SET patient_id=2 WHERE id=2")


@pytest.mark.parametrize("kind", ["postgresql"])
@pytest.mark.parametrize(
    ("guard", "table", "restrictive"),
    [
        ("origin", "visits", False),
        ("origin", "encounters", True),
        ("total", "payment_invoices", False),
        ("total", "payment_invoice_visits", True),
    ],
)
def test_deferred_cart_guards_reject_incomplete_owner_visibility(
    forced_cart, guard, table, restrictive
):
    engine, schema, client, owner = forced_cart
    with engine.begin() as conn:
        conn.exec_driver_sql(f"SET LOCAL ROLE {owner}")
        _visibility_migration(conn, schema)
        if restrictive:
            conn.exec_driver_sql(
                f"CREATE POLICY hidden ON {table} AS RESTRICTIVE "
                "FOR SELECT TO PUBLIC USING (false)"
            )
        else:
            conn.exec_driver_sql(f"DROP POLICY owner_read ON {table}")

    # Fire each constraint independently. A failure in the first deferred
    # trigger must not mask a missing visibility check in the second one.
    with (
        pytest.raises(DBAPIError, match="requires complete visibility") as error,
        client.begin() as conn,
    ):
        _insert_cart_invoice(conn)
        conn.exec_driver_sql(
            f"SET CONSTRAINTS trg_registrar_cart_{guard}_verify IMMEDIATE"
        )
        pytest.fail(f"{guard} accepted incomplete visibility")
    assert error.value.orig.sqlstate == "42501"
    with client.connect() as conn:
        assert not conn.exec_driver_sql(
            "SELECT 1 FROM payment_invoices WHERE id=2"
        ).first()
