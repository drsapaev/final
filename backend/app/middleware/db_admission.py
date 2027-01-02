"""Bound concurrent REST work before sync SQL can block the event loop."""

from contextlib import ExitStack
from contextvars import ContextVar
from time import monotonic

from anyio import CapacityLimiter, WouldBlock, fail_after
from anyio.lowlevel import RunVar
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

# AnyIO copies the request context to the sync cashier worker. The same
# budget covers both local permits and admission across API processes.
cashier_admission_deadline: ContextVar[float | None] = ContextVar(
    "cashier_admission_deadline", default=None
)


def _local_limit(slot: RunVar[CapacityLimiter], capacity: int) -> CapacityLimiter:
    limit = slot.get(None)
    if limit is None:
        limit = CapacityLimiter(capacity)
        slot.set(limit)
    return limit


class DatabaseAdmissionMiddleware:
    """Hold a permit until FastAPI finishes request-scoped session cleanup.

    Limiting just the auth query is insufficient: its Session can retain
    a checkout while awaiting the route, response or dependency finalizers.
    A synchronous checkout on the event loop would then prevent the very
    finalizers needed to free a connection. Use pure ASGI, not call_next.
    """

    def __init__(
        self, app: ASGIApp, *, prefix: str, capacity: int, wait_seconds: float
    ) -> None:
        self.app = app
        self._prefix = prefix.rstrip("/") + "/"
        self._health = self._prefix + "health"
        self._capacity = capacity
        self._wait_seconds = wait_seconds
        self._limit: RunVar[CapacityLimiter] = RunVar("rest_database_admission")
        payments = self._prefix + "cashier/payments"
        self._payment_paths = (payments, payments + "/grouped")
        self._payment_limit: RunVar[CapacityLimiter] = RunVar(
            "cashier_payment_admission"
        )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if (
            scope["type"] != "http"
            or not scope["path"].startswith(self._prefix)
            or scope["path"] in (self._health, self._health + "/detailed")
            or scope["method"] == "OPTIONS"
        ):
            await self.app(scope, receive, send)
            return

        limits = [_local_limit(self._limit, self._capacity)]
        checkout = scope["method"] == "POST" and scope["path"] in self._payment_paths
        if checkout:
            # Both routes contend for the same reconciliation row. Queue locally
            # before taking REST capacity or checking out a connection for auth.
            # PostgreSQL remains authoritative across workers and other writers.
            limits.insert(0, _local_limit(self._payment_limit, 1))

        with ExitStack() as held:
            if checkout:
                token = cashier_admission_deadline.set(
                    monotonic() + self._wait_seconds if self._wait_seconds else 0.0
                )
                held.callback(cashier_admission_deadline.reset, token)
            try:
                # Share one admission deadline. Never time out the transaction.
                with fail_after(self._wait_seconds or None):
                    for limit in limits:
                        if self._wait_seconds == 0:
                            limit.acquire_nowait()
                        else:
                            await limit.acquire()
                        held.callback(limit.release)
            except (TimeoutError, WouldBlock):
                pass
            else:
                await self.app(scope, receive, send)
                return

        response = JSONResponse(
            {"detail": "Service temporarily busy"},
            status_code=503,
            headers={"Retry-After": "1"},
        )
        await response(scope, receive, send)
