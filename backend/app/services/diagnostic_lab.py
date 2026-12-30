"""Read a referred laboratory line through its managed release and review records."""

from fastapi import HTTPException
from sqlalchemy import String, cast, func, or_, select, tuple_
from sqlalchemy.orm import aliased, selectinload

from app.core.config import settings
from app.models.diagnostic_study import DiagnosticReferral
from app.models.lab import (
    FINAL_INSTANCE_STATUSES,
    LabClinicalConfigurationVersion,
    LabOrder,
    LabOrderTest,
    LabReportInstance,
    LabReportSection,
    LabReportTemplate,
    LabReportTemplateVersion,
    LabResultReview,
    LabTemplateServiceBinding,
)
from app.models.lab_release import LabReportWorkflowEvent
from app.models.patient import Patient
from app.models.user import User
from app.models.visit import Visit, VisitService
from app.services.authorization.staff import staff_authorization_service
from app.services.emr_lab_workspace_service import record_lab_review
from app.services.lab_reporting import LabReportingService
from app.services.service_mapping import normalize_service_code

LAB_TAGS = frozenset({"lab", "laboratory"})


def release_team_issues(db) -> list[str]:
    """Can active Lab staff complete one new report under its pinned rules?"""
    lab = LabReportingService(db)
    config = lab._approved_configuration_for_binding()
    if config is None:
        return ["lab_approval"]
    assigned = {
        config.primary_lab_physician_user_id,
        config.substitute_lab_physician_user_id,
    }
    # An administrator is not a substitute for an operational Lab author.
    # QC may be recorded by either author or signatory, or a third Lab employee.
    authors, reviewers, releasers = set(), set(), set()
    has_qc = False
    staff = db.scalars(
        select(User)
        .where(User.role == "Lab", User.is_active.is_(True))
        .order_by(User.id.in_(assigned - {None}).desc(), User.id)
    )
    for user in staff:
        if not staff_authorization_service.can_write_lab(user):
            continue
        authors.add(user.id)
        if has_qc and user.id not in assigned:
            continue
        grants = lab._workflow_permissions(user)
        has_qc |= "lab:qc" in grants
        if user.id in assigned:
            if "lab:review" in grants:
                reviewers.add(user.id)
            if "lab:release" in grants:
                releasers.add(user.id)

    problems = []
    if not authors:
        problems.append("lab_author")
    if not has_qc:
        problems.append("lab_qc")
    if not reviewers:
        problems.append("lab_reviewer")
    if not releasers:
        problems.append("lab_release")
    if (
        authors
        and reviewers
        and releasers
        and settings.LAB_RELEASE_REQUIRE_DISTINCT_REVIEWER
        and not any(reviewers - {author} and releasers - {author} for author in authors)
    ):
        problems.append("lab_independent")
    return problems


def has_release_team(db) -> bool:
    return not release_team_issues(db)


def published_codes(db) -> set[str]:
    """Read active bindings independently so setup can identify missing forms."""
    return set(
        db.scalars(
            select(LabTemplateServiceBinding.service_code)
            .join(
                LabReportTemplate,
                LabReportTemplate.code == LabTemplateServiceBinding.template_code,
            )
            .join(
                LabReportTemplateVersion,
                LabReportTemplateVersion.template_id == LabReportTemplate.id,
            )
            .where(
                LabTemplateServiceBinding.is_active.is_(True),
                LabReportTemplate.is_active.is_(True),
                LabReportTemplateVersion.status == "PUBLISHED",
            )
        )
    )


def available_codes(db):
    return published_codes(db) if has_release_team(db) else set()


def has_binding(service, codes):
    return normalize_service_code(service.service_code or service.code or "") in codes


def complete_single_referral(db, report, actor, finalized_at):
    """Also complete exact direct and grouped laboratory orders on their last release."""
    from app.services.diagnostic_completion import complete_lab_visit

    complete_lab_visit(db, report, actor, finalized_at, LAB_TAGS)


def referral_lineage(*, source_filter, visit_id=None, referral_id=None):
    """Start at the explicitly allocated line, never an arbitrary report of this patient."""
    referral = DiagnosticReferral
    report = LabReportInstance
    roots = (
        select(
            referral.id.label("referral_id"),
            report.id.label("report_id"),
            report.order_id,
            report.visit_id,
            report.patient_id,
            report.template_id,
        )
        .select_from(referral)
        .join(VisitService, VisitService.id == referral.visit_service_id)
        .join(LabOrderTest, LabOrderTest.visit_service_id == VisitService.id)
        .join(LabOrder, LabOrder.id == LabOrderTest.order_id)
        .join(report, report.id == LabOrderTest.report_instance_id)
        .where(
            source_filter,
            VisitService.visit_id == referral.visit_id,
            VisitService.service_id == referral.service_id,
            LabOrderTest.canceled_at.is_(None),
            LabOrder.visit_id == referral.visit_id,
            LabOrder.patient_id == referral.patient_id,
            report.order_id == LabOrder.id,
            report.patient_id == referral.patient_id,
            report.visit_id == referral.visit_id,
            report.supersedes_instance_id.is_(None),
            report.status.in_(FINAL_INSTANCE_STATUSES),
        )
    )
    if visit_id is not None:
        roots = roots.where(referral.source_visit_id == visit_id)
    if referral_id is not None:
        roots = roots.where(referral.id == referral_id)
    chain = roots.cte("referred_lab_reports", recursive=True)
    # A draft correction does not supersede a published version.
    return chain.union_all(
        select(
            chain.c.referral_id,
            report.id,
            report.order_id,
            report.visit_id,
            report.patient_id,
            report.template_id,
        )
        .select_from(chain)
        .join(report, report.supersedes_instance_id == chain.c.report_id)
        .where(
            report.status.in_(FINAL_INSTANCE_STATUSES),
            report.order_id == chain.c.order_id,
            report.visit_id == chain.c.visit_id,
            report.patient_id == chain.c.patient_id,
            report.template_id == chain.c.template_id,
        )
    )


def signed_key(db, column):
    # SQLite server_default CURRENT_TIMESTAMP omits fractions. Normalize it
    # to the same precision as bound datetimes for comparisons at a tie.
    if db.get_bind().dialect.name == "sqlite":
        raw = cast(column, String)
        return func.substr(raw + ".000000", 1, 26)
    return column


def released(db, doctor, *, visit_id=None, referral_id=None, before=None, limit=None):
    """Only a current finalized/printed report signed under its pinned configuration."""
    chain = referral_lineage(
        source_filter=DiagnosticReferral.source_doctor_id == doctor.id,
        visit_id=visit_id,
        referral_id=referral_id,
    )
    report = LabReportInstance
    child = aliased(report)
    event = LabReportWorkflowEvent
    config = LabClinicalConfigurationVersion
    review = LabResultReview
    # Reject ambiguous lineages or duplicate signing evidence BEFORE
    # applying any cursor/limit. A page boundary must never disambiguate a report.
    eligible = (
        select(
            chain.c.referral_id,
            func.min(event.id).label("event_id"),
        )
        .select_from(chain)
        .join(report, report.id == chain.c.report_id)
        .join(event, event.instance_id == report.id)
        .join(config, config.id == report.clinical_configuration_version_id)
        .where(
            report.managed_release.is_(True),
            report.finalized_at.isnot(None),
            event.kind == "finalized",
            config.status.in_(("APPROVED", "ARCHIVED")),
            config.approved_at.isnot(None),
            or_(
                event.actor_user_id == config.primary_lab_physician_user_id,
                event.actor_user_id == config.substitute_lab_physician_user_id,
            ),
            ~select(child.id)
            .where(
                child.supersedes_instance_id == report.id,
                child.status.in_(FINAL_INSTANCE_STATUSES),
            )
            .exists(),
        )
        .group_by(chain.c.referral_id)
        .having(func.count() == 1)
        .subquery()
    )
    statement = (
        select(
            DiagnosticReferral,
            VisitService,
            Patient,
            report,
            event,
            review.instance_id.isnot(None),
        )
        .select_from(eligible)
        .join(DiagnosticReferral, DiagnosticReferral.id == eligible.c.referral_id)
        .join(VisitService, VisitService.id == DiagnosticReferral.visit_service_id)
        .join(Patient, Patient.id == DiagnosticReferral.patient_id)
        .join(event, event.id == eligible.c.event_id)
        .join(report, report.id == event.instance_id)
        .outerjoin(
            review,
            (review.instance_id == report.id) & (review.reviewer_id == doctor.user_id),
        )
    )
    if before is not None:
        statement = statement.where(
            tuple_(signed_key(db, report.finalized_at), DiagnosticReferral.id) < before
        )
    if limit is not None:
        statement = statement.order_by(
            report.finalized_at.desc(), DiagnosticReferral.id.desc()
        ).limit(limit)
    if referral_id is None:
        statement = statement.options(
            selectinload(report.values),
            selectinload(report.template_version)
            .selectinload(LabReportTemplateVersion.sections)
            .selectinload(LabReportSection.fields),
        )
    return db.execute(statement).all()


def conclusion(db, report):
    """Use immutable values and the released evaluation, without re-evaluating ranges."""
    service = LabReportingService(db)
    fields = service._field_map(report.template_version)
    values = {value.field_key: value for value in report.values}
    lines = []
    for key, field in fields.items():
        item = values.get(key)
        if item is None:
            continue
        snapshot = item.evaluation_snapshot or {}
        if snapshot.get("visible") is False:
            continue
        payload = item.result_payload or {}
        if payload.get("kind") == "absent":
            value = payload.get("absence_reason")
            if value:
                lines.append(f"{field.label or key} — {value}")
            continue
        value = service._format_result_display(item)
        if not value:
            continue
        unit = snapshot.get("unit", field.unit)
        reference = item.resolved_reference_text
        parts = [
            value,
            unit,
            f"({reference})" if reference else None,
            item.resolved_flag,
            item.comment,
        ]
        lines.append(
            f"{field.label or key} — " + " ".join(part for part in parts if part)
        )
    return "\n".join(lines)


def locked_release(db, doctor, line, referral_id, version):
    # Finalization also locks this exact root before publishing the replacement.
    # Re-read the latest leaf after obtaining that lock, not from an earlier inbox.
    root = db.scalar(
        select(LabReportInstance.id)
        .join(LabOrderTest, LabOrderTest.report_instance_id == LabReportInstance.id)
        .where(LabOrderTest.visit_service_id == line.id)
        .with_for_update(of=LabReportInstance)
    )
    rows = released(db, doctor, referral_id=referral_id) if root else []
    if len(rows) != 1 or rows[0][3].id != version:
        raise HTTPException(409, "result_version_conflict")
    return rows[0]


def acknowledge(db, doctor, line, referral_id, version):
    _, _, _, report, _, reviewed = locked_release(
        db, doctor, line, referral_id, version
    )
    if reviewed:
        return None
    visit = db.get(Visit, line.visit_id)
    if not visit or visit.patient_id != report.patient_id:
        raise HTTPException(409, "result_version_conflict")
    record_lab_review(db, visit, report.id, doctor.user_id, None)
    return report
