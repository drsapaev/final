"""Transactional critical task creation and retryable inbox recording."""

from datetime import UTC, datetime, timedelta

from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.orm import Session, aliased

from app.core.config import settings
from app.core.roles import DOCTOR_FAMILY_GATE_ROLES
from app.models.clinic import Doctor
from app.models.diagnostic_study import DiagnosticReferral
from app.models.lab import LabReportInstance, LabReportValue
from app.models.lab_critical_communication import (
    LabCriticalCommunication,
    LabCriticalCommunicationEvent,
)
from app.models.user import User
from app.models.visit import Visit
from app.services.lab_reporting import LabReportingDomainError


def _active_visit_doctor_query(
    visit_id, patient_id, *, eligible_roles: tuple[str, ...] = DOCTOR_FAMILY_GATE_ROLES,
):
    return (
        select(User.id)
        .join(Doctor, Doctor.user_id == User.id)
        .join(Visit, Visit.doctor_id == Doctor.id)
        .where(
            Visit.id == visit_id,
            Visit.patient_id == patient_id,
            User.is_active.is_(True),
            func.lower(func.trim(User.role)).in_(eligible_roles),
            Doctor.active.is_(True),
        )
    )


def _clinical_visit(report_id, visit_id):
    """Route only through the exact order lines allocated to this released version.

    A direct lab visit keeps its doctor. For a referral, every contributing
    referral must agree on one source visit and its current physician. A stale
    handoff or mixed ownership requires operational attention instead.
    """
    from app.services.diagnostic_lab import referral_lineage

    referral = DiagnosticReferral
    # Keep single-task delivery and receipt checks bounded to one lab visit.
    # Bulk reconciliation must consider all eligible referral lines.
    source_filter = referral.confirmed_at.is_not(None)
    if isinstance(visit_id, int):
        source_filter = and_(source_filter, referral.visit_id == visit_id)
    chain = referral_lineage(source_filter=source_filter)
    source = aliased(Visit)
    total = func.count(referral.id)
    return (
        select(
            case(
                (total == 0, visit_id),
                (
                    and_(
                        func.count(source.id) == total,
                        func.min(source.id) == func.max(source.id),
                    ),
                    func.min(source.id),
                ),
            )
        )
        .select_from(chain)
        .join(referral, referral.id == chain.c.referral_id)
        .outerjoin(
            source,
            and_(
                source.id == referral.source_visit_id,
                source.patient_id == chain.c.patient_id,
                source.doctor_id == referral.source_doctor_id,
            ),
        )
        .where(chain.c.report_id == report_id)
        .correlate(LabReportInstance)
        .scalar_subquery()
    )


def clinical_visit_id():
    return _clinical_visit(LabReportInstance.id, LabReportInstance.visit_id)


def _responsible_user_id(
    db: Session,
    instance: LabReportInstance,
    *,
    lock_ownership: bool = False,
) -> int | None:
    query = _active_visit_doctor_query(
        _clinical_visit(instance.id, instance.visit_id), instance.patient_id
    )
    if lock_ownership:
        query = query.with_for_update(read=True, of=(Visit, Doctor, User))
    return db.scalar(query)


def _configured_operations_admin_id() -> int | None:
    # An unassigned Lab report has no authoritative branch identifier.
    if settings.TENANT_SCOPE_ENFORCE_WRITES:
        return None
    return settings.LAB_CRITICAL_ESCALATION_ADMIN_ID


def _first_attempt_at(doctor_id: int | None = None) -> datetime | None:
    if doctor_id is not None or _configured_operations_admin_id() is not None:
        return datetime.now(UTC)
    return None


def _current_delivery_recipient(
    db: Session, task: LabCriticalCommunication,
) -> tuple[int | None, int | None]:
    """Resolve the clinical owner and the inbox target under the delivery lock."""
    if task.state == "escalated":
        doctor_id = task.recipient_user_id
    else:
        instance = db.get(LabReportInstance, task.report_instance_id)
        doctor_id = _responsible_user_id(db, instance, lock_ownership=True)
        if doctor_id is not None:
            return doctor_id, doctor_id
    admin_id = _configured_operations_admin_id()
    if admin_id is None:
        return doctor_id, None
    return doctor_id, db.scalar(
        select(User.id).where(
            User.id == admin_id,
            User.is_active.is_(True),
            func.lower(func.trim(User.role)) == "admin",
        ).with_for_update(read=True)
    )


def _event(
    db: Session,
    task_id: int,
    event_type: str,
    *,
    actor_user_id: int | None = None,
    channel: str | None = None,
) -> None:
    db.add(
        LabCriticalCommunicationEvent(
            communication_id=task_id,
            actor_user_id=actor_user_id,
            event_type=event_type,
            channel=channel,
        )
    )


def _delivery_metadata(db: Session, task_id: int, route: str) -> dict[str, object]:
    """Keep retries stable while distinguishing later routing decisions.

    A latest decision without a route marker predates this format. Its
    original metadata remains usable for retries during a rolling upgrade.
    """
    boundaries = {
        "doctor_route": ("created", "assigned", "needs_assignment", "doctor_route"),
        "assignment_route": ("created", "assigned", "needs_assignment", "assignment_route"),
        "escalation_route": ("escalated", "escalation_route"),
    }
    latest = db.execute(
        select(LabCriticalCommunicationEvent.id, LabCriticalCommunicationEvent.event_type)
        .where(
            LabCriticalCommunicationEvent.communication_id == task_id,
            LabCriticalCommunicationEvent.event_type.in_(boundaries[route]),
        )
        .order_by(LabCriticalCommunicationEvent.id.desc())
        .limit(1)
    ).first()
    metadata: dict[str, object] = {"communication_id": task_id}
    if latest is not None and latest.event_type == route:
        metadata[f"{route}_id"] = latest.id
    metadata.update(_critical_evaluation_provenance(db, task_id))
    return metadata


def _critical_evaluation_provenance(db: Session, task_id: int) -> dict[str, object]:
    """Expose the immutable evaluation identity, without its medical values."""
    task = db.get(LabCriticalCommunication, task_id)
    if task is None:
        return {}
    instance = db.get(LabReportInstance, task.report_instance_id)
    if instance is None:
        return {}

    field_keys = {
        field_key for field_key in (task.field_keys or [])
        if isinstance(field_key, str) and field_key
    }
    values = db.scalars(
        select(LabReportValue)
        .where(
            LabReportValue.instance_id == instance.id,
            LabReportValue.field_key.in_(field_keys),
        )
        .order_by(LabReportValue.field_key)
    ).all() if field_keys else []

    critical_fields = []
    for value in values:
        snapshot = value.evaluation_snapshot
        if (
            instance.template_version_id is None
            or not isinstance(snapshot, dict)
            or snapshot.get("template_version_id") != instance.template_version_id
            or snapshot.get("visible") is not True
            or snapshot.get("status") != "evaluated"
            or snapshot.get("interpretation") != "critical"
        ):
            continue
        analyte_code = snapshot.get("analyte_code")
        unit = snapshot.get("unit")
        unit_code = snapshot.get("unit_code")
        critical_fields.append({
            "field_key": value.field_key,
            "analyte_code": analyte_code if isinstance(analyte_code, str) else None,
            "unit": unit if isinstance(unit, str) else None,
            "unit_code": unit_code if isinstance(unit_code, str) else None,
        })

    if not critical_fields:
        return {}
    return {
        "report_instance_id": instance.id,
        "template_version_id": instance.template_version_id,
        "critical_fields": critical_fields,
    }


def record_released_report(
    db: Session,
    instance: LabReportInstance,
    *,
    actor_user_id: int | None = None,
) -> LabCriticalCommunication | None:
    """Called once under the canonical report lock, before release commits."""
    critical_keys = sorted(
        value.field_key
        for value in instance.values
        if (value.evaluation_snapshot or {}).get("interpretation") == "critical"
    )
    previous = (
        db.scalar(
            select(LabCriticalCommunication).where(
                LabCriticalCommunication.report_instance_id
                == instance.supersedes_instance_id,
            )
        )
        if instance.supersedes_instance_id
        else None
    )
    if not critical_keys and previous is None:
        return None

    existing = db.scalar(
        select(LabCriticalCommunication).where(
            LabCriticalCommunication.report_instance_id == instance.id,
        )
    )
    if existing is not None:
        return existing
    # The release transaction may use an autoflush-disabled session.
    db.flush()
    recipient_id = _responsible_user_id(db, instance, lock_ownership=True)
    task = LabCriticalCommunication(
        report_instance_id=instance.id,
        supersedes_communication_id=previous.id if previous else None,
        field_keys=critical_keys,
        released_by_id=actor_user_id,
        recipient_user_id=recipient_id,
        state="pending" if recipient_id is not None else "needs_assignment",
        next_attempt_at=_first_attempt_at(recipient_id),
    )
    db.add(task)
    db.flush()
    _event(db, task.id, "created", actor_user_id=actor_user_id)
    _event(
        db,
        task.id,
        "doctor_route" if recipient_id is not None else "assignment_route",
        actor_user_id=actor_user_id,
    )
    if previous is not None and previous.acknowledged_at is None:
        previous = _locked_task(db, previous.id)
        if previous.acknowledged_at is None:
            previous.state = "superseded"
            previous.next_attempt_at = None
            _event(db, previous.id, "superseded", actor_user_id=actor_user_id)
    return task


def _locked_task(db: Session, task_id: int) -> LabCriticalCommunication:
    task = db.scalar(
        select(LabCriticalCommunication)
        .where(
            LabCriticalCommunication.id == task_id,
        )
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if task is None:
        raise LabReportingDomainError(404, "Critical communication not found")
    return task


def _set_task_recipient(
    db: Session,
    task: LabCriticalCommunication,
    recipient_id: int | None,
    *,
    actor_user_id: int | None = None,
) -> None:
    task.recipient_user_id = recipient_id
    task.inbox_recorded_at = None
    if task.state != "escalated" or recipient_id is None:
        task.state = "pending" if recipient_id is not None else "needs_assignment"
        task.next_attempt_at = _first_attempt_at(recipient_id)
    _event(
        db,
        task.id,
        "assigned" if recipient_id is not None else "needs_assignment",
        actor_user_id=actor_user_id,
    )
    _event(
        db,
        task.id,
        "doctor_route" if recipient_id is not None else "assignment_route",
        actor_user_id=actor_user_id,
    )


def assign_responsible_doctor(
    db: Session,
    task_id: int,
    *,
    actor_user_id: int,
) -> LabCriticalCommunication:
    task = _locked_task(db, task_id)
    if task.state in {"acknowledged", "superseded"}:
        raise LabReportingDomainError(409, "Communication is closed")
    instance = db.get(LabReportInstance, task.report_instance_id)
    recipient_id = _responsible_user_id(db, instance, lock_ownership=True)
    if recipient_id is None:
        raise LabReportingDomainError(
            409, "No eligible doctor is assigned to this visit"
        )
    if task.recipient_user_id == recipient_id and task.state in {
        "pending",
        "inbox_recorded",
        "escalated",
    }:
        return task
    _set_task_recipient(db, task, recipient_id, actor_user_id=actor_user_id)
    db.commit()
    return task


def escalate(
    db: Session,
    task_id: int,
    *,
    actor_user_id: int,
) -> LabCriticalCommunication:
    task = _locked_task(db, task_id)
    if task.state in {"acknowledged", "superseded"}:
        raise LabReportingDomainError(409, "Communication is closed")
    if task.state == "escalated":
        return task
    task.state = "escalated"
    task.escalated_at = datetime.now(UTC)
    task.next_attempt_at = _first_attempt_at()
    _event(db, task.id, "escalated", actor_user_id=actor_user_id)
    _event(db, task.id, "escalation_route", actor_user_id=actor_user_id)
    db.commit()
    return task


def acknowledge(
    db: Session,
    task_id: int,
    *,
    actor_user_id: int,
) -> LabCriticalCommunication:
    task = _locked_task(db, task_id)
    instance = db.get(LabReportInstance, task.report_instance_id)
    if (
        task.recipient_user_id != actor_user_id
        or _responsible_user_id(db, instance, lock_ownership=True) != actor_user_id
    ):
        raise LabReportingDomainError(404, "Critical communication not found")
    if task.state == "superseded":
        raise LabReportingDomainError(409, "Communication has been superseded")
    if task.acknowledged_at is not None:
        return task
    task.acknowledged_at = datetime.now(UTC)
    task.acknowledged_by_id = actor_user_id
    task.state = "acknowledged"
    task.next_attempt_at = None
    _event(db, task.id, "acknowledged", actor_user_id=actor_user_id)
    db.commit()
    return task


def _reconcile_doctor_assignments(db: Session, *, limit: int) -> None:
    # Recheck the exact visit after a missing or changed doctor assignment.
    # Operational inbox delivery never substitutes for clinical acknowledgment.
    current_owner = (
        _active_visit_doctor_query(
            clinical_visit_id(), LabReportInstance.patient_id
        )
        .correlate(LabReportInstance)
        .scalar_subquery()
    )
    escalation_event = aliased(LabCriticalCommunicationEvent)
    latest_escalation = (
        select(func.max(escalation_event.id))
        .where(
            escalation_event.communication_id == LabCriticalCommunication.id,
            escalation_event.event_type == "escalated",
        )
        .correlate(LabCriticalCommunication)
        .scalar_subquery()
    )
    escalation_notified = (
        select(LabCriticalCommunicationEvent.id)
        .where(
            LabCriticalCommunicationEvent.communication_id == LabCriticalCommunication.id,
            LabCriticalCommunicationEvent.event_type == "escalation_notified",
            LabCriticalCommunicationEvent.id > latest_escalation,
        )
        .correlate(LabCriticalCommunication)
        .exists()
    )
    escalated_ready = and_(
        LabCriticalCommunication.state == "escalated",
        or_(
            _configured_operations_admin_id() is None,
            and_(LabCriticalCommunication.next_attempt_at.is_(None), escalation_notified),
        ),
    )
    candidates = (
        select(LabCriticalCommunication)
        .join(
            LabReportInstance,
            LabReportInstance.id == LabCriticalCommunication.report_instance_id,
        )
        .where(
            or_(
                LabCriticalCommunication.state.in_(("needs_assignment", "inbox_recorded")),
                and_(
                    LabCriticalCommunication.state == "escalated",
                    current_owner.is_not(None),
                ),
                and_(escalated_ready, current_owner.is_(None)),
            ),
            LabCriticalCommunication.recipient_user_id.is_distinct_from(current_owner),
        )
        .order_by(LabCriticalCommunication.id)
        .limit(1)
        .with_for_update(of=LabCriticalCommunication, skip_locked=True)
        .execution_options(populate_existing=True)
    )
    for _ in range(limit):
        task = db.scalar(candidates)
        if task is None:
            db.rollback()
            break
        instance = db.get(LabReportInstance, task.report_instance_id)
        recipient_id = _responsible_user_id(db, instance, lock_ownership=True)
        if recipient_id != task.recipient_user_id:
            _set_task_recipient(db, task, recipient_id)
        db.commit()


async def _dispatch_escalated_doctors(db: Session, *, limit: int) -> tuple[int, int]:
    """Retry the doctor's inbox independently of the escalation recipient."""
    from app.services.notifications import notification_sender_service

    route_event = aliased(LabCriticalCommunicationEvent)
    latest_route = (
        select(func.max(route_event.id))
        .where(
            route_event.communication_id == LabCriticalCommunication.id,
            route_event.event_type.in_(("created", "assigned", "needs_assignment", "escalated")),
        )
        .correlate(LabCriticalCommunication)
        .scalar_subquery()
    )
    attempt_event = aliased(LabCriticalCommunicationEvent)
    latest_attempt = (
        select(func.max(attempt_event.occurred_at))
        .where(
            attempt_event.communication_id == LabCriticalCommunication.id,
            attempt_event.event_type == "doctor_attempted",
            attempt_event.id > func.coalesce(latest_route, 0),
        )
        .correlate(LabCriticalCommunication)
        .scalar_subquery()
    )
    current_owner = (
        _active_visit_doctor_query(
            clinical_visit_id(), LabReportInstance.patient_id
        )
        .correlate(LabReportInstance)
        .scalar_subquery()
    )
    recorded = 0
    processed = 0
    for _ in range(limit):
        retry_after = datetime.now(UTC) - timedelta(minutes=1)
        task = db.scalar(
            select(LabCriticalCommunication)
            .join(
                LabReportInstance,
                LabReportInstance.id == LabCriticalCommunication.report_instance_id,
            )
            .where(
                LabCriticalCommunication.state == "escalated",
                LabCriticalCommunication.recipient_user_id == current_owner,
                LabCriticalCommunication.inbox_recorded_at.is_(None),
                or_(latest_attempt.is_(None), latest_attempt < retry_after),
            )
            .order_by(latest_attempt.asc().nulls_first(), LabCriticalCommunication.id)
            .limit(1)
            .with_for_update(of=LabCriticalCommunication, skip_locked=True)
            .execution_options(populate_existing=True)
        )
        if task is None:
            db.rollback()
            break
        processed += 1
        instance = db.get(LabReportInstance, task.report_instance_id)
        doctor_id = _responsible_user_id(db, instance, lock_ownership=True)
        if doctor_id != task.recipient_user_id:
            db.rollback()
            _reconcile_doctor_assignments(db, limit=limit)
            continue

        task_id = task.id
        actor_id = task.released_by_id
        is_correction = task.supersedes_communication_id is not None
        _event(db, task_id, "doctor_attempted", channel="in_app_inbox")
        db.commit()

        task = _locked_task(db, task_id)
        instance = db.get(LabReportInstance, task.report_instance_id)
        if (
            task.state != "escalated"
            or task.recipient_user_id != doctor_id
            or task.inbox_recorded_at is not None
            or _responsible_user_id(db, instance, lock_ownership=True) != doctor_id
        ):
            db.rollback()
            continue
        recipient = db.get(User, doctor_id, populate_existing=True)
        title = (
            "Исправлен критический лабораторный результат"
            if is_correction else "Критический результат анализа"
        )
        delivered = await notification_sender_service.send_canonical_notification_to_user(
            db=db,
            recipient=recipient,
            event_type="lab_critical_result",
            title=title,
            message="Откройте выпущенный отчёт и подтвердите получение.",
            source_module="lab",
            severity="critical",
            priority="urgent",
            actor_id=actor_id,
            entity_type="lab_critical_communication",
            entity_id=task_id,
            deep_link="/doctor",
            metadata=_delivery_metadata(db, task_id, "doctor_route"),
        )
        db.rollback()
        task = _locked_task(db, task_id)
        instance = db.get(LabReportInstance, task.report_instance_id)
        if (
            task.state != "escalated"
            or task.recipient_user_id != doctor_id
            or task.inbox_recorded_at is not None
            or _responsible_user_id(db, instance, lock_ownership=True) != doctor_id
        ):
            db.rollback()
            continue
        if delivered:
            task.inbox_recorded_at = datetime.now(UTC)
            _event(db, task_id, "inbox_recorded", channel="in_app_inbox")
            recorded += 1
        else:
            _event(db, task_id, "doctor_delivery_failed", channel="in_app_inbox")
        db.commit()
    return recorded, processed


async def dispatch_pending(db: Session, *, limit: int = 25) -> int:
    """Deliver due tasks to inbox via the canonical producer.

    Each task is leased under a row lock. The canonical event uses a stable
    entity key so retry after a crash reuses the same delivery.
    """
    from app.services.notifications import notification_sender_service

    _reconcile_doctor_assignments(db, limit=limit)
    # Reserve capacity for both independent delivery routes. If only one
    # route has work, the other can use the remainder below. For a one-item
    # batch, the last persisted attempt/defer provides cross-run alternation.
    doctor_limit = (limit + 1) // 2
    if limit == 1:
        last_dispatch = db.scalar(
            select(LabCriticalCommunicationEvent.event_type)
            .where(LabCriticalCommunicationEvent.event_type.in_(
                ("doctor_attempted", "attempted", "dispatch_deferred"),
            ))
            .order_by(LabCriticalCommunicationEvent.id.desc())
            .limit(1)
        )
        doctor_limit = 0 if last_dispatch == "doctor_attempted" else 1
    recorded, processed = await _dispatch_escalated_doctors(db, limit=doctor_limit)
    for _ in range(limit - processed):
        now = datetime.now(UTC)
        due = LabCriticalCommunication.next_attempt_at <= now
        if _configured_operations_admin_id() is not None:
            # Recover open tasks that waited for a configured route. A null
            # schedule can also mean the inbox already recorded this state.
            receipt = case(
                (LabCriticalCommunication.state == "needs_assignment", "assignment_notified"),
                else_="escalation_notified",
            )
            transition = aliased(LabCriticalCommunicationEvent)
            latest_transition = (
                select(func.max(transition.id))
                .where(
                    transition.communication_id == LabCriticalCommunication.id,
                    or_(
                        and_(
                            LabCriticalCommunication.state == "needs_assignment",
                            transition.event_type.in_(("created", "needs_assignment")),
                        ),
                        and_(
                            LabCriticalCommunication.state == "escalated",
                            transition.event_type == "escalated",
                        ),
                    ),
                )
                .correlate(LabCriticalCommunication)
                .scalar_subquery()
            )
            notified = (
                select(LabCriticalCommunicationEvent.id)
                .where(
                    LabCriticalCommunicationEvent.communication_id == LabCriticalCommunication.id,
                    LabCriticalCommunicationEvent.event_type == receipt,
                    LabCriticalCommunicationEvent.id > func.coalesce(latest_transition, 0),
                )
                .correlate(LabCriticalCommunication)
                .exists()
            )
            due = or_(
                due,
                and_(
                    LabCriticalCommunication.state.in_(("needs_assignment", "escalated")),
                    LabCriticalCommunication.next_attempt_at.is_(None),
                    ~notified,
                ),
            )
        task = db.scalar(
            select(LabCriticalCommunication)
            .where(
                LabCriticalCommunication.state.in_(("pending", "needs_assignment", "escalated")),
                due,
            )
            .order_by(
                LabCriticalCommunication.next_attempt_at.asc().nulls_last(),
                LabCriticalCommunication.id,
            )
            .limit(1)
            .with_for_update(skip_locked=True)
        )
        if task is None:
            db.rollback()
            break
        processed += 1
        delivery_state = task.state
        doctor_id, recipient_id = _current_delivery_recipient(db, task)
        if doctor_id != task.recipient_user_id or (
            delivery_state == "pending" and doctor_id is None
        ):
            _set_task_recipient(db, task, doctor_id)
            _event(db, task.id, "dispatch_deferred")
            db.commit()
            continue
        if recipient_id is None:
            # Misconfigured or inactive operational account. Keep the task
            # visible and recheck later without counting a delivery attempt.
            task.next_attempt_at = (
                now + timedelta(minutes=30)
                if _configured_operations_admin_id() is not None else None
            )
            _event(db, task.id, "dispatch_deferred")
            db.commit()
            continue

        task_id = task.id
        actor_id = task.released_by_id
        is_correction = task.supersedes_communication_id is not None
        task.attempts += 1
        attempt_number = task.attempts
        task.next_attempt_at = now + timedelta(
            seconds=min(60 * 2 ** min(attempt_number - 1, 5), 1800)
        )
        _event(db, task.id, "attempted", channel="in_app_inbox")
        db.commit()

        task = _locked_task(db, task_id)
        if (
            task.state != delivery_state
            or task.attempts != attempt_number
            or task.recipient_user_id != doctor_id
        ):
            db.rollback()
            continue
        current_doctor_id, current_recipient_id = _current_delivery_recipient(db, task)
        if current_doctor_id != doctor_id:
            _set_task_recipient(db, task, current_doctor_id)
            db.commit()
            continue
        if current_recipient_id != recipient_id:
            db.rollback()
            continue

        recipient = db.get(User, recipient_id, populate_existing=True)
        if delivery_state == "pending":
            title = (
                "Исправлен критический лабораторный результат"
                if is_correction else "Критический результат анализа"
            )
            message = "Откройте выпущенный отчёт и подтвердите получение."
            entity_type = "lab_critical_communication"
            deep_link = "/doctor"
            receipt_event = "inbox_recorded"
            route = "doctor_route"
        else:
            escalated = delivery_state == "escalated"
            title = (
                "Эскалация критического сообщения"
                if escalated else "Требуется назначить ответственного врача"
            )
            message = "Откройте рабочий список критических сообщений."
            entity_type = "lab_critical_escalation" if escalated else "lab_critical_assignment"
            deep_link = f"/lab?tab=operations&communication_id={task_id}"
            receipt_event = "escalation_notified" if escalated else "assignment_notified"
            route = "escalation_route" if escalated else "assignment_route"
        delivered = (
            await notification_sender_service.send_canonical_notification_to_user(
                db=db,
                recipient=recipient,
                event_type="lab_critical_result",
                title=title,
                message=message,
                source_module="lab",
                severity="critical",
                priority="urgent",
                actor_id=actor_id,
                entity_type=entity_type,
                entity_id=task_id,
                deep_link=deep_link,
                metadata=_delivery_metadata(db, task_id, route),
            )
        )
        db.rollback()
        task = _locked_task(db, task_id)
        if task.attempts != attempt_number or task.recipient_user_id != doctor_id:
            db.rollback()
            continue
        if delivered:
            if delivery_state == "pending":
                task.inbox_recorded_at = datetime.now(UTC)
            if task.state == delivery_state:
                if delivery_state == "pending":
                    task.state = "inbox_recorded"
                task.next_attempt_at = None
            _event(db, task.id, receipt_event, channel="in_app_inbox")
            recorded += 1
        else:
            _event(db, task.id, "delivery_failed", channel="in_app_inbox")
        db.commit()
        if delivered and delivery_state == "escalated":
            _reconcile_doctor_assignments(db, limit=limit)
    if processed < limit:
        _reconcile_doctor_assignments(db, limit=limit - processed)
        additional, _ = await _dispatch_escalated_doctors(db, limit=limit - processed)
        recorded += additional
    return recorded
