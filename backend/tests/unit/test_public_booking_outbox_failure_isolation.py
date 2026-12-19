"""Failure isolation for the public-booking notification outbox.

NOTIFYPBROUTBATCHABORT-BE-001: a post-claim row read that raises must not
abort the rest of the already-leased batch. The failing item is deferred
(lease released) and the remaining claims are still delivered.

NOTIFYPBROUTWORKERFAIL-BE-001: a batch-wide exception in the ARQ cron job
must propagate so task-status monitoring sees the job as failed.
"""

from __future__ import annotations

from datetime import UTC, date, datetime, time
from uuid import uuid4

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.models.public_booking_request import (
    PublicBookingRequest,
    PublicBookingRequestNotificationOutbox,
)
from app.services.public_booking_request_notification_outbox import (
    PublicBookingRequestNotificationOutboxService,
)
from app.services.registrar_notification_service import RegistrarNotificationService


class _FlakyGetSession:
    """Session proxy whose Nth ``get`` raises once, like a transient read.

    The first ``get`` calls happen inside ``_claim_due`` (one per selected
    row); the next one is the per-item post-claim read in the batch loop.
    """

    def __init__(self, inner: Session, *, fail_on_get: int) -> None:
        self._inner = inner
        self._fail_on_get = fail_on_get
        self._get_calls = 0

    def get(self, *args, **kwargs):
        self._get_calls += 1
        if self._get_calls == self._fail_on_get:
            raise RuntimeError("synthetic outbox row read failure")
        return self._inner.get(*args, **kwargs)

    def __getattr__(self, name):
        return getattr(self._inner, name)


def _engine():
    engine = create_engine("sqlite:///:memory:")
    PublicBookingRequest.__table__.create(engine)
    PublicBookingRequestNotificationOutbox.__table__.create(engine)
    return engine


def _seed_due_rows(session: Session) -> list[int]:
    ids: list[int] = []
    now = datetime.now(UTC).replace(tzinfo=None)
    for version in (1, 2):
        request_id = uuid4()
        session.add(
            PublicBookingRequest(
                id=request_id,
                patient_id=1,
                service_id=1,
                doctor_id=1,
                appointment_date=date(2026, 12, 15),
                appointment_time=time(8 + version, 0),
                status="pending",
                settings_version=1,
                version=version,
            )
        )
        item = PublicBookingRequestNotificationOutbox(
            request_id=request_id,
            request_version=version,
            event_type="public_booking_request_submitted",
            attempt_count=0,
            next_attempt_at=now,
        )
        session.add(item)
        session.flush()
        ids.append(item.id)
    session.commit()
    return ids


@pytest.mark.asyncio
async def test_one_post_claim_read_failure_does_not_abort_the_batch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _engine()
    delivered_request_ids: list[str] = []

    async def always_delivers(self, **kwargs) -> bool:
        delivered_request_ids.append(kwargs["request_id"])
        return True

    monkeypatch.setattr(
        RegistrarNotificationService,
        "notify_public_booking_request",
        always_delivers,
    )

    with Session(engine) as session:
        first_id, second_id = _seed_due_rows(session)
        service = PublicBookingRequestNotificationOutboxService(
            _FlakyGetSession(session, fail_on_get=3)
        )
        result = await service.process_due_batch()

    assert result == {
        "claimed": 2,
        "delivered": 1,
        "deferred": 1,
        "superseded": 0,
        "dead_lettered": 0,
    }
    assert len(delivered_request_ids) == 1

    with Session(engine) as verify:
        failed = verify.get(PublicBookingRequestNotificationOutbox, first_id)
        completed = verify.get(PublicBookingRequestNotificationOutbox, second_id)
        assert failed is not None
        assert failed.completed_at is None
        assert failed.lease_expires_at is None
        assert failed.last_error_code == "RuntimeError"
        assert failed.attempt_count == 1
        assert completed is not None
        assert completed.completed_at is not None
        assert completed.lease_expires_at is None
        assert completed.attempt_count == 1

    engine.dispose()


@pytest.mark.asyncio
async def test_worker_propagates_batch_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pytest.importorskip("arq")
    from app.tasks import worker

    def failing_batch(_database_url: str) -> dict[str, int]:
        raise RuntimeError("synthetic outbox batch outage")

    monkeypatch.setattr(
        worker,
        "_process_public_booking_request_notification_outbox_batch",
        failing_batch,
    )

    with pytest.raises(RuntimeError, match="synthetic outbox batch outage"):
        await worker.run_public_booking_request_notification_outbox({})


def test_failure_propagation_does_not_block_other_jobs() -> None:
    """The worker remains registered after a raised failure (ARQ contract)."""
    pytest.importorskip("arq")
    from app.tasks.worker import (
        WorkerSettings,
        run_public_booking_request_notification_outbox,
    )

    assert run_public_booking_request_notification_outbox in WorkerSettings.functions
    assert any(
        getattr(job, "coroutine", None)
        is run_public_booking_request_notification_outbox
        for job in WorkerSettings.cron_jobs
    )
