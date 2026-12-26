"""An exact patient link must not expose a namesake in either cashier list."""

from decimal import Decimal

import pytest

from app.models.patient import Patient
from app.models.payment import Payment
from app.models.visit import Visit, VisitService

pytestmark = pytest.mark.integration


@pytest.fixture
def namesakes(db_session):
    patients = []
    for _ in range(2):
        patient = Patient(first_name="DEV-DEMO", last_name="SYNTHETIC-CASH-LINK")
        db_session.add(patient)
        db_session.flush()
        visit = Visit(
            patient_id=patient.id, status="open", discount_mode="none",
            confirmation_context_epoch=1,
        )
        db_session.add(visit)
        db_session.flush()
        db_session.add(VisitService(
            visit_id=visit.id, service_id=1, name="SYNTHETIC",
            qty=1, price=100, currency="UZS",
        ))
        db_session.add(Payment(
            visit_id=visit.id, amount=Decimal("40"),
            currency="UZS", method="cash", status="paid",
        ))
        patients.append(patient.id)
    db_session.commit()
    return patients


@pytest.mark.parametrize("path", ["pending-payments", "payments"])
def test_cashier_patient_filter_precedes_pagination(client, admin_auth_headers, namesakes, path):
    def search(term, **params):
        response = client.get(
            f"/api/v1/cashier/{path}",
            params={"search": term, **params}, headers=admin_auth_headers,
        )
        assert response.status_code == 200
        return response.json()

    rows = search("SYNTHETIC-CASH-LINK")["items"]
    assert {row["patient_id"] for row in rows} == set(namesakes)
    for patient_id in namesakes:
        result = search(f"patient:{patient_id}", size=1)
        assert result["total"] == 1
        assert [row["patient_id"] for row in result["items"]] == [patient_id]
    for invalid in ("patient:0", "patient:%", "patient:999999999999999999999", f"patient:{namesakes[0]}x"):
        assert search(invalid)["items"] == []
    if path == "payments":
        assert search(f"patient:{namesakes[0]}", status="cancelled")["items"] == []
