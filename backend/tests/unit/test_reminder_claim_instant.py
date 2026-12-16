"""Worker leases identify an instant, even if the database uses local time."""

import asyncio
from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace
from typing import NamedTuple
from unittest.mock import AsyncMock, Mock

import pytest

from app.services.notifications_pkg._reminders import RemindersMixin

CLAIM = datetime(2026, 1, 1, 22, 30, 0, 123456, tzinfo=UTC)
LOCAL = timezone(timedelta(hours=5))


class VisitSnapshot(NamedTuple):
    patient_id: int
    confirmation_context_epoch: int
    confirmation_token: str
    reminder_generation: int
    confirmation_channel: str
    status: str
    reminder_claimed_at: datetime | None


@pytest.mark.parametrize(
    ("stored", "reloaded", "allowed"),
    [
        (CLAIM.astimezone(LOCAL), CLAIM.astimezone(LOCAL), True),
        (CLAIM, CLAIM.astimezone(LOCAL), True),
        (CLAIM.replace(tzinfo=None), CLAIM.replace(tzinfo=None), True),
        (CLAIM.replace(tzinfo=LOCAL), CLAIM.replace(tzinfo=LOCAL), False),
        (CLAIM, CLAIM + timedelta(microseconds=1), False),
        (CLAIM + timedelta(microseconds=1), CLAIM + timedelta(microseconds=1), False),
        (None, None, False),
    ],
)
def test_reminder_requires_current_claim_at_both_reads(stored, reloaded, allowed):
    visit = VisitSnapshot(
        1, 2, "SYNTHETIC-claim", 3, "pwa", "pending_confirmation", stored
    )
    context = {
        "patient_id": visit.patient_id,
        "confirmation_context_epoch": visit.confirmation_context_epoch,
        "confirmation_token": visit.confirmation_token,
        "reminder_generation": visit.reminder_generation,
        "reminder_claimed_at": CLAIM,
    }
    db = Mock()
    query = db.query.return_value.filter.return_value
    query.populate_existing.return_value.first.side_effect = [
        visit,
        SimpleNamespace(id=visit.patient_id),
    ]
    query.first.return_value = visit._replace(reminder_claimed_at=reloaded)
    sender = Mock()
    sender._prepare_notification_data.return_value = {}
    sender._patient_channel_opted_in.return_value = True
    sender._send_pwa_invitation = AsyncMock(return_value={"success": True})

    result = asyncio.run(
        RemindersMixin.send_confirmation_reminder(
            sender, db, 1, channel="pwa", expected_context=context
        )
    )

    if allowed:
        assert result["success"]
        sender._send_pwa_invitation.assert_awaited_once()
    else:
        assert result == {"success": False, "error": "Контекст визита изменился"}
        sender._send_pwa_invitation.assert_not_awaited()
