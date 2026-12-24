"""Regressions for CONFIRMSEC-BE-001 (#4063).

The confirmation service must enforce its configured ``RATE_LIMITS`` instead
of returning ``allowed=True`` from the IP/patient helpers. Attempts are
consumed atomically at validation time so invalid-token brute force counts
against the IP budget too, and a tripped limit enters the configured cooldown.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta

import pytest

from app.services.confirmation_security import (
    ConfirmationRateLimitStore,
    ConfirmationSecurityService,
    RateLimitConfig,
)

pytestmark = pytest.mark.unit

CONFIG = RateLimitConfig(max_attempts=5, window_minutes=15, cooldown_minutes=30)


def test_sixth_attempt_from_same_ip_is_blocked() -> None:
    store = ConfirmationRateLimitStore()
    ip = "203.0.113.10"

    for _ in range(CONFIG.max_attempts):
        assert store.consume(f"ip:{ip}", "confirmation_attempt", CONFIG).allowed

    blocked = store.consume(f"ip:{ip}", "confirmation_attempt", CONFIG)
    assert blocked.allowed is False
    assert blocked.retry_after == CONFIG.cooldown_minutes * 60
    assert blocked.remaining_attempts == 0


def test_concurrent_consumers_cannot_oversubscribe_the_budget() -> None:
    store = ConfirmationRateLimitStore()

    def consume_one(_: int) -> bool:
        return store.consume("ip:203.0.113.15", "confirmation_attempt", CONFIG).allowed

    with ThreadPoolExecutor(max_workers=20) as pool:
        results = list(pool.map(consume_one, range(20)))

    assert sum(results) == CONFIG.max_attempts


def test_other_ip_keeps_its_own_budget() -> None:
    store = ConfirmationRateLimitStore()
    for _ in range(CONFIG.max_attempts):
        assert store.consume("ip:203.0.113.11", "confirmation_attempt", CONFIG).allowed

    assert store.consume("ip:203.0.113.12", "confirmation_attempt", CONFIG).allowed


def test_patient_scope_is_independent_of_ip_scope() -> None:
    store = ConfirmationRateLimitStore()
    for _ in range(CONFIG.max_attempts):
        assert store.consume("patient:42", "confirmation_attempt", CONFIG).allowed

    assert (
        store.consume("ip:203.0.113.13", "confirmation_attempt", CONFIG).allowed is True
    )
    assert store.consume("patient:42", "confirmation_attempt", CONFIG).allowed is False


def test_cooldown_expires_and_the_window_resets() -> None:
    store = ConfirmationRateLimitStore()
    started = datetime(2026, 1, 1, 12, 0, tzinfo=UTC)

    for _ in range(CONFIG.max_attempts):
        assert store.consume(
            "ip:203.0.113.14", "confirmation_attempt", CONFIG, now=started
        ).allowed

    blocked = store.consume(
        "ip:203.0.113.14", "confirmation_attempt", CONFIG, now=started
    )
    assert blocked.allowed is False

    still_blocked = store.consume(
        "ip:203.0.113.14",
        "confirmation_attempt",
        CONFIG,
        now=started + timedelta(minutes=29),
    )
    assert still_blocked.allowed is False
    assert still_blocked.retry_after is not None

    allowed = store.consume(
        "ip:203.0.113.14",
        "confirmation_attempt",
        CONFIG,
        now=started + timedelta(minutes=31),
    )
    assert allowed.allowed is True


def test_invalid_token_attempts_consume_the_ip_budget(db_session) -> None:
    service = ConfirmationSecurityService(db_session)
    ip = "203.0.113.20"

    for attempt in range(CONFIG.max_attempts):
        result = service.validate_confirmation_request(
            token=f"invalid-token-{attempt}",
            source_ip=ip,
            user_agent="TestAgent/1.0",
            channel="pwa",
        )
        assert result.allowed is False
        assert result.retry_after is None

    blocked = service.validate_confirmation_request(
        token="invalid-token-final",
        source_ip=ip,
        user_agent="TestAgent/1.0",
        channel="pwa",
    )
    assert blocked.allowed is False
    assert blocked.retry_after is not None
    assert blocked.retry_after > 0


def test_blocked_ip_cannot_validate_even_a_real_token(db_session, test_visit) -> None:
    service = ConfirmationSecurityService(db_session)
    ip = "203.0.113.21"

    for attempt in range(CONFIG.max_attempts):
        service.validate_confirmation_request(
            token=f"invalid-token-{attempt}",
            source_ip=ip,
            user_agent="TestAgent/1.0",
            channel="pwa",
        )

    blocked = service.validate_confirmation_request(
        token=test_visit.confirmation_token,
        source_ip=ip,
        user_agent="TestAgent/1.0",
        channel="pwa",
    )
    assert blocked.allowed is False
    assert blocked.retry_after is not None


def test_patient_budget_blocks_the_sixth_validation_without_ip(
    db_session, test_visit
) -> None:
    service = ConfirmationSecurityService(db_session)

    for _ in range(CONFIG.max_attempts):
        allowed = service.validate_confirmation_request(
            token=test_visit.confirmation_token,
            source_ip=None,
            user_agent="TestAgent/1.0",
            channel="telegram",
        )
        assert allowed.allowed is True

    blocked = service.validate_confirmation_request(
        token=test_visit.confirmation_token,
        source_ip=None,
        user_agent="TestAgent/1.0",
        channel="telegram",
    )
    assert blocked.allowed is False
    assert blocked.retry_after is not None
