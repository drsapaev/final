"""Synthetic cashier views must agree at both clinic-local midnights."""

from __future__ import annotations

import csv
import io
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal

import pytest

from app.models.clinic import ClinicSettings
from app.models.payment import Payment
from app.models.visit import Visit, VisitService
from app.services.cashier_clinic_day import cashier_bounds


def _timezone(db, zone):
    row = db.query(ClinicSettings).filter_by(key="timezone").one_or_none()
    if row is None:
        row = ClinicSettings(key="timezone")
        db.add(row)
    row.value, row.category = zone, "queue"
    db.commit()


def test_payments_pending_daily_hourly_and_csv_for_one_clinic_day(
    client, db_session, test_patient, admin_auth_headers
):
    _timezone(db_session, "Asia/Tashkent")
    midnight = datetime(2037, 2, 1, 19, tzinfo=UTC)
    tick = timedelta(microseconds=1)
    tomorrow = midnight + timedelta(days=1)
    visits, payments = [], []
    for amount, stamp in enumerate(
        (midnight - tick, midnight, tomorrow - tick, tomorrow), 1
    ):
        visit = Visit(
            patient_id=test_patient.id,
            status="open",
            created_at=stamp,
            confirmation_context_epoch=1,
        )
        db_session.add(visit)
        db_session.flush()
        db_session.add(
            VisitService(
                visit_id=visit.id,
                service_id=1,
                name="SYNTHETIC-cashier-day",
                qty=1,
                price=Decimal("10.00"),
                currency="UZS",
            )
        )
        payment = Payment(
            visit_id=visit.id,
            amount=Decimal(amount),
            method="cash",
            status="paid",
            created_at=stamp,
            currency="UZS",
        )
        db_session.add(payment)
        db_session.flush()
        visits.append(visit.id)
        payments.append(payment.id)
    db_session.commit()

    day = "2037-02-02"
    period = {"date_from": day, "date_to": day}

    def get(endpoint, params):
        response = client.get(
            f"/api/v1/cashier/{endpoint}", params=params, headers=admin_auth_headers
        )
        assert response.status_code == 200, response.text
        return response

    def payment_ids(params):
        return [row["id"] for row in get("payments", params).json()["items"]]

    assert payment_ids(period) == [payments[2], payments[1]]
    assert payment_ids({"date_from": day}) == payments[:0:-1]
    assert payment_ids({"date_to": day}) == payments[2::-1]
    assert payment_ids({}) == payments[::-1]
    [group] = get("pending-payments", period).json()["items"]
    assert set(group["visit_ids"]) == set(visits[1:3])
    assert Decimal(str(group["remaining_amount"])) == Decimal("15.00")

    [bucket] = get("stats/by-currency", period).json()
    for stats in (bucket, get("stats", period).json()):
        assert stats["paid_count"] == 2 and stats["pending_count"] == 2
        assert Decimal(str(stats["total_amount"])) == Decimal("5.00")
        assert Decimal(str(stats["pending_amount"])) == Decimal("15.00")
    hours = get("stats/hourly", {"target_date": day}).json()
    assert len(hours) == 24
    assert [h["hour"] for h in hours if h["count"]] == [0, 23]
    observed = get("stats/hourly/by-currency", {"target_date": day}).json()
    assert [(h["hour"], h["amount"]) for h in observed] == [(0, "2.00"), (23, "3.00")]

    csv_file = get("payments/export", period)
    rows = list(
        csv.reader(io.StringIO(csv_file.content.decode("utf-8-sig")), delimiter=";")
    )
    assert [row[:2] for row in rows[1:]] == [
        ["02.02.2037", "23:59"],
        ["02.02.2037", "00:00"],
    ]
    assert [Decimal(row[4]) for row in rows[1:]] == [Decimal("3"), Decimal("2")]


@pytest.mark.parametrize(
    ("day", "length"), [(date(2025, 3, 30), 23), (date(2025, 10, 26), 25)]
)
def test_nondefault_zone_uses_two_local_midnights(db_session, day, length):
    _timezone(db_session, "Europe/Berlin")
    start, end = cashier_bounds(db_session, day, day)
    assert start.tzinfo == UTC and end.tzinfo == UTC
    assert end - start == timedelta(hours=length)


def test_invalid_zone_does_not_silently_use_host_time(
    client, db_session, admin_auth_headers
):
    _timezone(db_session, "invalid/zone")
    for endpoint in (
        "payments",
        "payments/export",
        "pending-payments",
        "stats",
        "stats/hourly",
    ):
        response = client.get(
            f"/api/v1/cashier/{endpoint}",
            headers=admin_auth_headers,
            params={"date_from": "2037-02-02"},
        )
        assert response.status_code == 503, response.text


def test_clinic_day_uses_configured_timezone(
    client, db_session, admin_auth_headers, cardio_auth_headers
):
    from zoneinfo import ZoneInfo

    zone = "America/New_York"
    _timezone(db_session, zone)
    before = datetime.now(ZoneInfo(zone)).date()
    response = client.get("/api/v1/clinic/day", headers=admin_auth_headers)
    assert response.status_code == 200
    body = response.json()
    assert body["timezone"] == zone
    assert date.fromisoformat(body["day"]) in {before, datetime.now(ZoneInfo(zone)).date()}
    assert 1 <= body["refresh_after_seconds"] <= 25 * 3600
    physician = client.get("/api/v1/clinic/day", headers=cardio_auth_headers)
    assert physician.status_code == 200
    assert physician.json()["timezone"] == zone
    assert client.get("/api/v1/clinic/day").status_code in (401, 403)
