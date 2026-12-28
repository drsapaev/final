"""Referred lab results are released and corrected by the laboratory only."""

from uuid import uuid4

import pytest

from app.crud.clinic import clinic_today
from app.models.clinic import Doctor
from app.models.diagnostic_study import DiagnosticReferral, DiagnosticResult
from app.models.lab import (
    LabOrder,
    LabOrderTest,
    LabResultReview,
    LabTemplateServiceBinding,
)
from app.models.online_queue import OnlineQueueEntry
from app.models.role_permission import Permission
from app.models.service import Service
from app.models.visit import Visit, VisitService
from app.schemas.lab_release import LabReportQCIn
from app.services.lab_reporting import LabReportingService
from tests.integration.clinic_launch_payment import pay_cart
from tests.integration.test_all_free_registrar_workflow import (
    migrated_visit_confirmation_context,  # noqa: F401
)
from tests.integration.test_nurse_serving_endpoints import (
    _headers,
    _patient,
    _queue,
    _resource,
    _user,
)
from tests.unit.test_lab_managed_release import (
    _accepted_specimen,
    _approved_clinical_configuration,
    _staff,
)


@pytest.mark.usefixtures("migrated_visit_confirmation_context")
@pytest.mark.parametrize("scenario", ["grouped", "direct", "single", "ambiguous"])
def test_referred_lab_release_and_correction(
    client, db_session, registrar_user, scenario
):
    other_order = scenario == "ambiguous"
    db = db_session
    source = _user(db, "referring", "Doctor")
    cashier = _user(db, "SYNTHETIC-cashier", "Cashier")
    other = _user(db, "colleague", "Doctor")
    patient = _patient(db, "SYNTHETIC")
    doctor = Doctor(user_id=source.id, specialty="cardiology")
    resource = _resource(db, "laboratory")
    resource.queue_tag = "laboratory"
    test = Service(
        name="SYNTHETIC Lab",
        service_code="L01",
        queue_tag="laboratory",
        department_key="laboratory",
        price=24000,
        currency="UZS",
        active=True,
        requires_doctor=False,
    )
    db.add_all([doctor, Doctor(user_id=other.id, specialty="cardiology"), test])
    db.flush()
    visit = Visit(
        patient_id=patient.id,
        doctor_id=doctor.id,
        visit_date=clinic_today(db),
        status="open",
    )
    db.add(visit)
    db.commit()
    _queue(db, resource)
    entrant = _staff(db, "entry", [])
    primary = _staff(
        db,
        "reviewer",
        [
            Permission(name=code, codename=code)
            for code in ("lab:review", "lab:release", "lab:qc")
        ],
    )
    substitute = _staff(db, "substitute", [])
    db.commit()
    lab = LabReportingService(db)
    template = next(item for item in lab.list_templates() if item.code == "cbc_oak")
    lab.ensure_default_template_bindings()
    base = "/api/v1/diagnostics"

    def send(actor, method, url, body=None, expected=(200, 201), key=None):
        headers = _headers(db, actor)
        if key:
            headers["Idempotency-Key"] = key
        response = client.request(method, url, headers=headers, json=body)
        assert response.status_code in expected, (
            url,
            response.status_code,
            response.text,
        )
        return response.json()

    def results():
        return send(source, "GET", base + f"/visits/{visit.id}/results")

    assert not send(source, "GET", base + "/services")
    _approved_clinical_configuration(db, primary, substitute)
    primary.is_active = False
    db.commit()
    # The substitute is active but has no review or release permission.
    assert not send(source, "GET", base + "/services")
    primary.is_active = True
    binding = (
        db.query(LabTemplateServiceBinding)
        .filter_by(service_code="L01", template_code=template.code)
        .one()
    )
    binding.is_active = False
    db.commit()
    assert not send(source, "GET", base + "/services")
    binding.is_active = True
    db.commit()
    assert [s["id"] for s in send(source, "GET", base + "/services")] == [test.id]
    assert not send(source, "GET", base + "/rooms")
    referral = send(
        source,
        "POST",
        base + "/referrals",
        {"source_visit_id": visit.id, "service_id": test.id},
    )
    additional = []
    if scenario in ("grouped", "single"):
        extra = Service(
            name="SYNTHETIC distinct test",
            service_code="L97",
            queue_tag="laboratory",
            department_key="laboratory",
            price=16000,
            currency="UZS",
            active=True,
            requires_doctor=False,
        )
        db.add_all(
            [
                extra,
                LabTemplateServiceBinding(
                    service_code="L97", template_code=template.code, is_default=True
                ),
            ]
        )
        db.commit()
        second = send(
            source,
            "POST",
            base + "/referrals",
            {
                "source_visit_id": visit.id,
                "service_id": extra.id,
            },
        )
        if scenario == "grouped":
            additional.append(second["id"])
    visit.status = "closed"
    db.commit()
    pending = send(registrar_user, "GET", base + "/pending")[0]
    assert referral["id"] == pending["id"]
    cart = "/api/v1/registrar/cart"
    items = [{"service_id": test.id, "quantity": 1}]
    if additional:
        items.append({"service_id": extra.id, "quantity": 1})
    quote = send(registrar_user, "POST", cart + "/quote", {"items": items})
    booking = send(
        registrar_user,
        "POST",
        cart,
        {
            "patient_id": patient.id,
            **(
                {}
                if scenario == "direct"
                else {"diagnostic_referral_id": referral["id"]}
            ),
            "additional_diagnostic_referral_ids": additional,
            "quote_token": quote["quote_token"],
            "today_only": True,
            "visits": [{"visit_date": pending["visit_date"], "services": items}],
        },
        key=str(uuid4()),
    )
    db.expire_all()
    row = db.get(DiagnosticReferral, referral["id"])
    if scenario == "direct":
        assert row.visit_id is None
        row = db.query(VisitService).filter_by(visit_id=booking["visit_ids"][0]).one()
    assert row.visit_id != visit.id and row.price == 24000
    line_id = row.id if scenario == "direct" else row.visit_service_id
    request = {
        "patient_id": patient.id,
        "template_id": template.id,
        "visit_id": row.visit_id,
        "visit_service_ids": [line_id],
    }
    if scenario != "direct":
        refused = send(
            entrant,
            "POST",
            "/api/v1/lab/report-instances",
            request,
            (409,),
            str(uuid4()),
        )
        assert "оплатите" in refused["detail"]
        specimen = send(
            entrant,
            "POST",
            f"/api/v1/lab/visits/{row.visit_id}/specimens",
            {
                "request_id": str(uuid4()),
                "material_code": "synthetic-blood",
                "container_code": "synthetic-tube",
                "visit_service_ids": [line_id],
            },
            (409,),
        )
        assert "оплатите" in specimen["detail"]
        assert not db.query(LabOrder).filter_by(visit_id=row.visit_id).first()
        assert not db.query(LabOrderTest).filter_by(visit_service_id=line_id).first()
    payment = pay_cart(send, cashier, booking)
    if scenario in ("single", "direct"):
        (blocked,) = send(registrar_user, "GET", base + "/pending")
        assert blocked["unavailable_reason"] == "active_ticket"
    if additional:
        assert not send(registrar_user, "GET", base + "/pending")
        assert db.query(OnlineQueueEntry).count() == 1
        sibling = db.get(DiagnosticReferral, additional[0])
        assert sibling.visit_id == row.visit_id and sibling.price == 16000
        assert sibling.visit_service_id != line_id
        # Only a visit-level receipt exists. A refund of one line's amount
        # must not silently authorize either allocation against a partial bill.
        send(
            cashier,
            "POST",
            f"/api/v1/cashier/payments/{payment['id']}/refund",
            {
                "amount": "16000.00",
                "reason": "SYNTHETIC refund",
                "client_request_id": str(uuid4()),
            },
        )
        for selected in (line_id, sibling.visit_service_id):
            send(
                entrant,
                "POST",
                "/api/v1/lab/report-instances",
                {**request, "visit_service_ids": [selected]},
                (409,),
                str(uuid4()),
            )
        send(
            cashier,
            "POST",
            "/api/v1/cashier/payments",
            {
                "visit_id": row.visit_id,
                "amount": "16000.00",
                "method": "cash",
                "client_request_id": str(uuid4()),
            },
        )
        assert row.price == 24000 and sibling.price == 16000
    ticket = db.query(OnlineQueueEntry).filter_by(visit_id=row.visit_id).one()
    study_visit = db.get(Visit, row.visit_id)
    for command in ("call", "start-visit", "complete"):
        send(
            primary,
            "POST",
            f"/api/v1/doctor/queue/{ticket.id}/{command}",
            expected=(403,),
        )
    issued = ticket.number, ticket.queue_time
    report = lab.create_instance(
        request,
        actor_name=entrant.full_name,
        actor_user_id=entrant.id,
    )
    allocation = db.query(LabOrderTest).filter_by(visit_service_id=line_id).one()
    assert (
        allocation.report_instance_id == report.id
        and allocation.order_id == report.order_id
    )
    assert not results()

    def release(instance, hgb):
        specimen = _accepted_specimen(db, instance, f"SYNTHETIC-{instance.id}")
        instance, _ = lab.bulk_upsert_values(
            instance.id,
            [
                {"field_key": "hgb", "value_text": hgb},
                {"field_key": "wbc", "value_text": "5.2"},
            ],
            source_specimen_id=specimen.id,
            expected_updated_at=instance.updated_at.isoformat(),
            actor_user_id=entrant.id,
        )
        instance = lab.record_report_qc(
            instance.id,
            actor_user_id=primary.id,
            command=LabReportQCIn(
                expected_updated_at=instance.updated_at.isoformat(),
                status="accepted",
                method="SYNTHETIC-QC",
                series_ref="SYNTHETIC-AUTHORITY-QC",
            ),
        )
        instance = lab.submit_for_review(
            instance.id,
            actor_user_id=entrant.id,
            expected_updated_at=instance.updated_at.isoformat(),
        )
        instance = lab.review_report(
            instance.id,
            actor_user_id=primary.id,
            expected_updated_at=instance.updated_at.isoformat(),
        )
        assert all(item["lab_report_id"] != instance.id for item in results())
        if instance.supersedes_instance_id is None:
            assert ticket.status == "waiting" and ticket.served_at is None
        return lab.finalize(
            instance.id,
            actor_user_id=primary.id,
            expected_updated_at=instance.updated_at.isoformat(),
        )

    if other_order:
        db.add(LabOrder(visit_id=row.visit_id, patient_id=patient.id, status="ordered"))
        db.commit()
    released = release(report, "135")
    db.expire_all()
    if additional:
        assert (ticket.status, study_visit.status, report.order.status) == (
            "waiting",
            "open",
            "ordered",
        )
        assert [item["id"] for item in results()] == [row.id]
        next_report = lab.create_instance(
            {**request, "visit_service_ids": [sibling.visit_service_id]},
            actor_name=entrant.full_name,
            actor_user_id=entrant.id,
        )
        second_release = release(next_report, "142")
        db.expire_all()
        assert (ticket.status, study_visit.status, report.order.status) == (
            "served",
            "completed",
            "done",
        )
        assert {(item["id"], item["lab_report_id"]) for item in results()} == {
            (row.id, released.id),
            (sibling.id, second_release.id),
        }
        return
    if scenario == "direct":
        assert (ticket.status, study_visit.status, report.order.status) == (
            "served",
            "completed",
            "done",
        )
        assert results() == []
        return
    if other_order:
        # The signed report is available, but does not close an ambiguous visit.
        assert results()[0]["lab_report_id"] == released.id
        assert (ticket.status, study_visit.status, report.order.status) == (
            "waiting",
            "open",
            "ordered",
        )
        assert ticket.served_at is None
        return
    assert (ticket.status, study_visit.status, report.order.status) == (
        "served",
        "completed",
        "done",
    )
    assert ticket.served_by_user_id == study_visit.completed_by_user_id == primary.id
    assert (ticket.number, ticket.queue_time) == issued
    served_at = ticket.served_at
    assert served_at is not None and visit.status == "closed"
    if scenario == "single":
        (unblocked,) = send(registrar_user, "GET", base + "/pending")
        assert (
            unblocked["id"] == second["id"] and unblocked["unavailable_reason"] is None
        )
    result = results()[0]
    assert [result] == send(source, "GET", base + "/inbox")
    assert result["id"] == row.id and result["source_visit_id"] == visit.id
    assert result["lab_order_id"] == report.order_id
    assert result["version"] == result["lab_report_id"] == released.id
    assert result["signed_by_user_id"] == primary.id
    assert result["signed_by"] is None and result["execution_id"] is None
    assert "135" in result["conclusion"] and not result["acknowledged"]
    assert not send(source, "GET", base + f"/visits/{row.visit_id}/results")
    assert not send(other, "GET", base + "/inbox")
    ack = base + f"/referrals/{row.id}/acknowledge"
    version = {"version": released.id}
    send(other, "POST", ack, version, (404,))
    send(source, "POST", ack, version)
    send(source, "POST", ack, version)
    assert results()[0]["acknowledged"]
    assert db.get(LabResultReview, (released.id, source.id))
    assert db.query(LabResultReview).count() == 1
    revision = lab.revise(
        released.id,
        actor_user_id=entrant.id,
        expected_updated_at=released.updated_at.isoformat(),
        reason="SYNTHETIC correction",
    )
    assert results()[0]["lab_report_id"] == report.id
    correction = release(revision, "136")
    db.expire_all()
    assert ticket.served_at == served_at
    assert ticket.status == "served" and study_visit.status == "completed"
    fixed = results()[0]
    assert fixed["version"] == correction.id and not fixed["acknowledged"]
    assert "— 136" in fixed["conclusion"] and "— 135" not in fixed["conclusion"]
    send(source, "POST", ack, version, (409,))
    send(source, "POST", ack, {"version": correction.id})
    assert db.get(LabResultReview, (correction.id, source.id))
    assert db.query(DiagnosticResult).count() == 0
    assert visit.status == "closed"
