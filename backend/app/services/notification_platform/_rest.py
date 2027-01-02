"""Rest mixin for NotificationPlatformService.

Split from notification_platform_service.py.
"""
from __future__ import annotations

from collections.abc import Callable

from app.repositories.notification_platform_repository import (
    _visible_notification_field,
)
from app.services.notification_platform._base import *  # noqa: F401, F403
from app.services.notification_platform._base import (
    NotificationPlatformServiceMixinBase,
)


def _is_legacy_cashier_payment(event: NotificationEvent) -> bool:
    return (str(event.source_module or "").strip().lower() == "cashier"
            and str(event.event_type or "").strip().lower() == "payment_notification")


class RestMixin(NotificationPlatformServiceMixinBase):
    """Rest methods."""

    # Only the dedicated notification socket owns the whole DB session.
    # HTTP callers and producers retain their existing transaction boundaries.
    before_socket_send: Callable[[], None] | None = None

    @staticmethod
    def _event_is_expired(event: NotificationEvent | None) -> bool:
        if event is None or event.expires_at is None:
            return False
        expires_at = event.expires_at
        if expires_at.tzinfo is not None:
            expires_at = expires_at.astimezone(UTC).replace(tzinfo=None)
        return expires_at <= datetime.now(UTC).replace(tzinfo=None)

    async def _broadcast_delivery(
        self,
        user_id: int,
        delivery: NotificationDelivery,
        *,
        state_update: bool = False,
    ) -> None:
        event = delivery.event
        if self._event_is_expired(event):
            return
        transport_type = self.TRANSPORT_NOTIFICATION
        if state_update:
            transport_type = self.TRANSPORT_NOTIFICATION_UPDATE
        elif event.event_type in {"queue_update", "queue_changed"}:
            transport_type = self.TRANSPORT_QUEUE_UPDATE
        elif event.event_type == "system_alert":
            transport_type = self.TRANSPORT_SYSTEM_ALERT

        envelope = self.serialize_delivery(delivery)
        payload = {
            "type": transport_type,
            "event_type": envelope["event_type"],
            "notification_type": envelope["notification_type"],
            "delivery_id": delivery.delivery_id,
            "event_id": event.event_id,
            "sequence_id": delivery.sequence_id,
            "recipient_id": delivery.recipient_id,
            "recipient_type": delivery.recipient_type,
            "role": delivery.role,
            "department_key": envelope["department_key"],
            "channel": delivery.channel,
            "expires_at": event.expires_at.isoformat() if event.expires_at else None,
            "title": envelope["title"],
            "message": envelope["message"],
            "status": delivery.delivery_status,
            "delivery_status": delivery.delivery_status,
            "is_read": delivery.read_at is not None,
            "is_seen": delivery.seen_at is not None,
            "is_archived": delivery.archived_at is not None,
            "created_at": envelope["created_at"],
            "notification": envelope,
        }

        logger.info(
            "[Notifications] broadcasting websocket delivery",
            extra={
                "user_id": user_id,
                "delivery_id": delivery.delivery_id,
                "event_type": envelope["event_type"],
            },
        )
        if state_update and self.before_socket_send is not None:
            self.before_socket_send()
        await self.ws_manager.send_json(payload, user_id)


    def serialize_delivery(self, delivery: NotificationDelivery) -> dict[str, Any]:
        event = delivery.event
        result = {
            "id": delivery.delivery_id,
            "delivery_id": delivery.delivery_id,
            "event_id": event.event_id,
            "sequence_id": delivery.sequence_id,
            "notification_type": event.event_type,
            "event_type": event.event_type,
            "title": event.title,
            "message": event.message,
            "severity": event.severity,
            "priority": event.priority,
            "recipient_type": delivery.recipient_type,
            "recipient_id": delivery.recipient_id,
            "role": delivery.role,
            "department_key": delivery.department_key,
            "channel": delivery.channel,
            "status": delivery.delivery_status,
            "delivery_status": delivery.delivery_status,
            "is_read": delivery.read_at is not None,
            "is_seen": delivery.seen_at is not None,
            "is_archived": delivery.archived_at is not None,
            "correlation_id": event.correlation_id,
            "dedup_key": delivery.dedup_key,
            "deep_link": event.deep_link,
            "expires_at": event.expires_at.isoformat() if event.expires_at else None,
            "payload_snapshot": delivery.payload_snapshot or event.payload_snapshot,
            "created_at": delivery.created_at.isoformat(),
            "dispatched_at": delivery.dispatched_at.isoformat()
            if delivery.dispatched_at
            else None,
            "first_delivered_at": delivery.first_delivered_at.isoformat()
            if delivery.first_delivered_at
            else None,
            "seen_at": delivery.seen_at.isoformat() if delivery.seen_at else None,
            "read_at": delivery.read_at.isoformat() if delivery.read_at else None,
            "archived_at": delivery.archived_at.isoformat()
            if delivery.archived_at
            else None,
        }
        if _is_legacy_cashier_payment(event):
            # These historical records never captured a subject ownership
            # generation. Keep the inbox entry, but do not expose the stored
            # payment snapshot after a patient changes linked account.
            title, message = "Новое уведомление", "Откройте личный кабинет для просмотра."
            result.update(notification_type="notification", event_type="notification",
                          title=title, message=message, severity="info", priority="normal",
                          department_key=None,
                          correlation_id=None, dedup_key=f"legacy:{delivery.delivery_id}",
                          deep_link="/patient", payload_snapshot={"title": title, "message": message, "metadata": {}})
        return result


    def serialize_stats_item(self, delivery: NotificationDelivery) -> dict[str, Any]:
        event = delivery.event
        if _is_legacy_cashier_payment(event):
            return {"id": delivery.delivery_id, "notification_type": "notification",
                    "status": delivery.delivery_status, "message": "Откройте личный кабинет для просмотра.",
                    "created_at": delivery.created_at, "role": delivery.role,
                    "channel": delivery.channel, "severity": "info"}
        return {
            "id": delivery.delivery_id,
            "notification_type": event.event_type,
            "status": delivery.delivery_status,
            "message": event.message,
            "created_at": delivery.created_at,
            "role": delivery.role,
            "channel": delivery.channel,
            "severity": event.severity,
        }

    # ------------------------------------------------------------------
    # Inbox queries
    # ------------------------------------------------------------------


    def _inbox_role(self, user: User, requested: str | None) -> str | None:
        # Older clients send the profile role, while deliveries are scoped
        # to the doctor's active panel. Keep explicit panel filters intact.
        role = self.normalize_role(requested)
        if role is None or (role == "doctor" and self.normalize_role(user.role) == "doctor"):
            return self.resolve_panel_role_for_user(user)
        return role

    def lookup_inbox_delivery(self, *, current_user: User, delivery_id: str) -> list[dict[str, Any]]:
        """Resolve a private mobile hint with the same visibility rules as the inbox."""
        rows = self.repository.list_deliveries(
            recipient_id=current_user.id, role=self.resolve_panel_role_for_user(current_user),
            delivery_id=delivery_id, status="all", limit=1,
        )
        return [self.serialize_delivery(row) for row in rows]

    def get_inbox(
        self,
        *,
        current_user: User,
        role: str | None = None,
        status: str = "all",
        event_type: str | None = None,
        severity: str | None = None,
        department_key: str | None = None,
        search: str | None = None,
        cursor: int | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> dict[str, Any]:
        panel_role = self._inbox_role(current_user, role)
        normalized_department = self.normalize_department_key(department_key)

        deliveries = self.repository.list_deliveries(
            recipient_id=current_user.id,
            role=panel_role,
            status=status,
            event_type=event_type,
            severity=severity,
            department_key=normalized_department,
            search=search,
            cursor=cursor,
            limit=limit + 1,
            offset=offset,
        )
        total = self.repository.count_deliveries(
            recipient_id=current_user.id,
            role=panel_role,
            status=status,
            event_type=event_type,
            severity=severity,
            department_key=normalized_department,
            search=search,
        )
        unread_count = self.repository.count_unread_deliveries(
            recipient_id=current_user.id,
            role=panel_role,
            department_key=normalized_department,
        )

        has_more = len(deliveries) > limit
        items = [self.serialize_delivery(delivery) for delivery in deliveries[:limit]]
        next_cursor = (
            self.repository.page_cursor(deliveries[limit - 1], deliveries[limit])
            if has_more and items else None
        )

        logger.info(
            "[Notifications] inbox fetched",
            extra={
                "user_id": current_user.id,
                "role": panel_role,
                "status": status,
                "count": len(items),
                "unread_count": unread_count,
            },
        )

        return {
            "items": items,
            "total": total,
            "unread_count": unread_count,
            "next_cursor": next_cursor,
            "has_more": has_more,
            "cursor": str(cursor) if cursor is not None else None,
            "role": panel_role,
            "status": status,
        }


    def get_unread_counts(
        self,
        *,
        current_user: User,
        role: str | None = None,
        department_key: str | None = None,
    ) -> dict[str, Any]:
        panel_role = self._inbox_role(current_user, role)
        normalized_department = self.normalize_department_key(department_key)

        total = self.repository.count_unread_deliveries(
            recipient_id=current_user.id,
            role=panel_role,
            department_key=normalized_department,
        )
        return {
            "total": total,
            "by_role": self.repository.count_unread_by_role(recipient_id=current_user.id),
            "by_channel": self.repository.count_unread_by_channel(recipient_id=current_user.id),
            "by_severity": self.repository.count_unread_by_severity(
                recipient_id=current_user.id
            ),
        }


    def get_stats(self, *, days: int = 7, include_external: bool = False) -> dict[str, Any]:
        since = self._now() - timedelta(days=days)
        events_created = self.db.query(func.count(NotificationEvent.id)).filter(
            NotificationEvent.created_at >= since
        ).scalar()
        inbox_saved, inbox_seen, inbox_read = self.db.query(
            func.count(NotificationDelivery.first_delivered_at),
            func.count(NotificationDelivery.seen_at),
            func.count(NotificationDelivery.read_at),
        ).filter(
            NotificationDelivery.created_at >= since,
            NotificationDelivery.channel == self.INBOX_CHANNEL,
        ).one()

        total_query = self.db.query(NotificationDelivery).filter(
            NotificationDelivery.created_at >= since
        )
        total_sent = total_query.count()

        successful = (
            self.db.query(func.count(NotificationDelivery.id))
            .filter(
                NotificationDelivery.created_at >= since,
                NotificationDelivery.delivery_status.in_(
                    ["delivered", "seen", "read", "archived"]
                ),
            )
            .scalar()
            or 0
        )
        failed = (
            self.db.query(func.count(NotificationDelivery.id))
            .filter(
                NotificationDelivery.created_at >= since,
                NotificationDelivery.delivery_status == "failed",
            )
            .scalar()
            or 0
        )
        pending = (
            self.db.query(func.count(NotificationDelivery.id))
            .filter(
                NotificationDelivery.created_at >= since,
                NotificationDelivery.delivery_status.in_(["pending", "dispatched"]),
            )
            .scalar()
            or 0
        )

        by_channel_rows = (
            self.db.query(
                NotificationDelivery.channel,
                func.count(NotificationDelivery.id).label("count"),
            )
            .filter(NotificationDelivery.created_at >= since)
            .group_by(NotificationDelivery.channel)
            .all()
        )
        by_channel = {channel or "unknown": int(count) for channel, count in by_channel_rows}

        visible_event_type = _visible_notification_field(NotificationEvent.event_type, "notification").label("visible_event_type")
        by_type_rows = (
            self.db.query(
                visible_event_type,
                func.count(NotificationDelivery.id).label("count"),
            )
            .join(NotificationDelivery.event)
            .filter(NotificationDelivery.created_at >= since)
            .group_by("visible_event_type")
            .all()
        )
        by_type = {event_type or "unknown": int(count) for event_type, count in by_type_rows}

        recent_activity = [
            self.serialize_stats_item(delivery)
            for delivery in self.repository.list_recent_deliveries(limit=10, since=since)
        ]

        return {
            "period_days": days,
            "events_created": events_created,
            "inbox_saved": inbox_saved,
            "inbox_seen": inbox_seen,
            "inbox_read": inbox_read,
            "external_history": (
                self.repository.external_history_counts(since=since) if include_external else {}
            ),
            "total_sent": int(total_sent),
            "successful": int(successful),
            "failed": int(failed),
            "pending": int(pending),
            "success_rate": (successful / total_sent * 100) if total_sent else 0,
            "by_channel": by_channel,
            "by_type": by_type,
            "recent_activity": recent_activity,
        }

    # ------------------------------------------------------------------
    # State mutation
    # ------------------------------------------------------------------


    async def record_delivery_for_user(
        self,
        *,
        user: User,
        event_type: str,
        title: str,
        message: str,
        source_module: str = "notifications",
        recipient_type: str = "user",
        severity: str = "info",
        priority: str = "normal",
        correlation_id: str | None = None,
        actor_id: int | None = None,
        actor_role: str | None = None,
        entity_type: str | None = None,
        entity_id: str | int | None = None,
        payload_snapshot: dict[str, Any] | None = None,
        deep_link: str | None = None,
        expires_at: datetime | None = None,
        transport_type: str = NotificationPlatformServiceMixinBase.TRANSPORT_NOTIFICATION,
        subject_after_commit=None,
        subject_before_send=None,
        created_ids: set[str] | None = None,
    ) -> NotificationDelivery | None:
        panel_role = self.resolve_panel_role_for_user(user)
        normalized_event_type = self.normalize_event_type(event_type)
        snapshot = payload_snapshot or self._build_payload_snapshot(
            title=title,
            message=message,
            deep_link=deep_link,
            metadata=None,
        )
        event = self._create_or_get_event(
            event_type=normalized_event_type,
            source_module=source_module,
            scope_key=f"user:{user.id}",
            title=title,
            message=message,
            severity=severity,
            priority=priority,
            correlation_id=correlation_id,
            actor_id=actor_id,
            actor_role=actor_role,
            entity_type=entity_type,
            entity_id=entity_id,
            payload_snapshot=snapshot,
            deep_link=deep_link,
            expires_at=expires_at,
        )
        inserted: set[str] = set()
        delivery = self._create_or_get_delivery(
            event=event,
            created_ids=inserted,
            recipient_type=recipient_type,
            recipient_id=user.id,
            role=panel_role,
            department_key=self.normalize_department_key(
                getattr(user.profile, "department", None)
            ),
            channel=self.INBOX_CHANNEL,
            payload_snapshot=snapshot,
        )
        self.repository.commit()
        # Subject-bound callers must revalidate after this internal commit;
        # transaction-local schema/auth checks do not survive it. No external
        # broadcast occurs when that proof has become unavailable.
        if subject_after_commit is not None and not subject_after_commit():
            return None
        if subject_before_send is not None and not subject_before_send():
            return None
        if not inserted:
            return delivery
        if created_ids is not None:
            created_ids.update(inserted)
        await self._broadcast_delivery_with_policy(
            user=user,
            delivery=delivery,
            event_type=normalized_event_type,
            severity=severity,
            priority=priority,
        )
        return delivery


    async def record_delivery_for_users(
        self,
        *,
        users: list[User],
        event_type: str,
        title: str,
        message: str,
        source_module: str = "notifications",
        recipient_type: str = "user",
        severity: str = "info",
        priority: str = "normal",
        correlation_id: str | None = None,
        actor_id: int | None = None,
        actor_role: str | None = None,
        entity_type: str | None = None,
        entity_id: str | int | None = None,
        payload_snapshot: dict[str, Any] | None = None,
        deep_link: str | None = None,
        expires_at: datetime | None = None,
        transport_type: str = NotificationPlatformServiceMixinBase.TRANSPORT_NOTIFICATION,
    ) -> list[NotificationDelivery]:
        if not users:
            return []

        normalized_event_type = self.normalize_event_type(event_type)
        snapshot = payload_snapshot or self._build_payload_snapshot(
            title=title,
            message=message,
            deep_link=deep_link,
            metadata=None,
        )
        event = self._create_or_get_event(
            event_type=normalized_event_type,
            source_module=source_module,
            scope_key=f"scope:{normalized_event_type}:{source_module}",
            title=title,
            message=message,
            severity=severity,
            priority=priority,
            correlation_id=correlation_id,
            actor_id=actor_id,
            actor_role=actor_role,
            entity_type=entity_type,
            entity_id=entity_id,
            payload_snapshot=snapshot,
            deep_link=deep_link,
            expires_at=expires_at,
        )

        # Resolve profiles before acquiring the shared inbox locks. Rebuild
        # the original order (including repeats) for the realtime callbacks.
        recipients = {}
        for user in users:
            if user.id not in recipients:
                recipients[user.id] = (
                    self.resolve_panel_role_for_user(user),
                    self.normalize_department_key(getattr(user.profile, "department", None)),
                )
        inserted: set[str] = set()
        by_recipient = self._create_or_get_deliveries(
            created_ids=inserted,
            event=event,
            recipient_type=recipient_type,
            recipients=recipients,
            channel=self.INBOX_CHANNEL,
            payload_snapshot=snapshot,
        )
        deliveries = [by_recipient[user.id] for user in users]
        self.repository.commit()

        for user, delivery in zip(users, deliveries, strict=True):
            if delivery.delivery_id not in inserted:
                continue
            inserted.remove(delivery.delivery_id)
            await self._broadcast_delivery_with_policy(
                user=user,
                delivery=delivery,
                event_type=normalized_event_type,
                severity=severity,
                priority=priority,
            )

        return deliveries


    async def mark_seen(
        self, *, current_user: User, delivery_id: str
    ) -> NotificationDelivery:
        delivery = self.repository.get_delivery_by_external_id(delivery_id=delivery_id)
        if not delivery or delivery.recipient_id != current_user.id:
            raise PermissionError("Delivery not found")
        updated = self.repository.mark_delivery_seen(delivery=delivery)
        self.repository.commit()
        await self._broadcast_delivery(current_user.id, updated, state_update=True)
        return updated


    async def mark_read(
        self, *, current_user: User, delivery_id: str
    ) -> NotificationDelivery:
        delivery = self.repository.get_delivery_by_external_id(delivery_id=delivery_id)
        if not delivery or delivery.recipient_id != current_user.id:
            raise PermissionError("Delivery not found")
        updated = self.repository.mark_delivery_read(delivery=delivery)
        self.repository.commit()
        await self._broadcast_delivery(current_user.id, updated, state_update=True)
        return updated


    async def archive(
        self, *, current_user: User, delivery_id: str
    ) -> NotificationDelivery:
        delivery = self.repository.get_delivery_by_external_id(delivery_id=delivery_id)
        if not delivery or delivery.recipient_id != current_user.id:
            raise PermissionError("Delivery not found")
        updated = self.repository.archive_delivery(delivery=delivery)
        self.repository.commit()
        await self._broadcast_delivery(current_user.id, updated, state_update=True)
        return updated


    async def mark_all_read(
        self,
        *,
        current_user: User,
        role: str | None = None,
        department_key: str | None = None,
    ) -> int:
        normalized_role = self._inbox_role(current_user, role)
        normalized_department = self.normalize_department_key(department_key)
        count = self.repository.mark_all_read(
            recipient_id=current_user.id,
            role=normalized_role,
            department_key=normalized_department,
        )
        self.repository.commit()
        logger.info(
            "[Notifications] mark_all_read",
            extra={
                "user_id": current_user.id,
                "count": count,
            },
        )
        return count


def get_notification_platform_service(db: Session) -> NotificationPlatformService:
    return _resolve_platform_service_class()(db)


def _resolve_platform_service_class():
    # Local helper kept for backward-compat with code that monkeypatches
    # ``app.services.notification_platform_service.get_notification_ws_manager``
    # and similar shims. Resolved lazily to avoid the circular import that
    # occurs because ``app.services.notification_platform`` imports this
    # mixin module before ``NotificationPlatformService`` is defined.
    from app.services.notification_platform import NotificationPlatformService

    return NotificationPlatformService



