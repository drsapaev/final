"""Regressions for audit findings WSLIMIT-BE-001/002/003 (#4063)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

from app.middleware.websocket_rate_limit import WebSocketRateLimiter


def _limiter() -> WebSocketRateLimiter:
    return WebSocketRateLimiter()


def test_rejected_handshake_does_not_release_another_live_slot() -> None:
    limiter = _limiter()
    ip = "203.0.113.10"

    first = limiter.record_connection(ip)
    assert first in limiter.connections_per_ip[ip]

    # A handshake rejected before record_connection passes token=None; the
    # old unconditional remove_connection(ip) removed the first live slot.
    limiter.remove_connection(ip)
    assert limiter.connections_per_ip[ip] == {first}

    second = limiter.record_connection(ip)
    limiter.remove_connection(ip, first)
    assert limiter.connections_per_ip[ip] == {second}


def test_disconnect_does_not_erase_the_attempt_window() -> None:
    limiter = _limiter()
    ip = "203.0.113.11"

    tokens = [limiter.record_connection(ip) for _ in range(5)]
    for token in tokens:
        limiter.remove_connection(ip, token)

    allowed, reason = limiter.check_rate_limit(ip)
    assert allowed is False
    assert "attempts" in reason

    # Once the attempts really age out of the minute window, a fresh
    # connection is allowed again.
    limiter.connection_timestamps[ip] = [
        datetime.now(UTC) - timedelta(seconds=61) for _ in range(5)
    ]
    limiter.last_cleanup = datetime.now(UTC) - timedelta(minutes=6)
    allowed, _ = limiter.check_rate_limit(ip)
    assert allowed is True


def test_long_lived_sockets_remain_in_the_concurrent_cap() -> None:
    limiter = _limiter()
    ip = "203.0.113.12"

    for _ in range(10):
        limiter.record_connection(ip)

    # Simulate the old five-minute cleanup boundary with old attempt stamps.
    # The live-token set must still enforce the ten-connection cap.
    limiter.connection_timestamps[ip] = [
        datetime.now(UTC) - timedelta(minutes=10) for _ in range(10)
    ]
    limiter.last_cleanup = datetime.now(UTC) - timedelta(minutes=6)

    allowed, reason = limiter.check_rate_limit(ip)
    assert allowed is False
    assert "Too many connections" in reason

    token = next(iter(limiter.connections_per_ip[ip]))
    limiter.remove_connection(ip, token)
    allowed, _ = limiter.check_rate_limit(ip)
    assert allowed is True
