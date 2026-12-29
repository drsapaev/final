"""WS-POSTMERGE-04/05: legacy /ws-auth queue endpoints — real join, canonical room, RBAC, pool hygiene, call validation.

The legacy mounted routes ``/api/v1/ws-auth/ws/queue/auth`` and
``/api/v1/ws-auth/ws/queue/optional-auth`` (``websocket_auth.py``) had four
source-confirmed defects (WS-POSTMERGE-04):

1. ``ws_manager.connect(websocket, room)`` was called WITHOUT ``await`` —
   the accepted socket never entered the manager room and could not
   receive queue broadcasts (coroutine-never-awaited).
2. They built ``room = f"{department}:{date}"`` (single colon) while the
   active queue plane and every broadcaster use the canonical
   ``f"{department}::{date}"`` (double colon) — even a fixed ``await``
   would subscribe to a dead room.
3. ``_broadcast_patient_call`` executed ``await ws_manager.broadcast(...)``
   although ``WSManager.broadcast`` is a SYNCHRONOUS dispatcher — a
   guaranteed ``TypeError`` once an authorized ``call_patient`` message
   arrived.
4. ``ws_queue_optional_auth`` authenticated any active JWT but never
   invoked ``_has_department_access`` — a latent RBAC trap: repairing the
   ``await`` without RBAC would subscribe Patients/foreign specialists to
   caller-selected rooms.

Round 39 added three more candidates against the repaired transport
(audit IDs LEGACYWSPOOL-BE-001 / LEGACYWSCALL-BE-001 / WSHELPER-FE-001):

5. **LEGACYWSPOOL-BE-001 (P1 conditional)** — the handshake ``SessionLocal()``
   was held for the whole WS lifetime, pinning one PostgreSQL pool
   connection per connected staff client (pool defaults 8+2).
6. **LEGACYWSCALL-BE-001 (P2)** — ``call_patient`` forwarded ARBITRARY
   patient ids to the broadcast; the queue SSOT is now consulted (numeric
   id, ISO date, queue scope of the room, ``waiting`` entry) with a
   short-lived session before relaying.
7. **WSHELPER-FE-001 (P2, latent, backend half)** — the endpoints required
   the ``?token=`` query and used a bare ``accept()``; a browser offering
   the ``bearer.<jwt>`` subprotocol could never complete the handshake.
   Tokens now resolve through the canonical ``extract_ws_token`` and the
   offered subprotocol is echoed.

The tests authenticate with REAL JWTs through the real endpoint flow; the
JWT subject resolution, the doctor-ownership SSOT and the token blacklist
are stubbed with synthetic principals (same pattern as
``test_queue_ws_plane_contract.py``), and the WSManager singleton is
isolated with a fake pubsub bridge. Queue-entry validation runs real
queries against the per-test sqlite engine. No patient data is involved.
"""

from __future__ import annotations

import asyncio
import time
from collections import defaultdict
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import jwt
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

import app.api.v1.endpoints.websocket_auth as ws_auth
from app.middleware.websocket_rate_limit import websocket_rate_limiter
from app.services.token_blacklist_service import TokenBlacklistService
from app.ws.queue_ws import ws_manager

_DATE = "2026-11-12"


# ---------------------------------------------------------------------------
# Isolation + stubbing helpers
# ---------------------------------------------------------------------------


@pytest.fixture()
def isolated_plane():
    """Fresh WSManager room state + fake pubsub bridge + clean rate limiter."""
    saved_rooms = ws_manager.rooms
    saved_handlers = ws_manager._redis_handlers
    saved_pubsub = ws_manager._pubsub
    saved_connections = dict(websocket_rate_limiter.connections_per_ip)
    saved_timestamps = dict(websocket_rate_limiter.connection_timestamps)

    ws_manager.rooms = defaultdict(set)
    ws_manager._redis_handlers = {}
    ws_manager._pubsub = SimpleNamespace(
        subscribe=AsyncMock(return_value=True),
        unsubscribe=AsyncMock(),
        publish=AsyncMock(),
    )
    websocket_rate_limiter.connections_per_ip.clear()
    websocket_rate_limiter.connection_timestamps.clear()

    yield ws_manager

    ws_manager.rooms = saved_rooms
    ws_manager._redis_handlers = saved_handlers
    ws_manager._pubsub = saved_pubsub
    websocket_rate_limiter.connections_per_ip.clear()
    websocket_rate_limiter.connection_timestamps.clear()
    websocket_rate_limiter.connections_per_ip.update(saved_connections)
    websocket_rate_limiter.connection_timestamps.update(saved_timestamps)


def _mint_jwt(*, sub: str, jti: str = "synthetic-legacy-jti") -> str:
    from app.core.config import settings

    now = datetime.now(UTC)
    return jwt.encode(
        {"sub": sub, "jti": jti, "iat": now, "exp": now + timedelta(hours=1)},
        settings.SECRET_KEY,
        algorithm="HS256",
    )


def _stub_auth(
    monkeypatch: pytest.MonkeyPatch,
    user: SimpleNamespace,
    doctor: SimpleNamespace | None,
) -> None:
    """Resolve any JWT to ``user`` and any user to ``doctor`` (synthetic)."""
    user.auth_epoch = 0
    monkeypatch.setattr(ws_auth, "_resolve_websocket_user", lambda payload, db: user)
    monkeypatch.setattr(ws_auth, "_resolve_doctor_for_user", lambda db, u: doctor)
    monkeypatch.setattr(
        TokenBlacklistService,
        "is_token_blacklisted",
        staticmethod(lambda db, jti, user_id=None, *, auth_epoch=0: False),
    )


def _doctor_user(user_id: int = 100) -> SimpleNamespace:
    return SimpleNamespace(id=user_id, username="synthetic-doctor", role="Doctor")


def _doctor_row(doctor_id: int = 7) -> SimpleNamespace:
    return SimpleNamespace(id=doctor_id, specialty="cardio", department=None)


# ---------------------------------------------------------------------------
# LEGACYWSPOOL-BE-001 / LEGACYWSCALL-BE-001 helpers: real SSOT sessions
# ---------------------------------------------------------------------------


@pytest.fixture()
def call_room(monkeypatch, db_session, test_doctor, test_patient):
    """Run the handler's short-lived sessions inside the test transaction.

    Handshake stubs alone do not establish call ownership. The validation
    query must see the active doctor linked to the authenticated user.
    """
    from datetime import date as date_type

    from sqlalchemy.orm import sessionmaker

    from app.models.online_queue import DailyQueue, OnlineQueueEntry

    monkeypatch.setattr(
        ws_auth,
        "SessionLocal",
        sessionmaker(
            bind=db_session.get_bind(), join_transaction_mode="create_savepoint"
        ),
    )
    user = _doctor_user(test_doctor.user_id)
    _stub_auth(monkeypatch, user, _doctor_row(test_doctor.id))
    department = f"specialist_{test_doctor.id}"

    def seed(*, status="waiting", owner_id=None):
        queue = DailyQueue(
            day=date_type.fromisoformat(_DATE),
            specialist_id=test_doctor.id if owner_id is None else owner_id,
            active=True,
        )
        db_session.add(queue)
        db_session.flush()
        db_session.add(
            OnlineQueueEntry(
                queue_id=queue.id, number=1, patient_id=test_patient.id, status=status
            )
        )
        db_session.flush()

    return SimpleNamespace(
        seed=seed,
        room=f"{department}::{_DATE}",
        url=f"/api/v1/ws-auth/ws/queue/auth?department={department}&date={_DATE}",
        user_id=user.id,
        patient_id=str(test_patient.id),
    )


def test_legacy_session_released_before_receive_loop(
    client: TestClient, isolated_plane, monkeypatch: pytest.MonkeyPatch
):
    """LEGACYWSPOOL-BE-001 (P1 conditional): no pool connection is held for
    the WS lifetime — the handshake session is closed BEFORE the receive
    loop starts (asserted while the socket is still connected)."""
    from unittest.mock import MagicMock

    fake_session = MagicMock()
    captured: list[object] = []

    def _factory():
        captured.append(fake_session)
        return fake_session

    _stub_auth(monkeypatch, _doctor_user(), _doctor_row(doctor_id=7))
    monkeypatch.setattr(ws_auth, "SessionLocal", _factory)

    token = _mint_jwt(sub="100")
    room = f"specialist_7::{_DATE}"

    with client.websocket_connect(
        f"/api/v1/ws-auth/ws/queue/auth?department=specialist_7&date={_DATE}&token={token}"
    ) as ws:
        assert _wait_for_room(room)
        assert fake_session.close.called, (
            "the handshake SessionLocal() connection is still checked out "
            "while the socket is connected — pool starvation risk"
        )

    # One session per handshake, no per-message re-open on the stub path.
    assert len(captured) == 1


def test_authenticated_endpoint_accepts_subprotocol_token(
    client: TestClient, isolated_plane, monkeypatch: pytest.MonkeyPatch
):
    """WSHELPER-FE-001 backend half: bearer subprotocol + echoing accept.

    The endpoint previously required the ?token= query parameter and used a
    bare accept() — a browser offering Sec-WebSocket-Protocol could never
    complete the handshake.
    """
    _stub_auth(monkeypatch, _doctor_user(), _doctor_row(doctor_id=7))
    token = _mint_jwt(sub="100")
    room = f"specialist_7::{_DATE}"

    with client.websocket_connect(
        f"/api/v1/ws-auth/ws/queue/auth?department=specialist_7&date={_DATE}",
        subprotocols=[f"bearer.{token}"],
    ) as ws:
        assert _wait_for_room(room)
        accepted = getattr(ws, "accepted_subprotocol", None)
        assert accepted == f"bearer.{token}"


def test_optional_auth_accepts_subprotocol_token(
    client: TestClient, isolated_plane, monkeypatch: pytest.MonkeyPatch
):
    _stub_auth(monkeypatch, _doctor_user(user_id=101), _doctor_row(doctor_id=73))
    token = _mint_jwt(sub="101")
    room = f"specialist_73::{_DATE}"

    with client.websocket_connect(
        f"/api/v1/ws-auth/ws/queue/optional-auth?department=specialist_73&date={_DATE}",
        subprotocols=[f"bearer.{token}"],
    ) as ws:
        assert _wait_for_room(room)
        accepted = getattr(ws, "accepted_subprotocol", None)
        assert accepted == f"bearer.{token}"


def _wait_for_room(room: str, timeout: float = 2.0) -> bool:
    """Poll for server-side room registration (runs on the app loop)."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if room in ws_manager.rooms:
            return True
        time.sleep(0.01)
    return False


# ---------------------------------------------------------------------------
# /ws-auth/ws/queue/auth — join + canonical room + delivery
# ---------------------------------------------------------------------------


def test_authenticated_legacy_endpoint_joins_canonical_room(
    client: TestClient, isolated_plane, monkeypatch: pytest.MonkeyPatch
):
    _stub_auth(monkeypatch, _doctor_user(), _doctor_row(doctor_id=7))
    token = _mint_jwt(sub="100")
    room = f"specialist_7::{_DATE}"

    with client.websocket_connect(
        f"/api/v1/ws-auth/ws/queue/auth?department=specialist_7&date={_DATE}&token={token}"
    ) as ws:
        assert _wait_for_room(room), (
            "accepted socket never joined the canonical room — "
            "ws_manager.connect is not awaited or the room name is not canonical"
        )


def test_authenticated_legacy_endpoint_wrong_room_never_joined(
    client: TestClient, isolated_plane, monkeypatch: pytest.MonkeyPatch
):
    # The legacy single-colon room must NOT be subscribed: broadcasts use
    # the canonical double-colon identity only.
    _stub_auth(monkeypatch, _doctor_user(), _doctor_row(doctor_id=7))
    token = _mint_jwt(sub="100")

    with client.websocket_connect(
        f"/api/v1/ws-auth/ws/queue/auth?department=specialist_7&date={_DATE}&token={token}"
    ) as ws:
        time.sleep(0.15)
        assert f"specialist_7:{_DATE}" not in ws_manager.rooms


def test_call_patient_seeded_waiting_entry_broadcasts(
    client: TestClient, isolated_plane, call_room
):
    """A real waiting entry in the caller's own queue reaches both members."""
    call_room.seed()
    token = _mint_jwt(sub=str(call_room.user_id))
    url = f"{call_room.url}&token={token}"
    with client.websocket_connect(url) as ws_a, client.websocket_connect(url) as ws_b:
        assert _wait_for_room(call_room.room)
        ws_a.send_json({"type": "call_patient", "patient_id": call_room.patient_id})
        for ws in (ws_a, ws_b):
            msg = ws.receive_json()
            assert msg.get("type") == "patient_called"
            assert msg.get("patient_id") == call_room.patient_id
            assert msg.get("caller") == "synthetic-doctor"


def test_call_patient_rejects_unseeded_synthetic_patient(
    client: TestClient,
    isolated_plane,
    call_room,
):
    """LEGACYWSCALL-BE-001: an unseeded/non-numeric id must NOT broadcast.

    The WS-POSTMERGE-04 suite asserted delivery for the unseeded synthetic
    id 'p-1' — that asserted the flaw. The frame now gets an error reply
    and room members receive nothing.
    """
    token = _mint_jwt(sub=str(call_room.user_id))
    room = call_room.room

    with (
        client.websocket_connect(f"{call_room.url}&token={token}") as ws_a,
        client.websocket_connect(f"{call_room.url}&token={token}") as ws_b,
    ):
        assert _wait_for_room(room)
        ws_a.send_json({"type": "call_patient", "patient_id": "p-1"})

        reply = ws_a.receive_json()
        assert reply.get("type") == "error"
        assert "numeric" in (reply.get("message") or "")

        # Any queued patient_called frame would arrive before the pong.
        for ws in (ws_a, ws_b):
            ws.send_json({"type": "ping"})
            assert ws.receive_json().get("type") == "pong"


def _assert_call_rejected(client, call_room, monkeypatch, reason, *, user_id=None):
    relay = AsyncMock()
    monkeypatch.setattr(ws_auth, "_broadcast_patient_call", relay)
    token = _mint_jwt(sub=str(user_id if user_id is not None else call_room.user_id))
    with client.websocket_connect(f"{call_room.url}&token={token}") as ws:
        assert _wait_for_room(call_room.room)
        ws.send_json({"type": "call_patient", "patient_id": call_room.patient_id})
        reply = ws.receive_json()
        assert reply.get("type") == "error"
        assert reason in reply.get("message", "")
        relay.assert_not_called()


def test_call_patient_rejects_numeric_patient_without_waiting_entry(
    client, isolated_plane, call_room, monkeypatch
):
    call_room.seed(status="served")
    _assert_call_rejected(client, call_room, monkeypatch, "waiting queue entry")


def test_call_patient_rechecks_active_profile(
    client, isolated_plane, call_room, monkeypatch, db_session, test_doctor
):
    """A successful handshake does not replace the active profile check."""
    call_room.seed()
    test_doctor.active = False
    db_session.flush()
    _assert_call_rejected(client, call_room, monkeypatch, "active doctor profile")


def test_call_patient_rejects_entry_outside_room_scope(
    client, isolated_plane, call_room, monkeypatch, db_session
):
    """An authorized doctor cannot call a patient waiting for a different doctor."""
    from app.models.clinic import Doctor

    other = Doctor(specialty="Кардиология", active=True)
    db_session.add(other)
    db_session.flush()
    call_room.seed(owner_id=other.id)
    _assert_call_rejected(client, call_room, monkeypatch, "waiting queue entry")


@pytest.mark.parametrize("role", ["Admin", "Registrar"])
def test_queue_observer_cannot_call_patient(
    client, isolated_plane, call_room, monkeypatch, role
):
    """Observers can join the room but cannot call even a matching waiting entry."""
    call_room.seed()
    observer = SimpleNamespace(id=102, username="synthetic-observer", role=role)
    _stub_auth(monkeypatch, observer, None)
    _assert_call_rejected(
        client, call_room, monkeypatch, "Недостаточно прав", user_id=observer.id
    )


def test_authenticated_legacy_endpoint_disconnect_cleans_room(
    client: TestClient, isolated_plane, monkeypatch: pytest.MonkeyPatch
):
    _stub_auth(monkeypatch, _doctor_user(), _doctor_row(doctor_id=7))
    token = _mint_jwt(sub="100")
    room = f"specialist_7::{_DATE}"

    with client.websocket_connect(
        f"/api/v1/ws-auth/ws/queue/auth?department=specialist_7&date={_DATE}&token={token}"
    ) as ws:
        assert _wait_for_room(room)

    time.sleep(0.1)
    assert room not in ws_manager.rooms


# ---------------------------------------------------------------------------
# /ws-auth/ws/queue/optional-auth — latent RBAC trap closed
# ---------------------------------------------------------------------------


def test_optional_auth_patient_token_rejected_before_accept(
    client: TestClient, isolated_plane, monkeypatch: pytest.MonkeyPatch
):
    _stub_auth(
        monkeypatch,
        SimpleNamespace(id=9, username="syn-patient", role="Patient"),
        None,
    )
    token = _mint_jwt(sub="9")

    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(
            f"/api/v1/ws-auth/ws/queue/optional-auth?department=specialist_7&date={_DATE}&token={token}"
        ):
            pass

    assert not ws_manager.rooms


def test_optional_auth_doctor_foreign_specialist_denied(
    client: TestClient, isolated_plane, monkeypatch: pytest.MonkeyPatch
):
    # WS-POSTMERGE-03 ownership: doctor row 73 must not join specialist_42.
    _stub_auth(monkeypatch, _doctor_user(user_id=101), _doctor_row(doctor_id=73))
    token = _mint_jwt(sub="101")

    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(
            f"/api/v1/ws-auth/ws/queue/optional-auth?department=specialist_42&date={_DATE}&token={token}"
        ):
            pass

    assert not ws_manager.rooms


def test_optional_auth_doctor_own_room_joins_canonical_room(
    client: TestClient, isolated_plane, monkeypatch: pytest.MonkeyPatch
):
    _stub_auth(monkeypatch, _doctor_user(user_id=101), _doctor_row(doctor_id=73))
    token = _mint_jwt(sub="101")
    room = f"specialist_73::{_DATE}"

    with client.websocket_connect(
        f"/api/v1/ws-auth/ws/queue/optional-auth?department=specialist_73&date={_DATE}&token={token}"
    ) as ws:
        assert _wait_for_room(room)


def test_optional_auth_missing_token_rejected(client: TestClient, isolated_plane):
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(
            f"/api/v1/ws-auth/ws/queue/optional-auth?department=specialist_7&date={_DATE}"
        ):
            pass

    assert not ws_manager.rooms


# ---------------------------------------------------------------------------
# _broadcast_patient_call — sync broadcast must not be awaited
# ---------------------------------------------------------------------------


def test_broadcast_patient_call_uses_canonical_room_without_typeerror(
    monkeypatch: pytest.MonkeyPatch,
):
    calls: list[tuple[str, dict]] = []

    manager = SimpleNamespace(
        broadcast=Mock(side_effect=lambda room, data: calls.append((room, data)))
    )
    monkeypatch.setattr(ws_auth, "ws_manager", manager)

    result = asyncio.run(
        ws_auth._broadcast_patient_call("specialist_7", _DATE, "p-1", "tester")
    )

    assert result is None
    assert len(calls) == 1
    room, payload = calls[0]
    assert room == f"specialist_7::{_DATE}"
    assert payload["type"] == "patient_called"
    assert payload["patient_id"] == "p-1"
    assert payload["caller"] == "tester"
