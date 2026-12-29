"""Registrar storage contracts on an isolated local PostgreSQL database."""

import os
from datetime import date
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError, IntegrityError

from alembic.migration import MigrationContext
from alembic.operations import Operations
from app.models import PublicBookingRequest, QueueEntryTransfer
from tests._pg_admin_guard import is_local_admin_dsn
from tests.integration.test_encounter_migration_pg import _migration


@pytest.fixture
def db():
    dsn = os.environ.get("DATABASE_URL", "")
    if not is_local_admin_dsn(dsn) or not (make_url(dsn).database or "").startswith(
        "clinic_test"
    ):
        pytest.skip("requires a disposable local clinic_test PostgreSQL database")
    engine = create_engine(dsn)
    try:
        with engine.connect() as conn:
            with conn.begin() as tx:
                conn.execute(text("SET LOCAL lock_timeout = '3s'"))
                schema = "registrar_" + uuid4().hex
                conn.execute(text(f'CREATE SCHEMA "{schema}"'))
                conn.execute(text(f'SET LOCAL search_path TO "{schema}"'))
                try:
                    yield conn, schema
                finally:
                    tx.rollback()
    finally:
        engine.dispose()


def revision(db, filename):
    conn, schema = db
    module = _migration(filename)
    module.op = Operations(
        MigrationContext.configure(conn, opts={"version_table_schema": schema})
    )
    return module


def transfer():
    return {
        "entry_id": 1,
        "queue_day": date(2026, 1, 1),
        "queue_tag": "SYNTHETIC-QUEUE",
        "source_queue_id": 11,
        "target_queue_id": 12,
        "source_doctor_id": 21,
        "target_doctor_id": 22,
        "source_number": 1,
        "target_number": 2,
        "actor_user_id": 31,
        "actor_role_snapshot": "SYNTHETIC-REGISTRAR",
        "reason_code": "doctor_replacement",
    }


def test_transfer_history_matches_model_and_refuses_mutation(db):
    conn, schema = db
    change = revision(db, "0174_queue_entry_transfers.py")
    change.upgrade()
    model = QueueEntryTransfer.__table__
    inspector = inspect(conn)
    actual = inspector.get_columns(model.name, schema=schema)
    assert {c["name"]: c["nullable"] for c in actual} == {
        c.name: c.nullable for c in model.columns
    }
    assert {
        i["name"]: i["column_names"]
        for i in inspector.get_indexes(model.name, schema=schema)
    } == {i.name: list(i.columns.keys()) for i in model.indexes}
    assert conn.scalar(
        text(
            "SELECT relrowsecurity FROM pg_class WHERE oid='queue_entry_transfers'::regclass"
        )
    )
    conn.execute(model.insert().values(**transfer()))
    for mutation in (
        "UPDATE queue_entry_transfers SET reason_code='SYNTHETIC-CHANGE'",
        "DELETE FROM queue_entry_transfers",
        "TRUNCATE queue_entry_transfers",
    ):
        with (
            pytest.raises(DBAPIError, match="queue_entry_transfers is immutable"),
            conn.begin_nested(),
        ):
            conn.execute(text(mutation))
    with pytest.raises(RuntimeError, match="Refusing to drop"):
        change.downgrade()
    assert conn.scalar(text("SELECT count(*) FROM queue_entry_transfers")) == 1


def test_transfer_constraints_and_empty_rollback(db):
    conn, schema = db
    change = revision(db, "0174_queue_entry_transfers.py")
    change.upgrade()
    for invalid in (
        {"target_queue_id": 11},
        {"target_doctor_id": 21},
        {"source_number": 0},
        {"target_number": -1},
    ):
        with (
            pytest.raises(IntegrityError, match="ck_queue_transfer_"),
            conn.begin_nested(),
        ):
            conn.execute(
                QueueEntryTransfer.__table__.insert().values(**(transfer() | invalid))
            )
    change.downgrade()
    assert not inspect(conn).has_table("queue_entry_transfers", schema=schema)
    change.upgrade()


def test_source_channel_keeps_historical_rows_unknown_and_preserves_new_values(db):
    conn, schema = db
    change = revision(db, "0175_booking_req_source_channel.py")
    conn.execute(text("CREATE TABLE public_booking_requests (id integer PRIMARY KEY)"))
    conn.execute(text("INSERT INTO public_booking_requests VALUES (1)"))
    change.upgrade()
    column = next(
        c
        for c in inspect(conn).get_columns("public_booking_requests", schema=schema)
        if c["name"] == "source_channel"
    )
    declared = PublicBookingRequest.__table__.c.source_channel
    assert column["nullable"] and declared.nullable
    assert column["type"].length == declared.type.length == 32
    assert conn.execute(
        text("SELECT source_channel FROM public_booking_requests")
    ).one() == (None,)
    change.downgrade()
    change.upgrade()
    conn.execute(
        text("INSERT INTO public_booking_requests VALUES (2, 'SYNTHETIC-CHANNEL')")
    )
    with pytest.raises(RuntimeError, match="Refusing to discard"):
        change.downgrade()
    assert conn.execute(
        text("SELECT source_channel FROM public_booking_requests ORDER BY id")
    ).scalars().all() == [None, "SYNTHETIC-CHANNEL"]
