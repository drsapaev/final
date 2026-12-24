from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal

import pytest

from app.crud.clinic import clinic_today
from app.models.audit import AuditLog
from app.models.clinic import Schedule
from app.models.online_queue import DailyQueue, OnlineQueueEntry
from app.models.patient import Patient
from app.models.payment import Payment
from app.models.payment_invoice import PaymentInvoice, PaymentInvoiceVisit
from app.models.visit import Visit, VisitService
from app.services.telegram_staff_action_adapter_service import (
    TelegramStaffActionAdapterError,
    TelegramStaffActionAdapterService,
)


def _linked_queue_entry(
    db_session, *, visit_id: int, test_doctor, test_patient, tag="cardiology_common"
):
    # RQ-14.a.1: each helper call creates its own (day, doctor, tag) row —
    # callers that need a second entry pass a distinct tag (two ACTIVE
    # rows on one key are now rejected by the doctor-axis unique).
    queue = DailyQueue(
        day=clinic_today(db_session),
        specialist_id=test_doctor.id,
        queue_tag=tag,
        active=True,
    )
    db_session.add(queue)
    db_session.flush()
    entry = OnlineQueueEntry(
        queue_id=queue.id,
        visit_id=visit_id,
        number=7,
        patient_id=test_patient.id,
        patient_name="Adapter Patient",
        phone="+998900000121",
        source="desk",
        status="waiting",
    )
    db_session.add(entry)
    db_session.flush()
    return entry


def _other_patient_queue_entry(db_session, *, visit_id: int, test_doctor):
    other_patient = Patient(
        first_name="Other",
        last_name="Queue",
        phone="+998900000126",
    )
    db_session.add(other_patient)
    db_session.flush()
    return _linked_queue_entry(
        db_session,
        visit_id=visit_id,
        test_doctor=test_doctor,
        test_patient=other_patient,
        tag="cardiology_common_other",
    )


def _audit_actions(db_session) -> list[str]:
    return [
        row.action
        for row in db_session.query(AuditLog).order_by(AuditLog.id.asc()).all()
    ]


def _linked_invoice(
    db_session,
    *,
    visit: Visit,
    amount: Decimal,
    status: str,
) -> PaymentInvoice:
    db_session.add(
        VisitService(
            visit_id=visit.id,
            service_id=910001,
            name="Telegram payment test service",
            qty=1,
            price=amount,
            currency="UZS",
        )
    )
    invoice = PaymentInvoice(
        patient_id=visit.patient_id,
        total_amount=amount,
        status=status,
        payment_method="cash",
        paid_at=datetime.now(UTC) if status == "paid" else None,
    )
    db_session.add(invoice)
    db_session.flush()
    db_session.add(
        PaymentInvoiceVisit(
            invoice_id=invoice.id,
            visit_id=visit.id,
            visit_amount=amount,
        )
    )
    db_session.flush()
    return invoice


def test_staff_cancel_visit_adapter_mutates_visit_and_queue_with_audit(
    db_session, admin_user, test_visit, test_doctor, test_patient
):
    test_visit.status = "open"
    entry = _linked_queue_entry(
        db_session,
        visit_id=test_visit.id,
        test_doctor=test_doctor,
        test_patient=test_patient,
    )
    wrong_owner_entry = _other_patient_queue_entry(
        db_session,
        visit_id=test_visit.id,
        test_doctor=test_doctor,
    )
    # RQ-14.a.2: the same-queue negative — another patient's entry IN THE
    # SAME DailyQueue row (the CI companion moved the second helper queue
    # to its own tag, so the same-queue ownership check is pinned here
    # explicitly instead of incidentally).
    same_queue_other_patient = OnlineQueueEntry(
        queue_id=entry.queue_id,
        visit_id=test_visit.id,
        number=8,
        patient_name="Same Queue Other",
        phone="+998900000128",
        source="desk",
        status="waiting",
    )
    db_session.add(same_queue_other_patient)
    db_session.flush()

    result = TelegramStaffActionAdapterService(db_session).staff_cancel_visit(
        visit_id=test_visit.id,
        actor_user_id=admin_user.id,
        telegram_chat_id=7701,
        commit=False,
    )

    assert result["success"] is True
    assert result["action"] == "staff_cancel_visit"
    assert (
        test_visit.status == "canceled"
    )  # Issue #06: normalized from British to American
    assert entry.status == "cancelled"  # queue entry keeps British spelling
    assert wrong_owner_entry.status == "waiting"
    assert same_queue_other_patient.status == "waiting"
    assert result["queue"]["queue_time_preserved"] is True
    assert _audit_actions(db_session) == [
        "staff_action_confirmed",
        "staff_action_completed",
    ]
    completed = (
        db_session.query(AuditLog)
        .filter(AuditLog.action == "staff_action_completed")
        .one()
    )
    assert completed.actor_user_id == admin_user.id
    assert completed.payload["operation_key"] == "visit_cancel_or_move"
    assert completed.payload["target_type"] == "visit"
    assert completed.payload["domain_mutation"] is True
    # A timestamp can coincidentally contain the synthetic chat ID's digits.
    non_timestamp_payload = {
        key: value for key, value in completed.payload.items() if key != "timestamp"
    }
    assert "7701" not in str(non_timestamp_payload)


def test_staff_call_preflight_denies_physician_queue_before_audit_or_mutation(
    db_session, registrar_user, test_visit, test_doctor, test_patient
):
    from app.services.queue_call_authorization import QueueCallAuthorizationError

    entry = _linked_queue_entry(
        db_session,
        visit_id=test_visit.id,
        test_doctor=test_doctor,
        test_patient=test_patient,
        tag="telegram_call_owner_guard",
    )
    before_audit = _audit_actions(db_session)

    with pytest.raises(QueueCallAuthorizationError):
        TelegramStaffActionAdapterService(db_session).staff_call_next_patient(
            actor_user_id=registrar_user.id,
            telegram_chat_id=7702,
            commit=False,
        )

    db_session.refresh(entry)
    assert entry.status == "waiting"
    assert entry.called_at is None
    assert entry.called_by_user_id is None
    assert _audit_actions(db_session) == before_audit


def test_staff_move_visit_adapter_updates_date_and_preserves_queue_time(
    db_session, admin_user, test_visit, test_doctor, test_patient
):
    test_visit.status = "open"
    original_date = date.today()
    test_visit.visit_date = original_date
    entry = _linked_queue_entry(
        db_session,
        visit_id=test_visit.id,
        test_doctor=test_doctor,
        test_patient=test_patient,
    )
    wrong_owner_entry = _other_patient_queue_entry(
        db_session,
        visit_id=test_visit.id,
        test_doctor=test_doctor,
    )
    original_queue_time = entry.queue_time
    db_session.flush()

    new_date = original_date + timedelta(days=1)
    result = TelegramStaffActionAdapterService(db_session).staff_move_visit(
        visit_id=test_visit.id,
        new_visit_date=new_date,
        actor_user_id=admin_user.id,
        telegram_chat_id=7702,
        commit=False,
    )

    assert result["success"] is True
    assert test_visit.visit_date == new_date
    assert entry.status == "rescheduled"
    assert wrong_owner_entry.status == "waiting"
    assert entry.queue_time == original_queue_time
    assert result["queue"]["queue_time_preserved"] is True
    assert _audit_actions(db_session) == [
        "staff_action_confirmed",
        "staff_action_completed",
    ]


def test_staff_payment_status_adapter_uses_billing_transition_and_audit(
    db_session, admin_user, test_visit
):
    amount = Decimal("120000")
    payment = Payment(
        visit_id=test_visit.id,
        amount=amount,
        currency="UZS",
        method="cash",
        status="pending",
    )
    db_session.add(payment)
    invoice = _linked_invoice(
        db_session,
        visit=test_visit,
        amount=amount,
        status="pending",
    )
    test_visit.status = "paid"
    db_session.flush()

    result = TelegramStaffActionAdapterService(db_session).staff_change_payment_status(
        payment_id=payment.id,
        new_status="PAID",
        actor_user_id=admin_user.id,
        telegram_chat_id=7703,
        commit=False,
    )

    assert result["success"] is True
    assert result["status"] == "paid"
    assert payment.status == "paid"
    assert payment.provider_data["staff_action"] == (
        "telegram_confirmed_payment_status_change"
    )
    assert invoice.status == "paid"
    assert invoice.paid_at is not None
    assert test_visit.status == "waiting"
    assert _audit_actions(db_session) == [
        "staff_action_confirmed",
        "staff_action_completed",
    ]


def test_staff_refund_payment_adapter_enforces_refundable_status(
    db_session, admin_user, test_visit
):
    amount = Decimal("90000")
    payment = Payment(
        visit_id=test_visit.id,
        amount=amount,
        currency="UZS",
        method="cash",
        status="paid",
    )
    db_session.add(payment)
    invoice = _linked_invoice(
        db_session,
        visit=test_visit,
        amount=amount,
        status="paid",
    )
    test_visit.status = "paid"
    db_session.flush()

    result = TelegramStaffActionAdapterService(db_session).staff_refund_payment(
        payment_id=payment.id,
        amount=Decimal("90000"),
        reason="Patient requested refund",
        actor_user_id=admin_user.id,
        telegram_chat_id=7704,
        commit=False,
    )

    assert result["success"] is True
    assert result["status"] == "refunded"
    assert payment.status == "refunded"
    assert payment.refunded_amount == Decimal("90000")
    assert payment.refunded_by == admin_user.id
    assert invoice.status == "pending"
    assert invoice.paid_at is None
    assert test_visit.status == "waiting"
    assert _audit_actions(db_session) == [
        "staff_action_confirmed",
        "staff_action_completed",
    ]


def test_staff_partial_refund_reopens_linked_invoice_debt(
    db_session, admin_user, test_visit
):
    amount = Decimal("90000")
    payment = Payment(
        visit_id=test_visit.id,
        amount=amount,
        currency="UZS",
        method="cash",
        status="paid",
    )
    db_session.add(payment)
    invoice = _linked_invoice(
        db_session,
        visit=test_visit,
        amount=amount,
        status="paid",
    )
    db_session.flush()

    result = TelegramStaffActionAdapterService(db_session).staff_refund_payment(
        payment_id=payment.id,
        amount=Decimal("30000"),
        reason="Partial refund",
        actor_user_id=admin_user.id,
        telegram_chat_id=7705,
        commit=False,
    )

    assert result["status"] == "paid"
    assert result["refunded_amount"] == Decimal("30000")
    assert result["remaining_amount"] == Decimal("60000")
    assert invoice.status == "pending"
    assert invoice.paid_at is None


def test_staff_provider_refund_requires_cashier_and_preserves_local_state(
    db_session, admin_user, test_visit
):
    amount = Decimal("90000")
    payment = Payment(
        visit_id=test_visit.id,
        amount=amount,
        currency="UZS",
        method="click",
        status="paid",
        provider="click",
        provider_payment_id="provider-payment-2",
    )
    db_session.add(payment)
    invoice = _linked_invoice(
        db_session,
        visit=test_visit,
        amount=amount,
        status="paid",
    )
    db_session.commit()

    with pytest.raises(
        TelegramStaffActionAdapterError,
        match="payment_provider_refund_requires_cashier",
    ):
        TelegramStaffActionAdapterService(db_session).staff_refund_payment(
            payment_id=payment.id,
            amount=Decimal("30000"),
            reason="Provider rejection",
            actor_user_id=admin_user.id,
            telegram_chat_id=7706,
            commit=False,
        )

    db_session.refresh(payment)
    db_session.refresh(invoice)
    assert payment.status == "paid"
    assert payment.refunded_amount in {None, Decimal("0")}
    assert invoice.status == "paid"
    assert invoice.paid_at is not None
    assert _audit_actions(db_session) == ["staff_action_failed"]


@pytest.mark.parametrize("amount", ["0.001", "NaN"])
def test_staff_refund_requires_exact_amount(db_session, admin_user, test_visit, amount):
    payment = Payment(
        visit_id=test_visit.id,
        amount=Decimal("10.00"),
        currency="UZS",
        method="cash",
        status="paid",
    )
    db_session.add(payment)
    db_session.commit()

    with pytest.raises(
        TelegramStaffActionAdapterError, match="payment_refund_amount_invalid"
    ):
        TelegramStaffActionAdapterService(db_session).staff_refund_payment(
            payment_id=payment.id,
            amount=amount,
            actor_user_id=admin_user.id,
            commit=False,
        )
    assert payment.status == "paid" and payment.refunded_amount is None
    assert _audit_actions(db_session) == ["staff_action_failed"]


def test_staff_payment_status_cannot_bypass_refund_action(
    db_session, admin_user, test_visit
):
    payment = Payment(
        visit_id=test_visit.id,
        amount=Decimal("90000"),
        currency="UZS",
        method="click",
        status="paid",
        provider="click",
        provider_payment_id="provider-payment-3",
    )
    db_session.add(payment)
    db_session.commit()

    with pytest.raises(
        TelegramStaffActionAdapterError,
        match="payment_refund_requires_refund_action",
    ):
        TelegramStaffActionAdapterService(db_session).staff_change_payment_status(
            payment_id=payment.id,
            new_status="refunded",
            actor_user_id=admin_user.id,
            telegram_chat_id=7707,
            commit=False,
        )

    db_session.refresh(payment)
    assert payment.status == "paid"
    assert payment.refunded_amount in {None, Decimal("0")}
    assert _audit_actions(db_session) == ["staff_action_failed"]


def test_staff_refund_payment_adapter_records_failed_audit_on_policy_block(
    db_session, admin_user, test_visit
):
    payment = Payment(
        visit_id=test_visit.id,
        amount=Decimal("90000"),
        currency="UZS",
        method="cash",
        status="pending",
    )
    db_session.add(payment)
    db_session.flush()

    with pytest.raises(TelegramStaffActionAdapterError):
        TelegramStaffActionAdapterService(db_session).staff_refund_payment(
            payment_id=payment.id,
            actor_user_id=admin_user.id,
            telegram_chat_id=7705,
            commit=False,
        )

    assert payment.status == "pending"
    assert _audit_actions(db_session) == ["staff_action_failed"]
    failed = (
        db_session.query(AuditLog)
        .filter(AuditLog.action == "staff_action_failed")
        .one()
    )
    assert failed.payload["operation_key"] == "refund_issue"
    assert failed.payload["result"] == "failed"
    assert failed.payload["domain_mutation"] is False


def test_staff_schedule_adapter_updates_schedule_and_audits(
    db_session, admin_user, test_doctor
):
    schedule = Schedule(
        doctor_id=test_doctor.id,
        weekday=1,
        start_time=time(9, 0),
        end_time=time(17, 0),
        active=True,
    )
    db_session.add(schedule)
    db_session.flush()

    result = TelegramStaffActionAdapterService(db_session).staff_change_doctor_schedule(
        schedule_id=schedule.id,
        start_time=time(10, 0),
        end_time=time(16, 0),
        actor_user_id=admin_user.id,
        telegram_chat_id=7706,
        commit=False,
    )

    assert result["success"] is True
    assert schedule.start_time == time(10, 0)
    assert schedule.end_time == time(16, 0)
    assert _audit_actions(db_session) == [
        "staff_action_confirmed",
        "staff_action_completed",
    ]
