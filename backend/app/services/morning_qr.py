"""Dated morning posters are public addresses, never admission credentials."""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
from dataclasses import dataclass
from datetime import date, datetime, time
from zoneinfo import ZoneInfo

from app.core.config import settings
from app.crud.daily_queue_creation_policy import (
    OnlineAdmissionWindow,
    online_admission_window,
)

TASHKENT = ZoneInfo("Asia/Tashkent")
START = time(7)
POSTER_PREFIX = "morning1."
# This discriminator is set by the server when minting the private token.
# A dot cannot occur in a legacy secrets.token_urlsafe token.
SESSION_PREFIX = "am1."


@dataclass(frozen=True)
class Poster:
    day: date
    specialist_id: int | None

    def address(self) -> str:
        scope = f"{POSTER_PREFIX}{self.day.isoformat()}.{self.specialist_id or 0}"
        digest = hmac.digest(
            settings.SECRET_KEY.encode(),
            b"queue-public-morning-v1\x00" + scope.encode("ascii"),
            hashlib.sha256,
        )
        return scope + "." + base64.urlsafe_b64encode(digest).decode().rstrip("=")

    @classmethod
    def resolve(cls, address: str) -> Poster:
        match = re.fullmatch(
            r"morning1\.([0-9]{4}-[0-9]{2}-[0-9]{2})\.([0-9]{1,10})\.[A-Za-z0-9_-]{43}",
            address,
        )
        if not match:
            raise ValueError("Invalid poster")
        poster = cls(date.fromisoformat(match[1]), int(match[2]) or None)
        if not hmac.compare_digest(address, poster.address()):
            raise ValueError("Invalid poster")
        return poster


def now() -> datetime:
    return datetime.now(TASHKENT)


def closed(queue) -> bool:
    return queue is not None and (
        not queue.active
        or queue.opened_at is not None
        or queue.morning_qr_closed_at is not None
    )


def refusal(day: date, queue=None, *, at: datetime | None = None) -> str | None:
    current = at or now()
    if day != current.date() or current.time() < START:
        if day < current.date():
            return "Срок действия напечатанного QR-кода истёк."
        return f"Запись откроется {day:%d.%m.%Y} в 07:00 по Ташкенту."
    if queue is not None and (queue.day != day or closed(queue)):
        return "Утренняя запись закрыта. Обратитесь в регистратуру."
    return None


def require_open_day(day: date) -> None:
    reason = refusal(day)
    if reason:
        raise ValueError(reason)


def admission_window(*, daily_queue, settings, morning: bool) -> OnlineAdmissionWindow:
    window = online_admission_window(daily_queue=daily_queue, settings=settings)
    if not morning:
        return window
    # Only posters use reception as cutoff. The underlying quota policy,
    # including the immutable v1 issuance counter, is unchanged.
    return OnlineAdmissionWindow(window.policy_version, START, None)
