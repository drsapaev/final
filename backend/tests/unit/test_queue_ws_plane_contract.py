"""Contract regression coverage for the standalone queue WebSocket plane.

Audit PR #3961, round 35 (docs/audits/2026-11-09-queue-position-notifications-
source-review.md) — six source-observed defects on ``/ws/queue`` +
``WSManager``, one contract file:

- **QUEUEWSDISPATCH-BE-001 (P1/P2)** — ``broadcast_queue_update`` handed the
  result of a SYNCHRONOUS ``WSManager.broadcast`` (always ``None``) to
  ``asyncio.create_task`` — a guaranteed ``TypeError: a coroutine was
  expected`` on every queue mutation (join/call-next/no-show/restore …),
  surfacing as false broadcast errors in endpoint logs while the inner
  broadcast actually ran. The helper must schedule through the manager's own
  single dispatch layer and never wrap a sync result in ``create_task``.
- **QUEUEWSHANDSHAKE-BE-001 (P1/P2)** — the browser hook
  (``useQueueWebSocket.ts``) offers ``Sec-WebSocket-Protocol: bearer.<jwt>``;
  a bare ``accept()`` makes browsers abort the handshake. The success path
  must reuse the canonical ``accept_echoing_subprotocol``.
- **QUEUEWSAUTH-BE-001 (P1, conditional)** — ``TESTING=1`` bypassed JWT
  validation even when ``ENV=production``; the misconfigured combination
  turned the mounted stream anonymous. The bypass must be refused in
  production and kept for dev/test harnesses.
- **QUEUEWSAUTH-BE-002 (P1, conditional)** — revocation ran only for numeric
  ``sub`` subjects; a revoked (or bulk-invalidated) username-sub JWT kept
  passing. The validated subject must be resolved to a stable user BEFORE
  the blacklist (exact-jti + all-user sentinel) is applied.
- **QUEUEWSSCOPE-BE-001 (P1/P2)** — any authenticated user could subscribe
  to arbitrary caller-provided rooms. A Patient-role token must be closed
  with 1008 BEFORE the room subscription, mirroring the canonical
  authenticated-queue policy (``_has_department_access``).
- **QUEUEWSRELAY-BE-001 (P2)** — ``_send_one`` evicted the last dead socket
  of a room without unsubscribing Redis; dead-room handlers leaked. The
  cleanup must mirror ``disconnect()``.

Synthetic fixtures only: no real patient data, no network, no Redis, no
PostgreSQL. The RED-first state of each finding was captured on the pre-fix
source (see the fix PR's RED→GREEN transcript comment).
"""

from __future__ import annotations

import asyncio
import json
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import jwt
import pytest
from fastapi import WebSocketDisconnect

import app.api.v1.endpoints.websocket_auth as ws_auth_module
import app.ws.queue_ws as queue_ws
from app.models.clinic import Doctor
from app.models.online_queue import DailyQueue, OnlineQueueEntry
from app.models.patient import Patient
from app.models.user import User
from app.services.token_blacklist_service import TokenBlacklistService

_OFFERED = "bearer.SYNTHETIC-QUEUE-WS-JWT"
_ROOM = "specialist_7::2026-11-11"


class _FakeWebSocket:
    """Minimal WebSocket double for the ws_queue handler."""

    def __init__(
        self,
        headers: dict | None = None,
        fail_sends: bool = False,
        slow_first_receive: bool = False,
    ) -> None:
        self.headers = dict(headers or {})
        self.url = SimpleNamespace(path="/ws/queue", query="")
        self.query_params: dict = {}
        self.fail_sends = fail_sends
        self.sent: list[dict] = []
        self.closed: list[dict] = []
        self.accepted_subprotocol: str | None | object = "UNSET"
        self.receive_calls = 0
        self.slow_first_receive = slow_first_receive

    async def accept(self, subprotocol: str | None = None) -> None:
        self.accepted_subprotocol = subprotocol

    async def send_json(self, message: dict) -> None:
        if self.fail_sends:
            raise RuntimeError("synthetic dead socket")
        self.sent.append(message)

    async def send_text(self, message: str) -> None:
        self.sent.append(json.loads(message))

    async def close(self, code=None, reason=None) -> None:
        self.closed.append({"code": code, "reason": reason})

    async def receive_text(self) -> str:
        self.receive_calls += 1
        if self.slow_first_receive and self.receive_calls == 1:
            await asyncio.sleep(1)
        raise WebSocketDisconnect(code=1000)


class _FakeSession:
    def __init__(self) -> None:
        self.closed = False

    def close(self) -> None:
        self.closed = True


class _FakeSessionFactory:
    def __call__(self) -> _FakeSession:
        return _FakeSession()


def _stub_manager(monkeypatch: pytest.MonkeyPatch):
    manager = SimpleNamespace(connect=AsyncMock(), disconnect=Mock())
    monkeypatch.setattr(queue_ws, "ws_manager", manager)
    return manager


def _mint_jwt(*, sub, jti: str | None = "synthetic-jti") -> str:
    from app.core.config import settings

    now = datetime.now(timezone.utc)
    claims = {"sub": sub, "iat": now, "exp": now + timedelta(hours=1)}
    if jti is not None:
        claims["jti"] = jti
    return jwt.encode(
        claims,
        settings.SECRET_KEY,
        algorithm="HS256",
    )


def _stub_user_resolver(monkeypatch: pytest.MonkeyPatch, user) -> None:
    user.auth_epoch = 0
    monkeypatch.setattr(
        ws_auth_module, "_resolve_websocket_user", lambda payload, db: user
    )
    monkeypatch.setattr("app.db.session.SessionLocal", _FakeSessionFactory())


def _stub_blacklist(monkeypatch: pytest.MonkeyPatch, fake) -> None:
    def check(db, jti, user_id=None, *, auth_epoch=0):
        assert auth_epoch == 0
        return fake(db, jti, user_id=user_id)

    monkeypatch.setattr(
        TokenBlacklistService, "is_token_blacklisted", staticmethod(check)
    )


@pytest.fixture()
def fresh_manager():
    """Isolate the WSManager singleton: fresh rooms/handlers + fake bridge."""
    mgr = queue_ws.ws_manager
    saved = (mgr.rooms, mgr._redis_handlers, mgr._pubsub)
    mgr.rooms = defaultdict(set)
    mgr._redis_handlers = {}
    mgr._pubsub = SimpleNamespace(
        subscribe=AsyncMock(return_value=True),
        unsubscribe=AsyncMock(),
        publish=AsyncMock(),
    )
    yield mgr
    mgr.rooms, mgr._redis_handlers, mgr._pubsub = saved


# ---------------------------------------------------------------------------
# QUEUEWSDISPATCH-BE-001 — create_task(None) on every queue mutation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_broadcast_queue_update_inside_event_loop_does_not_raise(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[str, dict]] = []

    class FakeSyncManager:
        def broadcast(self, room, data):
            calls.append((room, data))

    monkeypatch.setattr(queue_ws, "ws_manager", FakeSyncManager())

    # Inside a running event loop (as from every FastAPI endpoint):
    # must not raise and must reach the manager exactly once.
    queue_ws.broadcast_queue_update(
        department="specialist_7",
        date="2026-11-11",
        event_type="queue_update",
        data={"action": "call_next", "entry_id": 123},
    )

    assert calls == [
        (
            _ROOM,
            {
                "type": "queue_update",
                "room": _ROOM,
                "data": {"action": "call_next", "entry_id": 123},
            },
        )
    ]


def test_broadcast_queue_update_without_event_loop_is_skipped(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[str, dict]] = []

    class FakeSyncManager:
        def broadcast(self, room, data):
            calls.append((room, data))

    monkeypatch.setattr(queue_ws, "ws_manager", FakeSyncManager())

    # Sync pytest context: no running event loop — must skip, not raise
    # (same effective behavior as the legacy no-loop path).
    queue_ws.broadcast_queue_update(
        department="specialist_7",
        date="2026-11-11",
        event_type="queue_update",
    )

    assert calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize("role", ["Admin", "Registrar"])
async def test_admin_and_registrar_websocket_call_is_rejected_before_broadcast(
    monkeypatch: pytest.MonkeyPatch, role: str
) -> None:
    websocket = _FakeWebSocket()
    broadcast = AsyncMock()
    monkeypatch.setattr(ws_auth_module, "_broadcast_patient_call", broadcast)
    actor = SimpleNamespace(id=9, username="synthetic-staff", role=role)

    await ws_auth_module._handle_authenticated_message(
        websocket,
        {"type": "call_patient", "patient_id": 77},
        actor,
        "specialist_4",
        "2026-11-11",
        db=None,
    )

    assert websocket.sent
    assert websocket.sent[-1] == {
        "type": "error",
        "message": "Недостаточно прав для вызова пациента",
    }
    broadcast.assert_not_awaited()


@pytest.mark.unit
def test_websocket_call_validation_requires_exact_doctor_queue_owner(
    db_session,
) -> None:
    from app.api.v1.endpoints.websocket_auth import _validate_patient_call

    owner = User(
        username="ws_queue_owner",
        email="ws_queue_owner@example.test",
        full_name="WS Queue Owner",
        hashed_password="x",
        role="Doctor",
        is_active=True,
    )
    caller = User(
        username="ws_queue_sibling",
        email="ws_queue_sibling@example.test",
        full_name="WS Queue Sibling",
        hashed_password="x",
        role="Doctor",
        is_active=True,
    )
    db_session.add_all([owner, caller])
    db_session.flush()
    owner_doctor = Doctor(user_id=owner.id, specialty="cardiology", active=True)
    caller_doctor = Doctor(user_id=caller.id, specialty="cardiology", active=True)
    db_session.add_all([owner_doctor, caller_doctor])
    patient = Patient(first_name="WS", last_name="Patient", phone="+998900000077")
    db_session.add(patient)
    db_session.flush()
    queue = DailyQueue(
        day=date(2026, 11, 11),
        specialist_id=owner_doctor.id,
        queue_tag="cardiology",
        active=True,
    )
    db_session.add(queue)
    db_session.flush()
    entry = OnlineQueueEntry(
        queue_id=queue.id,
        patient_id=patient.id,
        number=7,
        patient_name="Synthetic WS Patient",
        status="waiting",
        source="desk",
    )
    db_session.add(entry)
    db_session.flush()

    allowed, reason = _validate_patient_call(
        db_session,
        f"specialist_{owner_doctor.id}",
        "2026-11-11",
        patient.id,
        current_user=caller,
    )

    assert allowed is False
    assert reason
    db_session.refresh(entry)
    assert entry.status == "waiting"


# ---------------------------------------------------------------------------
# QUEUEWSHANDSHAKE-BE-001 — echo the offered Sec-WebSocket-Protocol
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_ws_queue_echoes_offered_bearer_subprotocol(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("TESTING", "1")
    monkeypatch.setenv("ENV", "dev")
    monkeypatch.setenv("CORS_DISABLE", "1")
    manager = _stub_manager(monkeypatch)
    ws = _FakeWebSocket(
        headers={
            "origin": "http://localhost:5173",
            "sec-websocket-protocol": _OFFERED,
        }
    )

    await asyncio.wait_for(
        queue_ws.ws_queue(ws, "specialist_7", "2026-11-11"), timeout=2
    )

    assert ws.accepted_subprotocol == _OFFERED
    assert ws.sent and ws.sent[0]["type"] == "queue.connected"
    manager.connect.assert_awaited_once_with(ws, _ROOM)
    manager.disconnect.assert_called_once_with(ws, _ROOM)


@pytest.mark.asyncio
async def test_ws_queue_plain_accept_when_nothing_offered(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("TESTING", "1")
    monkeypatch.setenv("ENV", "dev")
    monkeypatch.setenv("CORS_DISABLE", "1")
    manager = _stub_manager(monkeypatch)
    ws = _FakeWebSocket(headers={"origin": "http://localhost:5173"})

    await asyncio.wait_for(
        queue_ws.ws_queue(ws, "specialist_7", "2026-11-11"), timeout=2
    )

    assert ws.accepted_subprotocol is None
    manager.connect.assert_awaited_once_with(ws, _ROOM)


# ---------------------------------------------------------------------------
# QUEUEWSAUTH-BE-001 — TESTING=1 must not silence auth in production
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_testing_bypass_refused_in_production(
    prod_env, monkeypatch: pytest.MonkeyPatch
) -> None:
    # prod_env delenvs TESTING; the finding is exactly the misconfigured
    # combination ENV=production + TESTING=1 with no JWT.
    monkeypatch.setenv("TESTING", "1")
    manager = _stub_manager(monkeypatch)
    ws = _FakeWebSocket(headers={"origin": "http://localhost:5173"})

    await asyncio.wait_for(
        queue_ws.ws_queue(ws, "specialist_7", "2026-11-11"), timeout=2
    )

    manager.connect.assert_not_awaited()
    assert ws.closed and ws.closed[0]["code"] == 1008
    assert ws.sent and ws.sent[0]["reason"] == "Authentication required in production"


@pytest.mark.asyncio
async def test_testing_bypass_still_allows_dev_harness(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("TESTING", "1")
    monkeypatch.setenv("ENV", "dev")
    monkeypatch.setenv("CORS_DISABLE", "1")
    manager = _stub_manager(monkeypatch)
    ws = _FakeWebSocket(headers={"origin": "http://localhost:5173"})

    await asyncio.wait_for(
        queue_ws.ws_queue(ws, "specialist_7", "2026-11-11"), timeout=2
    )

    manager.connect.assert_awaited_once_with(ws, _ROOM)


# ---------------------------------------------------------------------------
# QUEUEWSAUTH-BE-002 — numeric-sub revocation reaches the blacklist
# ---------------------------------------------------------------------------


def test_numeric_sub_revoked_jti_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TESTING", raising=False)
    monkeypatch.setenv("ENV", "dev")
    calls: list[tuple[str, int | None]] = []

    def fake_blacklist(db, jti, user_id=None):
        calls.append((jti, user_id))
        return jti == "syn-revoked-jti"

    _stub_blacklist(monkeypatch, fake_blacklist)
    _stub_user_resolver(
        monkeypatch, SimpleNamespace(id=7, role="Doctor", username="synthetic-staff")
    )

    token = _mint_jwt(sub="7", jti="syn-revoked-jti")
    assert queue_ws._auth_ok({"authorization": f"Bearer {token}"}, None) is False
    # Revocation must run for the resolved stable user id.
    assert calls == [("syn-revoked-jti", 7)]


def test_numeric_sub_all_user_sentinel_rejected(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("TESTING", raising=False)
    monkeypatch.setenv("ENV", "dev")

    calls: list[tuple[str, int | None]] = []

    def fake_blacklist(db, jti, user_id=None):
        calls.append((jti, user_id))
        # The all_user_tokens sentinel for user 7 is active; the fresh jti
        # itself is NOT individually revoked.
        return user_id == 7

    _stub_blacklist(monkeypatch, fake_blacklist)
    _stub_user_resolver(
        monkeypatch, SimpleNamespace(id=7, role="Doctor", username="synthetic-staff")
    )

    token = _mint_jwt(sub="7", jti="syn-fresh-jti")
    assert queue_ws._auth_ok({"authorization": f"Bearer {token}"}, None) is False
    assert calls == [("syn-fresh-jti", 7)]


def test_numeric_sub_without_jti_still_checks_all_user_sentinel(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("TESTING", raising=False)
    monkeypatch.setenv("ENV", "dev")
    blacklist_calls: list[tuple[str, int | None]] = []

    def fake_blacklist(db, jti, user_id=None):
        blacklist_calls.append((jti, user_id))
        return user_id == 7

    _stub_blacklist(monkeypatch, fake_blacklist)
    _stub_user_resolver(
        monkeypatch, SimpleNamespace(id=7, role="Doctor", username="synthetic-staff")
    )

    token = _mint_jwt(sub="7", jti=None)
    assert queue_ws._auth_ok({"authorization": f"Bearer {token}"}, None) is False
    assert blacklist_calls == [("", 7)]


def test_numeric_sub_unrevoked_accepted(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TESTING", raising=False)
    monkeypatch.setenv("ENV", "dev")

    _stub_blacklist(monkeypatch, lambda db, jti, user_id=None: False)
    _stub_user_resolver(
        monkeypatch, SimpleNamespace(id=7, role="Doctor", username="synthetic-staff")
    )

    token = _mint_jwt(sub="7", jti="syn-clean-jti")
    assert queue_ws._auth_ok({"authorization": f"Bearer {token}"}, None) is True


def test_username_only_sub_is_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TESTING", raising=False)
    monkeypatch.setenv("ENV", "dev")
    calls = []
    _stub_blacklist(monkeypatch, lambda db, jti, user_id=None: calls.append(user_id))
    _stub_user_resolver(
        monkeypatch, SimpleNamespace(id=7, role="Doctor", username="synthetic-staff")
    )
    token = _mint_jwt(sub="synthetic-staff")
    assert queue_ws._auth_ok({"authorization": f"Bearer {token}"}, None) is False
    assert calls == []


# ---------------------------------------------------------------------------
# QUEUEWSSCOPE-BE-001 — role gate before the room subscription
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_patient_role_cannot_subscribe_to_queue_room(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("TESTING", raising=False)
    monkeypatch.setenv("ENV", "dev")
    monkeypatch.setenv("CORS_DISABLE", "1")
    _stub_blacklist(monkeypatch, lambda db, jti, user_id=None: False)
    _stub_user_resolver(
        monkeypatch, SimpleNamespace(id=9, role="Patient", username="syn-patient")
    )
    manager = _stub_manager(monkeypatch)
    token = _mint_jwt(sub="9", jti="syn-patient-jti")
    ws = _FakeWebSocket(
        headers={"origin": "http://localhost:5173", "authorization": f"Bearer {token}"}
    )

    await asyncio.wait_for(
        queue_ws.ws_queue(ws, "specialist_7", "2026-11-11"), timeout=2
    )

    manager.connect.assert_not_awaited()
    assert ws.closed and ws.closed[0]["code"] == 1008
    assert ws.sent and "queue room" in ws.sent[0]["reason"]
    assert ws.receive_calls == 0


@pytest.mark.asyncio
async def test_staff_role_can_subscribe(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TESTING", raising=False)
    monkeypatch.setenv("ENV", "dev")
    monkeypatch.setenv("CORS_DISABLE", "1")
    _stub_blacklist(monkeypatch, lambda db, jti, user_id=None: False)
    _stub_user_resolver(
        monkeypatch,
        SimpleNamespace(id=11, role="Registrar", username="syn-registrar"),
    )
    manager = _stub_manager(monkeypatch)
    token = _mint_jwt(sub="11", jti="syn-registrar-jti")
    ws = _FakeWebSocket(
        headers={"origin": "http://localhost:5173", "authorization": f"Bearer {token}"}
    )

    await asyncio.wait_for(
        queue_ws.ws_queue(ws, "specialist_7", "2026-11-11"), timeout=2
    )

    manager.connect.assert_awaited_once_with(ws, _ROOM)
    assert ws.sent and ws.sent[0]["type"] == "queue.connected"


# ---------------------------------------------------------------------------
# WS-POSTMERGE-03 — doctor ownership binds the client-named room
# ---------------------------------------------------------------------------


def _stub_doctor_resolver(monkeypatch: pytest.MonkeyPatch, doctor) -> None:
    monkeypatch.setattr(
        ws_auth_module, "_resolve_doctor_for_user", lambda db, user: doctor
    )


@pytest.mark.asyncio
async def test_doctor_joins_only_own_specialist_room(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A Doctor principal owns rooms through its own doctors.id (SSOT)."""
    monkeypatch.delenv("TESTING", raising=False)
    monkeypatch.setenv("ENV", "dev")
    monkeypatch.setenv("CORS_DISABLE", "1")
    _stub_blacklist(monkeypatch, lambda db, jti, user_id=None: False)
    _stub_user_resolver(
        monkeypatch, SimpleNamespace(id=17, role="Doctor", username="syn-doctor")
    )
    _stub_doctor_resolver(
        monkeypatch, SimpleNamespace(id=7, specialty="cardio", department=None)
    )
    manager = _stub_manager(monkeypatch)
    token = _mint_jwt(sub="17", jti="syn-doctor-jti")
    ws = _FakeWebSocket(
        headers={"origin": "http://localhost:5173", "authorization": f"Bearer {token}"}
    )

    await asyncio.wait_for(
        queue_ws.ws_queue(ws, "specialist_7", "2026-11-11"), timeout=2
    )

    manager.connect.assert_awaited_once_with(ws, _ROOM)
    assert ws.sent and ws.sent[0]["type"] == "queue.connected"


@pytest.mark.asyncio
async def test_doctor_denied_foreign_specialist_room(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """P1 fail-first: no doctor may join another physician's room."""
    monkeypatch.delenv("TESTING", raising=False)
    monkeypatch.setenv("ENV", "dev")
    monkeypatch.setenv("CORS_DISABLE", "1")
    _stub_blacklist(monkeypatch, lambda db, jti, user_id=None: False)
    _stub_user_resolver(
        monkeypatch, SimpleNamespace(id=17, role="Doctor", username="syn-doctor")
    )
    _stub_doctor_resolver(
        monkeypatch, SimpleNamespace(id=73, specialty="derma", department=None)
    )
    manager = _stub_manager(monkeypatch)
    token = _mint_jwt(sub="17", jti="syn-doctor-jti")
    ws = _FakeWebSocket(
        headers={"origin": "http://localhost:5173", "authorization": f"Bearer {token}"}
    )

    await asyncio.wait_for(
        queue_ws.ws_queue(ws, "specialist_8", "2026-11-11"), timeout=2
    )

    manager.connect.assert_not_awaited()
    assert ws.closed and ws.closed[0]["code"] == 1008
    assert ws.sent and "queue room" in ws.sent[0]["reason"]
    assert ws.receive_calls == 0


@pytest.mark.asyncio
async def test_doctor_denied_foreign_department_name_room(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Department-name rooms require the principal's own key/specialty."""
    monkeypatch.delenv("TESTING", raising=False)
    monkeypatch.setenv("ENV", "dev")
    monkeypatch.setenv("CORS_DISABLE", "1")
    _stub_blacklist(monkeypatch, lambda db, jti, user_id=None: False)
    _stub_user_resolver(
        monkeypatch, SimpleNamespace(id=17, role="Doctor", username="syn-doctor")
    )
    _stub_doctor_resolver(
        monkeypatch,
        SimpleNamespace(
            id=73,
            specialty="derma",
            department=SimpleNamespace(key="dermatology"),
        ),
    )
    manager = _stub_manager(monkeypatch)
    token = _mint_jwt(sub="17", jti="syn-doctor-jti")
    ws = _FakeWebSocket(
        headers={"origin": "http://localhost:5173", "authorization": f"Bearer {token}"}
    )

    await asyncio.wait_for(queue_ws.ws_queue(ws, "cardiology", "2026-11-11"), timeout=2)

    manager.connect.assert_not_awaited()
    assert ws.closed and ws.closed[0]["code"] == 1008
    assert ws.sent and "queue room" in ws.sent[0]["reason"]


@pytest.mark.asyncio
async def test_established_queue_socket_closes_when_authorization_is_revoked(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("TESTING", raising=False)
    monkeypatch.setenv("ENV", "dev")
    monkeypatch.setenv("CORS_DISABLE", "1")
    # A receive timeout must trigger revalidation even on coarse monotonic clocks.
    monkeypatch.setattr(ws_auth_module, "QUEUE_WS_AUTH_RECHECK_SECONDS", 0.0)
    calls = 0
    principal = SimpleNamespace(id=11, role="Registrar", username="syn-registrar")

    def auth_on_handshake_then_revoke(headers, token):
        nonlocal calls
        calls += 1
        return principal if calls == 1 else None

    monkeypatch.setattr(queue_ws, "_resolve_ws_auth", auth_on_handshake_then_revoke)
    manager = _stub_manager(monkeypatch)
    ws = _FakeWebSocket(
        headers={"origin": "http://localhost:5173"}, slow_first_receive=True
    )

    await asyncio.wait_for(
        queue_ws.ws_queue(ws, "specialist_7", "2026-11-11"), timeout=2
    )

    manager.connect.assert_awaited_once_with(ws, _ROOM)
    manager.disconnect.assert_called_once_with(ws, _ROOM)
    assert calls == 2
    assert ws.closed and ws.closed[-1]["code"] == 1008


# ---------------------------------------------------------------------------
# QUEUEWSRELAY-BE-001 — dead-room Redis unsubscribe on send-failure eviction
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_dead_last_socket_unsubscribes_empty_room(
    fresh_manager,
) -> None:
    dead = _FakeWebSocket(fail_sends=True)
    await fresh_manager.connect(dead, _ROOM)
    fresh_manager._pubsub.subscribe.assert_awaited_once()

    await fresh_manager._send_one(dead, {"type": "queue_update"})

    assert _ROOM not in fresh_manager.rooms
    # Let the scheduled cleanup task run.
    await asyncio.sleep(0)
    fresh_manager._pubsub.unsubscribe.assert_awaited_once()
    assert _ROOM not in fresh_manager._redis_handlers


@pytest.mark.asyncio
async def test_send_failure_keeps_room_while_other_subscribers_remain(
    fresh_manager,
) -> None:
    live = _FakeWebSocket()
    dead = _FakeWebSocket(fail_sends=True)
    await fresh_manager.connect(live, _ROOM)
    await fresh_manager.connect(dead, _ROOM)
    # One Redis handler for the room, registered on the first subscribe.
    fresh_manager._pubsub.subscribe.assert_awaited_once()

    await fresh_manager._send_one(dead, {"type": "queue_update"})

    assert _ROOM in fresh_manager.rooms
    await asyncio.sleep(0)
    fresh_manager._pubsub.unsubscribe.assert_not_awaited()
