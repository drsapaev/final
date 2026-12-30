from __future__ import annotations

from datetime import UTC, datetime
from typing import Any
from uuid import UUID

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    HTTPException,
    Query,
    Request,
    Response,
)
from pydantic import AwareDatetime
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import get_db, require_active_roles, require_roles
from app.core.roles import (
    DOCTOR_FAMILY_GATE_ROLES,
    is_doctor_role_spelling,
    normalize_role_value,
)
from app.models.clinic import Doctor
from app.models.lab import (
    FINAL_INSTANCE_STATUSES,
    LabClinicalConfigurationVersion,
    LabOrderTest,
    LabReportInstance,
)
from app.models.patient import Patient
from app.models.user import User
from app.models.visit import Visit, VisitService
from app.repositories.lab_ordered_test_repository import lab_visit_services
from app.schemas.lab_release import (
    LabReportQCIn,
    LabReportReasonCommand,
    LabReportReturnCommand,
    LabReportVersionCommand,
)
from app.schemas.lab_reporting import (
    LabCatalogAnalyteOut,
    LabCatalogReferenceRangeOut,
    LabCatalogUnitOut,
    LabCriticalFindingOut,
    LabOrderSummaryOut,
    LabReportBulkSaveResponse,
    LabReportCreationLookupIn,
    LabReportInstanceCreate,
    LabReportInstanceOut,
    LabReportInstanceSummaryOut,
    LabReportInstanceUpdate,
    LabReportRenderedFieldOut,
    LabReportRenderedSectionOut,
    LabReportSectionOut,
    LabReportTemplateCreate,
    LabReportTemplateOut,
    LabReportTemplateSummaryOut,
    LabReportTemplateVersionCreate,
    LabReportTemplateVersionOut,
    LabReportTemplateVersionPayload,
    LabReportValueIn,
    LabTemplateResolutionIn,
    LabTemplateResolutionOut,
)
from app.schemas.lab_worklist import LabOrderPriority
from app.services.lab_notification_service import run_legacy_report_critical_scan
from app.services.lab_report_pdf._context import build_report_pdf_context
from app.services.lab_report_pdf_service import lab_report_pdf_service
from app.services.lab_reporting._workflow import MANUAL_REVIEW_HOLDS
from app.services.lab_reporting_service import (
    LabReportingDomainError,
    LabReportingService,
)
from app.services.patient_access_audit import log_patient_access
from app.services.service_mapping import normalize_service_code

router = APIRouter(prefix="/lab", tags=["lab-reporting"])

require_lab_workspace_staff = require_active_roles(
    "Admin", "Lab", *DOCTOR_FAMILY_GATE_ROLES
)


def _handle_domain_error(exc: LabReportingDomainError) -> None:
    raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc


def _doctor_allowed_visit_ids(
    db: Session,
    current_user,
    requested_visit_ids: list[int] | None = None,
) -> list[int]:
    doctor = (
        db.query(Doctor)
        .filter(Doctor.user_id == current_user.id, Doctor.active.is_(True))
        .first()
    )
    if not doctor:
        raise HTTPException(status_code=403, detail="Access denied")

    allowed_doctor_ids = {doctor.id}
    assigned_doctor = db.query(Doctor).filter(Doctor.id == current_user.id).first()
    # Some legacy visit writers stored User.id in doctor_id. Allow that only
    # when the value does not target another real Doctor row.
    if not assigned_doctor:
        allowed_doctor_ids.add(current_user.id)

    query = db.query(Visit.id).filter(Visit.doctor_id.in_(allowed_doctor_ids))
    if requested_visit_ids:
        requested_ids = {int(visit_id) for visit_id in requested_visit_ids}
        allowed_ids = {
            row[0] for row in query.filter(Visit.id.in_(requested_ids)).all()
        }
        if allowed_ids != requested_ids:
            raise HTTPException(status_code=403, detail="Access denied")
        return sorted(allowed_ids)

    return [row[0] for row in query.all()]


def _ensure_doctor_can_read_lab_instance(db: Session, instance, current_user) -> None:
    """Read/PDF guard for lab report instances.

    Роль Lab обслуживает всю лабораторную очередь: она создаёт бланки
    (POST /lab/report-instances разрешён Admin/Lab) и читает их (list
    endpoint отдаёт Lab неразмеченный список), поэтому Doctor ownership
    к Lab не применяется. LAB-AUDIT-28 P0-1 остаётся в силе для остальных
    ролей: Doctor и любые другие роли, добравшиеся до endpoint, проходят
    doctor ownership check — без него sequential instance_id enumeration
    открывает patient_snapshot, values и critical findings чужих пациентов.
    """
    if getattr(current_user, "is_superuser", False):
        return
    role = (getattr(current_user, "role", None) or "").strip().casefold()
    if role in {"admin", "lab"}:
        return
    if not instance.visit_id:
        raise HTTPException(status_code=403, detail="Access denied")
    _doctor_allowed_visit_ids(db, current_user, requested_visit_ids=[instance.visit_id])
    if instance.managed_release and instance.status not in FINAL_INSTANCE_STATUSES:
        raise HTTPException(status_code=404, detail="Lab report instance not found")


def _template_summary_out(template) -> LabReportTemplateSummaryOut:
    latest_version = max(
        template.versions, key=lambda item: item.version_no, default=None
    )
    draft = max(
        (version for version in template.versions if version.status == "DRAFT"),
        key=lambda item: item.version_no,
        default=None,
    )
    published = max(
        (version for version in template.versions if version.status == "PUBLISHED"),
        key=lambda item: item.version_no,
        default=None,
    )
    return LabReportTemplateSummaryOut(
        id=template.id,
        code=template.code,
        name=template.name,
        family=template.family,
        description=template.description,
        is_active=template.is_active,
        draft_version_id=draft.id if draft else None,
        published_version_id=published.id if published else None,
        latest_version_id=latest_version.id if latest_version else None,
    )


def _version_out(service: LabReportingService, version) -> LabReportTemplateVersionOut:
    available_actions = service.template_version_available_actions(version)
    return LabReportTemplateVersionOut(
        id=version.id,
        template_id=version.template_id,
        version_no=version.version_no,
        status=version.status,
        available_actions=available_actions,
        **service.template_version_action_flags(version),
        layout_preset=version.layout_preset,
        page_settings=version.page_settings or {},
        branding_overrides=version.branding_overrides or {},
        signer_defaults=version.signer_defaults or {},
        footer_notes=version.footer_notes,
        created_at=version.created_at,
        updated_at=version.updated_at,
        published_at=version.published_at,
        seed_signature=version.seed_signature,
        sections=[
            LabReportSectionOut(
                id=section.id,
                key=section.key,
                title=section.title,
                sort_order=section.sort_order,
                section_style=section.section_style or {},
                fields=list(section.fields),
            )
            for section in sorted(version.sections, key=lambda item: item.sort_order)
        ],
    )


def _template_out(service: LabReportingService, template) -> LabReportTemplateOut:
    summary = _template_summary_out(template)
    return LabReportTemplateOut(
        **summary.model_dump(),
        versions=[
            _version_out(service, version)
            for version in sorted(template.versions, key=lambda item: item.version_no)
        ],
    )


def _instance_out(
    service: LabReportingService,
    instance,
    actor_user_id: int | None = None,
) -> LabReportInstanceOut:
    sections = service.materialize_instance(instance)
    critical_findings = service.summarize_critical_findings(sections)
    available_actions = service.instance_available_actions(instance, actor_user_id)
    release_holds = service.report_release_holds(instance)
    if (
        actor_user_id is not None
        and instance.clinical_configuration_version_id is None
        and instance.status not in FINAL_INSTANCE_STATUSES
        and "clinical_configuration_required" not in release_holds
    ):
        release_holds.append("clinical_configuration_required")
    if release_holds:
        blocked_actions = {"finalize"}
        if any(hold not in MANUAL_REVIEW_HOLDS for hold in release_holds):
            blocked_actions.update({"review", "submit_review"})
        available_actions = [
            action for action in available_actions if action not in blocked_actions
        ]
    return LabReportInstanceOut(
        id=instance.id,
        order_id=instance.order_id,
        visit_id=instance.visit_id,
        patient_id=instance.patient_id,
        template_id=instance.template_id,
        template_version_id=instance.template_version_id,
        status=instance.status,
        managed_release=instance.managed_release,
        workflow_events=service.workflow_history(instance.id),
        release_holds=release_holds,
        patient_snapshot=instance.patient_snapshot or {},
        branding_snapshot=instance.branding_snapshot or {},
        signer_snapshot=instance.signer_snapshot or {},
        supersedes_instance_id=instance.supersedes_instance_id,
        created_at=instance.created_at,
        updated_at=instance.updated_at,
        finalized_at=instance.finalized_at,
        printed_at=instance.printed_at,
        template=_template_summary_out(instance.template),
        template_version=_version_out(service, instance.template_version),
        sections=[
            LabReportRenderedSectionOut(
                id=section["id"],
                key=section["key"],
                title=section.get("title"),
                sort_order=section["sort_order"],
                section_style=section.get("section_style") or {},
                fields=[
                    LabReportRenderedFieldOut(**field)
                    for field in section.get("fields") or []
                ],
            )
            for section in sections
        ],
        critical_findings=[
            LabCriticalFindingOut(**finding) for finding in critical_findings
        ],
        available_actions=available_actions,
        **service.instance_action_flags(instance, available_actions=available_actions),
    )


def _instance_summary_out(
    service: LabReportingService,
    instance,
    actor_user_id: int | None = None,
) -> LabReportInstanceSummaryOut:
    sections = service.materialize_instance(instance)
    severity_metrics = service.summarize_instance_severity(sections)
    available_actions = service.instance_available_actions(instance, actor_user_id)
    if (
        actor_user_id is not None
        and instance.clinical_configuration_version_id is None
        and instance.status not in FINAL_INSTANCE_STATUSES
    ):
        available_actions = [
            action
            for action in available_actions
            if action not in {"finalize", "review", "submit_review"}
        ]
    return LabReportInstanceSummaryOut(
        id=instance.id,
        order_id=instance.order_id,
        patient_id=instance.patient_id,
        visit_id=instance.visit_id,
        template_id=instance.template_id,
        template_version_id=instance.template_version_id,
        status=instance.status,
        managed_release=instance.managed_release,
        supersedes_instance_id=instance.supersedes_instance_id,
        created_at=instance.created_at,
        finalized_at=instance.finalized_at,
        printed_at=instance.printed_at,
        patient_snapshot=instance.patient_snapshot or {},
        template=_template_summary_out(instance.template),
        flagged_findings_count=severity_metrics["flagged_findings_count"],
        critical_findings_count=severity_metrics["critical_findings_count"],
        max_flag_severity=severity_metrics["max_flag_severity"],
        available_actions=available_actions,
        **service.instance_action_flags(instance, available_actions=available_actions),
    )


@router.get("/orders", response_model=list[LabOrderSummaryOut])
def list_lab_orders(
    status: str | None = Query(default=None, max_length=32),
    patient_id: int | None = Query(default=None, ge=1),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab", "Doctor", "Registrar", "Cashier")),
):
    service = LabReportingService(db)
    return service.list_orders(
        status=status, patient_id=patient_id, limit=limit, offset=offset
    )


# P-03 fix: lab-specific façade для очереди лаборатории.
#
# Раньше frontend (LabPanel.jsx:207) делал прямой fetch к
# /registrar/queues/today?department=lab. Это создавало 3 проблемы:
#   1. Жёсткая связка: любое изменение формата ответа registrar endpoint
#      молча ломало панель лаборатории (regression-тесты registrar этого
#      не покрывали).
#   2. RBAC-конфликт: если админ убирал роль Lab из /registrar/queues,
#      лаборатория «слепла» без видимой причины.
#   3. Бизнес-логика фильтрации «что считать лабораторной записью»
#      была размазана между backend (department=lab) и frontend
#      (formatAppointmentEntry normalize).
#
# Façade решает все 3 проблемы: собственный контракт, собственная RBAC,
# нормализация в lab-специфичный формат на backend.
#
# Внутренне делегирует к bounded-варианту registrar today-queues,
# чтобы не дублировать каноническую логику сборки очереди.
# Возвращает плоский массив записей (а не nested queues[]) — это
# упрощает frontend и убирает промежуточную нормализацию.
@router.get("/queue/today", response_model=dict[str, Any])
def list_lab_queue_today(
    limit: int = Query(default=100, ge=1, le=500, description="Количество записей"),
    offset: int = Query(default=0, ge=0, description="Смещение"),
    target_date: str | None = Query(
        default=None, description="Дата (YYYY-MM-DD), по умолчанию сегодня"
    ),
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab", "Doctor")),
):
    """
    Получить лабораторную очередь на указанную дату.

    Façade над /registrar/queues/today?department=lab с собственным
    контрактом и RBAC. Возвращает плоский массив записей, нормализованных
    в формат, ожидаемый LabPanel (с latest_lab_report, service_details и т.д.).

    Доступ: Admin, Lab, Doctor.
    """
    # Импортируем внутри функции, чтобы избежать circular import
    # (registrar_integration импортирует много зависимостей).
    from app.api.v1.endpoints.registrar_integration import get_today_queues_page

    # Делегируем к существующей функции с явным department=lab.
    # current_user передаём как есть — RBAC уже проверена этим endpoint'ом.
    raw_payload = get_today_queues_page(
        target_date=target_date,
        department="lab",
        limit=limit,
        offset=offset,
        db=db,
        current_user=user,
    )

    # Нормализуем nested {queues: [{entries: [...]}]} → плоский массив.
    # Каждая запись получает поля, которые frontend ожидает после
    # formatAppointmentEntry (см. LabPanel.jsx:35).
    flat_entries = []
    for queue in raw_payload.get("queues", []):
        queue_specialty = queue.get("specialty")
        for entry in queue.get("entries", []):
            # Если registrar endpoint уже отдал latest_lab_report — берём как есть.
            # Если нет — оставляем null; frontend сам подтянет через
            # /lab/report-instances?patient_id=... при выборе записи.
            latest_lab_report = entry.get("latest_lab_report")

            flat_entries.append(
                {
                    # Numeric IDs overlap across the three registrar sources.
                    # Keep the original ID for older clients and carry the
                    # source and the issued ticket separately.
                    "id": entry.get("id"),
                    "record_kind": entry.get("record_kind"),
                    "queue_entry_id": entry.get("queue_entry_id"),
                    "queue_number": entry.get("number"),
                    "appointment_id": entry.get("appointment_id"),
                    "visit_id": entry.get("visit_id"),
                    "patient_id": entry.get("patient_id"),
                    # Пациент
                    "patient_fio": entry.get("patient_name")
                    or entry.get("patient_fio")
                    or "",
                    "patient_phone": entry.get("phone", ""),
                    "patient_birth_year": entry.get("patient_birth_year", ""),
                    "address": entry.get("address", ""),
                    # Услуги
                    "services": entry.get("services", []),
                    "service_codes": entry.get("service_codes", []),
                    "service_details": entry.get("service_details", []),
                    "service_name": entry.get("service_name", ""),
                    "service_id": entry.get("service_id"),
                    # Статусы
                    "status": entry.get("status"),
                    "queue_status": entry.get("status"),
                    "status_source": "queue",
                    "specialty": queue_specialty,
                    "payment_status": entry.get("payment_status"),
                    # Время
                    "appointment_time": entry.get("visit_time", "")
                    or entry.get("appointment_time", ""),
                    "created_at": entry.get("created_at"),
                    # Лабораторный бланк (если registrar его отдал)
                    "latest_lab_report": latest_lab_report,
                    "lab_report_status": (
                        latest_lab_report.get("status") if latest_lab_report else None
                    ),
                    "report_status_source": "lab-report" if latest_lab_report else None,
                    "report_instance_id": (
                        latest_lab_report.get("id") if latest_lab_report else None
                    ),
                    "report_template_name": (
                        latest_lab_report.get("template_name", "")
                        if latest_lab_report
                        else ""
                    ),
                    "flagged_findings_count": (
                        latest_lab_report.get("flagged_findings_count", 0)
                        if latest_lab_report
                        else 0
                    ),
                    "critical_findings_count": (
                        latest_lab_report.get("critical_findings_count", 0)
                        if latest_lab_report
                        else 0
                    ),
                    "max_flag_severity": (
                        latest_lab_report.get("max_flag_severity")
                        if latest_lab_report
                        else None
                    ),
                }
            )

    return {
        "entries": flat_entries,
        "total": raw_payload["total_entries"],
        "date": raw_payload.get("date"),
        "timezone": raw_payload.get("timezone", "Asia/Tashkent"),
    }


@router.get("/catalog/units", response_model=list[LabCatalogUnitOut])
def list_lab_catalog_units(
    limit: int = Query(default=100, ge=1, le=500, description="Количество записей"),
    offset: int = Query(default=0, ge=0, description="Смещение"),
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab", "Doctor")),
):
    service = LabReportingService(db)
    return service.list_catalog_units()


@router.get("/catalog/analytes", response_model=list[LabCatalogAnalyteOut])
def list_lab_catalog_analytes(
    limit: int = Query(default=100, ge=1, le=500, description="Количество записей"),
    offset: int = Query(default=0, ge=0, description="Смещение"),
    category: str | None = Query(default=None, max_length=64),
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab", "Doctor")),
):
    service = LabReportingService(db)
    return service.list_catalog_analytes(category=category)


@router.get(
    "/catalog/reference-ranges",
    response_model=list[LabCatalogReferenceRangeOut],
)
def list_lab_catalog_reference_ranges(
    limit: int = Query(default=100, ge=1, le=500, description="Количество записей"),
    offset: int = Query(default=0, ge=0, description="Смещение"),
    analyte_code: str | None = Query(default=None, max_length=64),
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab", "Doctor")),
):
    service = LabReportingService(db)
    return service.list_catalog_reference_ranges(analyte_code=analyte_code)


@router.get("/templates", response_model=list[LabReportTemplateSummaryOut])
def list_lab_templates(
    limit: int = Query(default=100, ge=1, le=500, description="Количество записей"),
    offset: int = Query(default=0, ge=0, description="Смещение"),
    db: Session = Depends(get_db),
    user=Depends(require_lab_workspace_staff),
):
    service = LabReportingService(db)
    return [_template_summary_out(template) for template in service.list_templates()]


@router.post("/template-resolutions/resolve", response_model=LabTemplateResolutionOut)
def resolve_lab_templates_for_context(
    payload: LabTemplateResolutionIn,
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab", "Doctor", "Registrar")),
):
    service = LabReportingService(db)
    try:
        resolution = service.resolve_template_options(**payload.model_dump())
        return LabTemplateResolutionOut(
            patient_id=resolution["patient_id"],
            visit_id=resolution["visit_id"],
            resolution_mode=resolution["resolution_mode"],
            service_codes=resolution["service_codes"],
            service_names=resolution["service_names"],
            matched_service_codes=resolution["matched_service_codes"],
            unmapped_service_codes=resolution["unmapped_service_codes"],
            default_template=(
                _template_summary_out(resolution["default_template"])
                if resolution["default_template"]
                else None
            ),
            allowed_templates=[
                _template_summary_out(template)
                for template in resolution["allowed_templates"]
            ],
        )
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.post("/templates", response_model=LabReportTemplateOut)
def create_lab_template(
    payload: LabReportTemplateCreate,
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab")),
):
    service = LabReportingService(db)
    try:
        template = service.create_template(payload.model_dump())
        return _template_out(service, template)
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.get("/templates/{template_id}", response_model=LabReportTemplateOut)
def get_lab_template(
    template_id: int,
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab", "Doctor")),
):
    service = LabReportingService(db)
    try:
        return _template_out(service, service.get_template(template_id))
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.post(
    "/templates/{template_id}/versions", response_model=LabReportTemplateVersionOut
)
def create_lab_template_version(
    template_id: int,
    payload: LabReportTemplateVersionCreate,
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab")),
):
    service = LabReportingService(db)
    try:
        version = service.create_template_version(
            template_id, payload.source_version_id
        )
        return _version_out(service, version)
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.get(
    "/template-versions/{version_id}", response_model=LabReportTemplateVersionOut
)
def get_lab_template_version(
    version_id: int,
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab", "Doctor")),
):
    service = LabReportingService(db)
    try:
        version = service.repository.get_template_version(version_id)
        if not version:
            raise LabReportingDomainError(404, "Template version not found")
        return _version_out(service, version)
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.put(
    "/template-versions/{version_id}", response_model=LabReportTemplateVersionOut
)
def update_lab_template_version(
    version_id: int,
    payload: LabReportTemplateVersionPayload,
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab")),
):
    service = LabReportingService(db)
    try:
        version = service.update_template_version(version_id, payload.model_dump())
        return _version_out(service, version)
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.post(
    "/template-versions/{version_id}/publish",
    response_model=LabReportTemplateVersionOut,
)
def publish_lab_template_version(
    version_id: int,
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab")),
):
    service = LabReportingService(db)
    try:
        return _version_out(service, service.publish_template_version(version_id))
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.post(
    "/template-versions/{version_id}/archive",
    response_model=LabReportTemplateVersionOut,
)
def archive_lab_template_version(
    version_id: int,
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab")),
):
    service = LabReportingService(db)
    try:
        return _version_out(service, service.archive_template_version(version_id))
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.post("/templates/{template_id}/clone", response_model=LabReportTemplateOut)
def clone_lab_template(
    template_id: int,
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab")),
):
    service = LabReportingService(db)
    try:
        return _template_out(service, service.clone_template(template_id))
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.get("/report-instances", response_model=list[LabReportInstanceSummaryOut])
def list_lab_report_instances(
    patient_id: int | None = Query(default=None, ge=1),
    order_id: int | None = Query(default=None, ge=1),
    visit_ids: list[int] | None = Query(default=None),
    status: str | None = Query(default=None, max_length=20),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
    user=Depends(require_lab_workspace_staff),
):
    service = LabReportingService(db)
    scoped_visit_ids = visit_ids
    restrict_doctor_access = is_doctor_role_spelling(user.role) and not getattr(
        user, "is_superuser", False
    )
    if restrict_doctor_access:
        scoped_visit_ids = _doctor_allowed_visit_ids(
            db,
            user,
            requested_visit_ids=visit_ids,
        )
        if not scoped_visit_ids:
            return []
    return [
        _instance_summary_out(service, instance, user.id)
        for instance in service.list_instances(
            patient_id=patient_id,
            order_id=order_id,
            visit_ids=scoped_visit_ids,
            status=status,
            limit=limit,
            offset=offset,
            hide_managed_drafts=restrict_doctor_access,
        )
    ]


@router.post("/report-instances", response_model=LabReportInstanceOut)
def create_lab_report_instance(
    payload: LabReportInstanceCreate,
    request: Request,
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab")),
):
    service = LabReportingService(db)
    try:
        actor_name = getattr(user, "full_name", None) or getattr(user, "username", None)
        idempotency_key = request.headers.get("Idempotency-Key") or None
        return _instance_out(
            service,
            service.create_instance(
                payload.model_dump(exclude_unset=idempotency_key is not None),
                actor_name=actor_name,
                actor_user_id=user.id,
                idempotency_key=idempotency_key,
            ),
            user.id,
        )
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


def can_replay_lab_report_creation(
    db: Session,
    *,
    record_id: int,
    response_body: bytes,
    actor: User,
    request: Request,
) -> bool:
    """Audit a patient read when the idempotency layer replays report creation."""
    if not actor.is_superuser and normalize_role_value(actor.role) not in {
        "admin",
        "lab",
    }:
        return False

    service = LabReportingService(db)
    instance = service.repository.get_instance(record_id)
    if (
        instance is None
        or db.query(Patient.id)
        .filter(
            Patient.id == instance.patient_id,
            Patient.is_deleted.is_(False),
        )
        .first()
        is None
    ):
        return False
    if (
        instance.visit_id is not None
        and db.query(Visit.id)
        .filter(
            Visit.id == instance.visit_id,
            Visit.patient_id == instance.patient_id,
        )
        .first()
        is None
    ):
        return False

    current_body = (
        _instance_out(service, instance, actor.id)
        .model_dump_json(by_alias=True)
        .encode()
    )
    if current_body != response_body:
        return False

    log_patient_access(
        db,
        actor_user=actor,
        subject_patient_id=instance.patient_id,
        resource_type="lab_report",
        resource_id=str(instance.id),
        action="view",
        request=request,
        extra_data={"operation": "lab_report_create_replay"},
    )
    return True


@router.post(
    "/report-instances/creation-result",
    response_model=LabReportInstanceOut,
    responses={
        404: {"description": "No committed report for this actor and key"},
        409: {"description": "The key is bound to a different creation request"},
    },
)
def get_lab_report_creation_result(
    payload: LabReportCreationLookupIn,
    response: Response,
    db: Session = Depends(get_db),
    user=Depends(require_active_roles("Admin", "Lab")),
):
    """Read a committed creation using the original request after a lost response."""
    service = LabReportingService(db)
    try:
        instance = service.reconcile_created_instance(
            payload.request.model_dump(exclude_unset=True),
            actor_user_id=user.id,
            idempotency_key=payload.idempotency_key,
        )
        response.headers["Cache-Control"] = "no-store"
        return _instance_out(service, instance, user.id)
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.get("/report-instances/{instance_id}", response_model=LabReportInstanceOut)
def get_lab_report_instance(
    instance_id: int,
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab", "Doctor")),
):
    service = LabReportingService(db)
    try:
        instance = service.get_instance(instance_id)
        _ensure_doctor_can_read_lab_instance(db, instance, user)
        return _instance_out(service, instance, user.id)
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.put("/report-instances/{instance_id}", response_model=LabReportInstanceOut)
def update_lab_report_instance(
    instance_id: int,
    payload: LabReportInstanceUpdate,
    # WF-06 fix: optimistic locking — frontend передаёт updated_at последнего чтения
    expected_updated_at: str | None = Query(default=None, alias="expected_updated_at"),
    draft_request_id: UUID | None = Query(
        default=None, description="UUID for retrying the same draft save."
    ),
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab")),
):
    service = LabReportingService(db)
    try:
        instance = service.update_instance(
            instance_id,
            payload.model_dump(exclude_unset=True),
            expected_updated_at=expected_updated_at,
            actor_user_id=user.id,
            draft_request_id=draft_request_id,
            commit=draft_request_id is None,
        )
        result = _instance_out(service, instance, user.id)
        if draft_request_id is not None:
            # Capture this write's own version while the draft lock still holds.
            db.commit()
        return result
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.post(
    "/report-instances/{instance_id}/bulk-values",
    response_model=LabReportBulkSaveResponse,
)
def bulk_save_lab_report_values(
    instance_id: int,
    payload: list[LabReportValueIn],
    # WF-06 fix: optimistic locking — frontend передаёт updated_at последнего чтения
    expected_updated_at: str | None = Query(default=None, alias="expected_updated_at"),
    draft_request_id: UUID | None = Query(
        default=None, description="UUID for retrying the same draft save."
    ),
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab")),
):
    service = LabReportingService(db)
    try:
        instance, updated = service.bulk_upsert_values(
            instance_id,
            [item.model_dump(mode="json") for item in payload],
            expected_updated_at=expected_updated_at,
            actor_user_id=user.id,
            draft_request_id=draft_request_id,
            commit=draft_request_id is None,
        )
        result = LabReportBulkSaveResponse(
            instance=_instance_out(service, instance, user.id),
            updated_field_keys=[item.field_key for item in updated],
        )
        if draft_request_id is not None:
            db.commit()
        return result
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.post(
    "/report-instances/{instance_id}/bind-configuration",
    response_model=LabReportInstanceOut,
)
def bind_lab_report_configuration(
    instance_id: int,
    command: LabReportVersionCommand,
    db: Session = Depends(get_db),
    user=Depends(require_active_roles("Admin", "Lab")),
):
    service = LabReportingService(db)
    try:
        instance = service.bind_clinical_configuration(
            instance_id,
            actor_user_id=user.id,
            expected_updated_at=command.expected_updated_at,
        )
        return _instance_out(service, instance, user.id)
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.post(
    "/report-instances/{instance_id}/submit-review", response_model=LabReportInstanceOut
)
def submit_lab_report_for_review(
    instance_id: int,
    command: LabReportVersionCommand,
    db: Session = Depends(get_db),
    user=Depends(require_active_roles("Admin", "Lab")),
):
    service = LabReportingService(db)
    try:
        instance = service.submit_for_review(
            instance_id,
            actor_user_id=user.id,
            expected_updated_at=command.expected_updated_at,
        )
        return _instance_out(service, instance, user.id)
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.post(
    "/report-instances/{instance_id}/review", response_model=LabReportInstanceOut
)
def review_lab_report(
    instance_id: int,
    command: LabReportReasonCommand | LabReportVersionCommand,
    db: Session = Depends(get_db),
    user=Depends(require_active_roles("Admin", "Lab")),
):
    service = LabReportingService(db)
    try:
        instance = service.review_report(
            instance_id,
            actor_user_id=user.id,
            expected_updated_at=command.expected_updated_at,
            reason=(
                command.reason if isinstance(command, LabReportReasonCommand) else None
            ),
        )
        return _instance_out(service, instance, user.id)
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.post(
    "/report-instances/{instance_id}/return-to-draft",
    response_model=LabReportInstanceOut,
)
def return_lab_report_to_draft(
    instance_id: int,
    command: LabReportReturnCommand,
    db: Session = Depends(get_db),
    user=Depends(require_active_roles("Admin", "Lab")),
):
    service = LabReportingService(db)
    try:
        instance = service.return_report_to_draft(
            instance_id,
            actor_user_id=user.id,
            expected_updated_at=command.expected_updated_at,
            reason=command.reason,
            unusual_change=command.unusual_change,
        )
        return _instance_out(service, instance, user.id)
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.post("/report-instances/{instance_id}/qc", response_model=LabReportInstanceOut)
def record_lab_report_qc(
    instance_id: int,
    command: LabReportQCIn,
    db: Session = Depends(get_db),
    user=Depends(require_active_roles("Admin", "Lab")),
):
    service = LabReportingService(db)
    try:
        instance = service.record_report_qc(
            instance_id, actor_user_id=user.id, command=command
        )
        return _instance_out(service, instance, user.id)
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.post(
    "/report-instances/{instance_id}/finalize", response_model=LabReportInstanceOut
)
def finalize_lab_report(
    instance_id: int,
    background_tasks: BackgroundTasks,
    command: LabReportVersionCommand | None = None,
    db: Session = Depends(get_db),
    user=Depends(require_active_roles("Admin", "Lab")),
):
    service = LabReportingService(db)
    try:
        instance = service.finalize(
            instance_id,
            actor_user_id=user.id,
            expected_updated_at=command.expected_updated_at if command else None,
        )
        response = _instance_out(service, instance, user.id)
        # Managed releases use the durable critical communication workflow.
        # Keep the legacy scanner in a fresh session for legacy releases only.
        if not instance.managed_release:
            background_tasks.add_task(run_legacy_report_critical_scan, instance_id)
        return response
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.post(
    "/report-instances/{instance_id}/revise", response_model=LabReportInstanceOut
)
def revise_lab_report(
    instance_id: int,
    command: LabReportReasonCommand | None = None,
    db: Session = Depends(get_db),
    user=Depends(require_active_roles("Admin", "Lab")),
):
    service = LabReportingService(db)
    try:
        instance = service.revise(
            instance_id,
            actor_user_id=user.id,
            expected_updated_at=command.expected_updated_at if command else None,
            reason=command.reason if command else None,
        )
        return _instance_out(service, instance, user.id)
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.post(
    "/report-instances/{instance_id}/mark-printed", response_model=LabReportInstanceOut
)
def mark_lab_report_printed(
    instance_id: int,
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab")),
):
    service = LabReportingService(db)
    try:
        return _instance_out(service, service.mark_printed(instance_id), user.id)
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.get("/report-instances/{instance_id}/pdf", response_model=dict[str, Any])
def download_lab_report_pdf(
    instance_id: int,
    db: Session = Depends(get_db),
    user=Depends(require_lab_workspace_staff),
):
    service = LabReportingService(db)
    try:
        instance = service.get_instance(instance_id)
        _ensure_doctor_can_read_lab_instance(db, instance, user)
        if instance.status not in {"FINALIZED", "PRINTED"}:
            raise LabReportingDomainError(
                409, "Only finalized reports can be exported to PDF"
            )
        pdf_bytes = lab_report_pdf_service.render_report(
            build_report_pdf_context(service, instance)
        )
        filename = f"lab-report-{instance.id}.pdf"
        return Response(
            content=pdf_bytes,
            media_type="application/pdf",
            headers={
                "Content-Disposition": f'inline; filename="{filename}"',
                "Cache-Control": "private, no-store",
            },
        )
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.get("/report-instances/{instance_id}/preview", response_model=dict[str, Any])
def preview_lab_report_instance_pdf(
    instance_id: int,
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab")),
):
    """PR8 (codex-lab-workflow-hardening-plan): серверный A4-preview того же
    движка, что финальный PDF, ДО утверждения.

    Контракт:
    - доступ только Admin/Lab (врач получает результат через /pdf после
      finalize; preview неутверждённых бланков — лабораторная поверхность);
    - рендерятся ТЕКУЩИЕ СОХРАНЕННЫЕ значения (Save Draft до preview —
      unsaved-черновик клиента на сервер не отправляется);
    - watermark «Черновик» для неутверждённых статусов; утверждённые
      рендерятся без watermark (эквивалент финального вида);
    - Content-Disposition: inline + Cache-Control: private, no-store
      (клиническое содержание);
    - побочных эффектов нет: без mark-printed, уведомлений и финализации.
    """
    service = LabReportingService(db)
    try:
        instance = service.get_instance(instance_id)
        pdf_bytes = lab_report_pdf_service.render_report(
            build_report_pdf_context(service, instance, preview=True)
        )
        filename = f"lab-report-{instance.id}-preview.pdf"
        return Response(
            content=pdf_bytes,
            media_type="application/pdf",
            headers={
                "Content-Disposition": f'inline; filename="{filename}"',
                "Cache-Control": "private, no-store",
            },
        )
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


@router.get("/template-versions/{version_id}/preview", response_model=dict[str, Any])
def preview_lab_template_version_pdf(
    version_id: int,
    db: Session = Depends(get_db),
    user=Depends(require_roles("Admin", "Lab")),
):
    """PR8: template preview — серверный A4-рендер СОХРАНЁННОЙ версии
    шаблона до публикации.

    Контракт:
    - доступ только Admin/Lab (редакторская поверхность шаблонов);
    - только синтетические placeholder-значения: patient-блок пуст, value
      колонка — очевидный маркер, никаких данных реальных пациентов;
    - неопубликованные версии (DRAFT) помечаются watermark «Черновик»;
      PUBLISHED рендерится без watermark (это и есть печатный бланк);
    - inline + no-store; рендерер тот же, что у финального PDF.
    """
    service = LabReportingService(db)
    try:
        version = service.repository.get_template_version(version_id)
        if not version:
            raise LabReportingDomainError(404, "Template version not found")
        watermark_text = "Черновик" if version.status != "PUBLISHED" else None
        sections = service.materialize_template_preview(version)
        pdf_bytes = lab_report_pdf_service.render_report(
            {
                "template_name": version.template.name,
                "layout_preset": version.layout_preset,
                "page_settings": version.page_settings or {},
                "branding": service._build_branding_snapshot(version),
                # Никаких данных реальных пациентов: пустой patient-блок —
                # шаблон сам отрисует подписи-прочерки полей.
                "patient": {},
                "signers": service._build_signer_snapshot(version),
                "sections": sections,
                "critical_findings": [],
                "footer_notes": version.footer_notes,
                "report_date": datetime.now(UTC).strftime("%d.%m.%Y"),
                "watermark_text": watermark_text,
            }
        )
        filename = f"lab-template-version-{version.id}-preview.pdf"
        return Response(
            content=pdf_bytes,
            media_type="application/pdf",
            headers={
                "Content-Disposition": f'inline; filename="{filename}"',
                "Cache-Control": "private, no-store",
            },
        )
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)


# =============================================================================
# P1 fix: Doctor-initiated lab orders — allows doctors to order lab tests
# directly from their panel during a patient visit.
# =============================================================================

from pydantic import BaseModel as PydBaseModel


class LabOrderCreate(PydBaseModel):
    """Doctor-initiated lab order request."""

    template_id: int
    patient_id: int
    visit_id: int | None = None
    notes: str | None = None
    due_at: AwareDatetime | None = None
    priority: LabOrderPriority | None = None


class LabOrderResponse(PydBaseModel):
    """Response after creating a lab order."""

    instance_id: int
    template_name: str
    patient_id: int
    visit_id: int | None
    status: str
    message: str


def _doctor_order_allocation(
    db: Session,
    service: LabReportingService,
    payload: LabOrderCreate,
    template_code: str,
) -> tuple[int, LabReportInstance | None]:
    """Resolve one existing visit service without creating or modifying a charge."""
    offered = lab_visit_services(include_previously_allocated=True).subquery()
    rows = db.execute(
        select(offered.c.visit_service_id, offered.c.code).where(
            offered.c.visit_id == payload.visit_id,
        )
    ).all()
    service_codes = {normalize_service_code(code) for _, code in rows if code}
    bindings = (
        service.repository.list_service_bindings(service_codes=sorted(service_codes))
        if service_codes
        else []
    )
    allowed_codes = {
        binding.service_code
        for binding in bindings
        if binding.is_active and binding.template_code == template_code
    }
    candidates = [
        line_id
        for line_id, code in rows
        if code and normalize_service_code(code) in allowed_codes
    ]
    if not candidates:
        raise HTTPException(
            status_code=409,
            detail="Для назначения добавьте соответствующую лабораторную услугу в визит.",
        )
    if len(candidates) != 1:
        raise HTTPException(
            status_code=409,
            detail="В визите несколько подходящих услуг. Оформите их отдельно в лаборатории.",
        )
    line_id = candidates[0]
    locked = db.scalar(
        select(VisitService.id)
        .where(VisitService.id == line_id, VisitService.visit_id == payload.visit_id)
        .with_for_update()
    )
    if locked is None:
        raise HTTPException(
            status_code=409, detail="Услуга визита изменилась. Обновите визит."
        )
    allocation = db.scalar(
        select(LabOrderTest).where(LabOrderTest.visit_service_id == line_id)
    )
    if allocation is None:
        return line_id, None
    report = (
        db.get(LabReportInstance, allocation.report_instance_id)
        if allocation.report_instance_id is not None
        else None
    )
    order = report.order if report else None
    due_at = order.due_at if order else None
    if due_at is not None and due_at.tzinfo is None:
        due_at = due_at.replace(tzinfo=UTC)
    if (
        report is not None
        and report.managed_release
        and report.status == "DRAFT"
        and report.visit_id == payload.visit_id
        and report.patient_id == payload.patient_id
        and report.template.code == template_code
        and report.order_id == allocation.order_id
        and order is not None
        and order.visit_id == payload.visit_id
        and order.patient_id == payload.patient_id
        and order.status not in {"canceled", "cancelled", "done"}
        and (payload.due_at is None or due_at == payload.due_at)
        and (payload.priority is None or order.priority == payload.priority)
    ):
        return line_id, report
    raise HTTPException(
        status_code=409, detail="Эта лабораторная услуга уже распределена или отменена."
    )


@router.post("/orders", response_model=LabOrderResponse)
def create_lab_order(
    payload: LabOrderCreate,
    db: Session = Depends(get_db),
    user=Depends(require_lab_workspace_staff),
):
    """
    Create a lab order from a doctor panel.

    P1 fix: previously doctors had no way to order lab tests during a visit.
    This endpoint creates a LabReportInstance in DRAFT status linked to the
    visit, so the lab technician sees it in their queue immediately.
    """
    service = LabReportingService(db)
    try:
        template = service.get_template(payload.template_id)
        if not template:
            raise HTTPException(status_code=404, detail="Шаблон не найден")

        is_doctor = is_doctor_role_spelling(user.role)
        if is_doctor:
            if payload.visit_id is None:
                raise HTTPException(
                    status_code=422, detail="Для назначения анализа требуется визит"
                )
            doctor = (
                db.query(Doctor)
                .filter(Doctor.user_id == user.id, Doctor.active.is_(True))
                .first()
            )
            if not doctor:
                raise HTTPException(
                    status_code=403, detail="Нет доступа к этому визиту"
                )
            # Initial seeding can commit; perform it before any clinical row lock.
            service.ensure_default_template_bindings()
            visit = (
                db.query(Visit)
                .filter(Visit.id == payload.visit_id)
                .populate_existing()
                .with_for_update(of=Visit)
                .one_or_none()
            )
            if not visit:
                raise HTTPException(status_code=404, detail="Визит не найден")
            if visit.doctor_id != doctor.id:
                raise HTTPException(
                    status_code=403, detail="Нет доступа к этому визиту"
                )
            if visit.patient_id != payload.patient_id:
                raise HTTPException(
                    status_code=409, detail="Визит не принадлежит выбранному пациенту"
                )

        # LabReportTemplate has no stored published_version_id attribute;
        # resolve it from versions exactly like _template_summary_out does.
        published = max(
            (v for v in template.versions if v.status == "PUBLISHED"),
            key=lambda item: item.version_no,
            default=None,
        )
        version = None
        if published is not None:
            version = service.repository.get_template_version(published.id)
        if not version and template.versions:
            version = template.versions[-1]
        if not version:
            raise HTTPException(status_code=400, detail="У шаблона нет версий")

        actor_name = getattr(user, "full_name", None) or getattr(user, "username", None)
        create_data = {
            "template_id": payload.template_id,
            "patient_id": payload.patient_id,
            "visit_id": payload.visit_id,
            "notes": payload.notes or f"Заказан врачом: {actor_name}",
            "order_due_at": payload.due_at,
            "order_priority": payload.priority,
        }
        instance = None
        if (
            is_doctor
            and db.scalar(
                select(LabClinicalConfigurationVersion.id).where(
                    LabClinicalConfigurationVersion.status == "APPROVED",
                )
            )
            is not None
        ):
            line_id, instance = _doctor_order_allocation(
                db, service, payload, template.code
            )
            create_data["visit_service_ids"] = [line_id]
        if instance is None:
            instance = service.create_instance(create_data, actor_name=actor_name)

        template_name = template.name or template.code or "Лабораторный отчёт"
        return LabOrderResponse(
            instance_id=instance.id,
            template_name=template_name,
            patient_id=payload.patient_id,
            visit_id=payload.visit_id,
            status=instance.status,
            message=f"Заказ «{template_name}» создан. Лаборатория увидит его в очереди.",
        )
    except LabReportingDomainError as exc:
        _handle_domain_error(exc)
