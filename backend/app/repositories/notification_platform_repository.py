"""Repository helpers for the backend-owned notification platform."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from sqlalchemy import and_, case, desc, func, or_, text, tuple_
from sqlalchemy.orm import Session, joinedload

from app.models.notification import (
    NotificationDelivery,
    NotificationEvent,
    NotificationHistory,
)


def _legacy_cashier_payment_event():
    """Old payment snapshots do not carry proof of recipient ownership."""
    return and_(func.lower(func.trim(NotificationEvent.source_module)) == "cashier",
                func.lower(func.trim(NotificationEvent.event_type)) == "payment_notification")


def _visible_notification_field(column, replacement: str | None):
    return case((_legacy_cashier_payment_event(), replacement), else_=column)


def _not_expired_event_filter():
    now = datetime.now(UTC).replace(tzinfo=None)
    return or_(NotificationEvent.expires_at.is_(None), NotificationEvent.expires_at > now)


class NotificationPlatformRepository:
    """Persistence boundary for notification events and deliveries."""

    # Keep the original integer cursor contract. On a tied boundary, use
    # a negative integer containing both 32-bit ordering columns.
    _CURSOR_BASE = 1 << 32

    @classmethod
    def page_cursor(cls, last: NotificationDelivery, following: NotificationDelivery) -> str:
        if last.sequence_id != following.sequence_id:
            return str(last.sequence_id)
        return str(-(last.sequence_id * cls._CURSOR_BASE + last.id))

    def __init__(self, db: Session):
        self.db = db

    def external_history_counts(self, *, since: datetime) -> dict[str, dict[str, int]]:
        rows = (
            self.db.query(NotificationHistory.channel, NotificationHistory.status,
                          func.count(NotificationHistory.id))
            .filter(NotificationHistory.created_at >= since)
            .group_by(NotificationHistory.channel, NotificationHistory.status)
            .all()
        )
        counts: dict[str, dict[str, int]] = {}
        for channel, status, count in rows:
            counts.setdefault(channel, {})[status] = count
        return counts

    # ---------------------------------------------------------------------
    # Events
    # ---------------------------------------------------------------------
    def get_event_by_dedup_key(self, *, dedup_key: str) -> NotificationEvent | None:
        # Concurrent producers of this same event must see the winner's
        # transaction before deciding whether to insert and broadcast.
        if self.db.get_bind().dialect.name == "postgresql":
            self.db.execute(
                text("SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))"),
                {"key": f"notification-event:{dedup_key}"},
            )
        return (
            self.db.query(NotificationEvent)
            .filter(NotificationEvent.dedup_key == dedup_key)
            .first()
        )

    def create_event(self, event: NotificationEvent) -> NotificationEvent:
        self.db.add(event)
        self.db.flush()
        self.db.refresh(event)
        return event

    # ---------------------------------------------------------------------
    # Deliveries
    # ---------------------------------------------------------------------
    def get_delivery_by_external_id(
        self, *, delivery_id: str
    ) -> NotificationDelivery | None:
        return (
            self.db.query(NotificationDelivery)
            .options(joinedload(NotificationDelivery.event))
            .filter(NotificationDelivery.delivery_id == delivery_id)
            .first()
        )

    def lock_and_get_deliveries(
        self, *, channel: str, keys: dict[int, str]
    ) -> dict[int, NotificationDelivery]:
        if not keys:
            return {}
        # Every channel shares one cursor per recipient. Lock in ascending
        # order, including when concurrent fan-outs overlap only partially.
        # Use a separate statement so READ COMMITTED sees the previous holder's
        # inserts after a wait, before checking duplicates or reading MAX.
        if self.db.get_bind().dialect.name == "postgresql":
            self.db.execute(
                text(
                    "SELECT pg_catalog.pg_advisory_xact_lock("
                    "pg_catalog.hashtext('notification_recipient'), r.id) "
                    "FROM pg_catalog.unnest(CAST(:ids AS integer[])) AS r(id) "
                    "ORDER BY r.id"
                ),
                {"ids": sorted(keys)},
            )
        rows = (
            self.db.query(NotificationDelivery)
            .options(joinedload(NotificationDelivery.event))
            .filter(
                NotificationDelivery.channel == channel,
                tuple_(
                    NotificationDelivery.recipient_id, NotificationDelivery.dedup_key
                ).in_(list(keys.items())),
            )
            .all()
        )
        return {row.recipient_id: row for row in rows}

    def next_sequence_ids(self, recipients: set[int]) -> dict[int, int]:
        if not recipients:
            return {}
        rows = (
            self.db.query(
                NotificationDelivery.recipient_id, func.max(NotificationDelivery.sequence_id)
            )
            .filter(NotificationDelivery.recipient_id.in_(recipients))
            .group_by(NotificationDelivery.recipient_id)
            .all()
        )
        maxima = dict(rows)
        return {uid: maxima.get(uid, 0) + 1 for uid in recipients}

    def create_deliveries(self, rows: list[NotificationDelivery]) -> None:
        if rows:
            self.db.add_all(rows)
            self.db.flush()

    def list_deliveries(
        self,
        *,
        recipient_id: int,
        role: str | None = None,
        status: str = "all",
        event_type: str | None = None,
        severity: str | None = None,
        department_key: str | None = None,
        search: str | None = None,
        cursor: int | None = None,
        limit: int = 50,
        offset: int = 0,
        delivery_id: str | None = None,
    ) -> list[NotificationDelivery]:
        query = (
            self.db.query(NotificationDelivery)
            .options(joinedload(NotificationDelivery.event))
            .join(NotificationDelivery.event)
            .filter(
                NotificationDelivery.recipient_id == recipient_id,
                _not_expired_event_filter(),
            )
        )

        if delivery_id is not None:
            query = query.filter(NotificationDelivery.delivery_id == delivery_id)
        if role:
            query = query.filter(func.lower(NotificationDelivery.role) == role.lower())

        if department_key:
            query = query.filter(
                func.lower(_visible_notification_field(NotificationDelivery.department_key, None)) == department_key.lower()
            )

        if status == "unread":
            query = query.filter(
                NotificationDelivery.read_at.is_(None),
                NotificationDelivery.archived_at.is_(None),
            )
        elif status == "archived":
            query = query.filter(NotificationDelivery.archived_at.is_not(None))
        else:
            query = query.filter(NotificationDelivery.archived_at.is_(None))

        if event_type:
            query = query.filter(
                func.lower(_visible_notification_field(NotificationEvent.event_type, "notification")) == event_type.lower()
            )

        if severity:
            query = query.filter(func.lower(_visible_notification_field(NotificationEvent.severity, "info")) == severity.lower())

        if search:
            term = f"%{search.strip()}%"
            query = query.filter(
                or_(
                    _visible_notification_field(NotificationEvent.title, "Новое уведомление").ilike(term),
                    _visible_notification_field(NotificationEvent.message, "Откройте личный кабинет для просмотра.").ilike(term),
                    _visible_notification_field(NotificationEvent.event_type, "notification").ilike(term),
                    NotificationDelivery.channel.ilike(term),
                    NotificationDelivery.role.ilike(term),
                    _visible_notification_field(NotificationDelivery.department_key, None).ilike(term),
                )
            )

        if cursor is not None and cursor < 0:
            sequence, row_id = divmod(-cursor, self._CURSOR_BASE)
            if not (0 < sequence < 2**31 and 0 < row_id < 2**31):
                return []
            query = query.filter(or_(
                NotificationDelivery.sequence_id < sequence,
                and_(NotificationDelivery.sequence_id == sequence, NotificationDelivery.id < row_id),
            ))
        elif cursor is not None:
            query = query.filter(NotificationDelivery.sequence_id < cursor)

        return (
            query.order_by(
                desc(NotificationDelivery.sequence_id),
                desc(NotificationDelivery.id),
            )
            .offset(offset)
            .limit(limit)
            .all()
        )

    def count_deliveries(
        self,
        *,
        recipient_id: int,
        role: str | None = None,
        status: str = "all",
        department_key: str | None = None,
        event_type: str | None = None,
        severity: str | None = None,
        search: str | None = None,
    ) -> int:
        query = (
            self.db.query(func.count(NotificationDelivery.id))
            .select_from(NotificationDelivery)
            .join(NotificationDelivery.event)
            .filter(
                NotificationDelivery.recipient_id == recipient_id,
                _not_expired_event_filter(),
            )
        )

        if role:
            query = query.filter(func.lower(NotificationDelivery.role) == role.lower())

        if department_key:
            query = query.filter(
                func.lower(_visible_notification_field(NotificationDelivery.department_key, None)) == department_key.lower()
            )

        if status == "unread":
            query = query.filter(
                NotificationDelivery.read_at.is_(None),
                NotificationDelivery.archived_at.is_(None),
            )
        elif status == "archived":
            query = query.filter(NotificationDelivery.archived_at.is_not(None))
        else:
            query = query.filter(NotificationDelivery.archived_at.is_(None))

        if event_type:
            query = query.filter(
                func.lower(_visible_notification_field(NotificationEvent.event_type, "notification")) == event_type.lower()
            )

        if severity:
            query = query.filter(func.lower(_visible_notification_field(NotificationEvent.severity, "info")) == severity.lower())

        if search:
            term = f"%{search.strip()}%"
            query = query.filter(
                or_(
                    _visible_notification_field(NotificationEvent.title, "Новое уведомление").ilike(term),
                    _visible_notification_field(NotificationEvent.message, "Откройте личный кабинет для просмотра.").ilike(term),
                    _visible_notification_field(NotificationEvent.event_type, "notification").ilike(term),
                    NotificationDelivery.channel.ilike(term),
                    NotificationDelivery.role.ilike(term),
                    _visible_notification_field(NotificationDelivery.department_key, None).ilike(term),
                )
            )

        return int(query.scalar() or 0)

    def count_unread_deliveries(
        self,
        *,
        recipient_id: int,
        role: str | None = None,
        department_key: str | None = None,
    ) -> int:
        query = (
            self.db.query(func.count(NotificationDelivery.id))
            .select_from(NotificationDelivery)
            .join(NotificationDelivery.event)
            .filter(
                NotificationDelivery.recipient_id == recipient_id,
                NotificationDelivery.read_at.is_(None),
                NotificationDelivery.archived_at.is_(None),
                _not_expired_event_filter(),
            )
        )

        if role:
            query = query.filter(func.lower(NotificationDelivery.role) == role.lower())

        if department_key:
            query = query.filter(
                func.lower(_visible_notification_field(NotificationDelivery.department_key, None)) == department_key.lower()
            )

        return int(query.scalar() or 0)

    def count_unread_by_role(self, *, recipient_id: int) -> dict[str, int]:
        rows = (
            self.db.query(
                NotificationDelivery.role,
                func.count(NotificationDelivery.id).label("count"),
            )
            .join(NotificationDelivery.event)
            .filter(
                NotificationDelivery.recipient_id == recipient_id,
                NotificationDelivery.read_at.is_(None),
                NotificationDelivery.archived_at.is_(None),
                _not_expired_event_filter(),
            )
            .group_by(NotificationDelivery.role)
            .all()
        )

        return {role or "unknown": int(count) for role, count in rows}

    def count_unread_by_channel(self, *, recipient_id: int) -> dict[str, int]:
        rows = (
            self.db.query(
                NotificationDelivery.channel,
                func.count(NotificationDelivery.id).label("count"),
            )
            .join(NotificationDelivery.event)
            .filter(
                NotificationDelivery.recipient_id == recipient_id,
                NotificationDelivery.read_at.is_(None),
                NotificationDelivery.archived_at.is_(None),
                _not_expired_event_filter(),
            )
            .group_by(NotificationDelivery.channel)
            .all()
        )

        return {channel or "unknown": int(count) for channel, count in rows}

    def count_unread_by_severity(self, *, recipient_id: int) -> dict[str, int]:
        visible_severity = _visible_notification_field(NotificationEvent.severity, "info").label("visible_severity")
        rows = (
            self.db.query(
                visible_severity,
                func.count(NotificationDelivery.id).label("count"),
            )
            .join(NotificationDelivery.event)
            .filter(
                NotificationDelivery.recipient_id == recipient_id,
                NotificationDelivery.read_at.is_(None),
                NotificationDelivery.archived_at.is_(None),
                _not_expired_event_filter(),
            )
            .group_by("visible_severity")
            .all()
        )

        return {severity or "unknown": int(count) for severity, count in rows}

    def list_recent_deliveries(
        self,
        *,
        limit: int = 10,
        since: datetime | None = None,
    ) -> list[NotificationDelivery]:
        query = (
            self.db.query(NotificationDelivery)
            .options(joinedload(NotificationDelivery.event))
            .join(NotificationDelivery.event)
            .filter(_not_expired_event_filter())
        )
        if since is not None:
            query = query.filter(NotificationDelivery.created_at >= since)
        return query.order_by(desc(NotificationDelivery.created_at)).limit(limit).all()

    def mark_delivery_seen(
        self, *, delivery: NotificationDelivery, seen_at: datetime | None = None
    ) -> NotificationDelivery:
        delivery.seen_at = seen_at or datetime.now(UTC)
        if delivery.delivery_status not in {"seen", "read", "archived"}:
            delivery.delivery_status = "seen"
        self.db.flush()
        self.db.refresh(delivery)
        return delivery

    def mark_delivery_read(
        self, *, delivery: NotificationDelivery, read_at: datetime | None = None
    ) -> NotificationDelivery:
        now = read_at or datetime.now(UTC)
        if delivery.seen_at is None:
            delivery.seen_at = now
        delivery.read_at = now
        if delivery.delivery_status != "archived":
            delivery.delivery_status = "read"
        self.db.flush()
        self.db.refresh(delivery)
        return delivery

    def archive_delivery(
        self, *, delivery: NotificationDelivery, archived_at: datetime | None = None
    ) -> NotificationDelivery:
        now = archived_at or datetime.now(UTC)
        if delivery.seen_at is None:
            delivery.seen_at = now
        if delivery.read_at is None:
            delivery.read_at = now
        delivery.archived_at = now
        delivery.delivery_status = "archived"
        self.db.flush()
        self.db.refresh(delivery)
        return delivery

    def mark_all_read(
        self,
        *,
        recipient_id: int,
        role: str | None = None,
        department_key: str | None = None,
    ) -> int:
        query = self.db.query(NotificationDelivery).filter(
            NotificationDelivery.recipient_id == recipient_id,
            NotificationDelivery.read_at.is_(None),
            NotificationDelivery.archived_at.is_(None),
        )

        if role:
            query = query.filter(func.lower(NotificationDelivery.role) == role.lower())

        if department_key:
            query = query.join(NotificationDelivery.event).filter(
                func.lower(_visible_notification_field(NotificationDelivery.department_key, None)) == department_key.lower()
            )

        deliveries = query.all()
        now = datetime.now(UTC)
        for delivery in deliveries:
            delivery.seen_at = delivery.seen_at or now
            delivery.read_at = now
            delivery.delivery_status = "read"

        self.db.flush()
        return len(deliveries)

    def commit(self) -> None:
        self.db.commit()

    def refresh(self, obj: Any) -> Any:
        self.db.refresh(obj)
        return obj

    def rollback(self) -> None:
        self.db.rollback()
