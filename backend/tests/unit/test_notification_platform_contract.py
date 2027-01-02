from __future__ import annotations

import logging
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from sqlalchemy.orm import sessionmaker

from app.api.v1.endpoints import notification_websocket
from app.api.v1.endpoints.notifications import _validate_recipient_scope
from app.models.notification import NotificationDelivery, NotificationEvent
from app.schemas.notification import NotificationInboxResponse
from app.services.notification_platform_service import NotificationPlatformService
from app.services.notifications import notification_sender_service
from app.services.notifications_pkg._helpers import REGISTRAR_NOTIFICATION_EVENT_TYPES


@pytest.mark.asyncio
async def test_notification_platform_service_creates_persistent_delivery_and_deduplicates(
    db_session,
    admin_user,
):
    service = NotificationPlatformService(db_session)
    service.ws_manager = SimpleNamespace(send_json=AsyncMock(return_value=None))

    payload = {
        "title": "Очередь обновлена",
        "message": "Пациент вызван к врачу",
        "metadata": {"source": "queue"},
    }

    delivery = await service.record_delivery_for_user(
        user=admin_user,
        event_type="queue_update",
        title=payload["title"],
        message=payload["message"],
        source_module="queue",
        actor_id=admin_user.id,
        actor_role=admin_user.role,
        entity_type="visit",
        entity_id="visit-123",
        payload_snapshot=payload,
        deep_link="/queue",
    )

    persisted_delivery = (
        db_session.query(NotificationDelivery)
        .filter(NotificationDelivery.delivery_id == delivery.delivery_id)
        .one()
    )
    persisted_event = (
        db_session.query(NotificationEvent)
        .filter(NotificationEvent.id == persisted_delivery.event_id)
        .one()
    )

    assert persisted_event.event_type == "queue_update"
    assert persisted_delivery.delivery_status == "delivered"
    assert persisted_delivery.role == "admin"
    assert persisted_delivery.sequence_id == 1
    assert persisted_delivery.payload_snapshot["metadata"]["source"] == "queue"
    assert service.ws_manager.send_json.await_count == 1

    duplicate_delivery = await service.record_delivery_for_user(
        user=admin_user,
        event_type="queue_update",
        title=payload["title"],
        message=payload["message"],
        source_module="queue",
        actor_id=admin_user.id,
        actor_role=admin_user.role,
        entity_type="visit",
        entity_id="visit-123",
        payload_snapshot=payload,
        deep_link="/queue",
    )

    assert duplicate_delivery.delivery_id == delivery.delivery_id
    assert db_session.query(NotificationDelivery).count() == 1
    assert db_session.query(NotificationEvent).count() == 1
    assert service.ws_manager.send_json.await_count == 1

    inbox = service.get_inbox(current_user=admin_user, status="all", limit=10)
    assert inbox["total"] == 1
    assert inbox["unread_count"] == 1
    assert inbox["items"][0]["id"] == delivery.delivery_id
    assert inbox["items"][0]["event_type"] == "queue_update"

    seen_delivery = await service.mark_seen(
        current_user=admin_user, delivery_id=delivery.delivery_id
    )
    assert seen_delivery.seen_at is not None
    assert seen_delivery.delivery_status == "seen"

    read_delivery = await service.mark_read(
        current_user=admin_user, delivery_id=delivery.delivery_id
    )
    assert read_delivery.read_at is not None
    assert read_delivery.delivery_status == "read"

    archived_delivery = await service.archive(
        current_user=admin_user,
        delivery_id=delivery.delivery_id,
    )
    assert archived_delivery.archived_at is not None
    assert archived_delivery.delivery_status == "archived"

    unread_counts = service.get_unread_counts(current_user=admin_user)
    assert unread_counts["total"] == 0

    archived_inbox = service.get_inbox(
        current_user=admin_user,
        status="archived",
        limit=10,
    )
    assert archived_inbox["total"] == 1
    assert archived_inbox["items"][0]["delivery_status"] == "archived"


@pytest.mark.parametrize(
    ("user_fixture", "expected_role"),
    [("admin_user", "admin"), ("registrar_user", "registrar")],
)
def test_empty_inbox_preserves_canonical_role_in_response_dto(
    db_session, request, user_fixture, expected_role,
):
    user = request.getfixturevalue(user_fixture)
    service = NotificationPlatformService(db_session)

    inbox = service.get_inbox(current_user=user, status="all", limit=10)

    expected = {
        "items": [],
        "total": 0,
        "unread_count": 0,
        "next_cursor": None,
        "has_more": False,
        "cursor": None,
        "role": expected_role,
        "status": "all",
    }
    assert inbox == expected
    assert NotificationInboxResponse.model_validate(inbox).model_dump() == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("role", [None, " Admin "])
async def test_mark_all_read_uses_filters_without_logging_them(
    db_session, admin_user, registrar_user, caplog, role,
):
    service = NotificationPlatformService(db_session)
    service.ws_manager = SimpleNamespace(send_json=AsyncMock(return_value=None))
    scopes = (
        (admin_user, "admin", "cardiologist"),
        (admin_user, "admin", "dentist"),
        (admin_user, "registrar", "cardiologist"),
        (registrar_user, "admin", "cardiologist"),
    )
    deliveries = []
    for index, (recipient, panel_role, department) in enumerate(scopes):
        delivery = await service.record_delivery_for_user(
            user=recipient,
            event_type="queue_update",
            title="SYNTHETIC queue update",
            message="Synthetic delivery for mark-all-read",
            entity_type="visit",
            entity_id=f"SYNTHETIC-mark-all-read-{index}",
        )
        delivery.role = panel_role
        delivery.department_key = department
        deliveries.append(delivery)
    db_session.commit()

    with caplog.at_level(logging.INFO, logger="app.services.notification_platform._base"):
        count = await service.mark_all_read(
            current_user=admin_user, role=role, department_key="Cardiology",
        )

    assert count == 1
    assert [delivery.read_at is not None for delivery in deliveries] == [True, False, False, False]
    (event,) = [record for record in caplog.records if record.msg == "[Notifications] mark_all_read"]
    assert event.user_id == admin_user.id
    assert event.count == 1
    assert "role" not in vars(event)
    assert "department_key" not in vars(event)


@pytest.mark.asyncio
async def test_public_booking_request_notification_is_registrar_only_and_deduplicated(
    db_session, registrar_user, admin_user, monkeypatch
):
    service = NotificationPlatformService(db_session)
    service.ws_manager = SimpleNamespace(send_json=AsyncMock(return_value=None))
    monkeypatch.setattr(
        notification_sender_service,
        "_platform_service",
        lambda _db: service,
    )
    request_id = "3d7bdb53-c26e-46ed-81ec-9e7bdebd12ab"
    first = {
        "request_id": request_id,
        "request_version": 1,
    }
    assert "public_booking_request_submitted" in REGISTRAR_NOTIFICATION_EVENT_TYPES

    created = await notification_sender_service.send_registrar_event_notification(
        db=db_session,
        event_type="public_booking_request_submitted",
        title="Новая заявка на онлайн-запись",
        message="Поступила заявка на онлайн-запись. Откройте рабочий список.",
        metadata=first,
        roles=["registrar"],
        deep_link="/registrar/booking-requests",
        entity_type="public_booking_request",
        entity_id=request_id,
    )
    replayed = await notification_sender_service.send_registrar_event_notification(
        db=db_session,
        event_type="public_booking_request_submitted",
        title="Новая заявка на онлайн-запись",
        message="Поступила заявка на онлайн-запись. Откройте рабочий список.",
        metadata=first,
        roles=["registrar"],
        deep_link="/registrar/booking-requests",
        entity_type="public_booking_request",
        entity_id=request_id,
    )

    assert created is True
    assert replayed is True
    event = (
        db_session.query(NotificationEvent)
        .filter(NotificationEvent.entity_id == request_id)
        .one()
    )
    deliveries = (
        db_session.query(NotificationDelivery)
        .filter(NotificationDelivery.event_id == event.id)
        .all()
    )
    assert event.entity_type == "public_booking_request"
    assert event.payload_snapshot["metadata"] == first
    assert {delivery.recipient_id for delivery in deliveries} == {registrar_user.id}
    assert admin_user.id not in {delivery.recipient_id for delivery in deliveries}
    assert len(deliveries) == 1
    assert {delivery.channel for delivery in deliveries} == {service.INBOX_CHANNEL}


def test_notification_history_scope_rejects_cross_recipient_requests(
    db_session,
    admin_user,
):
    service = NotificationPlatformService(db_session)

    with pytest.raises(HTTPException) as exc_info:
        _validate_recipient_scope(
            platform_service=service,
            current_user=admin_user,
            recipient_id=admin_user.id + 1,
            recipient_type="admin",
        )

    assert exc_info.value.status_code == 403


def test_notification_history_scope_allows_same_recipient_even_if_type_differs(
    db_session,
    admin_user,
):
    service = NotificationPlatformService(db_session)

    _validate_recipient_scope(
        platform_service=service,
        current_user=admin_user,
        recipient_id=admin_user.id,
        recipient_type="doctor",
    )


def test_realtime_policy_suppresses_when_desktop_notifications_disabled(db_session):
    service = NotificationPlatformService(db_session)
    user = SimpleNamespace(
        preferences=SimpleNamespace(
            desktop_notifications=False, timezone="Asia/Tashkent"
        ),
        profile=SimpleNamespace(timezone="Asia/Tashkent"),
        notification_settings=SimpleNamespace(
            quiet_hours_start="22:00",
            quiet_hours_end="08:00",
            weekend_notifications=True,
        ),
    )

    allowed, reason = service._should_broadcast_realtime(
        user=user,
        event_type="queue_update",
        severity="info",
        priority="normal",
    )

    assert allowed is False
    assert reason == "desktop_notifications_disabled"


def test_realtime_policy_allows_critical_breakthrough_even_when_desktop_disabled(
    db_session,
):
    service = NotificationPlatformService(db_session)
    user = SimpleNamespace(
        preferences=SimpleNamespace(
            desktop_notifications=False, timezone="Asia/Tashkent"
        ),
        profile=SimpleNamespace(timezone="Asia/Tashkent"),
        notification_settings=SimpleNamespace(
            quiet_hours_start="22:00",
            quiet_hours_end="08:00",
            weekend_notifications=False,
        ),
    )

    allowed, reason = service._should_broadcast_realtime(
        user=user,
        event_type="security_alert",
        severity="warning",
        priority="normal",
    )

    assert allowed is True
    assert reason == "critical_breakthrough"


def test_realtime_policy_suppresses_queue_events_during_quiet_hours(
    monkeypatch, db_session
):
    service = NotificationPlatformService(db_session)
    user = SimpleNamespace(
        preferences=SimpleNamespace(
            desktop_notifications=True, timezone="Asia/Tashkent"
        ),
        profile=SimpleNamespace(timezone="Asia/Tashkent"),
        notification_settings=SimpleNamespace(
            quiet_hours_start="22:00",
            quiet_hours_end="08:00",
            weekend_notifications=True,
        ),
    )
    monkeypatch.setattr(service, "_is_within_quiet_hours", lambda **_: True)

    allowed, reason = service._should_broadcast_realtime(
        user=user,
        event_type="queue_position",
        severity="info",
        priority="normal",
    )

    assert allowed is False
    assert reason == "quiet_hours_queue_suppression"


@pytest.mark.parametrize(
    "event_type",
    [
        "queue_update",
        "lab_results",
        "lab_new_study",
        "lab_result_sent_confirmation",
        "lab_critical_finding",
        "dental_price_override_pending",
        "dental_price_override_result",
    ],
)
def test_realtime_policy_respects_event_push_setting_mapping(db_session, event_type):
    service = NotificationPlatformService(db_session)
    user = SimpleNamespace(
        preferences=SimpleNamespace(
            desktop_notifications=True, timezone="Asia/Tashkent"
        ),
        profile=SimpleNamespace(timezone="Asia/Tashkent"),
        notification_settings=SimpleNamespace(
            push_system_updates=False,
            quiet_hours_start="22:00",
            quiet_hours_end="08:00",
            weekend_notifications=True,
        ),
    )

    allowed, reason = service._should_broadcast_realtime(
        user=user,
        event_type=event_type,
        severity="info",
        priority="normal",
    )

    assert allowed is False
    assert reason == "setting_disabled:push_system_updates"


def test_critical_lab_result_remains_a_realtime_breakthrough(db_session):
    service = NotificationPlatformService(db_session)
    user = SimpleNamespace()

    allowed, reason = service._should_broadcast_realtime(
        user=user,
        event_type="lab_critical_result",
        severity="critical",
        priority="urgent",
    )

    assert allowed is True
    assert reason == "critical_breakthrough"


@pytest.mark.asyncio
async def test_queue_burst_realtime_is_suppressed_but_inbox_persistence_remains(
    db_session,
    monkeypatch,
):
    service = NotificationPlatformService(db_session)
    service.ws_manager = SimpleNamespace(send_json=AsyncMock(return_value=None))
    monkeypatch.setattr(service, "_is_within_quiet_hours", lambda **_: False)

    user = SimpleNamespace(
        id=93001,
        role="patient",
        is_superuser=False,
        profile=SimpleNamespace(department=None, timezone="Asia/Tashkent"),
        preferences=SimpleNamespace(
            desktop_notifications=True, timezone="Asia/Tashkent"
        ),
        notification_settings=SimpleNamespace(
            push_system_updates=True,
            quiet_hours_start="22:00",
            quiet_hours_end="08:00",
            weekend_notifications=True,
        ),
    )

    first_delivery = await service.record_delivery_for_user(
        user=user,
        event_type="queue_update",
        title="Обновление очереди",
        message="Пациент вызван к врачу",
        source_module="queue",
        severity="info",
        priority="normal",
        entity_type="visit",
        entity_id="visit-100",
        payload_snapshot={
            "title": "Обновление очереди",
            "message": "Пациент вызван к врачу",
            "metadata": {"source": "queue", "attempt": 1},
        },
        deep_link="/queue",
    )
    second_delivery = await service.record_delivery_for_user(
        user=user,
        event_type="queue_update",
        title="Обновление очереди",
        message="Пациент вызван к врачу",
        source_module="queue",
        severity="info",
        priority="normal",
        entity_type="visit",
        entity_id="visit-100",
        payload_snapshot={
            "title": "Обновление очереди",
            "message": "Пациент вызван к врачу",
            "metadata": {"source": "queue", "attempt": 2},
        },
        deep_link="/queue",
    )

    assert first_delivery.delivery_id != second_delivery.delivery_id
    assert db_session.query(NotificationDelivery).count() == 2
    assert db_session.query(NotificationEvent).count() == 2
    assert service.ws_manager.send_json.await_count == 1


@pytest.mark.asyncio
async def test_queue_call_is_not_suppressed_by_burst_guard(
    db_session,
    monkeypatch,
):
    service = NotificationPlatformService(db_session)
    service.ws_manager = SimpleNamespace(send_json=AsyncMock(return_value=None))
    monkeypatch.setattr(service, "_is_within_quiet_hours", lambda **_: False)

    user = SimpleNamespace(
        id=93002,
        role="patient",
        is_superuser=False,
        profile=SimpleNamespace(department=None, timezone="Asia/Tashkent"),
        preferences=SimpleNamespace(
            desktop_notifications=True, timezone="Asia/Tashkent"
        ),
        notification_settings=SimpleNamespace(
            push_system_updates=True,
            quiet_hours_start="22:00",
            quiet_hours_end="08:00",
            weekend_notifications=True,
        ),
    )

    first_delivery = await service.record_delivery_for_user(
        user=user,
        event_type="queue_call",
        title="Пациент вызван",
        message="Подойдите к кабинету",
        source_module="queue",
        severity="info",
        priority="normal",
        entity_type="visit",
        entity_id="visit-200",
        payload_snapshot={
            "title": "Пациент вызван",
            "message": "Подойдите к кабинету",
            "metadata": {"source": "queue", "attempt": 1},
        },
        deep_link="/queue",
    )
    second_delivery = await service.record_delivery_for_user(
        user=user,
        event_type="queue_call",
        title="Пациент вызван",
        message="Подойдите к кабинету",
        source_module="queue",
        severity="info",
        priority="normal",
        entity_type="visit",
        entity_id="visit-200",
        payload_snapshot={
            "title": "Пациент вызван",
            "message": "Подойдите к кабинету",
            "metadata": {"source": "queue", "attempt": 2},
        },
        deep_link="/queue",
    )

    assert first_delivery.delivery_id != second_delivery.delivery_id
    assert db_session.query(NotificationDelivery).count() == 2
    assert db_session.query(NotificationEvent).count() == 2
    assert service.ws_manager.send_json.await_count == 2


@pytest.mark.asyncio
async def test_record_delivery_for_users_keeps_inbox_but_filters_realtime_by_settings(
    db_session,
    monkeypatch,
):
    service = NotificationPlatformService(db_session)
    service.ws_manager = SimpleNamespace(send_json=AsyncMock(return_value=None))
    monkeypatch.setattr(service, "_is_within_quiet_hours", lambda **_: False)

    user_realtime_off = SimpleNamespace(
        id=91001,
        role="patient",
        is_superuser=False,
        profile=SimpleNamespace(department=None, timezone="Asia/Tashkent"),
        preferences=SimpleNamespace(
            desktop_notifications=True, timezone="Asia/Tashkent"
        ),
        notification_settings=SimpleNamespace(
            push_system_updates=False,
            quiet_hours_start="22:00",
            quiet_hours_end="08:00",
            weekend_notifications=True,
        ),
    )
    user_realtime_on = SimpleNamespace(
        id=91002,
        role="patient",
        is_superuser=False,
        profile=SimpleNamespace(department=None, timezone="Asia/Tashkent"),
        preferences=SimpleNamespace(
            desktop_notifications=True, timezone="Asia/Tashkent"
        ),
        notification_settings=SimpleNamespace(
            push_system_updates=True,
            quiet_hours_start="22:00",
            quiet_hours_end="08:00",
            weekend_notifications=True,
        ),
    )

    deliveries = await service.record_delivery_for_users(
        users=[user_realtime_off, user_realtime_on],
        event_type="queue_update",
        title="Обновление очереди",
        message="Очередь изменилась",
        source_module="queue",
        severity="info",
        priority="normal",
    )

    assert len(deliveries) == 2
    assert db_session.query(NotificationDelivery).count() == 2
    assert db_session.query(NotificationEvent).count() == 1
    assert service.ws_manager.send_json.await_count == 1


@pytest.mark.asyncio
async def test_record_delivery_for_user_persists_inbox_when_realtime_suppressed_by_event_setting(
    db_session,
    monkeypatch,
):
    service = NotificationPlatformService(db_session)
    service.ws_manager = SimpleNamespace(send_json=AsyncMock(return_value=None))
    monkeypatch.setattr(service, "_is_within_quiet_hours", lambda **_: False)

    user = SimpleNamespace(
        id=92001,
        role="patient",
        is_superuser=False,
        profile=SimpleNamespace(department=None, timezone="Asia/Tashkent"),
        preferences=SimpleNamespace(
            desktop_notifications=True, timezone="Asia/Tashkent"
        ),
        notification_settings=SimpleNamespace(
            push_system_updates=False,
            quiet_hours_start="22:00",
            quiet_hours_end="08:00",
            weekend_notifications=True,
        ),
    )

    delivery = await service.record_delivery_for_user(
        user=user,
        event_type="queue_update",
        title="Обновление очереди",
        message="Очередь изменилась",
        source_module="queue",
        severity="info",
        priority="normal",
    )

    assert delivery is not None
    assert db_session.query(NotificationDelivery).count() == 1
    assert db_session.query(NotificationEvent).count() == 1
    assert service.ws_manager.send_json.await_count == 0


@pytest.mark.asyncio
async def test_record_delivery_for_user_allows_critical_breakthrough_even_if_settings_disabled(
    db_session,
    monkeypatch,
):
    service = NotificationPlatformService(db_session)
    service.ws_manager = SimpleNamespace(send_json=AsyncMock(return_value=None))
    monkeypatch.setattr(service, "_is_within_quiet_hours", lambda **_: True)

    user = SimpleNamespace(
        id=92002,
        role="patient",
        is_superuser=False,
        profile=SimpleNamespace(department=None, timezone="Asia/Tashkent"),
        preferences=SimpleNamespace(
            desktop_notifications=False, timezone="Asia/Tashkent"
        ),
        notification_settings=SimpleNamespace(
            push_security_alerts=False,
            quiet_hours_start="22:00",
            quiet_hours_end="08:00",
            weekend_notifications=False,
        ),
    )

    delivery = await service.record_delivery_for_user(
        user=user,
        event_type="security_alert",
        title="Security alert",
        message="Suspicious activity detected",
        source_module="security",
        severity="warning",
        priority="normal",
    )

    assert delivery is not None
    assert db_session.query(NotificationDelivery).count() == 1
    assert db_session.query(NotificationEvent).count() == 1
    assert service.ws_manager.send_json.await_count == 1


def test_legacy_tied_inbox_cursors_keep_every_item_at_page_boundary(
    db_session, client, admin_user, registrar_user, admin_auth_headers, monkeypatch
):
    service = NotificationPlatformService(db_session)
    # The oldest three deliveries historically raced for sequence 1.
    for index in range(51):
        item = NotificationDelivery(
            event=NotificationEvent(
                event_type="patient_registered",
                source_module="patients",
                title="SYNTHETIC-inbox",
                message="SYNTHETIC-registration",
                dedup_key=f"SYNTHETIC-event-{index}",
            ),
            recipient_type="user",
            recipient_id=admin_user.id,
            role="admin",
            channel="in_app_inbox",
            dedup_key=f"SYNTHETIC-delivery-{index}",
            sequence_id=max(1, index - 1),
        )
        db_session.add(item)
    db_session.commit()

    def page(limit, cursor=None):
        return service.get_inbox(current_user=admin_user, limit=limit, cursor=cursor)

    first = page(50)
    boundary = int(first["next_cursor"])
    assert boundary < 0
    last = page(50, boundary)
    assert len(last["items"]) == 1 and last["next_cursor"] is None
    seen = [item["delivery_id"] for item in first["items"] + last["items"]]
    assert len(seen) == len(set(seen)) == 51
    # A tie may also span three consecutive one-item pages.
    cursor = 2
    tied = []
    for _ in range(3):
        one = page(1, cursor)
        tied.append(one["items"][0]["delivery_id"])
        cursor = int(one["next_cursor"]) if one["next_cursor"] else None
    assert cursor is None and tied == seen[-3:]
    assert not service.get_inbox(current_user=registrar_user, cursor=boundary)["items"]
    assert not page(1, -(2**63))["items"]

    # Both HTTP and WebSocket clients pass the opaque next_cursor back
    # verbatim. Use signed test credentials and isolate only the WS transport.
    path = "/api/v1/notifications/inbox"
    http = client.get(path, params={"limit": 50}, headers=admin_auth_headers)
    assert http.status_code == 200
    anchor = http.json()["next_cursor"]
    assert anchor == str(boundary)
    response = client.get(path, params={"cursor": anchor}, headers=admin_auth_headers)
    assert response.status_code == 200
    assert [item["delivery_id"] for item in response.json()["items"]] == seen[-1:]

    async def connect(socket, user_id):
        await socket.accept()

    manager = SimpleNamespace(connect=connect, disconnect=lambda *_: None)
    sessions = sessionmaker(
        bind=db_session.connection(), join_transaction_mode="create_savepoint"
    )
    monkeypatch.setattr(notification_websocket, "SessionLocal", sessions)
    monkeypatch.setattr(notification_websocket, "get_notification_ws_manager", lambda: manager)
    with client.websocket_connect(
        "/api/v1/ws/notifications/connect", headers=admin_auth_headers
    ) as socket:
        assert socket.receive_json()["type"] == "connection_established"
        socket.send_json({"type": "notification_sync", "limit": 50})
        assert socket.receive_json()["next_cursor"] == anchor
        socket.send_json({"type": "notification_sync", "cursor": anchor})
        synced = socket.receive_json()
        assert synced["type"] == "notification_sync_response"
        assert [item["delivery_id"] for item in synced["items"]] == seen[-1:]


@pytest.mark.asyncio
async def test_fanout_batches_cursor_reads_and_reuses_only_matching_recipients(
    db_session, monkeypatch
):
    from sqlalchemy import event

    service = NotificationPlatformService(db_session)
    monkeypatch.setattr(service, "_broadcast_delivery_with_policy", AsyncMock())
    people = [
        SimpleNamespace(id=i, role="patient", is_superuser=False, profile=None)
        for i in range(91011, 91016)
    ]
    counters = []

    def count_cursor_reads(conn, cursor, statement, parameters, context, executemany):
        if "max(notification_deliveries.sequence_id)" in statement.lower():
            counters.append(1)

    async def send(users, key):
        return await service.record_delivery_for_users(
            users=users,
            title="SYNTHETIC-queue",
            message="SYNTHETIC-update",
            event_type="queue_update",
            entity_type="visit",
            entity_id=key,
        )

    first = await send(people[:2], "SYNTHETIC-first")
    first_ids = [row.delivery_id for row in first]
    engine = db_session.get_bind()
    event.listen(engine, "before_cursor_execute", count_cursor_reads)
    try:
        recipients = [*reversed(people), people[-1]]
        mixed = await send(recipients, "SYNTHETIC-first")
        assert [row.recipient_id for row in mixed] == [user.id for user in recipients]
        assert mixed[0] is mixed[-1]
        assert [row.delivery_id for row in mixed[3:5]] == first_ids[::-1]
        assert [row.sequence_id for row in mixed] == [1] * 6
        assert len(counters) == 1

        again = await send(people, "SYNTHETIC-first")
        assert [row.delivery_id for row in again] == [
            row.delivery_id for row in reversed(mixed[:-1])
        ]
        assert len(counters) == 1
        second = await send(people, "SYNTHETIC-second")
        assert [row.sequence_id for row in second] == [2] * 5
        assert len(counters) == 2
        assert db_session.query(NotificationDelivery).count() == 10
    finally:
        event.remove(engine, "before_cursor_execute", count_cursor_reads)


@pytest.mark.asyncio
@pytest.mark.parametrize(("department", "panel"), [
    ("Cardiology", "cardiologist"), ("Dermatology", "dermatologist"), ("Dentistry", "dentist"),
])
async def test_doctor_profile_uses_same_panel_for_inbox_counts_and_bulk_read(
    db_session, admin_user, department, panel,
):
    user = SimpleNamespace(id=admin_user.id, role="Doctor", is_superuser=False,
                           profile=SimpleNamespace(department=department))
    service = NotificationPlatformService(db_session)
    service.ws_manager = SimpleNamespace(send_json=AsyncMock())
    delivery = await service.record_delivery_for_user(
        user=user, event_type="lab_results", title="Results", message="Synthetic",
    )
    assert delivery.role == panel
    for role in (None, "doctor", panel):
        page = service.get_inbox(current_user=user, role=role)
        assert page["role"] == panel
        assert page["total"] == page["unread_count"] == 1
        assert service.get_unread_counts(current_user=user, role=role)["total"] == 1
    assert await service.mark_all_read(current_user=user, role="doctor") == 1
    assert service.get_unread_counts(current_user=user, role=panel)["total"] == 0


@pytest.mark.asyncio
async def test_inbox_stage_counts_and_batch_deduplication(db_session, admin_user):
    from app.models.notification import NotificationHistory

    service = NotificationPlatformService(db_session)
    service.ws_manager = SimpleNamespace(send_json=AsyncMock())
    for _ in range(2):
        deliveries = await service.record_delivery_for_users(
            users=[admin_user, admin_user], event_type="notification", title="Test", message="Synthetic",
        )
    service.ws_manager.send_json.assert_awaited_once()
    await service.mark_read(current_user=admin_user, delivery_id=deliveries[0].delivery_id)
    db_session.add(NotificationHistory(
        recipient_type="user", recipient_id=admin_user.id, recipient_contact="mobile_app",
        notification_type="notification", channel="mobile", content="Synthetic", status="failed",
    ))
    db_session.commit()
    stats = service.get_stats(days=1, include_external=True)
    assert stats["events_created"] == stats["inbox_seen"] == stats["inbox_read"] == 1
    assert stats["inbox_saved"] == stats["successful"] == 1
    assert stats["external_history"] == {"mobile": {"failed": 1}}


@pytest.mark.asyncio
async def test_equal_sequences_do_not_hide_next_item(db_session, admin_user):
    service = NotificationPlatformService(db_session)
    service.ws_manager = SimpleNamespace(send_json=AsyncMock())
    ids = []
    for index in range(3):
        delivery = await service.record_delivery_for_user(
            user=admin_user, event_type="notification", title="Synthetic", message=str(index),
        )
        ids.append(delivery.delivery_id)
        delivery.sequence_id = 1
        db_session.commit()
    page = service.get_inbox(current_user=admin_user, limit=2)
    assert [item["id"] for item in page["items"]] == ids[:0:-1]
    second = service.get_inbox(current_user=admin_user, limit=2, cursor=int(page["next_cursor"]))
    assert [item["id"] for item in second["items"]] == ids[:1]
    assert not second["has_more"]
