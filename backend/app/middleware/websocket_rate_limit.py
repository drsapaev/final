"""
Rate limiting middleware for WebSocket connections.

WSLIMIT-BE-001/002/003 (#4063): the limiter must distinguish connection
*attempts* from *live connections*. A connection token is returned by
``record_connection`` and must be passed back to ``remove_connection`` so a
disconnect removes exactly its own live slot. Attempt timestamps are kept
for the full minute window and are never deleted by a disconnect; live
connections are never aged out of the concurrent-per-IP cap just because
they are long-lived.
"""

import logging
from collections import defaultdict
from datetime import UTC, datetime, timedelta

logger = logging.getLogger(__name__)


class WebSocketRateLimiter:
    """Rate limiter for WebSocket connections."""

    def __init__(self):
        # Live connection tokens per IP. Values are the token assigned by
        # record_connection; they stay counted until that exact token is
        # removed, regardless of socket age.
        self.connections_per_ip: dict[str, set[int]] = defaultdict(set)
        # Connection attempt timestamps per IP, used only for the
        # new-connections-per-minute gate. Disconnects must not erase them.
        self.connection_timestamps: dict[str, list[datetime]] = defaultdict(list)

        # Rate limits
        self.max_connections_per_ip = 10  # Max 10 live connections per IP
        self.max_connections_per_minute = 5  # Max 5 new connections per minute per IP
        self.connection_timeout_seconds = 60  # Attempt window for the minute gate

        # Cleanup interval
        self.last_cleanup = datetime.now(UTC)
        self.cleanup_interval = timedelta(minutes=5)
        self._next_connection_token = 0

    def _cleanup_old_connections(self):
        """Drop attempt timestamps that no longer affect the minute gate.

        Live connections are intentionally NOT aged out here: a socket that
        has been open for hours still occupies one of the per-IP slots. The
        previous implementation recomputed the live count from timestamps
        older than five minutes, which let long-lived sockets escape the cap
        (WSLIMIT-BE-003).
        """
        now = datetime.now(UTC)
        if now - self.last_cleanup < self.cleanup_interval:
            return

        cutoff_time = now - timedelta(seconds=self.connection_timeout_seconds)

        for ip in list(self.connection_timestamps.keys()):
            self.connection_timestamps[ip] = [
                ts for ts in self.connection_timestamps[ip] if ts > cutoff_time
            ]
            if not self.connection_timestamps[ip]:
                del self.connection_timestamps[ip]

        self.last_cleanup = now

    def check_rate_limit(self, ip_address: str) -> tuple[bool, str]:
        """
        Check if IP address is within rate limits.

        Returns:
            (allowed, reason): Tuple of (bool, str)
        """
        self._cleanup_old_connections()

        # Check total live connections per IP. Long-lived sockets remain in
        # this set until their own token is removed.
        if (
            len(self.connections_per_ip.get(ip_address, ()))
            >= self.max_connections_per_ip
        ):
            logger.warning(
                "Rate limit exceeded: IP %s has too many connections", ip_address
            )
            return False, (
                f"Too many connections from this IP (max "
                f"{self.max_connections_per_ip})"
            )

        # Check connection attempts per minute. Attempt timestamps are kept
        # for the whole window even when the socket closes immediately.
        now = datetime.now(UTC)
        minute_ago = now - timedelta(minutes=1)

        recent_connections = [
            ts
            for ts in self.connection_timestamps.get(ip_address, ())
            if ts > minute_ago
        ]

        if len(recent_connections) >= self.max_connections_per_minute:
            logger.warning(
                "Rate limit exceeded: IP %s connected too frequently", ip_address
            )
            return False, (
                f"Too many connection attempts (max "
                f"{self.max_connections_per_minute} per minute)"
            )

        return True, ""

    def record_connection(self, ip_address: str) -> int:
        """Record a new live connection and return its removal token."""
        now = datetime.now(UTC)
        token = self._next_connection_token
        self._next_connection_token += 1
        self.connections_per_ip[ip_address].add(token)
        self.connection_timestamps[ip_address].append(now)
        return token

    def remove_connection(self, ip_address: str, token: int | None = None) -> None:
        """Remove exactly the live connection identified by ``token``.

        ``token=None`` intentionally removes nothing: a handshake that was
        rejected before ``record_connection`` must not decrement another
        session's live slot (WSLIMIT-BE-001). Attempt timestamps are left
        untouched so short connect/disconnect cycles still count toward the
        per-minute gate (WSLIMIT-BE-002).
        """
        if token is None:
            return
        tokens = self.connections_per_ip.get(ip_address)
        if not tokens:
            return
        tokens.discard(token)
        if not tokens:
            self.connections_per_ip.pop(ip_address, None)


# Global rate limiter instance
websocket_rate_limiter = WebSocketRateLimiter()
