"""A burst must queue asynchronously before it can occupy all SQL checkouts."""

import asyncio
import math

import pytest
from anyio import current_effective_deadline, wait_all_tasks_blocked
from sqlalchemy import create_engine
from sqlalchemy.pool import QueuePool

from app.db import session
from app.middleware import db_admission
from app.middleware.db_admission import DatabaseAdmissionMiddleware

HTTP = {"type": "http", "path": "/api/v1/lab/templates", "method": "GET"}
SINGLE = dict(HTTP, path="/api/v1/cashier/payments", method="POST")
GROUPED = dict(SINGLE, path=SINGLE["path"] + "/grouped")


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


@pytest.mark.asyncio
@pytest.mark.parametrize(("first", "other"), [(SINGLE, GROUPED), (GROUPED, SINGLE)])
async def test_checkout_waiters_leave_rest_capacity_for_unrelated_work(first, other):
    entered = []
    release = asyncio.Event()

    async def app(scope, receive, send):
        entered.append(scope["request"])
        if scope["request"] == "active":
            await release.wait()

    gate = DatabaseAdmissionMiddleware(
        app, prefix="/api/v1", capacity=2, wait_seconds=5
    )

    def submit(scope, request):
        return asyncio.create_task(gate(dict(scope, request=request), None, None))

    active = submit(first, "active")
    tasks = [active]
    try:
        await wait_all_tasks_blocked()
        cancelled = submit(first, "cancelled")
        waiter = submit(other, "queued")
        tasks.extend((cancelled, waiter))
        await wait_all_tasks_blocked()
        assert entered == ["active"]
        # Two waiting writers must not consume even the second REST permit.
        for scope in (
            dict(SINGLE, method="GET"),
            dict(SINGLE, path=SINGLE["path"] + "/12/refund"),
            dict(SINGLE, path="/api/v1/registrar/cart"),
        ):
            await asyncio.wait_for(gate(dict(scope, request="other"), None, None), 2)
        assert entered == ["active", "other", "other", "other"]

        separate_app = DatabaseAdmissionMiddleware(
            app, prefix="/api/v1", capacity=2, wait_seconds=0
        )
        await separate_app(dict(other, request="separate"), None, None)
        assert entered[-1] == "separate"
        cancelled.cancel()
        with pytest.raises(asyncio.CancelledError):
            await cancelled
        assert not waiter.done()
        release.set()
        await asyncio.gather(active, waiter)
        assert entered[4:] == ["separate", "queued"]
    finally:
        release.set()
        await asyncio.gather(*tasks, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", ["rest", "running"])
async def test_cancel_after_checkout_admission_returns_all_held_permits(stage):
    calls = []

    async def app(scope, receive, send):
        calls.append(scope["request"])
        if scope["request"] != "next":
            await asyncio.Event().wait()

    gate = DatabaseAdmissionMiddleware(
        app, prefix="/api/v1", capacity=1, wait_seconds=5
    )
    tasks = []
    try:
        if stage == "rest":
            tasks.append(
                asyncio.create_task(gate(dict(HTTP, request="read"), None, None))
            )
            await wait_all_tasks_blocked()
        payment = asyncio.create_task(gate(dict(SINGLE, request="pay"), None, None))
        tasks.append(payment)
        await wait_all_tasks_blocked()
        assert calls == (["read"] if stage == "rest" else ["pay"])
        payment.cancel()
        with pytest.raises(asyncio.CancelledError):
            await payment
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
    await asyncio.wait_for(gate(dict(GROUPED, request="next"), None, None), 2)
    assert calls[-1] == "next"


@pytest.mark.asyncio
@pytest.mark.parametrize("timeout", [0, 0.02])
@pytest.mark.parametrize("blocker", [HTTP, SINGLE])
async def test_expired_checkout_wait_cannot_charge_or_leak_a_permit(timeout, blocker):
    calls, responses = [], []
    release = asyncio.Event()

    async def app(scope, receive, send):
        calls.append(scope["request"])
        if scope["request"] == "active":
            await release.wait()

    async def send(message):
        responses.append(message)

    gate = DatabaseAdmissionMiddleware(
        app,
        prefix="/api/v1",
        capacity=1 if blocker is HTTP else 2,
        wait_seconds=timeout,
    )
    active = asyncio.create_task(gate(dict(blocker, request="active"), None, send))
    try:
        await wait_all_tasks_blocked()
        await gate(dict(GROUPED, request="expired"), None, send)
        assert len(responses) == 2
        assert responses[0]["status"] == 503
        assert (b"retry-after", b"1") in responses[0]["headers"]
        assert responses[1]["body"] == b'{"detail":"Service temporarily busy"}'
    finally:
        release.set()
        await active
    await gate(dict(SINGLE, request="next"), None, send)
    assert calls == ["active", "next"]


@pytest.mark.asyncio
async def test_both_checkout_permits_share_one_deadline_and_release_in_reverse(
    monkeypatch,
):
    actions = []
    outer_deadline = current_effective_deadline()

    class Probe:
        def __init__(self, capacity):
            self.capacity = capacity

        async def acquire(self):
            actions.append((self.capacity, current_effective_deadline()))

        def release(self):
            actions.append(-self.capacity)

    async def app(scope, receive, send):
        assert current_effective_deadline() == outer_deadline
        deadline = db_admission.cashier_admission_deadline.get()
        assert deadline is not None and math.isfinite(deadline)
        assert await asyncio.to_thread(db_admission.cashier_admission_deadline.get) == deadline
        raise TimeoutError("application timeout")

    monkeypatch.setattr(db_admission, "CapacityLimiter", Probe)
    gate = DatabaseAdmissionMiddleware(
        app, prefix="/custom/", capacity=8, wait_seconds=5
    )
    with pytest.raises(TimeoutError, match="application timeout"):
        await gate(dict(SINGLE, path="/custom/cashier/payments"), None, None)
    assert db_admission.cashier_admission_deadline.get() is None
    deadline = actions[0][1]
    assert math.isfinite(deadline)
    assert actions == [(1, deadline), (8, deadline), -8, -1]
