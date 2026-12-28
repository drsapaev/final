"""The WebSocket must give back the only connection before touching the network."""

import json
from uuid import uuid4

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import QueuePool

from app.api.v1.endpoints import notification_websocket as endpoint
from app.db.base_class import Base
from app.models.notification import NotificationDelivery, NotificationEvent
from app.models.user import User
from tests.conftest import mint_access_token
from tests.unit.test_notification_websocket_teardown import install_idle_clock


@pytest.mark.asyncio
async def test_one_connection_is_free_across_notification_idle_rechecks_and_sends(
    monkeypatch,
):
    engine = create_engine(
        "sqlite://", poolclass=QueuePool, pool_size=1, max_overflow=0, pool_timeout=0.2
    )
    sessions = sessionmaker(bind=engine, autoflush=False)
    Base.metadata.create_all(engine)
    with sessions.begin() as db:
        user = User(
            username="synthetic_notify",
            full_name="SYNTHETIC-Notify",
            role="Registrar",
            hashed_password="unused",
            is_active=True,
        )
        event = NotificationEvent(
            source_module="system",
            event_type="queue_update",
            title="SYNTHETIC-Queue",
            message="SYNTHETIC-Delivery",
            severity="info",
            priority="normal",
            dedup_key=str(uuid4()),
            correlation_id=str(uuid4()),
        )
        db.add_all([user, event])
        db.flush()
        delivery = NotificationDelivery(
            event_id=event.id,
            recipient_type="user",
            recipient_id=user.id,
            role="registrar",
            channel="in_app_inbox",
            dedup_key=str(uuid4()),
            sequence_id=1,
            delivery_status="delivered",
        )
        db.add(delivery)
        db.flush()
        token = mint_access_token(user)
        user_id, delivery_id = user.id, delivery.delivery_id

    clock = install_idle_clock(monkeypatch)
    observed = []
    responses = []
    actions = iter(
        [
            None,
            None,
            "notification_sync",
            "notification_seen",
            "notification_read",
            "notification_archive",
            "notification_mark_all_read",
            "missing",
            "revoke",
        ]
    )

    def observe(event):
        observed.append((event, engine.pool.checkedout()))

    class Socket:
        async def receive_text(self):
            observe("receive")
            action = next(actions)
            if action is None or action == "revoke":
                if action == "revoke":
                    with sessions.begin() as other:
                        other.get(User, user_id).is_active = False
                clock.now += endpoint.NOTIFICATION_WS_AUTH_RECHECK_SECONDS
                raise TimeoutError
            if action == "missing":
                return json.dumps(
                    {"type": "notification_read", "delivery_id": "SYNTHETIC-missing"}
                )
            return json.dumps({"type": action, "delivery_id": delivery_id})

        async def send_json(self, data):
            observe("send")
            responses.append(data["type"])

        async def close(self, code, reason=""):
            observe("close")
            responses.append(code)

    class Manager:
        async def connect(self, socket, uid):
            observe("connect")

        async def send_json(self, data, uid):
            observe("broadcast")

        def disconnect(self, socket, uid):
            observe("disconnect")

    manager = Manager()
    monkeypatch.setattr(endpoint, "get_notification_ws_manager", lambda: manager)
    monkeypatch.setattr(
        "app.services.notification_platform_service.get_notification_ws_manager",
        lambda: manager,
    )
    monkeypatch.setattr(endpoint, "SessionLocal", sessions)
    monkeypatch.setattr(endpoint, "extract_ws_token", lambda socket: token)
    try:
        await endpoint.websocket_notifications(Socket())
        assert all(count == 0 for _, count in observed), observed
        assert observed.count(("broadcast", 0)) == 3
        assert responses == [
            "connection_established",
            "notification_sync_response",
            "notification_seen_ack",
            "notification_read_ack",
            "notification_archive_ack",
            "notification_mark_all_read_ack",
            "notification_error",
            1008,
        ]
        assert engine.pool.checkedout() == 0
    finally:
        engine.dispose()
