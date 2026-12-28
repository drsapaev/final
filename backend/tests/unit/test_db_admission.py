"""A burst must queue asynchronously before it can occupy all SQL checkouts."""

import asyncio

import pytest
from sqlalchemy import create_engine
from sqlalchemy.pool import QueuePool

from app.db import session
from app.middleware.db_admission import DatabaseAdmissionMiddleware

HTTP = {"type": "http", "path": "/api/v1/lab/templates", "method": "GET"}


def test_reserve_matches_configured_finite_postgres_pool(monkeypatch):
    monkeypatch.setattr(session, "DATABASE_URL", "postgresql+psycopg://localhost")
    opts = {"pool_size": 8, "max_overflow": 2, "pool_timeout": 60}
    monkeypatch.setattr(session, "_engine_kwargs", opts)
    assert session.rest_admission_limits() == (8, 60)
    opts.update(pool_size=1, max_overflow=0)
    assert session.rest_admission_limits() == (1, 60)
    opts.update(pool_size=0)
    assert session.rest_admission_limits() is None
    monkeypatch.setattr(session, "DATABASE_URL", "sqlite://")
    assert session.rest_admission_limits() is None


@pytest.mark.asyncio
async def test_burst_leaves_room_for_socket_until_http_cleanup():
    pool = create_engine(
        "sqlite://", poolclass=QueuePool, pool_size=3, max_overflow=0, pool_timeout=0
    )
    release = asyncio.Event()
    busy = asyncio.Event()
    visits = []

    async def app(scope, receive, send):
        if scope["type"] != "http" or scope["path"] != HTTP["path"]:
            with pool.connect():
                assert pool.pool.checkedout() == 3
            return
        with pool.connect():
            visits.append(scope["request"])
            if len(visits) == 2:
                busy.set()
            # The caller has already sent headers; get_db has not closed.
            await send({"type": "http.response.start", "status": 200})
            await release.wait()

    async def send(message):
        assert message["status"] == 200

    gate = DatabaseAdmissionMiddleware(
        app, prefix="/api/v1", capacity=2, wait_seconds=2
    )
    tasks = [
        asyncio.create_task(gate(dict(HTTP, request=i), None, send)) for i in range(17)
    ]
    try:
        await asyncio.wait_for(busy.wait(), 1)
        assert len(visits) == 2
        await gate({"type": "websocket"}, None, send)
        await gate(dict(HTTP, path="/api/v1/health"), None, send)
        await gate(dict(HTTP, path="/static/test"), None, send)
        release.set()
        await asyncio.gather(*tasks)
        assert sorted(visits) == list(range(17))
        assert pool.pool.checkedout() == 0
    finally:
        release.set()
        await asyncio.gather(*tasks, return_exceptions=True)
        pool.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize("timeout", [0, 0.02])
async def test_expired_waiter_never_runs_and_cancellation_returns_permit(timeout):
    active = asyncio.Event()
    calls = []
    responses = []

    async def app(scope, receive, send):
        calls.append(scope["request"])
        if len(calls) == 1:
            active.set()
            await asyncio.Event().wait()

    async def send(message):
        responses.append(message)

    gate = DatabaseAdmissionMiddleware(
        app, prefix="/api/v1", capacity=1, wait_seconds=timeout
    )
    first = asyncio.create_task(gate(dict(HTTP, request=1), None, send))
    await asyncio.wait_for(active.wait(), 1)
    # Separate task to model the competing request.
    await asyncio.create_task(gate(dict(HTTP, request=2), None, send))
    assert responses[0]["status"] == 503
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    await gate(dict(HTTP, request=3), None, send)
    assert calls == [1, 3]
