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
            visit_id=visit.id, service_id=1, name=f"SYNTHETIC-{patient.id}-first",
            qty=1, price=100, currency="UZS",
        ))
        db_session.add(Payment(
            visit_id=visit.id, amount=Decimal("40"),
            currency="UZS", method="cash", status="paid",
        ))
        patients.append(patient.id)
    db_session.commit()
    return patients


def test_cashier_history_keeps_visit_service_names_in_order(
    db_session, client, admin_auth_headers, namesakes
):
    patient_id, other_id = namesakes
    visit = db_session.query(Visit).filter_by(patient_id=patient_id).one()
    db_session.add(VisitService(
        visit_id=visit.id, service_id=2, name=f"SYNTHETIC-{patient_id}-second",
        qty=1, price=100, currency="UZS",
    ))
    db_session.commit()

    for target_id, suffixes in [(patient_id, ["first", "second"]), (other_id, ["first"])]:
        response = client.get(
            "/api/v1/cashier/payments",
            params={"search": f"patient:{target_id}", "size": 1},
            headers=admin_auth_headers,
        )
        assert response.status_code == 200
        row, = response.json()["items"]
        assert row["services_names"] == [f"SYNTHETIC-{target_id}-{suffix}" for suffix in suffixes]
        assert Decimal(row["amount"]) == 40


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


def test_history_keeps_each_payment_and_remaining_refund(db_session, client, admin_auth_headers, namesakes):
    visit = db_session.query(Visit).filter_by(patient_id=namesakes[0]).one()
    first = db_session.query(Payment).filter_by(visit_id=visit.id).one()
    first.refunded_amount = Decimal("10.75")
    second = Payment(visit_id=visit.id, amount=Decimal("25"), method="card", currency="UZS",
                     status="paid", created_at=first.created_at)
    db_session.add(second)
    db_session.commit()
    response = client.get("/api/v1/cashier/payments", params={"search": f"patient:{namesakes[0]}"},
                          headers=admin_auth_headers)
    assert response.status_code == 200
    rows = {r["id"]: r for r in response.json()["items"]}
    assert set(rows) == {first.id, second.id}
    assert Decimal(rows[first.id]["refunded_amount"]) == Decimal("10.75")
    assert Decimal(rows[first.id]["refundable_amount"]) == Decimal("29.25")
    assert Decimal(rows[second.id]["refundable_amount"]) == 25


def test_cashier_search_matches_all_name_tokens_and_formatted_phones(
    db_session, client, admin_auth_headers, namesakes
):
    import csv
    import io

    first = db_session.get(Patient, namesakes[0])
    first.first_name = "SYNTHETIC-Alpha"
    first.phone = "+000 (00) 000-11-22"
    db_session.commit()
    for term in ("SYNTHETIC-CASH-LINK   SYNTHETIC-Alpha", "SYNTHETIC-Alpha SYNTHETIC-CASH-LINK",
                 "+000 00 000-11-22", "000000001122"):
        for path in ("payments", "pending-payments"):
            response = client.get(f"/api/v1/cashier/{path}", params={"search": term},
                                  headers=admin_auth_headers)
            assert response.status_code == 200
            assert [item["patient_id"] for item in response.json()["items"]] == [first.id]
        for status, expected in (("paid", 1), ("cancelled", 0)):
            result = client.get("/api/v1/cashier/payments/export", params={"search": term, "status": status},
                                headers=admin_auth_headers)
            assert result.status_code == 200
            rows = list(csv.reader(io.StringIO(result.content.decode("utf-8-sig")), delimiter=";"))
            assert len(rows) == expected + 1
            if expected:
                assert first.first_name in rows[1][2]


def test_export_includes_all_matching_payments_beyond_ten_thousand(
    db_session, client, admin_auth_headers, namesakes
):
    import csv
    import io

    visit = db_session.query(Visit).filter_by(patient_id=namesakes[0]).one()
    db_session.execute(Payment.__table__.insert(), [
        {"visit_id": visit.id, "amount": 1, "currency": "UZS", "method": "cash", "status": "paid"}
        for _ in range(10000)
    ])
    db_session.commit()
    response = client.get("/api/v1/cashier/payments/export",
                          params={"search": f"patient:{namesakes[0]}"}, headers=admin_auth_headers)
    assert response.status_code == 200
    rows = list(csv.reader(io.StringIO(response.content.decode("utf-8-sig")), delimiter=";"))
    assert len(rows) == 10002
    assert len({row[7] for row in rows[1:]}) == 10001
