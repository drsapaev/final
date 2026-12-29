"""Synthetic 0153/0178 storage proof; never connects to the working clinic."""

from __future__ import annotations

import importlib.util
import os
from pathlib import Path
from uuid import uuid4

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy.engine import make_url
from sqlalchemy.exc import IntegrityError
from sqlalchemy.schema import CreateSchema, DropSchema

from tests._pg_admin_guard import is_local_admin_dsn

VERSIONS = Path(__file__).resolve().parents[2] / "alembic/versions"
pytestmark = pytest.mark.integration


def _revision(name):
    spec = importlib.util.spec_from_file_location(name, VERSIONS / f"{name}.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _apply(conn, revision, action="upgrade", schema=None):
    with Operations.context(
        MigrationContext.configure(conn, opts={"version_table_schema": schema})
    ):
        getattr(_revision(revision), action)()


def _predecessor(conn, schema):
    # Only the required predecessor tables, with synthetic numeric identities.
    conn.exec_driver_sql(
        "CREATE TABLE appointments(id INTEGER PRIMARY KEY, patient_id INTEGER NOT NULL)"
    )
    conn.exec_driver_sql(
        "CREATE TABLE visits(id INTEGER PRIMARY KEY, patient_id INTEGER NOT NULL)"
    )
    _apply(conn, "0153_visit_start_appointment", schema=schema)
    conn.exec_driver_sql(
        "CREATE TABLE linked_child(id INTEGER PRIMARY KEY, visit_id INTEGER NOT NULL REFERENCES visits(id) ON DELETE CASCADE)"
    )
    if conn.dialect.name == "sqlite":
        conn.exec_driver_sql(
            "CREATE TRIGGER existing_guard BEFORE UPDATE OF id ON visits BEGIN SELECT RAISE(ABORT, 'existing guard'); END"
        )
    conn.exec_driver_sql("INSERT INTO appointments VALUES(10,1),(20,2),(30,1),(40,1)")
    conn.exec_driver_sql(
        "INSERT INTO visits(id,patient_id) VALUES(100,1),(101,1),(102,2),(103,1)"
    )
    conn.exec_driver_sql("INSERT INTO linked_child VALUES(1,100)")


@pytest.fixture(params=["sqlite", "postgresql"])
def synthetic_schema(request, tmp_path):
    if request.param == "sqlite":
        engine = sa.create_engine(f"sqlite:///{tmp_path / 'started_patient.sqlite'}")

        @sa.event.listens_for(engine, "connect")
        def _foreign_keys(connection, _record):
            connection.execute("PRAGMA foreign_keys=ON")

        try:
            with engine.begin() as conn:
                _predecessor(conn, None)
                yield conn, None
        finally:
            engine.dispose()
        return

    dsn = os.getenv("STARTED_PATIENT_TEST_DATABASE_URL") or os.getenv(
        "DATABASE_URL", "sqlite://"
    )
    url = make_url(dsn)
    if url.get_backend_name() != "postgresql" or not is_local_admin_dsn(dsn):
        pytest.skip("requires disposable local PostgreSQL")
    is_ci = os.getenv("GITHUB_ACTIONS") == "true" and os.getenv("CI") == "true"
    if not (
        (url.database or "").startswith("clinic_test")
        or (is_ci and url.database == "clinicdb")
    ):
        pytest.skip("requires explicitly disposable PostgreSQL database")
    schema = f"test_started_patient_{uuid4().hex}"
    admin = sa.create_engine(url)
    created = False
    try:
        with admin.begin() as conn:
            conn.execute(CreateSchema(schema))
        created = True
        with admin.begin() as conn:
            # Name is generated, and all unqualified objects resolve only here.
            conn.exec_driver_sql(f'SET LOCAL search_path TO "{schema}"')
            conn.exec_driver_sql("SET LOCAL statement_timeout='15s'")
            _predecessor(conn, schema)
            yield conn, schema
    finally:
        try:
            if created:
                with admin.begin() as conn:
                    conn.execute(DropSchema(schema, cascade=True))
        finally:
            admin.dispose()


def _flush_deferred(conn):
    if conn.dialect.name == "postgresql":
        conn.exec_driver_sql("SET CONSTRAINTS ALL IMMEDIATE")


def _deny(conn, statement, pattern):
    # Roll back the rejected write and any SET CONSTRAINTS mode change.
    with pytest.raises(IntegrityError, match=pattern), conn.begin_nested():
        conn.exec_driver_sql(statement)
        _flush_deferred(conn)


def _pair(conn, visit_id):
    return tuple(
        conn.execute(
            sa.text(
                "SELECT started_appointment_checked, started_appointment_id FROM visits WHERE id=:id"
            ),
            {"id": visit_id},
        ).one()
    )


def test_existing_wrong_patient_blocks_migration(synthetic_schema):
    conn, schema = synthetic_schema
    # Demonstrate why 0153 by itself is insufficient.
    conn.exec_driver_sql(
        "UPDATE visits SET started_appointment_checked=true, started_appointment_id=20 WHERE id=103"
    )
    with (
        pytest.raises(
            (IntegrityError, RuntimeError),
            match="started_appointment_patient|Started appointment patient mismatch",
        ),
        conn.begin_nested(),
    ):
        _apply(conn, "0178_visit_start_patient", schema=schema)
    assert _pair(conn, 103) == (True, 20)
    assert not any(
        index["name"] == "ux_appointments_id_patient"
        for index in sa.inspect(conn).get_indexes("appointments", schema=schema)
    )
    assert conn.exec_driver_sql("SELECT visit_id FROM linked_child").scalar_one() == 100


def test_pair_guard_denies_wrong_identity_preserves_existing_contract(synthetic_schema):
    conn, schema = synthetic_schema
    conn.exec_driver_sql(
        "UPDATE visits SET started_appointment_checked=true, started_appointment_id=10 WHERE id=100"
    )
    conn.exec_driver_sql(
        "UPDATE visits SET started_appointment_checked=true WHERE id=101"
    )
    _apply(conn, "0178_visit_start_patient", schema=schema)
    pattern = (
        "fk_visits_started_appointment_patient|started appointment patient mismatch"
    )
    for statement in (
        "UPDATE visits SET started_appointment_checked=true, started_appointment_id=20 WHERE id=103",
        "INSERT INTO visits(id,patient_id,started_appointment_checked,started_appointment_id) VALUES(200,1,true,20)",
        "UPDATE appointments SET patient_id=2 WHERE id=10",
        "UPDATE visits SET patient_id=2 WHERE id=100",
    ):
        _deny(conn, statement, pattern)
    _deny(
        conn,
        "UPDATE visits SET started_appointment_id=10 WHERE id=101",
        "uq_visits_started_appointment|UNIQUE constraint failed",
    )
    _deny(
        conn,
        "UPDATE visits SET started_appointment_id=30 WHERE id=103",
        "ck_visits_started_appointment_checked",
    )
    if conn.dialect.name == "postgresql":
        # No automatic reassignment: only an already-authorized atomic update
        # of both identities can commit, in either order.
        for statements in (
            (
                "UPDATE appointments SET patient_id=2 WHERE id=10",
                "UPDATE visits SET patient_id=2 WHERE id=100",
            ),
            (
                "UPDATE visits SET patient_id=1 WHERE id=100",
                "UPDATE appointments SET patient_id=1 WHERE id=10",
            ),
        ):
            with conn.begin_nested():
                conn.exec_driver_sql("SET CONSTRAINTS ALL DEFERRED")
                for statement in statements:
                    conn.exec_driver_sql(statement)
                _flush_deferred(conn)
    conn.exec_driver_sql("DELETE FROM appointments WHERE id=10")
    assert _pair(conn, 100) == (True, None)
    assert _pair(conn, 101) == (True, None)
    assert _pair(conn, 102) == (False, None)
    conn.exec_driver_sql(
        "UPDATE visits SET started_appointment_checked=true, started_appointment_id=30 WHERE id=103"
    )
    assert _pair(conn, 103) == (True, 30)
    _apply(conn, "0178_visit_start_patient", "downgrade", schema)
    assert _pair(conn, 103) == (True, 30)
    _apply(conn, "0178_visit_start_patient", schema=schema)
    _deny(conn, "UPDATE appointments SET patient_id=2 WHERE id=30", pattern)
    assert conn.exec_driver_sql("SELECT visit_id FROM linked_child").scalar_one() == 100
    if conn.dialect.name == "sqlite":
        assert (
            conn.exec_driver_sql(
                "SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name='existing_guard'"
            ).scalar_one()
            == 1
        )
