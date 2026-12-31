from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal
from typing import TYPE_CHECKING

from sqlalchemy import (
    DDL,
    Boolean,
    CheckConstraint,
    DateTime,
    FetchedValue,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    Text,
    event,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship, synonym

from app.db.base_class import Base

if TYPE_CHECKING:
    pass  # Department model doesn't exist
    # from app.models.department import Department


class Service(Base):
    __tablename__ = "services"
    __table_args__ = (
        CheckConstraint(
            "slug IS NULL OR slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'",
            name="ck_services_website_slug_format",
        ).ddl_if(dialect="postgresql"),
        Index(
            "uq_services_website_slug",
            "slug",
            unique=True,
            postgresql_where=text("slug IS NOT NULL"),
            sqlite_where=text("slug IS NOT NULL"),
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    code: Mapped[str | None] = mapped_column(String(32), nullable=True, index=True)
    name: Mapped[str] = mapped_column(String(256), nullable=False, index=True)
    show_on_website: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=text("false")
    )
    name_uz: Mapped[str | None] = mapped_column(String(256), nullable=True)
    description_ru: Mapped[str | None] = mapped_column(Text, nullable=True)
    description_uz: Mapped[str | None] = mapped_column(Text, nullable=True)
    slug: Mapped[str | None] = mapped_column(String(160), nullable=True)
    website_first_published_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    department_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey("departments.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    unit: Mapped[str | None] = mapped_column(String(32), nullable=True)
    price: Mapped[Decimal | None] = mapped_column(Numeric(12, 2), nullable=True)
    currency: Mapped[str | None] = mapped_column(
        String(8), nullable=True, default="UZS"
    )
    price_revision: Mapped[int] = mapped_column(
        Integer,
        CheckConstraint("price_revision >= 1", name="ck_services_price_revision_positive"),
        nullable=False,
        server_default=text("1"),
        server_onupdate=FetchedValue(),
    )
    active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    # Backward compatibility for tests/legacy code that still pass `is_active=...`.
    is_active = synonym("active")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=lambda: datetime.now(UTC)
    )
    updated_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )

    # ✅ НОВЫЕ ПОЛЯ ДЛЯ КЛАССИФИКАЦИИ
    category_code: Mapped[str | None] = mapped_column(
        String(1), nullable=True, index=True
    )  # K, D, C, L, S, O
    service_code: Mapped[str | None] = mapped_column(
        String(10), nullable=True, unique=True, index=True
    )  # K01, D02, C03, etc.

    # Новые поля для админ панели
    category_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey("service_categories.id", ondelete="SET NULL"),
        nullable=True
    )  # ✅ SECURITY: SET NULL to preserve service if category deleted
    duration_minutes: Mapped[int | None] = mapped_column(
        Integer, default=30, nullable=True
    )
    doctor_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey("doctors.id", ondelete="SET NULL"),
        nullable=True
    )  # ✅ SECURITY: SET NULL to preserve service if doctor deleted

    # ✅ ПОЛЯ ДЛЯ МАСТЕРА РЕГИСТРАЦИИ
    requires_doctor: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, index=True
    )
    queue_tag: Mapped[str | None] = mapped_column(
        String(32), nullable=True, index=True
    )
    is_consultation: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, index=True
    )
    allow_doctor_price_override: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False
    )

    # ✅ СВЯЗЬ С ОТДЕЛЕНИЕМ
    # NOTE: ForeignKey temporarily disabled - departments table doesn't exist
    department_key: Mapped[str | None] = mapped_column(
        String(50), nullable=True, index=True
    )

    # Relationships
    category = relationship("ServiceCategory", back_populates="services")
    department = relationship("Department")
    doctor = relationship("Doctor", back_populates="services")
    price_overrides = relationship("DoctorPriceOverride", back_populates="service")
    # department_rel = relationship("Department", back_populates="services")  # Disabled: Department model missing


# SQLite create_all fixtures use the same counter transition as the Alembic
# SQLite trigger. PostgreSQL's revision guard is installed only by migration.
event.listen(
    Service.__table__,
    "after_create",
    DDL("""
        CREATE TRIGGER services_price_revision_bump
        AFTER UPDATE OF price, currency ON services FOR EACH ROW
        WHEN OLD.price IS NOT NEW.price OR OLD.currency IS NOT NEW.currency
        BEGIN
            UPDATE services SET price_revision = OLD.price_revision + 1
            WHERE id = NEW.id;
        END
    """).execute_if(dialect="sqlite"),
)


class ServiceCatalog(Base):
    __tablename__ = "service_catalog"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    code: Mapped[str | None] = mapped_column(String(32), nullable=True, index=True)
    name: Mapped[str] = mapped_column(String(256), nullable=False, index=True)
    price: Mapped[Decimal | None] = mapped_column(Numeric(12, 2), nullable=True)
    currency: Mapped[str | None] = mapped_column(
        String(8), nullable=True, default="UZS"
    )
    active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)

    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=lambda: datetime.now(UTC)
    )
