"""Dead-letter, stale-event and replay behavior for the booking outbox.

NOTIFYPBROUTRETRYMAX-BE-001: permanent failures must stop retrying and become
dead letters that an Admin can list and replay.
NOTIFYPBROUTSTALE-BE-001: a queued event must not fire after the live request
was withdrawn, confirmed or resubmitted at a newer version.
"""

from __future__ import annotations

from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from uuid import uuid4

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.models.public_booking_request import (
    PublicBookingRequest,
    PublicBookingRequestNotificationOutbox,
)
from app.services import (
    public_booking_request_notification_outbox as outbox_module,
)
from app.services.public_booking_request_notification_outbox import (
    PublicBookingRequestNotificationOutboxService,
)
from app.services.registrar_notification_service import RegistrarNotificationService


def test_dead_letter_revision_fits_postgres_alembic_version_column() -> None:
    """The version_num column is varchar(32); keep the new head short."""
    backend_dir = Path(__file__).resolve().parents[2]
    config = Config(str(backend_dir / "alembic.ini"))
    script = ScriptDirectory.from_config(config)
    revision = script.get_revision("0170_booking_outbox_dead_letter")

    assert revision is not None
    assert len(revision.revision) <= 32
    assert len(script.get_heads()) == 1


def _engine():
    engine = create_engine("sqlite:///:memory:")
    PublicBookingRequest.__table__.create(engine)
    PublicBookingRequestNotificationOutbox.__table__.create(engine)
    return engine


def _request(
    session: Session, *, status: str = "pending", version: int = 1
) -> PublicBookingRequest:
    request = PublicBookingRequest(
        id=uuid4(),
        patient_id=1,
        service_id=1,
        doctor_id=1,
        appointment_date=date(2026, 12, 15),
        appointment_time=time(9, 0),
        status=status,
        settings_version=1,
        version=version,
    )
    session.add(request)
    session.flush()
    return request


def _outbox(
    session: Session,
    request: PublicBookingRequest,
    *,
    request_version: int | None = None,
    attempt_count: int = 0,
    dead_lettered_at: datetime | None = None,
) -> PublicBookingRequestNotificationOutbox:
    item = PublicBookingRequestNotificationOutbox(
        request_id=request.id,
        request_version=(
            request.version if request_version is None else request_version
        ),
        event_type="public_booking_request_submitted",
        attempt_count=attempt_count,
        next_attempt_at=datetime.now(UTC).replace(tzinfo=None) - timedelta(seconds=1),
        dead_lettered_at=dead_lettered_at,
    )
    session.add(item)
    session.commit()
    return item


@pytest.mark.asyncio
async def test_pending_request_at_the_same_version_is_delivered(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _engine()

    async def delivers(self, **kwargs) -> bool:
        return True

    monkeypatch.setattr(
        RegistrarNotificationService, "notify_public_booking_request", delivers
    )
    with Session(engine) as session:
        request = _request(session)
        item_id = _outbox(session, request).id
        result = await PublicBookingRequestNotificationOutboxService(
            session
        ).process_due_batch()

    assert result == {
        "claimed": 1,
        "delivered": 1,
        "deferred": 0,
        "superseded": 0,
        "dead_lettered": 0,
    }
    with Session(engine) as verify:
        row = verify.get(PublicBookingRequestNotificationOutbox, item_id)
        assert row is not None and row.completed_at is not None
        assert row.last_error_code is None
    engine.dispose()


@pytest.mark.asyncio
async def test_withdrawn_request_supersedes_the_queued_event(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _engine()
    delivered: list[str] = []

    async def records(self, **kwargs) -> bool:
        delivered.append(kwargs["request_id"])
        return True

    monkeypatch.setattr(
        RegistrarNotificationService, "notify_public_booking_request", records
    )
    with Session(engine) as session:
        request = _request(session, status="withdrawn", version=2)
        item_id = _outbox(session, request, request_version=1).id
        result = await PublicBookingRequestNotificationOutboxService(
            session
        ).process_due_batch()

    assert delivered == []
    assert result == {
        "claimed": 1,
        "delivered": 0,
        "deferred": 0,
        "superseded": 1,
        "dead_lettered": 0,
    }
    with Session(engine) as verify:
        row = verify.get(PublicBookingRequestNotificationOutbox, item_id)
        assert row is not None and row.completed_at is not None
        assert row.last_error_code == "superseded"
    engine.dispose()


@pytest.mark.asyncio
async def test_needs_new_time_at_the_same_version_is_superseded(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _engine()
    delivered: list[str] = []

    async def records(self, **kwargs) -> bool:
        delivered.append(kwargs["request_id"])
        return True

    monkeypatch.setattr(
        RegistrarNotificationService, "notify_public_booking_request", records
    )
    with Session(engine) as session:
        request = _request(session, status="needs_new_time", version=1)
        _outbox(session, request)
        result = await PublicBookingRequestNotificationOutboxService(
            session
        ).process_due_batch()

    assert delivered == []
    assert result["superseded"] == 1
    engine.dispose()


@pytest.mark.asyncio
async def test_exhausted_retry_budget_dead_letters_then_stops_claiming(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _engine()

    async def fails(self, **kwargs) -> bool:
        return False

    monkeypatch.setattr(
        RegistrarNotificationService, "notify_public_booking_request", fails
    )
    with Session(engine) as session:
        request = _request(session)
        item_id = _outbox(
            session, request, attempt_count=outbox_module.OUTBOX_MAX_ATTEMPTS - 1
        ).id
        service = PublicBookingRequestNotificationOutboxService(session)
        result = await service.process_due_batch()
        second = await service.process_due_batch()

    assert result["dead_lettered"] == 1
    assert second["claimed"] == 0
    with Session(engine) as verify:
        row = verify.get(PublicBookingRequestNotificationOutbox, item_id)
        assert row is not None and row.dead_lettered_at is not None
        assert row.completed_at is None
        assert row.attempt_count == outbox_module.OUTBOX_MAX_ATTEMPTS
    engine.dispose()


@pytest.mark.asyncio
async def test_dead_lettered_row_is_never_claimed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _engine()

    async def records(self, **kwargs) -> bool:
        raise AssertionError("dead-lettered rows must not be delivered")

    monkeypatch.setattr(
        RegistrarNotificationService, "notify_public_booking_request", records
    )
    with Session(engine) as session:
        request = _request(session)
        _outbox(
            session,
            request,
            attempt_count=outbox_module.OUTBOX_MAX_ATTEMPTS,
            dead_lettered_at=datetime.now(UTC).replace(tzinfo=None),
        )
        result = await PublicBookingRequestNotificationOutboxService(
            session
        ).process_due_batch()

    assert result["claimed"] == 0
    engine.dispose()


def test_list_and_replay_dead_letters_reset_the_retry_budget() -> None:
    engine = _engine()
    with Session(engine) as session:
        request = _request(session, status="withdrawn", version=2)
        item = _outbox(
            session,
            request,
            request_version=1,
            attempt_count=outbox_module.OUTBOX_MAX_ATTEMPTS,
            dead_lettered_at=datetime.now(UTC).replace(tzinfo=None),
        )
        service = PublicBookingRequestNotificationOutboxService(session)

        rows = service.list_dead_letters()
        assert [row.id for row in rows] == [item.id]

        assert service.replay_dead_letter(item.id) is True
        session.expire_all()
        replayed = session.get(PublicBookingRequestNotificationOutbox, item.id)
        assert replayed is not None
        assert replayed.dead_lettered_at is None
        assert replayed.attempt_count == 0
        assert replayed.last_error_code is None
        assert replayed.completed_at is None

        assert service.replay_dead_letter(item.id) is False
    engine.dispose()
