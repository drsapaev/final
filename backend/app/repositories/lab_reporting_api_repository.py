"""Repository helpers for laboratory report templates and instances."""

from __future__ import annotations

from uuid import UUID

from sqlalchemy import or_, select, text
from sqlalchemy.orm import Session, joinedload, selectinload

from app.models.clinic import ClinicSettings
from app.models.lab import (
    FINAL_INSTANCE_STATUSES,
    LabCatalogAnalyte,
    LabCatalogReferenceRange,
    LabCatalogUnit,
    LabOrder,
    LabReportInstance,
    LabReportSection,
    LabReportTemplate,
    LabReportTemplateVersion,
    LabTemplateServiceBinding,
)
from app.models.lab_release import LabDraftMutationReceipt, LabReportCreationReceipt
from app.models.patient import Patient
from app.models.service import Service
from app.models.setting import Setting
from app.models.visit import Visit, VisitService


class LabReportingApiRepository:
    """Encapsulates ORM access for the lab reporting workflow."""

    def __init__(self, db: Session):
        self.db = db

    def list_orders(
        self,
        *,
        status: str | None,
        patient_id: int | None,
        limit: int,
        offset: int,
    ) -> list[LabOrder]:
        stmt = (
            select(LabOrder)
            .order_by(LabOrder.created_at.desc(), LabOrder.id.desc())
            .limit(limit)
            .offset(offset)
        )
        if status:
            stmt = stmt.where(LabOrder.status == status)
        if patient_id:
            stmt = stmt.where(LabOrder.patient_id == patient_id)
        return self.db.execute(stmt).scalars().all()

    def get_order(self, order_id: int) -> LabOrder | None:
        return self.db.get(LabOrder, order_id)

    def find_active_orders_by_visit_and_patient(
        self, *, visit_id: int, patient_id: int,
    ) -> list[LabOrder]:
        stmt = (
            select(LabOrder)
            .where(
                LabOrder.patient_id == patient_id,
                LabOrder.visit_id == visit_id,
                LabOrder.status.notin_(("canceled", "cancelled")),
            )
            .order_by(LabOrder.id)
            .limit(2)
        )
        return list(self.db.scalars(stmt))

    def add_order(self, order: LabOrder) -> LabOrder:
        self.db.add(order)
        self.db.flush()
        return order

    def list_templates(self) -> list[LabReportTemplate]:
        stmt = (
            select(LabReportTemplate)
            .options(joinedload(LabReportTemplate.versions))
            .order_by(LabReportTemplate.name.asc(), LabReportTemplate.id.asc())
        )
        return self.db.execute(stmt).scalars().unique().all()

    def get_template(self, template_id: int) -> LabReportTemplate | None:
        stmt = (
            select(LabReportTemplate)
            .where(LabReportTemplate.id == template_id)
            .options(
                joinedload(LabReportTemplate.versions)
                .joinedload(LabReportTemplateVersion.sections)
                .joinedload(LabReportSection.fields)
            )
        )
        return self.db.execute(stmt).scalars().unique().first()

    def get_template_by_code(self, code: str) -> LabReportTemplate | None:
        stmt = (
            select(LabReportTemplate)
            .where(LabReportTemplate.code == code)
            .options(
                joinedload(LabReportTemplate.versions)
                .joinedload(LabReportTemplateVersion.sections)
                .joinedload(LabReportSection.fields)
            )
        )
        return self.db.execute(stmt).scalars().unique().first()

    def list_templates_by_codes(self, codes: list[str]) -> list[LabReportTemplate]:
        if not codes:
            return []
        stmt = (
            select(LabReportTemplate)
            .where(LabReportTemplate.code.in_(codes))
            .options(joinedload(LabReportTemplate.versions))
        )
        return self.db.execute(stmt).scalars().unique().all()

    def get_template_version(self, version_id: int) -> LabReportTemplateVersion | None:
        stmt = (
            select(LabReportTemplateVersion)
            .where(LabReportTemplateVersion.id == version_id)
            .options(
                joinedload(LabReportTemplateVersion.template),
                joinedload(LabReportTemplateVersion.sections).joinedload(
                    LabReportSection.fields
                ),
            )
        )
        return self.db.execute(stmt).scalars().unique().first()

    def get_latest_published_version(
        self, template_id: int
    ) -> LabReportTemplateVersion | None:
        stmt = (
            select(LabReportTemplateVersion)
            .where(
                LabReportTemplateVersion.template_id == template_id,
                LabReportTemplateVersion.status == "PUBLISHED",
            )
            .options(
                joinedload(LabReportTemplateVersion.sections).joinedload(
                    LabReportSection.fields
                )
            )
            .order_by(LabReportTemplateVersion.version_no.desc())
            .limit(1)
        )
        return self.db.execute(stmt).scalars().unique().first()

    def get_latest_draft_version(
        self, template_id: int
    ) -> LabReportTemplateVersion | None:
        stmt = (
            select(LabReportTemplateVersion)
            .where(
                LabReportTemplateVersion.template_id == template_id,
                LabReportTemplateVersion.status == "DRAFT",
            )
            .options(
                joinedload(LabReportTemplateVersion.sections).joinedload(
                    LabReportSection.fields
                )
            )
            .order_by(LabReportTemplateVersion.version_no.desc())
            .limit(1)
        )
        return self.db.execute(stmt).scalars().unique().first()

    def get_latest_version(self, template_id: int) -> LabReportTemplateVersion | None:
        stmt = (
            select(LabReportTemplateVersion)
            .where(LabReportTemplateVersion.template_id == template_id)
            .options(
                joinedload(LabReportTemplateVersion.sections).joinedload(
                    LabReportSection.fields
                )
            )
            .order_by(LabReportTemplateVersion.version_no.desc())
            .limit(1)
        )
        return self.db.execute(stmt).scalars().unique().first()

    def add_template(self, template: LabReportTemplate) -> LabReportTemplate:
        self.db.add(template)
        self.db.flush()
        return template

    def add_template_version(
        self, version: LabReportTemplateVersion
    ) -> LabReportTemplateVersion:
        self.db.add(version)
        self.db.flush()
        return version

    def list_service_bindings(
        self, *, service_codes: list[str] | None = None
    ) -> list[LabTemplateServiceBinding]:
        stmt = (
            select(LabTemplateServiceBinding)
            .options(joinedload(LabTemplateServiceBinding.template).joinedload(LabReportTemplate.versions))
            .order_by(
                LabTemplateServiceBinding.service_code.asc(),
                LabTemplateServiceBinding.sort_order.asc(),
                LabTemplateServiceBinding.id.asc(),
            )
        )
        if service_codes:
            stmt = stmt.where(LabTemplateServiceBinding.service_code.in_(service_codes))
        return self.db.execute(stmt).scalars().unique().all()

    def get_service_binding(
        self, *, service_code: str, template_code: str
    ) -> LabTemplateServiceBinding | None:
        stmt = select(LabTemplateServiceBinding).where(
            LabTemplateServiceBinding.service_code == service_code,
            LabTemplateServiceBinding.template_code == template_code,
        )
        return self.db.execute(stmt).scalars().first()

    def add_service_binding(
        self, binding: LabTemplateServiceBinding
    ) -> LabTemplateServiceBinding:
        self.db.add(binding)
        self.db.flush()
        return binding

    def list_catalog_units(self) -> list[LabCatalogUnit]:
        stmt = select(LabCatalogUnit).order_by(
            LabCatalogUnit.sort_order.asc(), LabCatalogUnit.code.asc()
        )
        return self.db.execute(stmt).scalars().all()

    def get_catalog_unit(self, code: str) -> LabCatalogUnit | None:
        return self.db.get(LabCatalogUnit, code)

    def add_catalog_unit(self, unit: LabCatalogUnit) -> LabCatalogUnit:
        self.db.add(unit)
        self.db.flush()
        return unit

    def list_catalog_analytes(
        self, *, category: str | None = None
    ) -> list[LabCatalogAnalyte]:
        stmt = (
            select(LabCatalogAnalyte)
            .options(joinedload(LabCatalogAnalyte.default_unit))
            .order_by(LabCatalogAnalyte.sort_order.asc(), LabCatalogAnalyte.code.asc())
        )
        if category:
            stmt = stmt.where(LabCatalogAnalyte.category == category)
        return self.db.execute(stmt).scalars().all()

    def get_catalog_analyte(self, code: str) -> LabCatalogAnalyte | None:
        stmt = (
            select(LabCatalogAnalyte)
            .where(LabCatalogAnalyte.code == code)
            .options(
                joinedload(LabCatalogAnalyte.default_unit),
                joinedload(LabCatalogAnalyte.reference_ranges),
            )
        )
        return self.db.execute(stmt).scalars().first()

    def add_catalog_analyte(self, analyte: LabCatalogAnalyte) -> LabCatalogAnalyte:
        self.db.add(analyte)
        self.db.flush()
        return analyte

    def list_catalog_reference_ranges(
        self, *, analyte_code: str | None = None
    ) -> list[LabCatalogReferenceRange]:
        stmt = (
            select(LabCatalogReferenceRange)
            .order_by(
                LabCatalogReferenceRange.analyte_code.asc(),
                LabCatalogReferenceRange.sort_order.asc(),
                LabCatalogReferenceRange.id.asc(),
            )
        )
        if analyte_code:
            stmt = stmt.where(LabCatalogReferenceRange.analyte_code == analyte_code)
        return self.db.execute(stmt).scalars().all()

    def add_catalog_reference_range(
        self, reference_range: LabCatalogReferenceRange
    ) -> LabCatalogReferenceRange:
        self.db.add(reference_range)
        self.db.flush()
        return reference_range

    def list_instances(
        self,
        *,
        patient_id: int | None,
        order_id: int | None = None,
        visit_ids: list[int] | None,
        status: str | None,
        limit: int,
        offset: int,
        hide_managed_drafts: bool = False,
    ) -> list[LabReportInstance]:
        stmt = (
            select(LabReportInstance)
            .options(
                joinedload(LabReportInstance.template),
                # Values and instance state stay in one snapshot. Load the
                # shared template tree once instead of multiplying every
                # instance's values by every field in its version.
                selectinload(LabReportInstance.template_version)
                .joinedload(LabReportTemplateVersion.sections)
                .joinedload(LabReportSection.fields),
                joinedload(LabReportInstance.values),
            )
            .order_by(LabReportInstance.created_at.desc(), LabReportInstance.id.desc())
            .limit(limit)
            .offset(offset)
        )
        if patient_id:
            stmt = stmt.where(LabReportInstance.patient_id == patient_id)
        if order_id is not None:
            stmt = stmt.where(LabReportInstance.order_id == order_id)
        if visit_ids:
            stmt = stmt.where(LabReportInstance.visit_id.in_(visit_ids))
        if status:
            stmt = stmt.where(LabReportInstance.status == status)
        if hide_managed_drafts:
            stmt = stmt.where(or_(
                LabReportInstance.managed_release.is_(False),
                LabReportInstance.status.in_(FINAL_INSTANCE_STATUSES),
            ))
        return self.db.execute(stmt).scalars().unique().all()

    def get_instance(
        self, instance_id: int, *, populate_existing: bool = False,
    ) -> LabReportInstance | None:
        stmt = (
            select(LabReportInstance)
            .where(LabReportInstance.id == instance_id)
            .options(
                joinedload(LabReportInstance.template),
                joinedload(LabReportInstance.template_version)
                .joinedload(LabReportTemplateVersion.sections)
                .joinedload(LabReportSection.fields),
                joinedload(LabReportInstance.values),
            )
            .execution_options(populate_existing=populate_existing)
        )
        return self.db.execute(stmt).scalars().unique().first()

    def get_instance_for_update(
        self, instance_id: int
    ) -> LabReportInstance | None:
        """Lock and refresh the report aggregate's parent row.

        ``populate_existing`` is required after a lock wait: the Session may
        already contain an older identity-map copy loaded earlier in the
        request. The version/status checks must inspect the row committed by
        the writer that just released the lock.

        ``selectinload`` refreshes the aggregate only after the parent lock
        query. Joining the values/template trees into ``FOR UPDATE`` would
        widen the lock set; every writer serializes on this parent row first.
        """
        stmt = (
            select(LabReportInstance)
            .where(LabReportInstance.id == instance_id)
            .options(
                selectinload(LabReportInstance.template),
                selectinload(LabReportInstance.template_version)
                .selectinload(LabReportTemplateVersion.sections)
                .selectinload(LabReportSection.fields),
                selectinload(LabReportInstance.values),
            )
            .with_for_update(of=LabReportInstance)
            .execution_options(populate_existing=True)
        )
        return self.db.execute(stmt).scalars().one_or_none()

    def add_instance(self, instance: LabReportInstance) -> LabReportInstance:
        self.db.add(instance)
        self.db.flush()
        return instance

    def lock_creation_request(self, key_digest: str) -> None:
        if self.db.get_bind().dialect.name == "postgresql":
            lock_key = int.from_bytes(bytes.fromhex(key_digest[:16]), "big", signed=True)
            self.db.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": lock_key})

    def get_creation_receipt(
        self, actor_user_id: int, key_digest: str,
    ) -> LabReportCreationReceipt | None:
        return self.db.get(LabReportCreationReceipt, (actor_user_id, key_digest))

    def add_creation_receipt(self, receipt: LabReportCreationReceipt) -> None:
        self.db.add(receipt)

    def get_draft_mutation_receipt(
        self, instance_id: int, actor_user_id: int, operation: str, request_id: UUID,
    ) -> LabDraftMutationReceipt | None:
        return self.db.get(
            LabDraftMutationReceipt, (instance_id, actor_user_id, operation, request_id),
        )

    def add_draft_mutation_receipt(self, receipt: LabDraftMutationReceipt) -> None:
        self.db.add(receipt)

    def get_patient(self, patient_id: int) -> Patient | None:
        return self.db.get(Patient, patient_id)

    def get_visit(self, visit_id: int) -> Visit | None:
        return self.db.get(Visit, visit_id)

    def list_visit_service_context(self, visit_id: int) -> list[dict[str, str | int | None]]:
        visit_services = (
            self.db.execute(
                select(VisitService).where(VisitService.visit_id == visit_id).order_by(VisitService.id.asc())
            )
            .scalars()
            .all()
        )
        context: list[dict[str, str | int | None]] = []
        for visit_service in visit_services:
            service = None
            if visit_service.service_id:
                service = self.db.get(Service, visit_service.service_id)
            context.append(
                {
                    "service_id": visit_service.service_id,
                    "code": getattr(service, "service_code", None)
                    or getattr(service, "code", None)
                    or visit_service.code,
                    "name": getattr(service, "name", None) or visit_service.name,
                }
            )
        return context

    def get_clinic_settings_map(self, category: str = "clinic") -> dict[str, str]:
        stmt = select(Setting).where(Setting.category == category)
        rows = self.db.execute(stmt).scalars().all()
        return {row.key: row.value or "" for row in rows}

    def get_clinic_branding(self) -> dict[str, str]:
        keys = (
            "clinic_name", "clinic_address", "clinic_phone", "clinic_logo_url",
            "address", "phone", "logo_url",
        )
        stmt = select(ClinicSettings.key, ClinicSettings.value).where(
            ClinicSettings.category == "clinic", ClinicSettings.key.in_(keys)
        )
        return {
            key: value if isinstance(value, str) else ""
            for key, value in self.db.execute(stmt)
        }

    def commit(self) -> None:
        self.db.commit()

    def rollback(self) -> None:
        self.db.rollback()

    def flush(self) -> None:
        self.db.flush()
