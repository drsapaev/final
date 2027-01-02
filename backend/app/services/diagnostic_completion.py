"""Conservative completion of a standalone laboratory or imaging visit.

Call inside the transaction publishing the signature. A ticket is queue evidence,
never evidence of a signed result. Never infer the owning visit from the patient.
"""

from sqlalchemy import select

from app.crud import audit
from app.models.diagnostic_study import DiagnosticReferral, DiagnosticResult
from app.models.lab import (
    FINAL_INSTANCE_STATUSES,
    LabOrder,
    LabOrderTest,
    LabReportInstance,
)
from app.models.online_queue import DailyQueue, OnlineQueueEntry, QueueResource
from app.models.service import Service
from app.models.service_execution import ServiceExecution
from app.models.visit import Visit, VisitService
from app.services.diagnostic_payment import require_paid_diagnostic_referral
from app.services.visit_lifecycle_service import VisitLifecycleService


def _ticket(db, visit, allowed_tags):
    # A void or no-show ticket may have been reissued. More than one other
    # ticket, even at another station, leaves the visit to the mixed workflow.
    tickets = db.execute(
        select(OnlineQueueEntry, DailyQueue, QueueResource)
        .join(DailyQueue, DailyQueue.id == OnlineQueueEntry.queue_id)
        .outerjoin(QueueResource, QueueResource.id == DailyQueue.queue_resource_id)
        .where(
            OnlineQueueEntry.visit_id == visit.id,
            OnlineQueueEntry.status.notin_(("no_show", "cancelled", "canceled")),
        )
        .order_by(OnlineQueueEntry.id)
        .limit(2)
        .execution_options(populate_existing=True)
        .with_for_update(of=OnlineQueueEntry)
    ).all()
    if len(tickets) != 1:
        return None
    ticket, queue, room = tickets[0]
    if (
        not room
        or room.queue_tag not in allowed_tags
        or queue.queue_tag != room.queue_tag
        or queue.specialist_id is not None
        or queue.day != visit.visit_date
        or ticket.patient_id != visit.patient_id
        or db.scalar(
            select(ServiceExecution.id)
            .where(
                ServiceExecution.queue_entry_id == ticket.id,
                ServiceExecution.status == "in_progress",
            )
            .limit(1)
        )
        is not None
    ):
        return None
    return ticket, room


def _finish(db, visit, actor):
    VisitLifecycleService(db).complete_visit(
        visit_id=visit.id,
        current_user=actor,
        commit=False,
        from_status=("open", "in_progress"),
        completed_by_user_id=actor.id,
    )


def complete_imaging_visit(db, visit, execution, actor, allowed_tags):
    """The visit and current line are locked by sign(). The last signature wins."""
    if visit.doctor_id is not None or visit.status not in ("open", "in_progress"):
        return
    match = _ticket(db, visit, allowed_tags)
    if not match:
        return
    ticket, room = match
    if (
        ticket.status != "served"
        or ticket.id != execution.queue_entry_id
        or room.id != execution.queue_resource_id
    ):
        return
    ordered = set(
        db.execute(
            select(VisitService.id, VisitService.service_id).where(
                VisitService.visit_id == visit.id
            )
        )
    )
    signed = set(
        db.execute(
            select(
                ServiceExecution.visit_service_id, ServiceExecution.routing_service_id
            )
            .join(
                DiagnosticResult, DiagnosticResult.execution_id == ServiceExecution.id
            )
            .where(
                ServiceExecution.queue_entry_id == ticket.id,
                ServiceExecution.queue_resource_id == room.id,
                ServiceExecution.status == "completed",
                ServiceExecution.routing_queue_tag_snapshot == room.queue_tag,
                DiagnosticResult.visit_id == visit.id,
                DiagnosticResult.patient_id == visit.patient_id,
                DiagnosticResult.visit_service_id == ServiceExecution.visit_service_id,
                DiagnosticResult.service_id == ServiceExecution.routing_service_id,
            )
        )
    )
    if ordered and ordered == signed:
        _finish(db, visit, actor)


def complete_lab_visit(db, report, actor, finalized_at, allowed_tags):
    """Only first releases, never correction drafts. No implicit allocation."""
    referrals = db.scalars(
        select(DiagnosticReferral).where(DiagnosticReferral.visit_id == report.visit_id)
    ).all()
    if referrals:
        require_paid_diagnostic_referral(
            db, report.visit_id, report_instance_ids=[report.id],
        )
    visit = db.get(Visit, report.visit_id, populate_existing=True, with_for_update=True)
    if (
        not visit
        or visit.doctor_id is not None
        or visit.patient_id != report.patient_id
        or visit.status not in ("open", "in_progress")
    ):
        return
    match = _ticket(db, visit, allowed_tags)
    if not match:
        return
    ticket, room = match
    if (
        ticket.status not in ("waiting", "called", "in_progress")
        or ticket.served_at is not None
    ):
        return
    lines = db.execute(
        select(VisitService, Service.queue_tag)
        .outerjoin(Service, Service.id == VisitService.service_id)
        .where(VisitService.visit_id == visit.id)
    ).all()
    if not lines or any(tag != room.queue_tag or line.qty != 1 for line, tag in lines):
        return
    line_ids = {line.id for line, _ in lines}
    if referrals and (
        any(
            r.patient_id != visit.patient_id or r.queue_resource_id != room.id
            for r in referrals
        )
        or {(r.visit_service_id, r.service_id) for r in referrals}
        != {(line.id, line.service_id) for line, _ in lines}
    ):
        return
    orders = db.scalars(
        select(LabOrder)
        .where(LabOrder.visit_id == visit.id)
        .order_by(LabOrder.id)
        .limit(2)
        .execution_options(populate_existing=True)
        .with_for_update()
    ).all()
    if (
        len(orders) != 1
        or orders[0].id != report.order_id
        or orders[0].patient_id != report.patient_id
        or orders[0].status not in ("ordered", "in_progress")
    ):
        return
    allocations = db.execute(
        select(
            LabOrderTest.visit_service_id,
            LabReportInstance.id,
            LabReportInstance.status,
        )
        .join(
            LabReportInstance, LabReportInstance.id == LabOrderTest.report_instance_id
        )
        .where(
            LabOrderTest.order_id == report.order_id,
            LabOrderTest.canceled_at.is_(None),
            LabReportInstance.order_id == report.order_id,
            LabReportInstance.visit_id == visit.id,
            LabReportInstance.patient_id == visit.patient_id,
            LabReportInstance.managed_release.is_(True),
            LabReportInstance.supersedes_instance_id.is_(None),
        )
    ).all()
    report_ids = {row.id for row in allocations}
    if (
        report.id not in report_ids
        or {row.visit_service_id for row in allocations} != line_ids
        or any(
            row.id != report.id and row.status not in FINAL_INSTANCE_STATUSES
            for row in allocations
        )
        or db.scalar(
            select(LabReportInstance.id)
            .where(
                LabReportInstance.order_id == report.order_id,
                LabReportInstance.id.notin_(report_ids),
                LabReportInstance.supersedes_instance_id.is_(None),
            )
            .limit(1)
        )
        is not None
    ):
        return
    _finish(db, visit, actor)
    visit.updated_at = finalized_at
    orders[0].status = "done"
    orders[0].completed_at = finalized_at
    ticket.status = "served"
    ticket.served_by_user_id = actor.id
    ticket.served_at = ticket.updated_at = finalized_at
    audit.log(
        db,
        action="LAB_REFERRAL_COMPLETED" if referrals else "LAB_VISIT_COMPLETED",
        entity_type=OnlineQueueEntry.__tablename__,
        entity_id=ticket.id,
        actor_user_id=actor.id,
        payload={"referral_ids": [row.id for row in referrals], "report_id": report.id},
    )
