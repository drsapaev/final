"""One cashier payment, two distinct quoted services and no implicit allocation."""
from decimal import Decimal
from uuid import uuid4

import pytest

from app.models.payment import Payment, PaymentClientRequest
from app.models.visit import VisitService
from tests.integration.test_cashier_currency import _visit


@pytest.fixture
def shared_payment(db_session, test_patient, test_service):
    visit = _visit(db_session, test_patient, test_service, "UZS")
    first = db_session.query(VisitService).filter_by(visit_id=visit.id).one()
    second = VisitService(
        visit_id=visit.id, service_id=test_service.id, name="SYNTHETIC second",
        qty=2, price=Decimal("3.15"), currency="UZS",
    )
    payment = Payment(
        visit_id=visit.id, amount=Decimal("16.30"), currency="UZS", method="cash", status="paid",
    )
    db_session.add_all([second, payment])
    db_session.commit()
    return payment.id, first.id, second.id


def _intent(amount, **choice):
    return dict(amount=amount, reason="SYNTHETIC adjustment", client_request_id=str(uuid4()), **choice)


def test_refunds_are_bounded_per_line_and_replayed_by_payment_and_line(
    client, db_session, admin_auth_headers, shared_payment,
):
    payment, first, second = shared_payment
    url = f"/api/v1/cashier/payments/{payment}/refund"

    def options():
        result = client.get(url + "-options", headers=admin_auth_headers)
        assert result.status_code == 200, result.text
        assert result.json()["requires_selection"]
        return {row["visit_service_id"]: Decimal(row["refundable_amount"]) for row in result.json()["lines"]}

    def post(body, code=200):
        result = client.post(url, headers=admin_auth_headers, json=body)
        assert result.status_code == code, result.text
        return result.json()

    history = client.get("/api/v1/cashier/payments", headers=admin_auth_headers).json()
    assert history["items"][0]["refund_requires_selection"]
    assert options() == {first: 10, second: Decimal("6.30")}
    post(_intent("0.01"), 409)
    post(_intent("0.01", whole_remaining=True), 409)
    post(_intent("0.01", visit_service_id=second+1000), 409)
    post(_intent("6.31", visit_service_id=second), 409)
    post(_intent("16.30", visit_service_id=second, whole_remaining=True), 409)
    body = _intent("2.10", visit_service_id=second)
    receipt = post(body)
    assert post(body) == receipt and receipt["visit_service_id"] == second
    post(dict(body, visit_service_id=first), 409)
    assert options() == {first: 10, second: Decimal("4.20")}
    pending = client.get("/api/v1/cashier/pending-payments", headers=admin_auth_headers)
    assert pending.status_code == 200, pending.text
    lines = pending.json()["items"][0]["services"]
    assert {line["visit_service_id"]: line.get("refund_due") for line in lines} == {
        first: None, second: "2.10"
    }
    post(_intent("4.21", visit_service_id=second), 409)
    post(_intent("4.20", visit_service_id=second))
    assert options() == {first: 10, second: 0}
    post(_intent("0.01", visit_service_id=second), 409)
    last = post(_intent("10", visit_service_id=first))
    assert last["status"] == "refunded" and Decimal(last["remaining_amount"]) == 0
    assert post(body) == receipt
    db_session.expire_all()
    assert db_session.get(Payment, payment).refunded_amount == Decimal("16.30")
    assert db_session.query(PaymentClientRequest).filter_by(endpoint="refund").count() == 3


def test_unattributed_historical_refund_is_not_assigned_retroactively(
    client, db_session, admin_auth_headers, shared_payment,
):
    payment, first, _ = shared_payment
    db_session.get(Payment, payment).refunded_amount = Decimal("6.30")
    db_session.commit()
    url = f"/api/v1/cashier/payments/{payment}/refund"
    options = client.get(url + "-options", headers=admin_auth_headers)
    assert options.status_code == 200 and options.json()["lines"] == []
    pending = client.get("/api/v1/cashier/pending-payments", headers=admin_auth_headers)
    assert all("refund_due" not in line for line in pending.json()["items"][0]["services"])
    assert client.post(url, headers=admin_auth_headers, json=_intent("10", visit_service_id=first)).status_code == 409
    full = _intent("10", whole_remaining=True)
    result = client.post(url, headers=admin_auth_headers, json=full)
    assert result.status_code == 200 and result.json()["status"] == "refunded"
    assert client.post(url, headers=admin_auth_headers, json=full).json() == result.json()
