"""Database-backed Email/SMS delivery statistics.

The Email/SMS admin surface used to keep counters in the process-local
``EmailSMSEnhancedService`` singleton. Those numbers were lost on restart and
never aggregated across workers. This module stores one counter row per day and
channel and rebuilds the API response from the database.
"""

from __future__ import annotations

from collections.abc import Mapping
from datetime import UTC, date, datetime
from typing import Any

from sqlalchemy import func
from sqlalchemy.orm import Session

from app.models.notification import NotificationDeliveryStat
from app.models.setting import Setting

STATS_CATEGORY = "email_sms"
LAST_RESET_KEY = "stats_last_reset"
SUPPORTED_CHANNELS = ("email", "sms")


def _insert_for_dialect(db: Session):
    dialect = db.get_bind().dialect.name
    if dialect == "postgresql":
        from sqlalchemy.dialects.postgresql import insert

        return insert
    if dialect == "sqlite":
        from sqlalchemy.dialects.sqlite import insert

        return insert
    return None


def record_delivery_counts(
    db: Session,
    counts: Mapping[str, tuple[int, int]],
    *,
    stat_date: date | None = None,
) -> None:
    """Atomically add sent/failed counters for one day.

    ``counts`` maps a channel to ``(sent, failed)``. Unknown channels are
    ignored so a caller cannot create arbitrary counter rows.
    """
    day = stat_date or date.today()
    rows = {
        channel: (max(0, int(sent)), max(0, int(failed)))
        for channel, (sent, failed) in counts.items()
        if channel in SUPPORTED_CHANNELS and (sent or failed)
    }
    if not rows:
        return

    insert = _insert_for_dialect(db)
    now = datetime.now(UTC)
    if insert is not None:
        for channel, (sent, failed) in rows.items():
            stmt = insert(NotificationDeliveryStat).values(
                stat_date=day,
                channel=channel,
                sent_count=sent,
                failed_count=failed,
                created_at=now,
                updated_at=now,
            )
            stmt = stmt.on_conflict_do_update(
                index_elements=["stat_date", "channel"],
                set_={
                    "sent_count": NotificationDeliveryStat.sent_count
                    + stmt.excluded.sent_count,
                    "failed_count": NotificationDeliveryStat.failed_count
                    + stmt.excluded.failed_count,
                    "updated_at": now,
                },
            )
            db.execute(stmt)
    else:
        # Generic fallback for dialects without a supported upsert statement.
        # The row lock keeps concurrent increments serialized where supported.
        for channel, (sent, failed) in rows.items():
            row = (
                db.query(NotificationDeliveryStat)
                .filter(
                    NotificationDeliveryStat.stat_date == day,
                    NotificationDeliveryStat.channel == channel,
                )
                .with_for_update()
                .first()
            )
            if row is None:
                row = NotificationDeliveryStat(
                    stat_date=day,
                    channel=channel,
                    sent_count=sent,
                    failed_count=failed,
                )
                db.add(row)
            else:
                row.sent_count += sent
                row.failed_count += failed
                row.updated_at = now

    db.commit()


def get_delivery_totals(db: Session) -> dict[str, tuple[int, int]]:
    """Return ``{channel: (sent, failed)}`` for all persisted days."""
    rows = (
        db.query(
            NotificationDeliveryStat.channel,
            func.coalesce(func.sum(NotificationDeliveryStat.sent_count), 0),
            func.coalesce(func.sum(NotificationDeliveryStat.failed_count), 0),
        )
        .group_by(NotificationDeliveryStat.channel)
        .all()
    )
    totals: dict[str, tuple[int, int]] = dict.fromkeys(SUPPORTED_CHANNELS, (0, 0))
    for channel, sent, failed in rows:
        if channel in totals:
            totals[channel] = (int(sent or 0), int(failed or 0))
    return totals


def statistics_payload(db: Session) -> dict[str, Any]:
    """Build the response body consumed by the Email/SMS admin UI."""
    totals = get_delivery_totals(db)
    emails_sent, emails_failed = totals["email"]
    sms_sent, sms_failed = totals["sms"]

    def rate(sent: int, failed: int) -> float:
        total = sent + failed
        return sent / total * 100 if total else 0

    return {
        "emails_sent": emails_sent,
        "emails_failed": emails_failed,
        "sms_sent": sms_sent,
        "sms_failed": sms_failed,
        "email_success_rate": rate(emails_sent, emails_failed),
        "sms_success_rate": rate(sms_sent, sms_failed),
        "last_reset": get_last_reset(db),
    }


def get_last_reset(db: Session) -> datetime | None:
    row = (
        db.query(Setting)
        .filter(Setting.category == STATS_CATEGORY, Setting.key == LAST_RESET_KEY)
        .first()
    )
    if row is None or not row.value:
        return None
    try:
        return datetime.fromisoformat(row.value)
    except ValueError:
        return None


def reset_delivery_stats(db: Session, *, reset_at: datetime | None = None) -> int:
    """Delete all counters and remember when the reset happened."""
    when = reset_at or datetime.now(UTC)
    deleted = db.query(NotificationDeliveryStat).delete(synchronize_session=False)

    row = (
        db.query(Setting)
        .filter(Setting.category == STATS_CATEGORY, Setting.key == LAST_RESET_KEY)
        .first()
    )
    if row is None:
        db.add(
            Setting(
                category=STATS_CATEGORY,
                key=LAST_RESET_KEY,
                value=when.isoformat(),
            )
        )
    else:
        row.value = when.isoformat()
        row.updated_at = when
    db.commit()
    return int(deleted or 0)
