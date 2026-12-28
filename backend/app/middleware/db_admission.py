"""Bound concurrent REST work before sync SQL can block the event loop."""

from anyio import CapacityLimiter, WouldBlock, fail_after
from anyio.lowlevel import RunVar
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send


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

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if (
            scope["type"] != "http"
            or not scope["path"].startswith(self._prefix)
            or scope["path"] in (self._health, self._health + "/detailed")
            or scope["method"] == "OPTIONS"
        ):
            await self.app(scope, receive, send)
            return

        limit = self._limit.get(None)
        if limit is None:
            limit = CapacityLimiter(self._capacity)
            self._limit.set(limit)
        try:
            if self._wait_seconds == 0:
                limit.acquire_nowait()
            else:
                with fail_after(self._wait_seconds):
                    await limit.acquire()
        except (TimeoutError, WouldBlock):
            response = JSONResponse(
                {"detail": "Service temporarily busy"},
                status_code=503,
                headers={"Retry-After": "1"},
            )
            await response(scope, receive, send)
            return

        try:
            await self.app(scope, receive, send)
        finally:
            limit.release()
