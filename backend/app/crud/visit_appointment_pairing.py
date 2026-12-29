"""Corrective follow-up (owner verdict on merged #3355 + #3358 runtime):
precise Visit<->Appointment pairing when a transferred ticket re-stamps
its solo visit to the queue day.

The defect (owner P1): both serving surfaces moved the paired appointment
with a bulk ``UPDATE`` filtered ONLY by (patient, old date, non-terminal
status, doctor, appointment_time). For resource queues the whole filter
block degenerates to (patient, date, status) — ``doctor_id`` is NULL and
``appointment_time`` is NULL — so a patient holding TWO doctorless
same-day appointments (laboratory + procedures, different departments)
had BOTH rows moved when the procedures queue entry was transferred to
the next day. The Visit already carries ``department`` /
``department_id``; the move must use that axis and must never touch more
than one row.

Contract (this module, shared by the nurse serving service and the
doctor-integration queue surface — the round-43 mirror pair):

- the canonical pairing filters stay EXACTLY as before (the
  CanonicalVisitRepository vocabulary: patient / old visit_date /
  non-terminal status / doctor equality incl. the NULL axis / time with
  both spellings);
- candidate eligibility is STAGED by the department axis (codex round-1
  P1/P2 hardening):
  1. when the visit's department resolves (``Visit.department_id`` FK,
     else ``Department.key == Visit.department`` — the queue-tag =
     department-key convention): the EXACT set is the canonical filters +
     ``Appointment.department_id == visit department``;
  2. the UNSCOPED fallback set is ALWAYS the canonical filters +
     ``Appointment.department_id IS NULL`` — it serves (a) the resolvable
     case whose uniquely-matching appointment predates the department
     axis (codex round-1 P2: a single NULL-department row must still
     follow its visit instead of stranding on the old day), and (b) the
     LEGACY case where the visit's department resolves to nothing (codex
     round-1 P1: a SCOPED appointment — non-NULL department_id — then
     belongs to a KNOWN department and is provably NOT this visit's
     pair; the un-narrowed broad set is never used, so a lone
     foreign-department appointment can no longer be silently moved);
- each staged query locks its candidates FOR UPDATE and the move applies
  to EXACTLY ONE row (``appointment_date = new_day``);
- zero candidates in BOTH stages -> nothing moves (the pre-existing
  no-op — an absent appointment was always a legal state);
- MORE than one candidate in EITHER stage ->
  :class:`AmbiguousAppointmentPairingError` — the caller FAILS CLOSED
  (its transaction rolls back, nothing moves). Bulk-moving every match
  is precisely the defect being fixed.

The explicit ``Visit.appointment_id`` link (the owner's preferred
long-term shape) stays future work: it needs its own migration and a
creation-path contract; until then this module is the minimum safe
pairing the verdict mandates.
"""

from __future__ import annotations

from datetime import date
from typing import Any

from sqlalchemy import or_
from sqlalchemy.orm import Session

from app.models.appointment import Appointment
from app.models.department import Department
from app.models.visit import Visit

_NON_TERMINAL_APPOINTMENT_STATUSES = ("cancelled", "completed", "no_show")


class AmbiguousAppointmentPairingError(Exception):
    """More than one live appointment matches a pairing stage.

    Raised instead of moving foreign rows: the caller must fail closed
    (rollback the transfer) — an ambiguous pairing is a data state a
    human must resolve, not something a queue transfer may guess about.
    """

    def __init__(self, stage: str, count: int, context: str) -> None:
        self.stage = stage
        self.count = count
        super().__init__(
            f"{context}: стадия «{stage}» дала {count} подходящих "
            "незакрытых appointment — перенос отклонён (fail closed), "
            "сопоставление неоднозначно"
        )


def resolve_visit_department_id(db: Session, visit: Visit) -> int | None:
    """The visit's canonical department FK, when provable.

    ``Visit.department_id`` wins when present; otherwise the
    ``Visit.department`` string (the queue tag) is resolved through
    ``Department.key`` — the canonical FK resolution the owner verdict
    names as the minimum narrowing. Returns ``None`` when neither axis
    resolves (legacy visits): the caller then has only the UNSCOPED
    (NULL-department) eligibility stage — never the broad set.
    """
    if visit.department_id is not None:
        return visit.department_id
    if visit.department is None:
        return None
    row: Any = (
        db.query(Department.id).filter(Department.key == visit.department).first()
    )
    return row[0] if row is not None else None


def _canonical_filters(
    visit: Visit, *, include_terminal: bool, match_schedule: bool = True
) -> list[Any]:
    """The CanonicalVisitRepository pairing vocabulary."""
    filters: list[Any] = [
        Appointment.patient_id == visit.patient_id,
    ]
    source_visit_id = getattr(Appointment, "source_visit_id", None)
    if source_visit_id is not None:
        filters.append(or_(source_visit_id.is_(None), source_visit_id == visit.id))
    if not include_terminal:
        filters.append(Appointment.status.not_in(_NON_TERMINAL_APPOINTMENT_STATUSES))
    if visit.doctor_id is None:
        filters.append(Appointment.doctor_id.is_(None))
    else:
        filters.append(Appointment.doctor_id == visit.doctor_id)
    if not match_schedule:
        return filters
    filters.append(Appointment.appointment_date == visit.visit_date)
    if visit.visit_time:
        hhmm = visit.visit_time[:5]
        filters.append(Appointment.appointment_time.in_((hhmm, f"{hhmm}:00")))
    else:
        filters.append(Appointment.appointment_time.is_(None))
    return filters


def _locked_candidates(
    db: Session,
    filters: list[Any],
    *,
    stage: str,
    context: str,
    prefer_active: bool = False,
) -> list[Appointment]:
    rows = (
        db.query(Appointment)
        .filter(*filters)
        .populate_existing()
        .with_for_update(of=Appointment)
        .all()
    )
    if prefer_active:
        active = [
            row for row in rows if row.status not in _NON_TERMINAL_APPOINTMENT_STATUSES
        ]
        rows = active or rows
    if len(rows) > 1:
        raise AmbiguousAppointmentPairingError(stage, len(rows), context)
    return rows


def lock_paired_appointment(
    db: Session,
    *,
    visit: Visit,
    include_terminal: bool = False,
    prefer_active: bool = False,
) -> Appointment | None:
    """Lock and return the unique appointment paired with this dated visit.

    Completion includes terminal appointments so the caller can reject a
    concurrent cancellation using the existing lifecycle check.
    """
    if visit.started_appointment_checked:
        saved_id = visit.started_appointment_id
        if saved_id is None:
            return None
        department_id = resolve_visit_department_id(db, visit)
        filters = _canonical_filters(
            visit, include_terminal=include_terminal, match_schedule=False
        )
        if department_id is None:
            filters.append(Appointment.department_id.is_(None))
        else:
            filters.append(
                or_(
                    Appointment.department_id == department_id,
                    Appointment.department_id.is_(None),
                )
            )
        return (
            db.query(Appointment)
            .filter(Appointment.id == saved_id, *filters)
            .populate_existing()
            .with_for_update(of=Appointment)
            .one_or_none()
        )
    if visit.visit_date is None:
        return None
    context = (
        f"визит id={visit.id} (patient_id={visit.patient_id}, "
        f"visit_date={visit.visit_date}, department={visit.department!r}, "
        f"department_id={visit.department_id!r})"
    )
    canonical = _canonical_filters(visit, include_terminal=include_terminal)

    department_id = resolve_visit_department_id(db, visit)
    if department_id is not None:
        # Stage 1 — the EXACT set: the owner-verdict narrowing. A
        # resource-queue visit only ever pairs with the appointment of
        # ITS department; the sibling laboratory appointment of the same
        # patient/day stays on its own day.
        exact = _locked_candidates(
            db,
            [*canonical, Appointment.department_id == department_id],
            stage="точный департамент",
            context=context,
            prefer_active=prefer_active,
        )
        if exact:
            return exact[0]

    # Stage 2 — the UNSCOPED fallback: appointments that predate the
    # department axis. NEVER the un-narrowed broad set: a scoped
    # appointment of another department is provably not this visit's
    # pair (codex round-1 P1), while a single unscoped row remains the
    # legitimate legacy pair (codex round-1 P2) and follows its visit.
    unscoped = _locked_candidates(
        db,
        [*canonical, Appointment.department_id.is_(None)],
        stage="legacy без департамента",
        context=context,
        prefer_active=prefer_active,
    )
    return unscoped[0] if unscoped else None


def capture_started_appointment(
    db: Session, *, visit: Visit, moved: Appointment | None, match_old_slot: bool
) -> None:
    """Snapshot a pairing once, while the caller holds the Visit row lock."""
    if visit.started_appointment_checked:
        return
    appointment = moved
    if appointment is None and match_old_slot:
        # Rebooking can leave terminal rows in the original slot. A unique
        # live row wins inside the same department stage; two live matches
        # remain ambiguous. Preserve a sole terminal row when no live row exists.
        appointment = lock_paired_appointment(
            db, visit=visit, include_terminal=True, prefer_active=True
        )
    if appointment is not None:
        # Paired writers hold the same Appointment lock before claiming it.
        # Read (do not lock) other Visit rows to avoid lock-order inversion.
        claimed = (
            db.query(Visit.id)
            .filter(
                Visit.started_appointment_id == appointment.id,
                Visit.id != visit.id,
            )
            .first()
        )
        if claimed is not None:
            raise AmbiguousAppointmentPairingError("claimed", 2, f"visit id={visit.id}")
    visit.started_appointment_id = appointment.id if appointment else None
    visit.started_appointment_checked = True


def move_paired_appointment_to_day(
    db: Session, *, visit: Visit, new_day: date
) -> Appointment | None:
    """Move the unique live appointment paired with the visit to the new day."""
    appointment = lock_paired_appointment(db, visit=visit)
    if appointment is not None:
        appointment.appointment_date = new_day
    return appointment
