"""Serialize real QR admission and audited transfers on a disposable PostgreSQL."""

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.models.online_queue import OnlineQueueEntry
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
