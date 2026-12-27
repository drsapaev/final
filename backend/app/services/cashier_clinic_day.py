"""Clinic-local report days for visits and payments stored as UTC instants."""

from __future__ import annotations

from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import HTTPException
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

from app.crud.clinic import get_queue_settings


def cashier_timezone(db: Session) -> ZoneInfo:
    """Use the same setting and default as clinic_today, never host local time."""
    try:
        return ZoneInfo(get_queue_settings(db)["timezone"])
    except (TypeError, ValueError, ZoneInfoNotFoundError, DBAPIError):
        raise HTTPException(
            status_code=503, detail="Недоступен часовой пояс клиники"
        ) from None


def cashier_bounds(
    db: Session,
    date_from: date | None,
    date_to: date | None,
    *,
    zone: ZoneInfo | None = None,
) -> tuple[datetime | None, datetime | None]:
    """Convert inclusive calendar dates into a half-open interval of UTC instants."""
    if date_from is None and date_to is None:
        return None, None
    if date_from and date_to and date_from > date_to:
        raise HTTPException(status_code=422, detail="Некорректный период")
    zone = zone or cashier_timezone(db)

    def midnight(day: date) -> datetime:
        return datetime.combine(day, time.min, tzinfo=zone).astimezone(UTC)

    try:
        # Convert each midnight separately. A DST transition may make the day 23 or 25 hours.
        start = midnight(date_from) if date_from else None
        end = (
            midnight(date_to + timedelta(days=1))
            if date_to and date_to < date.max
            else None
        )
    except OverflowError:
        raise HTTPException(status_code=422, detail="Некорректный период") from None
    return start, end


def as_utc(value: datetime) -> datetime:
    """SQLite drops tzinfo from UTC writes; PostgreSQL returns an aware instant."""
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)
