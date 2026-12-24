"""
Модели для онлайн-очереди согласно detail.md стр. 224-257

============================================================================
✅ OFFICIAL SSOT (Single Source of Truth) for Queue System
============================================================================

These models represent the OFFICIAL and PREFERRED queue system architecture:
  - DailyQueue: Specialist-based daily queues (SSOT)
  - QueueResource: doctorless queue routing registry (QD-2A expand)
  - OnlineQueueEntry: Queue entries with full metadata (SSOT)
  - QueueToken: QR code tokens for online registration (SSOT)

All NEW queue features MUST use these models.

DEPRECATED ALTERNATIVE:
  - app/models/online.py (OnlineDay) - legacy department-based system
  - app/services/online_queue.py - legacy service for appointments

See also:
  - docs/ONLINE_QUEUE_SYSTEM_IMPLEMENTATION.md (full specification)
  - docs/QUEUE_SYSTEM_ARCHITECTURE.md (architecture guide)
============================================================================
"""

from __future__ import annotations

from datetime import UTC, date, datetime
from typing import TYPE_CHECKING, Any

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    String,
    Text,
    func,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship
from sqlalchemy.sql import func

from app.db.base_class import Base

if TYPE_CHECKING:
    from app.models.clinic import Doctor
    from app.models.patient import Patient
    from app.models.user import User
    from app.models.visit import Visit


# QD-2D CONTRACT (0063, ADR-001 stage table): exactly one owner per
# queue. The CASE-sum form (not PG-only num_nonnulls) is deliberate —
# the model CheckConstraint must compile on BOTH the runtime
# PostgreSQL schema and the SQLite test dialect (Base.metadata drives
# the integration-test schema), so the portable expression is the SSOT
# for the migration and the model alike.
_OWNER_XOR_CHECK = (
    "(CASE WHEN specialist_id IS NULL THEN 0 ELSE 1 END)"
    " + (CASE WHEN queue_resource_id IS NULL THEN 0 ELSE 1 END) = 1"
)
_DAILY_QUEUE_POLICY_VERSION_CHECK = (
    "policy_version IN ('legacy', 'daily_online_issuances_v1')"
)
_DAILY_QUEUE_ONLINE_ISSUED_COUNT_CHECK = "online_issued_count >= 0"

# ADR-001 stage D: partial active uniqueness on (day, queue_resource_id)
# — one ACTIVE resource queue per (day, resource). The predicate is
# mirrored dialect-by-dialect (postgresql_where AND sqlite_where) so
# the test dialect enforces the SAME partial contract, not the
# stricter full-column unique a bare Index would produce on SQLite
# (the patient_relationships precedent accepted the stricter shape;
# daily_queues cannot — inactive rows and NULL-owner rows must stay
# duplicate-legal, the predicate IS the contract).
_ACTIVE_RESOURCE_UNIQUE_WHERE = text("active AND queue_resource_id IS NOT NULL")
# RQ-14.a.1: doctor-owned active queues are unique per (day, doctor,
# effective tag). COALESCE folds the queue_tag=NULL batch writers
# (queue_batch_repository) into the same key as a no-tag queue.
_ACTIVE_DOCTOR_UNIQUE_WHERE = text("active AND specialist_id IS NOT NULL")


class QueueResource(Base):
    """Реестр безврачебных ресурсов очереди (QD-2A expand)

    Физическая замена synthetic-пары User+Doctor (lab_resource и т.д.):
    DailyQueue.queue_resource_id ссылается сюда. Это справочник — НЕ
    аккаунт: логина/RBAC-роли у него нет и не будет (синтетические
    идентичности выходят из оборота в QD-2E).

    Поля нумерации повторяют Doctor.start_number_online /
    max_online_per_day (queue_svc/_operations.py и GraphQL-мутации
    читают их у ресурс-врача сегодня) — QueueResource несёт эквивалент
    для ресурсных очередей.

    Стадийный контракт (QD-2 FINAL, 2026-09-07): стадия A — только
    схема; сиды lab/ecg и политика дублей — QD-2B; рантайм-переключение
    резолверов — QD-2C; XOR/уникальность — QD-2D. Семантика
    queue_tag — точное совпадение со значением DailyQueue.queue_tag
    (exact-tag-wins), НЕ префикс и НЕ «общий владелец».
    """

    __tablename__ = "queue_resources"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    # Машинный идентификатор строки реестра (для админ-UI/QD-2B сидов)
    code: Mapped[str] = mapped_column(
        String(50), unique=True, nullable=False, index=True
    )
    # Точное значение DailyQueue.queue_tag, которым владеет ресурс
    queue_tag: Mapped[str] = mapped_column(
        String(32), unique=True, nullable=False, index=True
    )
    display_name: Mapped[str] = mapped_column(String(200), nullable=False)
    active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    start_number_online: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    max_online_per_day: Mapped[int] = mapped_column(Integer, default=15, nullable=False)
    default_cabinet: Mapped[str | None] = mapped_column(String(20), nullable=True)

    created_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    updated_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class DailyQueue(Base):
    """Ежедневные очереди по специалистам

    Стадийный контракт владения (QD-2 FINAL, ADR-001 addendum): стадия A
    (0058) сделала обе оси nullable; стадии B–C (0059 + рантайм) ввели
    мост двойного владения (synthetic Doctor + QueueResource) — форма,
    задокументированная ТОЛЬКО для B–C; стадия D (0063) замкнула мост
    (specialist_id → NULL на ресурсных строках) и ввела XOR-контракт
    ровно одного владельца + partial active uniqueness. QD-2E удалит
    синтетические пары и словарь моста.
    """

    __tablename__ = "daily_queues"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    day: Mapped[date] = mapped_column(Date, nullable=False, index=True)  # YYYY-MM-DD
    # Двойной владелец (QD-2A expand, XOR с 0063/QD-2D): specialist_id
    # (врач, FK к doctors.id) ИЛИ queue_resource_id (безврачебный
    # ресурс, FK к queue_resources.id) — ровно один, никогда оба и
    # никогда ни одного (ck_daily_queues_owner_xor).
    specialist_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("doctors.id"), nullable=True, index=True
    )  # FK к doctors.id (ось врача)
    queue_resource_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("queue_resources.id"), nullable=True, index=True
    )  # FK к queue_resources.id (ось ресурса)
    queue_tag: Mapped[str | None] = mapped_column(
        String(32), nullable=True, index=True
    )  # ecg, lab, cardiology_common, etc.
    active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    opened_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )  # Факт открытия приема
    # While reception is open, opened_at is authoritative. Preserve the first
    # cutoff if staff reset it to re-enable ordinary online registration.
    morning_qr_closed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )

    # Информация о кабинете
    cabinet_number: Mapped[str | None] = mapped_column(
        String(20), nullable=True, index=True
    )
    cabinet_floor: Mapped[int | None] = mapped_column(Integer, nullable=True)
    cabinet_building: Mapped[str | None] = mapped_column(String(50), nullable=True)

    # Временные ограничения для онлайн записи
    online_start_time: Mapped[str] = mapped_column(
        String(5), default="07:00", nullable=False
    )
    online_end_time: Mapped[str] = mapped_column(
        String(5), default="09:00", nullable=False
    )  # HH:MM или null если до opened_at
    max_online_entries: Mapped[int] = mapped_column(
        Integer, default=15, nullable=False
    )  # Максимум записей онлайн

    # T06.1: persisted selector for the policy applied when this daily queue
    # was created. Existing queues are legacy; the DB default also keeps old
    # writers compatible until the shared T06.2 creation policy is deployed.
    policy_version: Mapped[str] = mapped_column(
        String(32),
        default="legacy",
        server_default=text("'legacy'"),
        nullable=False,
    )
    # D1 count for successful standalone online issuances under v1. Legacy
    # rows receive a technical zero; it is not a reconstructed history count.
    online_issued_count: Mapped[int] = mapped_column(
        Integer,
        default=0,
        server_default=text("0"),
        nullable=False,
    )

    # RQ-13.b (D-06 APPROVED, E-039): снимок применённых параметров дня —
    # стартовый номер. Замораживается ПРИ СОЗДАНИИ дня из эффективного
    # значения (владелец: QueueResource/Doctor.start_number_online, иначе
    # клиника-уровень — см. effective_day_start_number) и НЕ следует за
    # живыми настройками: «Новые настройки не меняют выданные номера и
    # историю текущего дня». 0067: NOT NULL DEFAULT 1, бэкфилл из
    # start_number_online владельца для существующих строк.
    start_number: Mapped[int] = mapped_column(
        Integer, default=1, nullable=False, server_default=text("1")
    )

    created_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )

    __table_args__ = (
        CheckConstraint(_OWNER_XOR_CHECK, name="ck_daily_queues_owner_xor"),
        CheckConstraint(
            _DAILY_QUEUE_POLICY_VERSION_CHECK,
            name="ck_daily_queues_policy_version",
        ),
        CheckConstraint(
            _DAILY_QUEUE_ONLINE_ISSUED_COUNT_CHECK,
            name="ck_daily_queues_online_issued_count_nonnegative",
        ),
        Index(
            "uq_daily_queues_active_resource_day",
            "day",
            "queue_resource_id",
            unique=True,
            postgresql_where=_ACTIVE_RESOURCE_UNIQUE_WHERE,
            sqlite_where=_ACTIVE_RESOURCE_UNIQUE_WHERE,
        ),
        # RQ-14.a.1: mirror of the resource index for the doctor axis —
        # one ACTIVE queue per (day, doctor, effective tag); NULL tags
        # are folded via COALESCE so the batch writers share the key.
        Index(
            "uq_daily_queues_active_doctor_day_tag",
            "day",
            "specialist_id",
            func.coalesce(queue_tag, ""),
            unique=True,
            postgresql_where=_ACTIVE_DOCTOR_UNIQUE_WHERE,
            sqlite_where=_ACTIVE_DOCTOR_UNIQUE_WHERE,
        ),
    )
    # Relationships
    specialist: Mapped[Doctor | None] = relationship(
        "Doctor", foreign_keys=[specialist_id]
    )
    queue_resource: Mapped[QueueResource | None] = relationship(
        "QueueResource", foreign_keys=[queue_resource_id]
    )
    entries: Mapped[list[OnlineQueueEntry]] = relationship(
        "OnlineQueueEntry", back_populates="queue", cascade="all, delete-orphan"
    )

    @property
    def is_clinic_wide(self) -> bool:
        """Backward compatibility for legacy tests/clients."""
        return False


class OnlineQueueEntry(Base):
    """Записи в онлайн-очереди"""

    __tablename__ = "queue_entries"
    __table_args__ = (
        CheckConstraint(
            "encounter_id IS NULL OR patient_id IS NOT NULL",
            name="ck_queue_encounter_patient_present",
        ).ddl_if(dialect="postgresql"),
        ForeignKeyConstraint(
            ["encounter_id", "patient_id"],
            ["encounters.id", "encounters.patient_id"],
            name="fk_queue_encounter_patient",
            deferrable=True,
            initially="DEFERRED",
        ),
        ForeignKeyConstraint(
            ["visit_id", "patient_id", "encounter_id"],
            ["visits.id", "visits.patient_id", "visits.encounter_id"],
            name="fk_queue_visit_encounter",
            deferrable=True,
            initially="DEFERRED",
        ),
    )

    # RQ-14.a.1: the per-queue UNIQUE (queue_id, number) is declared ONLY
    # in the Alembic revision (DEFERRABLE INITIALLY DEFERRED): reorder/
    # move swaps numbers inside one transaction (slot rewriting), which a
    # non-deferred index would reject mid-swap; deferred keeps every
    # committed state unique while allowing the swap. It is deliberately
    # NOT in the model __table_args__ so SQLite create_all paths (test
    # conftest) keep the historical behavior; the DEFERRABLE clause is a
    # PostgreSQL-only DDL the ORM Index dialect kwargs do not express.

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    queue_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("daily_queues.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    number: Mapped[int] = mapped_column(
        Integer, nullable=False, index=True
    )  # Номер в очереди (1..N)

    # Идентификация пациента
    patient_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("patients.id", ondelete="SET NULL"), nullable=True
    )  # ✅ SECURITY: SET NULL to preserve queue history for analytics and audit
    encounter_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey("encounters.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    patient_name: Mapped[str | None] = mapped_column(
        String(200), nullable=True
    )  # Если пациент не зарегистрирован
    phone: Mapped[str | None] = mapped_column(String(20), nullable=True, index=True)
    telegram_id: Mapped[int | None] = mapped_column(
        BigInteger, nullable=True, index=True
    )
    birth_year: Mapped[int | None] = mapped_column(Integer, nullable=True)
    address: Mapped[str | None] = mapped_column(String(500), nullable=True)

    # Связь с визитом (для подтвержденных визитов)
    visit_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("visits.id", ondelete="SET NULL"), nullable=True, index=True
    )  # ✅ SECURITY: SET NULL to preserve queue history for analytics and audit

    # Тип визита и услуги
    visit_type: Mapped[str] = mapped_column(
        String(20), default="paid", nullable=False
    )  # paid, repeat, benefit
    discount_mode: Mapped[str] = mapped_column(
        String(20), default="none", nullable=False
    )  # none, repeat, benefit, all_free
    services: Mapped[list[dict[str, Any]] | None] = mapped_column(
        JSON, nullable=True
    )  # Список услуг с полными данными
    service_codes: Mapped[list[str] | None] = mapped_column(
        JSON, nullable=True
    )  # DEPRECATED: Коды услуг ["K01", "K02", ...]
    total_amount: Mapped[int] = mapped_column(Integer, default=0, nullable=False)

    # Источник записи
    source: Mapped[str] = mapped_column(
        String(20), default="online", nullable=False
    )  # online, desk, telegram, confirmation, morning_assignment

    # Статус
    status: Mapped[str] = mapped_column(
        String(20), default="waiting", nullable=False
    )  # waiting, called, in_service, diagnostics, served, incomplete, no_show, cancelled

    # ✅ НОВОЕ: Дополнительные поля для статусов
    incomplete_reason: Mapped[str | None] = mapped_column(
        String(200), nullable=True
    )  # Причина incomplete: "Пациент ушёл", "Не вернулся" и т.д.
    diagnostics_started_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )  # Время начала обследования (для таймера)

    # Время регистрации в очереди
    queue_time: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True, index=True
    )

    # ✅ НОВОЕ: Приоритет (для вставки "следующим")
    priority: Mapped[int] = mapped_column(
        Integer, default=0, nullable=False
    )  # 0 = обычный, 1 = следующий (восстановленный), 2 = VIP

    # ⭐ Session ID для группировки услуг пациента в одной очереди
    # FORMAT: opaque string, НЕ интерпретируется frontend
    # RULE: Same patient + same queue + same day = same session_id
    session_id: Mapped[str | None] = mapped_column(
        String(100), nullable=True, index=True
    )

    created_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), index=True
    )
    updated_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True, default=lambda: datetime.now(UTC)
    )
    called_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )

    # QF-1 (queue entry operator attribution): the LIVE human operator axis,
    # orthogonal to the ROUTING owner (DailyQueue.specialist_id — a real
    # doctor or a synthetic resource doctor like lab_resource/ecg_resource
    # for doctorless queues). specialist_id is never replaced by these.
    # - called_by_user_id: who called the patient next. Until QF-1 this was
    #   a TRANSIENT attribute set by QRQueueService.call_next_patient (only
    #   the GraphQL critical-audit path persisted it — Codex round-7 P1);
    #   as a real column EVERY live call surface keeps the caller identity:
    #   canonical call-next (REST + GraphQL + Telegram staff_call), the
    #   doctor-panel /doctor/queue/{id}/call route, the display-board
    #   call-patient / quick/call-next service, the legacy
    #   /queue/legacy/call/{id} route, and the registrar batch update
    #   ({"action":"update","status":"called"}) — Codex QF-1 round-1/2 P1
    #   closure.
    # - served_by_user_id / served_at: who completed the entry and when
    #   (complete_patient_visit; timestamp precedent: diagnostics_started_at).
    # Nullable FKs ON DELETE SET NULL: deleting the operator user preserves
    # the queue history row with NULL attribution — the same
    # audit-preservation contract as patient_id/visit_id on this table.
    # No backfill: pre-QF-1 caller identity was transient (lost between
    # requests), so historical rows stay NULL rather than being guessed.
    called_by_user_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    served_by_user_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    served_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )

    # Relationships
    queue: Mapped[DailyQueue] = relationship("DailyQueue", back_populates="entries")
    patient: Mapped[Patient | None] = relationship("Patient", foreign_keys=[patient_id])
    visit: Mapped[Visit | None] = relationship("Visit", foreign_keys=[visit_id])
    called_by_user: Mapped[User | None] = relationship(
        "User", foreign_keys=[called_by_user_id]
    )
    served_by_user: Mapped[User | None] = relationship(
        "User", foreign_keys=[served_by_user_id]
    )


class QueueToken(Base):
    """Токены для QR кодов очереди"""

    __tablename__ = "queue_tokens"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    token: Mapped[str] = mapped_column(
        String(100), unique=True, nullable=False, index=True
    )

    # Параметры токена
    day: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    specialist_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("doctors.id", ondelete="SET NULL"), nullable=True
    )  # ✅ SECURITY: SET NULL to preserve queue tokens
    department: Mapped[str | None] = mapped_column(
        String(50), nullable=True, index=True
    )
    is_clinic_wide: Mapped[bool] = mapped_column(
        Boolean, default=False, nullable=False
    )  # True для общего QR клиники

    # Метаданные
    generated_by_user_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )  # ✅ SECURITY: SET NULL to preserve audit trail
    usage_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)

    # Срок действия
    expires_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False
    )
    active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)

    created_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )

    # Relationships
    specialist: Mapped[Doctor | None] = relationship(
        "Doctor", foreign_keys=[specialist_id]
    )
    generated_by: Mapped[User | None] = relationship(
        "User", foreign_keys=[generated_by_user_id]
    )


class QueueJoinSession(Base):
    """Сессии присоединения к очереди через QR"""

    __tablename__ = "queue_join_sessions"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)

    # Токен сессии
    session_token: Mapped[str] = mapped_column(
        String(64), unique=True, nullable=False, index=True
    )

    # QR токен, по которому присоединились
    qr_token: Mapped[str | None] = mapped_column(
        String(64),
        ForeignKey("queue_tokens.token", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )  # ✅ SECURITY: SET NULL to preserve session history

    # Данные пациента
    patient_name: Mapped[str] = mapped_column(String(200), nullable=False)
    phone: Mapped[str] = mapped_column(String(20), nullable=False, index=True)
    telegram_id: Mapped[int | None] = mapped_column(
        BigInteger, nullable=True, index=True
    )

    # Статус сессии
    status: Mapped[str] = mapped_column(
        String(20), default="pending", nullable=False
    )  # pending, joined, expired, cancelled

    # Результат присоединения
    queue_entry_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("queue_entries.id", ondelete="SET NULL"), nullable=True
    )  # ✅ SECURITY: SET NULL to preserve session history
    queue_number: Mapped[int | None] = mapped_column(Integer, nullable=True)

    # RQ-18 follow-up round-5 (PR #3362 review, P1-3): immutable payload
    # binding — one session token = one payload. Canonical fingerprint of
    # the FIRST successful complete (normalized name, digits-only phone,
    # telegram id, typed specialist selection); a replay whose payload does
    # not match is refused (join_session_payload_mismatch), never served.
    payload_fingerprint: Mapped[str | None] = mapped_column(
        String(64), nullable=True, index=True
    )
    # RQ-18 follow-up round-5 (PR #3362 review, P2-1): the EXACT original
    # complete response (JSON). The lost-response replay re-serves these
    # numbers verbatim — recomputing live metrics would show a different
    # queue picture than the attempt the patient is asking about.
    response_snapshot: Mapped[str | None] = mapped_column(Text, nullable=True)

    # Метаданные
    user_agent: Mapped[str | None] = mapped_column(String(500), nullable=True)
    ip_address: Mapped[str | None] = mapped_column(String(45), nullable=True)

    # Временные метки
    created_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    joined_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    expires_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False
    )

    # Relationships
    qr_token_rel: Mapped[QueueToken | None] = relationship(
        "QueueToken", foreign_keys=[qr_token]
    )
    queue_entry: Mapped[OnlineQueueEntry | None] = relationship(
        "OnlineQueueEntry", foreign_keys=[queue_entry_id]
    )


class QueueStatistics(Base):
    """Статистика очередей для аналитики"""

    __tablename__ = "queue_statistics"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)

    # Привязка к очереди
    queue_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("daily_queues.id"), nullable=False, index=True
    )
    date: Mapped[date] = mapped_column(Date, nullable=False, index=True)

    # Статистика по источникам
    online_joins: Mapped[int] = mapped_column(
        Integer, default=0, nullable=False
    )  # Через QR
    desk_registrations: Mapped[int] = mapped_column(
        Integer, default=0, nullable=False
    )  # Регистратор
    telegram_joins: Mapped[int] = mapped_column(
        Integer, default=0, nullable=False
    )  # Telegram бот
    confirmation_joins: Mapped[int] = mapped_column(
        Integer, default=0, nullable=False
    )  # Подтверждение визитов

    # Статистика по статусам
    total_served: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    total_no_show: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    average_wait_time: Mapped[int | None] = mapped_column(
        Integer, nullable=True
    )  # В минутах

    # Пиковые нагрузки
    peak_hour: Mapped[int | None] = mapped_column(
        Integer, nullable=True
    )  # Час пик (0-23)
    max_queue_length: Mapped[int] = mapped_column(Integer, default=0, nullable=False)

    # Временные метки
    created_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    updated_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), onupdate=func.now()
    )

    # Relationships
    queue: Mapped[DailyQueue] = relationship("DailyQueue", foreign_keys=[queue_id])
