"""No mock orders, tickets, execution attempts or reports."""

from urllib.parse import urlencode
from uuid import uuid4

import pytest

from app.crud.clinic import clinic_today
from app.models.clinic import Doctor
from app.models.diagnostic_study import (
    DiagnosticAcknowledgement,
    DiagnosticReferral,
    DiagnosticResult,
)
from app.models.online_queue import OnlineQueueEntry
from app.models.patient_access_audit import PatientAccessAuditLog
from app.models.service import Service
from app.models.service_execution import ServiceExecution
from app.models.visit import Visit
from tests.integration.clinic_launch_payment import pay_cart
from tests.integration.test_all_free_registrar_workflow import (
    migrated_visit_confirmation_context,  # noqa: F401
)
from tests.integration.test_nurse_serving_endpoints import (
    _assignment,
    _headers,
    _patient,
    _queue,
    _resource,
    _user,
)

BASE = "/api/v1/diagnostics"


@pytest.mark.usefixtures("migrated_visit_confirmation_context")
@pytest.mark.parametrize(
    ("tag", "via_nurse", "scenario"),
    [
        ("xray", False, "direct"),
        ("xray", False, "direct_multi"),
        ("ultrasound", True, "direct"),
        ("xray", False, "interrupt"),
        ("xray", False, "repeat"),
        ("ultrasound", True, "referral"),
        ("xray", False, "referral"),
    ],
)
def test_imaging_workflow(
    client,
    db_session,
    admin_user,
    registrar_user,
    tag,
    via_nurse,
    scenario,
    monkeypatch,
):
    db = db_session
    source = _user(db, "referring", "Doctor")
    signer = _user(db, "imaging", "Doctor")
    nurse = _user(db, "acquisition", "Nurse")
    cashier = _user(db, "SYNTHETIC-imaging-cashier", "Cashier")
    resource = _resource(db, tag)
    resource.queue_tag = tag
    patient = _patient(db, "Synthetic")
    doctor = Doctor(user_id=source.id, specialty="cardiology")
    radiologist = Doctor(user_id=signer.id, specialty=tag)
    service = Service(
        name="Study",
        queue_tag=tag,
        price=24000,
        currency="UZS",
        active=True,
        requires_doctor=False,
    )
    db.add_all([doctor, radiologist, service])
    db.flush()
    visit = Visit(
        patient_id=patient.id,
        doctor_id=doctor.id,
        visit_date=clinic_today(db),
        status="open",
    )
    db.add(visit)
    db.commit()
    _assignment(db, nurse, resource)
    _queue(db, resource)

    def send(role, method, url, body=None, expected=(200, 201), key=None):
        headers = _headers(db, role)
        if key:
            headers["Idempotency-Key"] = key
        response = client.request(method, url, headers=headers, json=body)
        assert response.status_code in expected, (
            url,
            response.status_code,
            response.text,
        )
        return response.json()

    room = BASE + f"/rooms/{resource.id}"
    send(source, "GET", room + "/queue", expected=(403,))
    assert not send(source, "GET", BASE + "/services")
    assignment = {
        "queue_resource_id": resource.id,
        "doctor_id": radiologist.id,
        "active": True,
    }
    send(admin_user, "PUT", BASE + "/assignments", assignment)
    assert send(source, "GET", BASE + "/services")[0]["id"] == service.id
    payload = {"source_visit_id": visit.id, "service_id": service.id}
    send(signer, "POST", BASE + "/referrals", payload, (404,))
    response = send(source, "POST", BASE + "/referrals", payload)
    assert response["status"] == "pending"
    assert send(source, "POST", BASE + "/referrals", payload) == response
    assert db.query(OnlineQueueEntry).count() == 0
    repeat = BASE + f"/referrals/{response['id']}/repeat"
    repeat_body = {
        "source_visit_id": visit.id,
        "patient_id": patient.id,
        "request_id": str(uuid4()),
        "expected_version": 1,
        "confirm": True,
        "repeat_reason": "SYNTHETIC follow-up",
    }
    if scenario == "repeat":
        send(source, "POST", repeat, repeat_body, (409,))
        assert db.query(DiagnosticReferral).count() == 1
    else:
        visit.status = "closed"
    db.commit()
    referral = send(registrar_user, "GET", BASE + "/pending")[0]
    assert referral["id"] == response["id"]

    def reads(user, kind, key):
        return (
            db.query(PatientAccessAuditLog)
            .filter_by(
                actor_staff_user_id=user.id,
                subject_patient_id=patient.id,
                resource_type=kind,
                resource_id=str(key),
                action="read",
            )
            .count()
        )

    assert reads(registrar_user, "diagnostic_referral", referral["id"]) == 1
    if scenario == "repeat":
        with monkeypatch.context() as patch:
            patch.setattr(
                "app.services.patient_access_audit._build_patient_access_entry",
                lambda *args, **kwargs: None,
            )
            error = send(registrar_user, "GET", BASE + "/pending", expected=(503,))
            assert set(error) == {"detail"}
        assert reads(registrar_user, "diagnostic_referral", referral["id"]) == 1
    if scenario == "referral":
        service.active = False
        db.commit()
        (unavailable,) = send(registrar_user, "GET", BASE + "/pending")
        assert (
            unavailable["id"] == referral["id"]
            and unavailable["unavailable_reason"] == "service"
        )
        service.active = True
        db.commit()
    cart = "/api/v1/registrar/cart"
    items = [{"service_id": service.id, "quantity": 1}]
    if scenario == "direct_multi":
        extra = Service(
            name="SYNTHETIC second projection",
            queue_tag=tag,
            price=18000,
            currency="UZS",
            active=True,
            requires_doctor=False,
        )
        db.add(extra)
        db.commit()
        items.append({"service_id": extra.id, "quantity": 1})
    token = send(registrar_user, "POST", cart + "/quote", {"items": items})[
        "quote_token"
    ]
    booking = {
        "patient_id": patient.id,
        "diagnostic_referral_id": referral["id"],
        "quote_token": token,
        "today_only": True,
        "visits": [{"visit_date": referral["visit_date"], "services": items}],
    }
    send(
        registrar_user,
        "POST",
        cart,
        {**booking, "diagnostic_referral_id": 99999},
        (409,),
        str(uuid4()),
    )
    assert db.query(OnlineQueueEntry).count() == 0
    if scenario in ("direct", "direct_multi"):
        booking.pop("diagnostic_referral_id")
    booked = send(registrar_user, "POST", cart, booking, key=str(uuid4()))
    db.expire_all()
    order = db.get(DiagnosticReferral, referral["id"])
    if scenario in ("direct", "direct_multi"):
        assert order.visit_id is None
        direct_id = booked["visit_ids"][0]
        (direct_entry,) = db.query(OnlineQueueEntry).filter_by(visit_id=direct_id)
        from app.models.visit import VisitService

        lines = db.query(VisitService).filter_by(visit_id=direct_id).all()
        assert len(lines) == len(items)
        pay_cart(send, cashier, booked)
        (blocked,) = send(registrar_user, "GET", BASE + "/pending")
        assert blocked["unavailable_reason"] == "active_ticket"
        send(signer, "POST", room + "/call")
        send(signer, "POST", room + f"/start/{direct_entry.id}")
        runs = []
        for line in lines:
            run = send(
                signer,
                "POST",
                room + "/executions",
                {"queue_entry_id": direct_entry.id, "visit_service_id": line.id},
            )
            send(signer, "POST", BASE + f"/executions/{run['id']}/complete")
            runs.append(run["id"])
        for run_id in reversed(runs):
            db.expire_all()
            assert db.get(Visit, direct_id).status == "in_progress"
            send(
                signer,
                "POST",
                room + f"/studies/{run_id}/sign",
                {"expected_version": 0, "conclusion": "SYNTHETIC direct study"},
            )
        db.expire_all()
        assert db.get(Visit, direct_id).status == "completed"
        assert direct_entry.status == "served"
        (available,) = send(registrar_user, "GET", BASE + "/pending")
        assert available["id"] == order.id and available["unavailable_reason"] is None
        assert not send(source, "GET", BASE + "/inbox")
        return
    assert order.visit_id != visit.id and order.price == 24000
    entry = db.query(OnlineQueueEntry).one()
    assert entry.visit_id == order.visit_id and not send(
        registrar_user, "GET", BASE + "/pending"
    )
    assert not send(source, "GET", BASE + "/inbox")
    send(signer, "GET", room + "/queue")
    assert reads(signer, "diagnostic_queue_entry", entry.id) == 1
    actor = nurse if via_nurse else signer
    prefix = "/api/v1/nurse/serving" if via_nurse else BASE
    station = prefix + f"/queue-resources/{resource.id}" if via_nurse else room
    send(actor, "POST", station + ("/call-next" if via_nurse else "/call"))
    if via_nurse:
        send(signer, "POST", room + f"/no-show/{entry.id}", expected=(409,))
    start = station + (
        f"/entries/{entry.id}/start" if via_nurse else f"/start/{entry.id}"
    )
    assert send(actor, "POST", start, expected=(409,))["detail"].startswith(
        "Сначала полностью оплатите"
    )
    db.expire_all()
    assert entry.status == "called" and db.query(ServiceExecution).count() == 0
    payment = pay_cart(send, cashier, booked)
    send(actor, "POST", start)

    def refund_part():
        send(
            cashier,
            "POST",
            f"/api/v1/cashier/payments/{payment['id']}/refund",
            {
                "amount": "1000.00",
                "reason": "SYNTHETIC-partial",
                "client_request_id": str(uuid4()),
            },
        )

    def pay_rest():
        send(
            cashier,
            "POST",
            "/api/v1/cashier/payments",
            {
                "amount": "1000.00",
                "method": "cash",
                "visit_id": order.visit_id,
                "client_request_id": str(uuid4()),
            },
        )

    attempt = {"queue_entry_id": entry.id, "visit_service_id": order.visit_service_id}
    if via_nurse:
        refund_part()
        send(actor, "POST", station + "/executions", attempt, (409,))
        assert db.query(ServiceExecution).count() == 0
        pay_rest()
    execution = send(actor, "POST", station + "/executions", attempt)
    eid = execution["id"]
    sign = room + f"/studies/{eid}/sign"
    data = {"conclusion": "Synthetic report", "expected_version": 0}
    send(signer, "POST", sign, data, (409,))
    complete = prefix + f"/executions/{eid}/complete"
    if not via_nurse:
        refund_part()
        send(actor, "POST", complete, expected=(409,))
        db.expire_all()
        assert db.get(ServiceExecution, eid).status == "in_progress"
        assert entry.status == "in_progress"
        if scenario == "interrupt":
            stop = BASE + f"/executions/{eid}/incomplete"
            leave = room + f"/entries/{entry.id}/incomplete"
            reason = {"reason": "SYNTHETIC patient declined"}
            send(signer, "POST", leave, reason, (409,))
            send(signer, "POST", stop, {"reason": "  "}, (422,))
            send(source, "POST", stop, reason, (403,))
            send(signer, "POST", stop, reason)
            send(signer, "POST", leave, reason)
            db.expire_all()
            assert entry.status == db.get(ServiceExecution, eid).status == "incomplete"
            assert not send(signer, "GET", room + "/studies")
            return
        pay_rest()
    send(actor, "POST", complete)
    assert send(signer, "GET", room + "/studies")[0]["execution_id"] == eid
    assert reads(signer, "diagnostic_study", eid) == 1
    send(nurse, "POST", sign, data, (403,))
    send(source, "POST", sign, data, (403,))
    assert db.get(Visit, order.visit_id).status == "in_progress"
    send(signer, "POST", sign, data)
    db.expire_all()
    study_visit = db.get(Visit, order.visit_id)
    assert study_visit.status == "completed"
    assert study_visit.completed_by_user_id == signer.id
    completed_at = study_visit.updated_at
    send(signer, "POST", sign, data, (409,))
    result = send(source, "GET", BASE + "/inbox")[0]
    assert not result["acknowledged"] and result["version"] == 1
    assert send(source, "GET", BASE + f"/visits/{visit.id}/results") == [result]
    assert not send(signer, "GET", BASE + "/inbox")
    assert reads(source, "diagnostic_result", f"{order.id}:1") == 2
    assert reads(signer, "diagnostic_result", f"{order.id}:1") == 0
    ack = BASE + f"/referrals/{order.id}/acknowledge"
    send(source, "POST", ack, {"version": 1})
    assert send(source, "GET", BASE + "/inbox")[0]["acknowledged"]
    send(signer, "POST", sign, {"conclusion": "Amended", "expected_version": 1})
    send(source, "POST", ack, {"version": 1}, (409,))
    assert not send(source, "GET", BASE + "/inbox")[0]["acknowledged"]
    db.expire_all()
    assert study_visit.updated_at == completed_at and study_visit.status == "completed"
    assert db.query(DiagnosticAcknowledgement).count() == 1
    assert db.query(DiagnosticResult).count() == 2
    if scenario == "repeat":
        send(source, "POST", repeat, repeat_body, (409,))  # amended while reading
        repeat_body["expected_version"] = 2
        send(nurse, "POST", repeat, repeat_body, (403,))
        send(signer, "POST", repeat, repeat_body, (404,))
        send(source, "POST", repeat, {**repeat_body, "patient_id": 999}, (404,))
        send(
            source,
            "POST",
            repeat,
            {**repeat_body, "source_visit_id": order.visit_id},
            (404,),
        )
        for invalid in (
            {"repeat_reason": "  "},
            {"confirm": False},
            {"confirm": 1},
            {"request_id": ""},
            {"repeat_reason": "x" * 501},
            {"price": 0},
        ):
            send(source, "POST", repeat, {**repeat_body, **invalid}, (422,))
        assert (
            db.query(DiagnosticReferral).count()
            == db.query(OnlineQueueEntry).count()
            == 1
        )
        assert result["can_repeat"] is True
        receipt = send(source, "POST", repeat, repeat_body)
        assert receipt["id"] != order.id and receipt["repeat_of_id"] == order.id
        assert receipt["status"] == "pending" and receipt["repeat_version"] == 2
        assert send(source, "POST", repeat, repeat_body) == receipt
        for conflict in (
            {"request_id": str(uuid4())},
            {"repeat_reason": "SYNTHETIC different"},
        ):
            send(source, "POST", repeat, {**repeat_body, **conflict}, (409,))
        assert send(source, "POST", BASE + "/referrals", payload)["id"] == order.id
        assert db.query(OnlineQueueEntry).count() == 1
        service.price = 31000
        db.commit()
        (pending,) = send(registrar_user, "GET", BASE + "/pending")
        assert pending["id"] == receipt["id"] and pending["repeat_of_id"] == order.id
        assert "repeat_reason" not in pending and float(pending["price"]) == 31000
        quote = send(registrar_user, "POST", cart + "/quote", {"items": items})
        second_booking = {
            **booking,
            "diagnostic_referral_id": receipt["id"],
            "quote_token": quote["quote_token"],
        }
        key = str(uuid4())
        second = send(registrar_user, "POST", cart, second_booking, key=key)
        retry = send(registrar_user, "POST", cart, second_booking, key=key)
        assert second["visit_ids"] == retry["visit_ids"] != booked["visit_ids"]
        db.expire_all()
        child = db.get(DiagnosticReferral, receipt["id"])
        assert child.price == 31000 and order.price == 24000
        assert child.visit_service_id != order.visit_service_id
        assert db.query(OnlineQueueEntry).count() == 2
        next_entry = db.query(OnlineQueueEntry).filter_by(visit_id=child.visit_id).one()
        assert send(signer, "POST", room + "/call")["entry"]["id"] == next_entry.id
        start_again = room + f"/start/{next_entry.id}"
        send(signer, "POST", start_again, expected=(409,))
        assert pay_cart(send, cashier, second)["id"] != payment["id"]
        send(signer, "POST", start_again)
        run = send(
            signer,
            "POST",
            room + "/executions",
            {
                "queue_entry_id": next_entry.id,
                "visit_service_id": child.visit_service_id,
            },
        )
        send(signer, "POST", BASE + f"/executions/{run['id']}/complete")
        # Unsigned reports remain visible before every signed report.
        room_page = room + "/studies?limit=1"
        (unsigned,) = send(signer, "GET", room_page)
        assert unsigned["execution_id"] == run["id"] and not unsigned["version"]
        (signed,) = send(
            signer,
            "GET",
            room_page + "&" + urlencode({"cursor": unsigned["next_cursor"]}),
        )
        assert signed["execution_id"] == eid and signed["next_cursor"] is None
        send(signer, "GET", room_page + "&cursor=bad", expected=(422,))
        send(
            signer,
            "POST",
            room + f"/studies/{run['id']}/sign",
            {
                "expected_version": 0,
                "conclusion": "SYNTHETIC second finding",
            },
        )
        db.expire_all()
        assert db.get(Visit, child.visit_id).status == "completed"
        # Ties must paginate by referral, including SQLite timestamps without fractions.
        timestamp = db.query(DiagnosticResult.signed_at).first()[0]
        db.query(DiagnosticResult).update({"signed_at": timestamp})
        db.commit()
        reports = send(source, "GET", BASE + f"/visits/{visit.id}/results")
        assert len(reports) == 2
        for route in (BASE + "/inbox", BASE + f"/visits/{visit.id}/results"):
            page = route + "?limit=1"
            (first,) = send(source, "GET", page)
            assert first["id"] == child.id and first["next_cursor"]
            (second,) = send(
                source, "GET", page + "&" + urlencode({"cursor": first["next_cursor"]})
            )
            assert second["id"] == order.id and second["next_cursor"] is None
            assert second["next_referral_id"] == child.id
            send(source, "GET", page + "&cursor=bad", expected=(422,))
            send(source, "GET", route + "?limit=101", expected=(422,))
        by_id = {row["id"]: row for row in reports}
        assert by_id[order.id]["next_referral_id"] == child.id
        assert by_id[order.id]["can_repeat"] is False
        assert by_id[child.id]["can_repeat"] is True
        assert by_id[child.id]["repeat_reason"] == repeat_body["repeat_reason"]
        assert by_id[child.id]["repeat_version"] == 2
        assert by_id[child.id]["conclusion"] == "SYNTHETIC second finding"
        send(
            source, "POST", BASE + f"/referrals/{child.id}/acknowledge", {"version": 1}
        )
        inbox = send(source, "GET", BASE + "/inbox")
        assert {r["id"] for r in inbox if r["acknowledged"]} == {child.id}
        visit.status = "closed"
        db.commit()
        assert not any(r["can_repeat"] for r in send(source, "GET", BASE + "/inbox"))
        assert send(source, "POST", repeat, repeat_body)["id"] == child.id
        send(
            source,
            "POST",
            BASE + f"/referrals/{child.id}/repeat",
            {
                **repeat_body,
                "request_id": str(uuid4()),
                "expected_version": 1,
            },
            (409,),
        )
        new_visit = Visit(
            patient_id=patient.id,
            doctor_id=doctor.id,
            visit_date=clinic_today(db),
            status="open",
        )
        db.add(new_visit)
        db.commit()
        fresh = send(
            source,
            "POST",
            BASE + "/referrals",
            {**payload, "source_visit_id": new_visit.id},
        )
        assert fresh["id"] not in {order.id, child.id}
        assert db.get(DiagnosticReferral, fresh["id"]).repeat_of_id is None
        assert visit.status == "closed"
        return
    assert visit.status == "closed"
    from tests.integration.test_nurse_serving_endpoints import _entry

    waiting = _entry(db, entry.queue, 2, patient)
    send(signer, "POST", room + "/call")
    send(signer, "POST", room + f"/no-show/{waiting.id}")
    db.expire_all()
    assert waiting.status == "no_show" and entry.status == "served"
    send(admin_user, "PUT", BASE + "/assignments", {**assignment, "active": False})
    send(signer, "GET", room + "/studies", expected=(403,))
