"""Serialize real QR admission and audited transfers on a disposable PostgreSQL."""

from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from threading import Barrier
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.online_queue import DailyQueue, OnlineQueueEntry
from app.models.queue_entry_transfer import QueueEntryTransfer
from app.models.user import User
from app.services.queue_service import queue_service
from app.services.registrar_queue_transfer import (
    QueueTransferError,
    registrar_queue_transfer_service,
)
from tests.integration.test_rq14a_numbering_integrity_pg import (
    _make_user,
    _seed_world,
    pg_engine,  # noqa: F401
    pg_session,  # noqa: F401
)

pytestmark = pytest.mark.integration


@pytest.mark.usefixtures("queue_admission_open")
def test_transfer_serializes_with_repeat_and_real_qr_admission(pg_engine, pg_session):
    suffix = uuid4().hex[:8]
    origin = _seed_world(pg_session, "source_" + suffix)
    target = _seed_world(pg_session, "target_" + suffix)
    actor_id = _make_user(pg_session, "registrar_" + suffix, "Registrar").id
    ticket = OnlineQueueEntry(
        queue_id=origin["queue_id"],
        number=7,
        source="desk",
        patient_name="SYNTHETIC-TRANSFER",
        status="waiting",
        total_amount=30,
    )
    pg_session.add(ticket)
    pg_session.commit()
    entry_id = ticket.id
    start = Barrier(3, timeout=20)

    def compete(action):
        with Session(pg_engine) as db:
            db.execute(text("SET LOCAL lock_timeout = '10s'"))
            actor = db.get(User, actor_id)
            start.wait()
            if action == "qr":
                joined = queue_service.join_queue_with_token(
                    db,
                    token_str=target["token"],
                    patient_name="SYNTHETIC-QR",
                    phone="+998000000000",
                    source="online",
                )
                db.commit()
                assert joined["entry"].queue_id == target["queue_id"]
                return joined["entry"].number
            try:
                result = registrar_queue_transfer_service.transfer(
                    db,
                    entry_id=entry_id,
                    target_queue_id=target["queue_id"],
                    expected_source_id=origin["queue_id"],
                    expected_number=7,
                    user=actor,
                    reason_code="patient_request",
                )
                return result.target_number
            except QueueTransferError as exc:
                assert exc.status_code == 409 and exc.code == "entry_queue_changed"
                return None

    with ThreadPoolExecutor(max_workers=3) as pool:
        results = list(pool.map(compete, ["transfer", "transfer", "qr"]))
    assert results[:2].count(None) == 1
    assert sorted(number for number in results if number is not None) == [1, 2]
    pg_session.expire_all()
    record = pg_session.query(QueueEntryTransfer).filter_by(entry_id=entry_id).one()
    assert record.actor_user_id == actor_id
    assert record.actor_role_snapshot == "Registrar"
    assert record.reason_code == "patient_request"
    assert record.source_number == 7
    assert record.target_number == ticket.number
    assert record.transferred_at == ticket.queue_time
    assert (ticket.visit_type, ticket.discount_mode, ticket.total_amount) == (
        "paid",
        "none",
        30,
    )
    assert ticket.queue_id == record.target_queue_id == target["queue_id"]
    assert (
        queue_service.get_next_queue_number(
            pg_session, queue_id=origin["queue_id"], live_numbering=True
        )
        == 8
    )
    assert (
        queue_service.get_next_queue_number(
            pg_session, queue_id=target["queue_id"], live_numbering=True
        )
        == 3
    )


def test_numbering_rejects_mismatched_schema_and_shadow_history(
    pg_session, monkeypatch
):
    db = pg_session
    queue_id = _seed_world(db, "schema_" + uuid4().hex[:12])["queue_id"]
    monkeypatch.setattr(settings, "TRUSTED_DB_SCHEMA", None)
    assert queue_service.get_next_queue_number(db, queue_id=queue_id) == 1
    with monkeypatch.context() as pin:
        pin.setattr(settings, "TRUSTED_DB_SCHEMA", "synthetic_other_schema")
        with pytest.raises(HTTPException) as error:
            queue_service.get_next_queue_number(db, queue_id=queue_id)
        assert error.value.status_code == 503

    db.execute(
        text(
            "CREATE TEMP TABLE queue_entry_transfers (LIKE public.queue_entry_transfers) ON COMMIT DROP"
        )
    )
    with pytest.raises(HTTPException) as error:
        queue_service.get_next_queue_number(db, queue_id=queue_id)
    assert error.value.status_code == 503
    assert error.value.detail == {"code": "queue_number_visibility_unproven"}


def _allocation_role(db):
    # Transaction-local fixture. No grants to an existing role, and no
    # commits after CREATE ROLE. The disposable session rolls the DDL back.
    role = "synthetic_alloc_" + uuid4().hex[:12]
    db.execute(text(f"CREATE ROLE {role} NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS"))
    db.execute(
        text(
            f"GRANT SELECT ON daily_queues, queue_entries, queue_entry_transfers, clinic_settings TO {role}"
        )
    )
    db.execute(text(f"GRANT UPDATE (id) ON daily_queues TO {role}"))
    for table in ("daily_queues", "queue_entries", "clinic_settings"):
        db.execute(
            text(
                f"CREATE POLICY synthetic_read ON {table} FOR SELECT TO {role} USING (true)"
            )
        )
    db.execute(
        text(
            f"CREATE POLICY synthetic_lock ON daily_queues FOR UPDATE TO {role} USING (true) WITH CHECK (false)"
        )
    )
    return role


@pytest.mark.parametrize("restricted", ["queue_entry_transfers", "queue_entries"])
def test_consumed_ticket_requires_complete_visibility(pg_session, restricted):
    """A successful queue lock does not imply an unfiltered history."""
    db = pg_session
    suffix = uuid4().hex[:12]
    source = _seed_world(db, "from_" + suffix)["queue_id"]
    target = _seed_world(db, "to_" + suffix)["queue_id"]
    actor = _make_user(db, "registrar_" + suffix, "Registrar")
    tickets = [
        OnlineQueueEntry(
            queue_id=source,
            number=number,
            source="desk",
            patient_name="SYNTHETIC-TRANSFER",
            status="waiting",
        )
        for number in (6, 7)
    ]
    db.add_all(tickets)
    db.commit()
    entry_id = tickets[1].id
    registrar_queue_transfer_service.transfer(
        db,
        entry_id=entry_id,
        target_queue_id=target,
        expected_source_id=source,
        expected_number=7,
        user=actor,
        reason_code="patient_request",
    )

    def allocate():
        results = []
        for live in (True, False):
            args = (
                {"daily_queue": db.get(DailyQueue, source)}
                if live
                else {"queue_id": source}
            )
            try:
                number = queue_service.get_next_queue_number(
                    db, live_numbering=live, **args
                )
            except HTTPException as exc:
                assert exc.status_code == 503
                assert exc.detail == {"code": "queue_number_visibility_unproven"}
                number = None
            results.append(number)
        return results

    assert allocate() == [8, 8]
    role = _allocation_role(db)
    db.execute(text(f"SET LOCAL ROLE {role}"))
    assert (
        db.scalar(
            text("SELECT id FROM daily_queues WHERE id=:id FOR UPDATE"), {"id": source}
        )
        == source
    )
    assert (
        db.scalar(
            text("SELECT max(number) FROM queue_entries WHERE queue_id=:id"),
            {"id": source},
        )
        == 6
    )
    history = text("SELECT source_number FROM queue_entry_transfers WHERE entry_id=:id")
    assert db.scalar(history, {"id": entry_id}) is None
    assert allocate() == [None, None]

    db.execute(text("RESET ROLE"))
    db.execute(
        text(
            f"CREATE POLICY synthetic_history ON queue_entry_transfers FOR SELECT TO {role} USING (true)"
        )
    )
    db.execute(text(f"SET LOCAL ROLE {role}"))
    assert db.scalar(history, {"id": entry_id}) == 7
    assert allocate() == [8, 8]

    db.execute(text("RESET ROLE"))
    predicate = "number <> 6" if restricted == "queue_entries" else "source_number <> 7"
    db.execute(
        text(
            f"CREATE POLICY synthetic_limit ON {restricted} AS RESTRICTIVE FOR SELECT TO {role} USING ({predicate})"
        )
    )
    db.execute(text(f"SET LOCAL ROLE {role}"))
    if restricted == "queue_entries":
        assert db.scalar(history, {"id": entry_id}) == 7
        assert (
            db.scalar(
                text("SELECT max(number) FROM queue_entries WHERE queue_id=:id"),
                {"id": source},
            )
            is None
        )
    else:
        assert db.scalar(history, {"id": entry_id}) is None
    assert allocate() == [None, None]
    with pytest.raises(HTTPException) as error:
        queue_service.get_next_queue_number(db, scope="global")
    assert error.value.status_code == 503


@pytest.mark.parametrize("history_visible", [False, True])
def test_transfer_rolls_back_on_hidden_history_or_denied_insert(
    pg_session, history_visible
):
    db = pg_session
    suffix = uuid4().hex[:12]
    source = _seed_world(db, "from_" + suffix)["queue_id"]
    target = _seed_world(db, "to_" + suffix)["queue_id"]
    actor = _make_user(db, "registrar_" + suffix, "Registrar")
    ticket = OnlineQueueEntry(
        queue_id=source,
        number=7,
        source="desk",
        patient_name="SYNTHETIC-DENIED",
        status="waiting",
        visit_type="paid",
        total_amount=30,
        queue_time=datetime.now(UTC),
    )
    db.add(ticket)
    db.commit()
    entry_id, issued = ticket.id, ticket.queue_time
    role = _allocation_role(db)
    db.execute(text(f"GRANT SELECT ON doctors, users TO {role}"))
    db.execute(text(f"GRANT UPDATE (id) ON doctors TO {role}"))
    db.execute(
        text(f"GRANT UPDATE (queue_id, number, queue_time) ON queue_entries TO {role}")
    )
    for table in ("doctors", "users"):
        db.execute(
            text(
                f"CREATE POLICY synthetic_read ON {table} FOR SELECT TO {role} USING (true)"
            )
        )
    db.execute(
        text(
            f"CREATE POLICY synthetic_lock ON doctors FOR UPDATE TO {role} USING (true) WITH CHECK (false)"
        )
    )
    db.execute(
        text(
            f"CREATE POLICY synthetic_move ON queue_entries FOR UPDATE TO {role} USING (id = {entry_id}) WITH CHECK (id = {entry_id} AND queue_id = {target} AND number = 1)"
        )
    )
    if history_visible:
        db.execute(
            text(
                f"CREATE POLICY synthetic_history ON queue_entry_transfers FOR SELECT TO {role} USING (true)"
            )
        )
    db.execute(text(f"SET LOCAL ROLE {role}"))
    with pytest.raises(QueueTransferError) as error:
        registrar_queue_transfer_service.transfer(
            db,
            entry_id=entry_id,
            target_queue_id=target,
            expected_source_id=source,
            expected_number=7,
            user=actor,
            reason_code="patient_request",
        )
    assert error.value.status_code == 503
    assert error.value.code == (
        "queue_transfer_unavailable"
        if history_visible
        else "queue_number_visibility_unproven"
    )
    if history_visible:
        cause = error.value.__cause__
        assert isinstance(cause, DBAPIError)
        assert "INSERT INTO queue_entry_transfers" in cause.statement
    assert not db.in_transaction()
    db.refresh(ticket)
    assert (ticket.queue_id, ticket.number, ticket.queue_time) == (source, 7, issued)
    assert (ticket.visit_type, ticket.discount_mode, ticket.status) == (
        "paid",
        "none",
        "waiting",
    )
    assert ticket.total_amount == 30
    assert db.query(QueueEntryTransfer).filter_by(entry_id=entry_id).count() == 0
