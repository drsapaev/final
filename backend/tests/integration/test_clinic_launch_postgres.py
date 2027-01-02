"""One patient, four paid visits. Only staff and initial configuration are seeded."""

import secrets
from contextlib import contextmanager
from datetime import datetime, timezone
from urllib.parse import urlencode
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.core.security import get_password_hash
from app.crud.clinic import clinic_today
from app.main import app
from app.models.clinic import Doctor
from app.models.diagnostic_study import (
    DiagnosticAcknowledgement,
    DiagnosticReferral,
    DiagnosticResult,
)
from app.models.lab import LabOrder, LabOrderTest, LabResultReview
from app.models.online_queue import OnlineQueueEntry
from app.models.payment import Payment
from app.models.payment_invoice import PaymentInvoice
from app.models.queue_profile import QueueProfile
from app.models.service import Service
from app.models.two_factor_auth import TwoFactorAuth
from app.models.user import User
from app.models.visit import Visit
from app.repositories.lab_worklist_repository import ready_lab_orders_for_notifications
from app.services.two_factor_service import get_two_factor_service
from tests.integration.clinic_launch_lab import provision_lab, run_lab, seed_lab
from tests.integration.clinic_launch_payment import (
    check_cart_payment,
    pay_cart,
    provision_payment,
)
from tests.integration.clinic_launch_postgres import launch_database
from tests.integration.test_nurse_serving_endpoints import _assignment, _resource

BASE = "/api/v1/diagnostics"
CART = "/api/v1/registrar/cart"
SPECIALTY = "neurology"
STUDIES = ("ultrasound", "xray", "laboratory")


def seed(db):
    roles = {
        "admin": "Admin",
        "desk": "Registrar",
        "cash": "Cashier",
        "doctor": "Doctor",
        "ultrasound": "Doctor",
        "xray": "Doctor",
        "nurse": "Nurse",
        "author": "Lab",
        "reviewer": "Lab",
    }
    passwords = {name: secrets.token_urlsafe(24) for name in roles}
    people = {
        name: User(
            username=f"synthetic_{name}",
            full_name=f"SYNTHETIC {name}",
            email=f"{name}@example.invalid",
            hashed_password=get_password_hash(passwords[name]),
            role=role,
            is_active=True,
            is_superuser=False,
        )
        for name, role in roles.items()
    }
    db.add_all(people.values())
    db.flush()
    factors = {}
    for key in ("cash", "admin"):
        user = people[key]
        factors[user.id] = get_two_factor_service().generate_totp_secret()
        db.add(
            TwoFactorAuth(
                user_id=user.id,
                totp_secret=factors[user.id],
                totp_enabled=True,
                totp_verified=True,
            )
        )
    doctors = {
        tag: Doctor(user_id=people[actor].id, specialty=tag)
        for tag, actor in [
            (SPECIALTY, "doctor"),
            ("ultrasound", "ultrasound"),
            ("xray", "xray"),
        ]
    }
    db.add_all(doctors.values())
    services = {}
    for tag, code, price in [
        (SPECIALTY, "N01", 50000),
        ("xray", "X01", 30000),
        ("ultrasound", "U01", 24000),
        ("laboratory", "L01", 18000),
    ]:
        services[tag] = Service(
            name=f"SYNTHETIC {tag}",
            queue_tag=tag,
            department_key=tag,
            code=code,
            service_code=code,
            category_code=code[0],
            price=price,
            currency="UZS",
            active=True,
            requires_doctor=tag == SPECIALTY,
            is_consultation=tag == SPECIALTY,
        )
    db.add_all(services.values())
    # The migration seeds the laboratory profile. Add the two clinic rooms.
    for tag in ("xray", "ultrasound"):
        db.add(
            QueueProfile(
                key=tag, title=f"SYNTHETIC {tag}", queue_tags=[tag], is_active=True
            )
        )
    db.commit()
    resources = {tag: _resource(db, tag) for tag in STUDIES}
    for tag, resource in resources.items():
        resource.queue_tag = tag
    _assignment(db, people["nurse"], resources["ultrasound"])
    return (
        {people[name].id: password for name, password in passwords.items()},
        factors,
        people,
        doctors,
        services,
        resources,
        clinic_today(db).isoformat(),
    )


def _staff_client(client, passwords, factors):
    tokens = {}

    def send(user, method, path, body=None, expected=(200, 201), key=None):
        client.cookies.clear()
        if user.id not in tokens:
            login = client.post(
                "/api/v1/authentication/login",
                json={"username": user.username, "password": passwords[user.id]},
            )
            assert login.status_code == 200, (
                user.role,
                login.status_code,
                login.text[:180],
            )
            if user.id in factors:
                pending = login.json()
                assert pending["requires_2fa"] and not pending["access_token"]
                login = client.post(
                    "/api/v1/2fa/verify",
                    json={
                        "pending_2fa_token": pending["pending_2fa_token"],
                        "totp_code": get_two_factor_service().generate_totp_code(
                            factors[user.id]
                        ),
                    },
                )
                assert login.status_code == 200 and login.json()["success"], (
                    user.role,
                    login.status_code,
                )
            tokens[user.id] = login.json()["access_token"]
            assert tokens[user.id]
            print(
                "LOGIN",
                user.username,
                "password+totp" if user.id in factors else "password",
                flush=True,
            )
            client.cookies.clear()
        headers = {"Authorization": "Bearer " + tokens[user.id]}
        if key:
            headers["Idempotency-Key"] = key
        response = client.request(method, path, json=body, headers=headers)
        print("STEP", user.username, method, path, response.status_code, flush=True)
        assert response.status_code in expected, (
            path,
            response.status_code,
            response.text[:420],
        )
        return response.json()

    return send


def _register(send, desk, patient, service, day, *, doctor_id=None, referral=None):
    items = [{"service_id": service.id, "quantity": 1}]
    quote = send(desk, "POST", CART + "/quote", {"items": items})
    visit = {"visit_date": day, "services": items}
    if doctor_id:
        visit.update(doctor_id=doctor_id, department=SPECIALTY)
    booking = {
        "patient_id": patient,
        "today_only": True,
        "quote_token": quote["quote_token"],
        "visits": [visit],
    }
    if referral:
        booking["diagnostic_referral_id"] = referral["id"]
    key = str(uuid4())
    cart = send(desk, "POST", CART, booking, key=key)
    assert send(desk, "POST", CART, booking, key=key) == cart
    return cart


def _pay(owner, send, cashier, cart):
    payment = pay_cart(send, cashier, cart)
    with Session(owner) as db:
        check_cart_payment(db, cart, payment)
        visit_id = payment["visit_id"]
        entry = db.query(OnlineQueueEntry).filter_by(visit_id=visit_id).one()
        return visit_id, entry.id


def _consultation(owner, send, people, doctors, services, resources, day):
    desk, cashier, source = people["desk"], people["cash"], people["doctor"]
    patient = send(
        desk,
        "POST",
        "/api/v1/patients/",
        {
            "first_name": "Synthetic",
            "last_name": "Launch",
            "birth_date": "1990-08-10",
            "sex": "F",
        },
        key=str(uuid4()),
    )["id"]
    initial = _register(
        send, desk, patient, services[SPECIALTY], day, doctor_id=doctors[SPECIALTY].id
    )
    visit, entry = _pay(owner, send, cashier, initial)
    queue = f"/api/v1/doctor/queue/{entry}"
    board = send(source, "GET", f"/api/v1/doctor/{SPECIALTY}/queue/today")
    assert [
        (row["id"], row["visit_id"], row["patient_id"]) for row in board["entries"]
    ] == [(entry, visit, patient)]
    send(source, "POST", queue + "/call")
    send(source, "POST", queue + "/start-visit")
    for tag in ("ultrasound", "xray"):
        send(
            people["admin"],
            "PUT",
            BASE + "/assignments",
            {
                "queue_resource_id": resources[tag].id,
                "doctor_id": doctors[tag].id,
                "active": True,
            },
        )
    preview = send(
        people["admin"],
        "POST",
        "/api/v1/admin/clinic-wizard/check",
        {"selected": list(STUDIES)},
    )
    assert preview["ready"] and preview["bookable_count"] == len(STUDIES), preview
    assert all(profile["result_ready"] for profile in preview["profiles"])
    print("VERIFIED diagnostic room and laboratory wizard checks")
    choices = send(source, "GET", BASE + "/services")
    assert {item["id"] for item in choices} == {services[tag].id for tag in STUDIES}, (
        choices
    )
    for tag in STUDIES:
        body = {"source_visit_id": visit, "service_id": services[tag].id}
        request = send(source, "POST", BASE + "/referrals", body)
        assert request["status"] == "pending"
        assert send(source, "POST", BASE + "/referrals", body) == request
    send(source, "POST", queue + "/complete", {})
    with Session(owner) as db:
        assert db.query(OnlineQueueEntry).count() == 1
        assert db.get(Visit, visit).status == "completed"
    assert not send(source, "GET", BASE + "/inbox")
    pending = send(desk, "GET", BASE + "/pending")
    assert len(pending) == 3
    return patient, visit, {p["queue_tag"]: p for p in pending}


def _imaging(owner, send, people, room_id, tag, cart, entry, line_id):
    nurse = people["nurse"]
    signer = people[tag]
    via_nurse = tag == "ultrasound"
    actor = nurse if via_nurse else signer
    prefix = "/api/v1/nurse/serving" if via_nurse else BASE
    room = BASE + f"/rooms/{room_id}"
    station = prefix + f"/queue-resources/{room_id}" if via_nurse else room
    send(actor, "POST", station + ("/call-next" if via_nurse else "/call"))
    start = station + (f"/entries/{entry}/start" if via_nurse else f"/start/{entry}")
    refused = send(actor, "POST", start, expected=(409,))
    assert "оплатите" in refused["detail"], refused
    _pay(owner, send, people["cash"], cart)
    send(actor, "POST", start)
    execution = send(
        actor,
        "POST",
        station + "/executions",
        {"queue_entry_id": entry, "visit_service_id": line_id},
    )
    eid = execution["id"]
    sign = room + f"/studies/{eid}/sign"
    body = {"conclusion": f"Signed {tag}", "expected_version": 0}
    send(signer, "POST", sign, body, (409,))
    send(actor, "POST", prefix + f"/executions/{eid}/complete")
    assert send(signer, "GET", room + "/studies")[0]["execution_id"] == eid
    send(nurse, "POST", sign, body, (403,))
    send(signer, "POST", sign, body)
    return sign


def _review(send, people, patient, visit, pending, reports, sign):
    source = people["doctor"]
    path = BASE + f"/visits/{visit}/results"
    results = send(source, "GET", path)
    assert len(results) == 3 and results == send(source, "GET", BASE + "/inbox")
    # Exercise the true PostgreSQL timestamp precision and the mixed
    # imaging/laboratory cursor through the restricted web login.
    cursor = None
    for expected in results:
        params = {"limit": 1}
        if cursor:
            params["cursor"] = cursor
        (row,) = send(source, "GET", BASE + "/inbox?" + urlencode(params))
        cursor = row.pop("next_cursor")
        assert row == {
            key: value for key, value in expected.items() if key != "next_cursor"
        }
    assert cursor is None
    assert not send(people["xray"], "GET", BASE + "/inbox")
    by_id = {row["id"]: row for row in results}
    for tag in STUDIES:
        result = by_id[pending[tag]["id"]]
        assert (result["patient_id"], result["source_visit_id"]) == (patient, visit)
        assert (
            result["signed_at"] and result["conclusion"] and not result["acknowledged"]
        )
        if tag == "laboratory":
            assert result["version"] == result["lab_report_id"] == reports["id"]
            assert result["lab_order_id"] == reports["order_id"]
            assert (
                result["signed_by_user_id"] == people["reviewer"].id
                and "135" in result["conclusion"]
            )
        else:
            assert result["version"] == 1 and result["conclusion"] == f"Signed {tag}"
        version = {"version": result["version"]}
        ack = BASE + f"/referrals/{result['id']}/acknowledge"
        send(people["xray"], "POST", ack, version, (404,))
        send(source, "POST", ack, version)
    assert all(row["acknowledged"] for row in send(source, "GET", path))
    # Clinical receipt is separate from the routine inbox review above.
    tasks = "/api/v1/lab/critical-communications"
    inbox = tasks + f"?visit_id={visit}"
    (task,) = send(source, "GET", inbox)
    assert [task] == send(source, "GET", tasks + f"?visit_ids={visit}")
    assert task["report_instance_id"] == reports["id"]
    assert task["available_actions"] == ["acknowledge"]
    receipt = f"{tasks}/{task['id']}/acknowledge"
    send(people["xray"], "POST", receipt, expected=(404,))
    assert send(source, "POST", receipt)["state"] == "acknowledged"
    assert send(source, "GET", inbox) == []
    send(
        people["xray"],
        "POST",
        sign,
        {"expected_version": 1, "conclusion": "Amended xray"},
    )
    ack = BASE + f"/referrals/{pending['xray']['id']}/acknowledge"
    send(source, "POST", ack, {"version": 1}, (409,))
    (new,) = [r for r in send(source, "GET", BASE + "/inbox") if not r["acknowledged"]]
    assert new["version"] == 2 and new["conclusion"] == "Amended xray"
    send(source, "POST", ack, {"version": 2})
    current = send(source, "GET", path)
    assert len(current) == 3 and all(r["acknowledged"] for r in current)
    assert current == send(source, "GET", BASE + "/inbox")


@pytest.mark.integration
def test_clinic_launch_postgres(monkeypatch):
    with completed_clinic(monkeypatch):
        pass


@contextmanager
def completed_clinic(monkeypatch):
    with launch_database(monkeypatch) as (owner, runtime):
        provision_payment(owner, "public", runtime)
        provision_lab(owner, "public", runtime)
        # The background worker logs and swallows SQL errors. Exercise the
        # lookup directly with the same column-restricted login before seeding.
        with Session(runtime) as worker:
            assert ready_lab_orders_for_notifications(
                worker, released_since=datetime.now(timezone.utc)
            ) == []
        with Session(owner, expire_on_commit=False, autoflush=False) as db:
            passwords, factors, people, doctors, services, resources, day = seed(db)
            template_id = seed_lab(
                db,
                services["laboratory"],
                people["author"],
                people["reviewer"],
                critical=True,
            )
        with runtime.connect() as conn:
            assert conn.exec_driver_sql(
                "SELECT NOT has_column_privilege("
                "'public.lab_equipment_integration_profile_versions','transport_settings','SELECT') "
                "AND NOT has_column_privilege("
                "'public.lab_equipment_integration_profile_versions','device_settings','SELECT')"
            ).scalar_one()
        with TestClient(app) as client:
            send = _staff_client(client, passwords, factors)
            for actor in ("admin", "reviewer"):
                assert send(
                    people[actor], "GET", "/api/v1/clinic/lab-equipment-integration-approvals"
                ) == []
            patient, visit, pending = _consultation(
                owner, send, people, doctors, services, resources, day
            )
            study_visits = {}
            for tag in STUDIES:
                referral = pending[tag]
                room = resources[tag].id
                cart = _register(
                    send, people["desk"], patient, services[tag], day, referral=referral
                )
                (child,) = cart["visit_ids"]
                study_visits[tag] = child
                with Session(owner) as db:
                    row = db.get(DiagnosticReferral, referral["id"])
                    assert (
                        row.visit_id == child != visit
                        and row.price == services[tag].price
                    )
                    line_id = row.visit_service_id
                    ticket = db.query(OnlineQueueEntry).filter_by(visit_id=child).one()
                    entry = ticket.id
                    assert (
                        ticket.queue.queue_resource_id == room
                        and ticket.queue.specialist_id is None
                    )
                    assert ticket.status == "waiting"
                if tag != "laboratory":
                    sign = _imaging(
                        owner, send, people, room, tag, cart, entry, line_id
                    )
                else:
                    refused = send(
                        people["author"],
                        "POST",
                        "/api/v1/lab/report-instances",
                        {
                            "patient_id": patient,
                            "template_id": template_id,
                            "visit_id": child,
                            "visit_service_ids": [line_id],
                        },
                        (409,),
                        str(uuid4()),
                    )
                    assert "оплатите" in refused["detail"], refused
                    _pay(owner, send, people["cash"], cart)
                    report = run_lab(
                        send,
                        people["author"],
                        people["reviewer"],
                        patient,
                        child,
                        services[tag].id,
                        critical=True,
                    )
            assert not send(people["desk"], "GET", BASE + "/pending")
            _review(send, people, patient, visit, pending, report, sign)
            with Session(owner) as db:
                _verify_records(db, people, patient, visit, study_visits, report)
            # Keep the app alive but require fresh logins for a recovery exercise.
            yield (
                owner,
                runtime,
                _staff_client(client, passwords, factors),
                people,
                doctors,
                services,
                visit,
            )


def _verify_records(db, people, patient, visit, study_visits, report):
    actors = {
        visit: people["doctor"].id,
        study_visits["ultrasound"]: people["ultrasound"].id,
        study_visits["xray"]: people["xray"].id,
        study_visits["laboratory"]: people["reviewer"].id,
    }
    visits = db.query(Visit).all()
    tickets = db.query(OnlineQueueEntry).all()
    assert len(visits) == len(tickets) == 4
    assert {row.id: row.completed_by_user_id for row in visits} == actors
    assert all(
        row.patient_id == patient and row.status == "completed" for row in visits
    )
    assert {ticket.visit_id for ticket in tickets} == actors.keys()
    assert all(ticket.status == "served" and ticket.served_at for ticket in tickets)
    payments = db.query(Payment).all()
    assert (
        len(payments) == db.query(PaymentInvoice).filter_by(status="paid").count() == 4
    )
    assert sum(payment.amount for payment in payments) == 122000
    assert (
        db.query(DiagnosticResult).count()
        == db.query(DiagnosticAcknowledgement).count()
        == 3
    )
    order = db.query(LabOrder).one()
    line = db.query(LabOrderTest).one()
    assert order.status == "done" and order.completed_at
    assert order.id == line.order_id == report["order_id"]
    assert order.visit_id == study_visits["laboratory"]
    referral = db.query(DiagnosticReferral).filter_by(visit_id=order.visit_id).one()
    assert line.visit_service_id == referral.visit_service_id
    assert line.report_instance_id == report["id"]
    review = db.query(LabResultReview).one()
    assert (review.instance_id, review.reviewer_id) == (
        report["id"],
        people["doctor"].id,
    )
    print(
        "VERIFIED",
        len(visits),
        "completed visits,",
        len(tickets),
        "served tickets,",
        len(payments),
        "paid invoices, 122000 UZS",
    )
    print(
        "VERIFIED ultrasound v1, xray v1 and v2, signed laboratory report and physician review"
    )
