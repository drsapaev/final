"""PostgreSQL serialization of a late reception opening and a paper QR."""

from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, time
from threading import Event
from uuid import uuid4

import pytest
from sqlalchemy import event
from sqlalchemy.orm import Session

from app.models.online_queue import DailyQueue
from app.services import morning_qr
from app.services.queue_service import QueueValidationError, queue_service
from tests.integration.test_rq14a_numbering_integrity_pg import (
    _queue_numbers,
    _seed_world,
    pg_engine,  # noqa: F401
    pg_session,  # noqa: F401
)


def test_reception_wins_over_waiting_morning_form(pg_engine, pg_session, monkeypatch):
    world = _seed_world(pg_session, "SYNTHETIC-" + uuid4().hex[:8])
    monkeypatch.setattr(
        morning_qr,
        "now",
        lambda: datetime.combine(world["day"], time(10), morning_qr.TASHKENT),
    )

    def scan():
        return queue_service.assign_queue_token(
            pg_session,
            specialist_id=world["doctor_id"],
            department=None,
            generated_by_user_id=None,
            target_date=world["day"],
            morning=True,
        )[0]

    waiting = Event()

    def submit(token, index):
        with Session(pg_engine) as db:
            if index == 2:

                @event.listens_for(db.connection(), "before_cursor_execute")
                def detect_wait(conn, cursor, statement, *args):
                    if (
                        "daily_queues" in statement
                        and "FOR UPDATE" in statement.upper()
                    ):
                        waiting.set()

            result = queue_service.join_queue_with_token(
                db,
                token_str=token,
                patient_name=f"SYNTHETIC-QR-{index}",
                phone=f"+99800000000{index}",
                source="online",
            )
            number = result["entry"].number
            db.commit()
            return number

    first = submit(scan(), 1)
    other = scan()
    queue_id = world["queue_id"]
    with ThreadPoolExecutor(max_workers=1) as pool:
        row = pg_session.get(DailyQueue, queue_id, with_for_update=True)
        pending = pool.submit(submit, other, 2)
        try:
            assert waiting.wait(timeout=12)
            row.opened_at = datetime.now(UTC)
            pg_session.commit()
        finally:
            pg_session.rollback()
        with pytest.raises(QueueValidationError, match="закрыта"):
            pending.result(timeout=12)
    assert _queue_numbers(pg_engine, queue_id) == [first]
