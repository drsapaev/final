"""Check the fallback page against the canonical registrar queue on mixed days."""

from datetime import UTC, date, datetime, timedelta
from types import SimpleNamespace

import pytest
from sqlalchemy import event
from sqlalchemy.orm import Session

from app.api.v1.endpoints.registrar_integration._today_queues import (
    _get_today_queues_payload,
    get_today_queues_page,
)
from app.models.appointment import Appointment
from app.models.lab import (
    LabReportFieldDef,
    LabReportInstance,
    LabReportSection,
    LabReportTemplate,
    LabReportTemplateVersion,
    LabReportValue,
)
from app.models.online_queue import DailyQueue, OnlineQueueEntry, QueueResource
from app.models.patient import Patient
from app.models.payment import Payment
from app.models.service import Service
from app.models.visit import Visit, VisitService
from app.services import encounter_benefit_net
from app.services.payment_invariant_service import PaymentInvariantService
from tests.integration.test_staff_confirmation_guard_pg import guarded_pg  # noqa: F401

DAY = date(2025, 1, 25)
STAMP = datetime(2025, 1, 25, 8, tzinfo=UTC)


def _room(db, tag):
    label = f"SYNTHETIC-{tag}"
    room = QueueResource(code=label, display_name=label, queue_tag=tag)
    service = Service(name=label, department_key=tag, queue_tag=tag, price=100)
    db.add_all((room, service))
    db.flush()
    queue = DailyQueue(day=DAY, queue_resource_id=room.id, queue_tag=tag)
    db.add(queue)
    db.flush()
    return queue, service


def _patient(db, index):
    patient = Patient(first_name="SYNTHETIC", last_name=f"SYNTHETIC-{index}")
    db.add(patient)
    db.flush()
    return patient


def _visit(db, queue, service, index, *, paid=100, currency="UZS"):
    patient = _patient(db, index)
    stamp = STAMP + timedelta(minutes=index)
    visit = Visit(
        patient_id=patient.id,
        visit_date=DAY,
        status="completed",
        department="neurology",
        created_at=stamp,
        services=[
            VisitService(
                service_id=service.id, name=service.name, price=100, currency="UZS"
            )
        ],
    )
    db.add(visit)
    db.flush()
    if queue:
        db.add(
            OnlineQueueEntry(
                queue_id=queue.id,
                number=index,
                visit_id=visit.id,
                patient_id=patient.id,
                source="desk",
                status="served",
                total_amount=100,
                queue_time=stamp,
                services=[{"id": service.id, "name": service.name}],
            )
        )
    if paid:
        db.add(Payment(visit_id=visit.id, amount=paid, currency=currency))
    db.flush()
    return visit


def _read(db, role, *, limit=None, offset=0):
    kwargs = {
        "db": db,
        "current_user": SimpleNamespace(role=role),
        "target_date": DAY.isoformat(),
        "department": "lab",
    }
    if limit is None:
        payload = _get_today_queues_payload(**kwargs)
    else:
        payload = get_today_queues_page(**kwargs, limit=limit, offset=offset)
    rows = [row for bucket in payload["queues"] for row in bucket["entries"]]
    return rows, payload.get("total_entries", len(rows))


@pytest.mark.parametrize("role", ["Lab", "Doctor", "Admin"])
def test_fallback_matches_full_queue_with_legacy_sources(db_session, role):
    db = db_session
    lab, lab_service = _room(db, "laboratory")
    other, other_service = _room(db, "neurology")
    unrelated = _visit(db, other, other_service, 1)
    paid = _visit(db, lab, lab_service, 2)
    partial = _visit(db, lab, lab_service, 3, paid=20)
    disputed = _visit(db, lab, lab_service, 4, currency="KZT")
    unpaid = _visit(db, None, lab_service, 5, paid=0)
    # A desk row with no visit must still be suppressed by a non-lab visit.
    # The QR ticket for that same patient is independent.
    orphan_ids = {}
    for number, source in enumerate(("desk", "online"), start=6):
        ticket = OnlineQueueEntry(
            queue_id=lab.id,
            number=number,
            patient_id=unrelated.patient_id,
            queue_time=STAMP + timedelta(minutes=number),
            status="waiting",
            source=source,
        )
        db.add(ticket)
        db.flush()
        orphan_ids[source] = ticket.id
    appointment = Appointment(
        patient_id=_patient(db, 8).id,
        appointment_date=DAY,
        services=[lab_service.id],
        created_at=STAMP + timedelta(minutes=8),
    )
    db.add(appointment)
    db.flush()
    db.expire_all()
    expected, total = _read(db, role)
    by_visit = {row["visit_id"]: row for row in expected if row["visit_id"]}
    assert by_visit[paid.id]["payment_status"] == "paid"
    assert by_visit[partial.id]["payment_status"] == "partial"
    assert by_visit[disputed.id]["payment_status"] == "reconciliation_required"
    assert by_visit[unpaid.id]["payment_status"] == "pending"
    assert any(row["appointment_id"] == appointment.id for row in expected)
    assert any(row["queue_entry_id"] == orphan_ids["online"] for row in expected)
    assert all(row["queue_entry_id"] != orphan_ids["desk"] for row in expected)
    if role != "Admin":
        assert all("remaining_amount" not in row for row in expected)
    for offset in range(0, total + 2, 2):
        page, count = _read(db, role, limit=2, offset=offset)
        assert count == total
        assert page == expected[offset : offset + 2]


def test_fallback_limits_loaded_rows_and_batches_payment_checks(
    db_session, monkeypatch
):
    db = db_session
    lab, lab_service = _room(db, "lab")
    other, other_service = _room(db, "neurology")
    visits = [_visit(db, lab, lab_service, i).id for i in range(1, 104)]
    for n in range(104, 144):
        _visit(db, other if n % 2 else None, other_service, n)
    db.expunge_all()
    loaded, ledgers, batches = set(), [], []

    def loaded_row(session, instance):
        if isinstance(instance, Visit):
            loaded.add(instance.id)

    ledger = PaymentInvariantService._read_payment_ledger
    snapshots = encounter_benefit_net.registrar_financial_snapshots

    def record_ledger(self, visit_ids, **kwargs):
        ledgers.append(set(visit_ids))
        return ledger(self, visit_ids, **kwargs)

    def record_batch(session, visit_ids):
        batches.append(set(visit_ids))
        return snapshots(session, visit_ids)

    monkeypatch.setattr(PaymentInvariantService, "_read_payment_ledger", record_ledger)
    monkeypatch.setattr(
        encounter_benefit_net, "registrar_financial_snapshots", record_batch
    )
    event.listen(db, "loaded_as_persistent", loaded_row)
    try:
        page, total = _read(db, "Lab", limit=100, offset=100)
    finally:
        event.remove(db, "loaded_as_persistent", loaded_row)
    assert total == len(visits)
    assert [row["visit_id"] for row in page] == visits[100:]
    assert loaded <= set(visits)
    assert ledgers == batches == [set(visits[100:])]
    assert all(row["payment_status"] == "paid" for row in page)


def test_lab_page_fails_closed_on_unverifiable_receipts(db_session, monkeypatch):
    db = db_session
    lab, service = _room(db, "lab")
    paid = _visit(db, lab, service, 1)
    unpaid = _visit(db, lab, service, 2, paid=0)

    def fail_snapshot(session, visit_ids):
        assert visit_ids == [paid.id]
        raise encounter_benefit_net.BenefitQuoteError("Unavailable")

    monkeypatch.setattr(
        encounter_benefit_net, "registrar_financial_snapshots", fail_snapshot
    )
    rows, _ = _read(db, "Doctor", limit=5)
    assert {row["visit_id"]: row["payment_status"] for row in rows} == {
        paid.id: "reconciliation_required",
        unpaid.id: "pending",
    }
    assert all("remaining_amount" not in row for row in rows)


def test_fallback_batches_postgres_quotes_as_restricted_runtime(guarded_pg):
    owner, runtime, _ = guarded_pg
    with Session(owner) as db:
        _, service = _room(db, "laboratory")
        ids = [_visit(db, None, service, index).id for index in range(1, 5)]
        db.commit()

    def record_sql(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement)

    with Session(runtime) as db:
        visits = db.query(Visit).filter(Visit.id.in_(ids)).all()
        invariant = PaymentInvariantService(db)
        reference = invariant.recorded_payment_states(visits)
        assert set(reference) == set(ids)
        assert all(state == "paid" for state, _ in reference.values())
        statements = []
        event.listen(db.connection(), "before_cursor_execute", record_sql)
        try:
            assert (
                invariant.recorded_payment_states(visits, batch_receipts=True)
                == reference
            )
        finally:
            event.remove(db.connection(), "before_cursor_execute", record_sql)
        assert sum("encounter_benefit_quote(v.id)" in sql for sql in statements) == 1


def test_lab_page_loads_template_fields_separately_from_report_values(db_session):
    db = db_session
    lab, service = _room(db, "lab")
    template = LabReportTemplate(code="SYNTHETIC", name="SYNTHETIC", family="SYNTHETIC")
    db.add(template)
    db.flush()
    version = LabReportTemplateVersion(
        template_id=template.id,
        version_no=1,
        layout_preset="default",
        status="DRAFT",
        sections=[
            LabReportSection(
                key="synthetic",
                fields=[
                    LabReportFieldDef(field_key=f"k{i}", label=f"SYNTHETIC-{i}")
                    for i in range(4)
                ],
            )
        ],
    )
    db.add(version)
    db.flush()
    version.status = "PUBLISHED"
    db.flush()
    for n in range(1, 7):
        visit = _visit(db, lab, service, n, paid=0)
        db.add(
            LabReportInstance(
                visit_id=visit.id,
                patient_id=visit.patient_id,
                template_id=template.id,
                template_version_id=version.id,
                status="FINALIZED",
                finalized_at=STAMP,
                values=[
                    LabReportValue(field_key=f"k{i}", value_text="SYNTHETIC")
                    for i in range(4)
                ],
            )
        )
    db.flush()
    db.expunge_all()
    reads = []

    def observe(conn, cursor, statement, parameters, context, executemany):
        reads.append(statement)

    event.listen(db.connection(), "before_cursor_execute", observe)
    try:
        _read(db, "Lab", limit=1)
        one_row_count = len(reads)
        db.expunge_all()
        reads.clear()
        page, total = _read(db, "Lab", limit=5)
    finally:
        event.remove(db.connection(), "before_cursor_execute", observe)
    assert total == 6 and len(page) == 5
    assert all(row["latest_lab_report"]["status"] == "FINALIZED" for row in page)
    assert len(reads) == one_row_count
    assert not any(
        "lab_report_values" in sql and "lab_report_field_defs" in sql for sql in reads
    )
    assert sum("lab_report_values" in sql for sql in reads) == 1
    assert sum("lab_report_field_defs" in sql for sql in reads) == 1
