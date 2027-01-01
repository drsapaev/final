"""Characterization tests for FCM notification endpoints (PR-2).

These tests reproduce the HTTP 500 errors described in the backend audit:
all FCM endpoints touched the non-existent `User.fcm_token` field (the real
column is `User.device_token`), and called non-existent
`crud_user.update_user`, `crud_user.get_users_by_ids`,
`crud_user.get_users_with_fcm_tokens` functions.

Audit: /home/z/my-project/download/AUDIT_PR1_MOBILE_EXTENDED.md
"""
from __future__ import annotations

from datetime import datetime
from uuid import uuid4

import pytest

from app.core.security import get_password_hash
from app.models.user import User


def _suffix() -> str:
    return uuid4().hex[:10]


def _make_user(db_session, *, role: str = "Patient") -> User:
    s = _suffix()
    user = User(
        username=f"fcm_{role.lower()}_{s}",
        email=f"fcm-{role.lower()}-{s}@test.local",
        full_name=f"FCM Test {role}",
        hashed_password=get_password_hash("pass123"),
        role=role,
        is_active=True,
    )
    db_session.add(user)
    db_session.commit()
    db_session.refresh(user)
    return user


def _login(client, user: User) -> dict[str, str]:
    if user.role in ("Admin", "Cashier"):
        # Critical roles never get an access_token from /login directly —
        # they route through the two-stage 2FA flow (see _tokens.py).
        from tests.conftest import mint_access_token

        return {"Authorization": f"Bearer {mint_access_token(user)}"}

    response = client.post(
        "/api/v1/authentication/login",
        json={"username": user.username, "password": "pass123"},
    )
    assert response.status_code == 200, response.text
    token = response.json()["access_token"]
    return {"Authorization": f"Bearer {token}"}


@pytest.mark.asyncio
async def test_register_fcm_token_returns_200(client, db_session):
    """POST /api/v1/fcm/register-token should return 200, not 500."""
    user = _make_user(db_session)
    headers = _login(client, user)

    response = client.post(
        "/api/v1/fcm/register-token",
        headers=headers,
        json={
            "device_token": "abc123token",
            "device_type": "android",
            "device_info": {"model": "Pixel 8"},
        },
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["success"] is True

    # Verify token was actually persisted
    db_session.expire_all()
    refreshed = db_session.query(User).filter(User.id == user.id).first()
    assert refreshed.device_token == "abc123token"


def test_unregister_fcm_token_returns_200(client, db_session):
    """DELETE /api/v1/fcm/unregister-token should return 200, not 500."""
    user = _make_user(db_session)
    user.device_token = "tok-to-clear"
    db_session.commit()

    headers = _login(client, user)

    response = client.delete("/api/v1/fcm/unregister-token", headers=headers)

    assert response.status_code == 200, response.text
    db_session.expire_all()
    refreshed = db_session.query(User).filter(User.id == user.id).first()
    assert refreshed.device_token is None


def test_get_user_tokens_returns_200(client, db_session):
    """GET /api/v1/fcm/user-tokens (admin) should return 200, not 500."""
    admin = _make_user(db_session, role="Admin")
    # Seed a user with a token
    _make_user(db_session)
    headers = _login(client, admin)

    response = client.get("/api/v1/fcm/user-tokens", headers=headers)

    assert response.status_code == 200, response.text
    body = response.json()
    assert "users" in body
    assert "total_count" in body


def test_get_fcm_status_returns_200(client, db_session):
    """GET /api/v1/fcm/status (admin) should return 200, not 500."""
    admin = _make_user(db_session, role="Admin")
    headers = _login(client, admin)

    response = client.get("/api/v1/fcm/status", headers=headers)

    assert response.status_code == 200, response.text
    body = response.json()
    assert "fcm_service" in body
    assert "timestamp" in body


def test_register_token_idempotent(client, db_session):
    """Repeated register-token calls should overwrite the previous token."""
    user = _make_user(db_session)
    headers = _login(client, user)

    r1 = client.post(
        "/api/v1/fcm/register-token",
        headers=headers,
        json={"device_token": "first-token", "device_type": "web"},
    )
    assert r1.status_code == 200

    r2 = client.post(
        "/api/v1/fcm/register-token",
        headers=headers,
        json={"device_token": "second-token", "device_type": "android"},
    )
    assert r2.status_code == 200

    db_session.expire_all()
    refreshed = db_session.query(User).filter(User.id == user.id).first()
    assert refreshed.device_token == "second-token"


def test_logout_only_clears_the_registered_device(client, db_session):
    user = _make_user(db_session)
    headers = _login(client, user)
    user.device_token = "current-device"
    db_session.commit()
    for token, expected in (("old-device", False), ("current-device", True)):
        response = client.request(
            "DELETE", "/api/v1/fcm/unregister-token",
            headers=headers, json={"device_token": token},
        )
        assert response.status_code == 200, response.text
        assert response.json() == {"success": True, "cleared": expected}
        db_session.refresh(user)
        assert user.device_token == (None if expected else "current-device")


def test_mobile_push_reports_provider_outcome_and_uses_private_android_payload(
    client, db_session, monkeypatch,
):
    from unittest.mock import AsyncMock

    import httpx

    from app.api.v1.endpoints.mobile_api import notification_sender_service
    from app.models.notification import NotificationDelivery, NotificationHistory
    from app.services.fcm_service import FCMService

    user = _make_user(db_session)
    headers = _login(client, user)
    path = "/api/v1/mobile/notifications/test-push"
    fcm = FCMService()
    monkeypatch.setattr(notification_sender_service, "fcm_service", fcm)
    monkeypatch.setattr(FCMService, "active", property(lambda self: True))
    monkeypatch.setattr(fcm, "_get_access_token_async", AsyncMock(return_value="synthetic"))
    fcm.fcm_url = "https://synthetic.invalid/notify"
    responses = [
        httpx.Response(200, json={"name": "synthetic"}),
        httpx.Response(400, json={"error": {"code": 400}}),
        httpx.ReadTimeout("synthetic"),
    ]
    post = AsyncMock(side_effect=responses)
    monkeypatch.setattr(httpx.AsyncClient, "post", post)
    skipped = client.post(path, headers=headers)
    assert skipped.status_code == 200, skipped.text
    assert skipped.json()["status"] == "error"
    assert skipped.json()["inbox_saved"] and skipped.json()["fcm_status"] == "skipped"
    post.assert_not_awaited()
    assert db_session.query(NotificationHistory).count() == 0

    registered = client.post("/api/v1/fcm/register-token", headers=headers, json={
        "device_token": "synthetic-device",
        "device_type": "android",
        "device_info": {"notification_mode": "data_only_v1"},
    })
    assert registered.status_code == 200
    for status in ("accepted", "failed", "unknown"):
        response = client.post(path, headers=headers)
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["inbox_saved"]
        assert body["fcm_status"] == status
        assert (body["status"] == "success") == (status == "accepted")
        delivery = db_session.query(NotificationDelivery).order_by(NotificationDelivery.id.desc()).first()
        assert post.await_args.kwargs["json"]["message"] == {
            "token": "synthetic-device", "android": {"priority": "high"},
            "data": {"type": "notification", "delivery_id": delivery.delivery_id},
        }
        history = db_session.query(NotificationHistory).order_by(NotificationHistory.id.desc()).first()
        assert history.notification_metadata == {"delivery_id": delivery.delivery_id}
    assert post.await_count == 3


@pytest.mark.asyncio
async def test_android_lab_hint_is_private_visible_and_not_replayed(client, db_session, monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from app.crud.user import update_notification_settings
    from app.models.notification import NotificationDelivery, NotificationHistory
    from app.services.fcm_service import FCMResponse
    from app.services.notification_platform_service import NotificationPlatformService
    from app.services.notifications_pkg import NotificationSenderService

    owner = _make_user(db_session)
    headers = _login(client, owner)
    other_headers = _login(client, _make_user(db_session))
    owner.device_token = "synthetic"
    owner.device_type = "android"
    owner.device_info = {"notification_mode": "data_only_v1"}
    owner.push_notifications_enabled = True
    db_session.commit()
    monkeypatch.setattr(NotificationPlatformService, "_broadcast_delivery", AsyncMock())
    sender = NotificationSenderService()
    push = AsyncMock(return_value=FCMResponse(success=True, message_id="synthetic"))
    sender.fcm_service = SimpleNamespace(active=True, send_notification=push)

    async def deliver(order_id):
        assert await sender.send_lab_event_notification(
            db=db_session, recipient=owner, event_type="lab_results",
            title="SYNTHETIC title", message="SYNTHETIC result",
            metadata={"order_id": order_id},
        )

    await deliver(1)
    await deliver(1)
    row = db_session.query(NotificationDelivery).one()
    update_notification_settings(db_session, user_id=owner.id, settings={"lab_results_notifications": False})
    await deliver(2)
    push.assert_awaited_once_with(
        device_token="synthetic", title="", body="", data_only=True,
        data={"type": "notification", "delivery_id": row.delivery_id},
    )
    history = db_session.query(NotificationHistory).one()
    assert history.content == "notification" and not history.subject
    assert db_session.query(NotificationDelivery).count() == 2

    path = "/api/v1/mobile/notifications"
    params = {"limit": 1, "delivery_id": row.delivery_id}
    assert client.get(path, headers=other_headers, params=params).json() == []
    items = client.get(path, headers=headers, params=params).json()
    assert [item["id"] for item in items] == [row.delivery_id]
    row.archived_at = datetime.now()
    db_session.commit()
    assert client.get(path, headers=headers, params=params).json() == []
