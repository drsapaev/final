"""CSH-FE-028: cashier debt readers must agree with canonical net settled amounts.

Fail-first coverage for the cashier audit finding: ``get_pending_payments``,
``get_cashier_stats`` and grouped payment allocation summed gross
``Payment.amount`` for ``paid``/``completed`` payments and ignored
``refunded_amount``, while the canonical ``PaymentInvariantService`` computes
net ``max(amount - refunded_amount, 0)``. After a partial refund of 70 000
from a paid 100 000 visit the cashier readers must report due 70 000 —
the same number as ``PaymentInvariantService.compute_paid_amount`` implies.
"""

from decimal import Decimal
from uuid import uuid4

import pytest
from sqlalchemy import event, inspect

from app.models.patient import Patient
from app.models.payment import Payment
from app.models.visit import Visit, VisitService
from app.services.payment_invariant_service import PaymentInvariantService

pytestmark = pytest.mark.integration


def _make_visit(db_session, patient, amount, *, status="open"):
    visit = Visit(patient_id=patient.id, status=status, discount_mode="none", confirmation_context_epoch=1)
    db_session.add(visit)
    db_session.flush()
    db_session.add(
        VisitService(
            visit_id=visit.id,
            service_id=1,
            name="SYNTHETIC-csh-fe-028",
            qty=1,
            price=amount,
            currency="UZS",
        )
    )
    db_session.commit()
    return visit


def _make_paid_payment(db_session, visit, amount):
    payment = Payment(
        visit_id=visit.id,
        amount=Decimal(str(amount)),
        currency="UZS",
        method="cash",
        status="paid",
    )
    db_session.add(payment)
    db_session.commit()
    return payment


def _refund(client, headers, payment_id, amount):
    response = client.post(
        f"/api/v1/cashier/payments/{payment_id}/refund",
        headers=headers,
        json={"amount": amount, "reason": "SYNTHETIC-csh-fe-028 partial refund", "client_request_id": str(uuid4())},
    )
    assert response.status_code == 200, response.text
    return response.json()


def _pending_groups(client, headers):
    response = client.get("/api/v1/cashier/pending-payments", headers=headers)
    assert response.status_code == 200, response.text
    return response.json()["items"]


def _group_for(groups, patient_id):
    matched = [g for g in groups if g["patient_id"] == patient_id]
    assert len(matched) == 1, f"expected one pending group, got {matched}"
    return matched[0]


def _stats(client, headers):
    response = client.get("/api/v1/cashier/stats", headers=headers)
    assert response.status_code == 200, response.text
    return response.json()


@pytest.fixture
def single_visit_world(db_session, test_patient):
    """One patient, one visit (100 000) fully paid by a single payment."""
    visit = _make_visit(db_session, test_patient, 100000)
    payment = _make_paid_payment(db_session, visit, 100000)
    return {"patient": test_patient, "visit": visit, "payment": payment}


@pytest.fixture
def grouped_world(db_session):
    """Dedicated patient with two visits: A 100 000 paid then partially
    refunded 70 000 (net 30 000, due 70 000) and B 50 000 unpaid."""
    patient = Patient(
        first_name="Группа",
        last_name="Пациентов",
        phone="+998900000042",
    )
    db_session.add(patient)
    db_session.commit()
    visit_a = _make_visit(db_session, patient, 100000)
    visit_b = _make_visit(db_session, patient, 50000)
    payment = _make_paid_payment(db_session, visit_a, 100000)
    return {
        "patient": patient,
        "visit_a": visit_a,
        "visit_b": visit_b,
        "payment": payment,
    }


def test_pending_page_loads_patient_details_only_for_the_displayed_group(
    db_session, client, admin_auth_headers,
):
    for index in range(4):
        patient = Patient(
            first_name="SYNTHETIC",
            last_name=f"Debt{index}",
            doc_number=f"TEST-{index}",
        )
        db_session.add(patient)
        db_session.flush()
        visit = _make_visit(db_session, patient, 100 + index)
        if index == 0:
            _make_paid_payment(db_session, visit, 100)
    db_session.expunge_all()
    loaded = []

    def record_patient(patient, context):
        loaded.append((patient.id, inspect(patient).unloaded))

    event.listen(Patient, "load", record_patient)
    try:
        response = client.get(
            "/api/v1/cashier/pending-payments?page=2&size=1",
            headers=admin_auth_headers,
        )
    finally:
        event.remove(Patient, "load", record_patient)
    assert response.status_code == 200, response.text
    page = response.json()
    assert page["total"] == 3
    [row] = page["items"]
    [(patient_id, deferred)] = loaded
    assert patient_id == row["patient_id"]
    assert {"address", "allergies", "chronic_conditions"} <= deferred
    assert row["patient_iin"].startswith("TEST-")
    assert "SYNTHETIC" in row["patient_name"]
    assert row["services"][0]["visit_id"] == row["visit_id"]


def test_pending_groups_batch_quotes_and_refuse_missing_evidence(
    client, admin_auth_headers, grouped_world, monkeypatch
):
    from app.services import encounter_benefit_net

    visit_ids = {grouped_world[key].id for key in ("visit_a", "visit_b")}
    batch = encounter_benefit_net.registrar_financial_snapshots
    calls = []

    def record_batch(db, ids):
        calls.append(set(ids))
        result = batch(db, ids)
        if len(calls) == 2:
            del result[grouped_world["visit_b"].id]
        return result

    monkeypatch.setattr(
        encounter_benefit_net, "registrar_financial_snapshots", record_batch
    )
    groups = _pending_groups(client, admin_auth_headers)
    item = _group_for(groups, grouped_world["patient"].id)
    assert Decimal(str(item["remaining_amount"])) == Decimal("50000")
    assert calls == [visit_ids]
    incomplete = client.get(
        "/api/v1/cashier/pending-payments", headers=admin_auth_headers
    )
    assert incomplete.status_code == 409
    assert calls == [visit_ids, visit_ids]


@pytest.mark.parametrize("paid", [120000, 160000])
def test_advance_on_one_visit_cannot_reduce_or_hide_another_visit_debt(
    client, db_session, admin_auth_headers, test_patient, paid
):
    first = _make_visit(db_session, test_patient, 100000)
    second = _make_visit(db_session, test_patient, 50000)
    response = client.post(
        "/api/v1/cashier/payments",
        headers=admin_auth_headers,
        json={"visit_id": first.id, "amount": paid, "method": "cash"},
    )
    assert response.status_code == 200
    group = _group_for(_pending_groups(client, admin_auth_headers), test_patient.id)
    summary = PaymentInvariantService(db_session).summarize_visits([first, second])
    assert Decimal(group["paid_amount"]) == summary["paid_amount"] == paid
    assert Decimal(group["remaining_amount"]) == summary["remaining_amount"] == 50000
    assert Decimal(str(_stats(client, admin_auth_headers)["pending_amount"])) == 50000
    collected = client.post(
        "/api/v1/cashier/payments/grouped",
        headers=admin_auth_headers,
        json={
            "visit_ids": group["payment_visit_ids"],
            "amount": group["remaining_amount"],
            "method": "cash",
        },
    )
    assert collected.status_code == 200
    [allocation] = collected.json()["allocations"]
    assert allocation["visit_id"] == second.id
    assert Decimal(allocation["amount"]) == 50000
    assert not _pending_groups(client, admin_auth_headers)


def test_pending_list_reports_net_debt_after_partial_refund(
    client, db_session, admin_auth_headers, single_visit_world
):
    world = single_visit_world
    _refund(client, admin_auth_headers, world["payment"].id, 70000)

    groups = _pending_groups(client, admin_auth_headers)
    group = _group_for(groups, world["patient"].id)

    assert Decimal(str(group["paid_amount"])) == Decimal("30000")
    assert Decimal(str(group["remaining_amount"])) == Decimal("70000")
    assert group["status"] == "partial"

    # Agreement with the canonical invariant service.
    canonical_paid = PaymentInvariantService(db_session).compute_paid_amount(
        world["visit"].id
    )
    assert canonical_paid == Decimal("30000")
    assert Decimal(str(group["total_amount"])) - canonical_paid == Decimal("70000")


def test_stats_report_net_pending_debt_after_partial_refund(
    client, db_session, admin_auth_headers, single_visit_world
):
    world = single_visit_world
    _refund(client, admin_auth_headers, world["payment"].id, 70000)

    stats = _stats(client, admin_auth_headers)
    assert stats["pending_count"] == 1
    assert Decimal(str(stats["pending_amount"])) == Decimal("70000")


def test_grouped_allocation_covers_refunded_debt_across_mixed_visits(
    client, db_session, admin_auth_headers, grouped_world
):
    world = grouped_world
    _refund(client, admin_auth_headers, world["payment"].id, 70000)

    # Pending group merges both visits: 150 000 total, 30 000 net paid,
    # 120 000 remaining.
    groups = _pending_groups(client, admin_auth_headers)
    group = _group_for(groups, world["patient"].id)
    assert Decimal(str(group["total_amount"])) == Decimal("150000")
    assert Decimal(str(group["paid_amount"])) == Decimal("30000")
    assert Decimal(str(group["remaining_amount"])) == Decimal("120000")

    response = client.post(
        "/api/v1/cashier/payments/grouped",
        headers=admin_auth_headers,
        json={
            "visit_ids": [world["visit_a"].id, world["visit_b"].id],
            "amount": 120000,
            "method": "cash",
        },
    )
    assert response.status_code == 200, response.text
    payload = response.json()

    allocations = {
        item["visit_id"]: Decimal(str(item["amount"]))
        for item in payload["allocations"]
    }
    assert allocations[world["visit_a"].id] == Decimal("70000")
    assert allocations[world["visit_b"].id] == Decimal("50000")

    db_session.expire_all()
    payment_amounts = sorted(
        Decimal(str(row[0]))
        for row in db_session.query(Payment.amount).filter(
            Payment.status.in_(["paid", "completed"])
        ).all()
    )
    # 100 000 (original) + grouped 70 000 + 50 000.
    assert payment_amounts == [
        Decimal("50000"),
        Decimal("70000"),
        Decimal("100000"),
    ]

    # The patient leaves the pending list — debt fully covered.
    remaining_groups = _pending_groups(client, admin_auth_headers)
    assert all(g["patient_id"] != world["patient"].id for g in remaining_groups)


def test_fully_refunded_visit_keeps_full_debt(
    client, db_session, admin_auth_headers, single_visit_world
):
    world = single_visit_world
    _refund(client, admin_auth_headers, world["payment"].id, 100000)

    groups = _pending_groups(client, admin_auth_headers)
    group = _group_for(groups, world["patient"].id)
    assert Decimal(str(group["paid_amount"])) == Decimal("0")
    assert Decimal(str(group["remaining_amount"])) == Decimal("100000")
    assert group["status"] == "pending"

    stats = _stats(client, admin_auth_headers)
    assert stats["pending_count"] == 1
    assert Decimal(str(stats["pending_amount"])) == Decimal("100000")

    canonical_paid = PaymentInvariantService(db_session).compute_paid_amount(
        world["visit"].id
    )
    assert canonical_paid == Decimal("0")


def test_single_visit_top_up_after_partial_refund_is_allowed(
    client, db_session, admin_auth_headers, single_visit_world
):
    """The single-visit payment path already uses the canonical net amount.

    Locks the contract so the re-opened 70 000 debt stays payable through
    the direct payment endpoint while the list readers are fixed.
    """
    world = single_visit_world
    _refund(client, admin_auth_headers, world["payment"].id, 70000)

    response = client.post(
        "/api/v1/cashier/payments",
        headers=admin_auth_headers,
        json={
            "visit_id": world["visit"].id,
            "amount": 70000,
            "method": "cash",
        },
    )
    assert response.status_code == 200, response.text

    canonical_paid = PaymentInvariantService(db_session).compute_paid_amount(
        world["visit"].id
    )
    assert canonical_paid == Decimal("100000")

    groups = _pending_groups(client, admin_auth_headers)
    assert all(g["patient_id"] != world["patient"].id for g in groups)
