"""Only the PWA browser that won confirmation may read its live ticket."""
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from secrets import token_hex

import pytest
from sqlalchemy import event

from app.models.online_queue import OnlineQueueEntry
from app.models.patient_access_audit import PatientAccessAuditLog
from app.models.visit import VisitService
from app.services import visit_confirmation_receipt as receipts

INFO = "/api/v1/visits/info"
CONFIRM = "/api/v1/patient/visits/confirm"
RESULT = "/api/v1/patient/visits/confirmation-result"


class _Store(dict):
    def set(self, key, value, *, ex, nx=False):
        assert 0 < ex <= receipts.MAX_AGE
        if nx and key in self:
            return False
        self[key] = value
        return True


@pytest.fixture
def prepared(client, db_session, test_visit, test_daily_queue, monkeypatch):
    store = _Store()
    monkeypatch.setattr(receipts, "_store", lambda: store)
    db_session.add(VisitService(
        visit_id=test_visit.id, service_id=123, name="SYNTHETIC",
        price=Decimal("1"), qty=1, currency="UZS",
    ))
    db_session.flush()
    db_session.refresh(test_visit)
    test_visit.confirmation_channel = "pwa"
    test_visit.confirmation_token = token_hex(32)
    test_visit.confirmation_expires_at = datetime.now(UTC) + timedelta(minutes=8)
    db_session.commit()
    request = {"token": test_visit.confirmation_token, "receipt_id": token_hex(16)}
    response = client.post(INFO, json={"token": request["token"]})
    assert response.status_code == 200
    cookie = response.headers["set-cookie"].lower()
    assert "httponly" in cookie and "samesite=strict" in cookie
    assert request["token"] not in cookie
    return request, store


@pytest.fixture
def confirmed(client, prepared):
    request, store = prepared
    response = client.post(CONFIRM, json=request)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    assert len(store) == 2
    assert all(request["token"].encode() not in value for value in store.values())
    return request, response.json()["queue_numbers"][0]["number"], store


def _denied(client, body):
    response = client.post(RESULT, json=body)
    assert response.status_code == 404
    assert response.json() == {"detail": "Результат недоступен"}
    assert response.headers["cache-control"] == "private, no-store"


def test_only_winning_browser_can_recover_after_commit(client, db_session, confirmed):
    request, number, _ = confirmed
    assert client.post(CONFIRM, json=request).status_code in {400, 404}
    for field in ("receipt_id", "token"):
        response = client.post(RESULT, json={field: request[field]})
        assert response.status_code == 200
        assert response.headers["cache-control"] == "private, no-store"
        assert response.json() == {"receipt_id": request["receipt_id"], "queue_numbers": [number]}
    assert db_session.query(OnlineQueueEntry).count() == 1
    assert db_session.query(PatientAccessAuditLog).filter_by(
        resource_type="visit_confirmation_receipt", outcome="success"
    ).count() == 2
    _denied(client, request)
    _denied(client, {})
    _denied(client, {"receipt_id": token_hex(16)})
    _denied(client, {"token": token_hex(32)})
    client.cookies.clear()
    _denied(client, {"receipt_id": request["receipt_id"]})
    _denied(client, {"token": request["token"]})
    client.cookies.set(receipts.cookie_name(), receipts.issue_cookie())
    _denied(client, {"receipt_id": request["receipt_id"]})
    _denied(client, {"token": request["token"]})


@pytest.mark.parametrize("mutation", [
    "cancel", "expires", "reissue", "context", "owner", "served", "renumber", "tamper",
])
def test_receipt_revalidates_live_binding_without_fallback(
    client, db_session, test_visit, confirmed, mutation
):
    request, _, store = confirmed
    ticket = db_session.query(OnlineQueueEntry).one()
    if mutation == "cancel":
        test_visit.status = "cancelled"
    elif mutation == "expires":
        test_visit.confirmation_expires_at = datetime.now(UTC) - timedelta(minutes=1)
    elif mutation == "reissue":
        test_visit.confirmation_token = token_hex(32)
    elif mutation == "context":
        test_visit.confirmation_context_epoch += 1
    elif mutation == "owner":
        test_visit.patient.notification_owner_generation += 1
    elif mutation == "served":
        ticket.status = "served"
    elif mutation == "renumber":
        ticket.number += 1
    elif mutation == "tamper":
        for key in store:
            store[key] = b"invalid"
    db_session.commit()
    _denied(client, {"receipt_id": request["receipt_id"]})
    _denied(client, {"token": request["token"]})


def test_store_down_does_not_undo_confirmation(client, db_session, prepared, monkeypatch):
    request, _ = prepared
    def offline():
        raise ConnectionError()
    monkeypatch.setattr(receipts, "_store", offline)
    assert client.post(CONFIRM, json=request).status_code == 200
    assert db_session.query(OnlineQueueEntry).count() == 1
    _denied(client, {"receipt_id": request["receipt_id"]})


def test_receipt_fails_closed_if_audit_cannot_persist(client, confirmed):
    request, _, _ = confirmed
    def fail_audit(*_args):
        raise RuntimeError()
    event.listen(PatientAccessAuditLog, "before_insert", fail_audit)
    try:
        _denied(client, {"receipt_id": request["receipt_id"]})
    finally:
        event.remove(PatientAccessAuditLog, "before_insert", fail_audit)


def test_receipt_published_only_after_winning_commit(client, prepared, monkeypatch):
    from app.repositories.visit_confirmation_repository import (
        VisitConfirmationRepository,
    )

    request, store = prepared
    def fail_commit(_repository):
        raise RuntimeError()
    monkeypatch.setattr(VisitConfirmationRepository, "commit", fail_commit)
    assert client.post(CONFIRM, json=request).status_code == 500
    assert not store
    _denied(client, {"token": request["token"]})


@pytest.mark.integration
def test_restricted_postgres_confirmation_without_telegram_access(monkeypatch):
    """The least-privilege clinic role must not need a Telegram credential read."""
    from fastapi.testclient import TestClient
    from sqlalchemy import text
    from sqlalchemy.orm import Session

    from app.crud.clinic import clinic_today
    from app.models.patient import Patient
    from app.models.visit import Visit
    from app.services.encounter_creation import create_standalone_encounter
    from tests.integration.test_clinic_launch_postgres import (
        SPECIALTY,
        app,
        launch_database,
        provision_lab,
        provision_payment,
        seed,
    )

    store = _Store()
    monkeypatch.setattr(receipts, "_store", lambda: store)
    with launch_database(monkeypatch) as (owner, runtime):
        provision_payment(owner, "public", runtime)
        provision_lab(owner, "public", runtime)
        with runtime.connect() as conn:
            assert not conn.execute(text(
                "SELECT has_table_privilege('telegram_configs', 'SELECT')"
            )).scalar_one()
        with Session(owner, expire_on_commit=False) as db:
            _, _, _, doctors, services, _, _ = seed(db)
            service = services[SPECIALTY]
            patient = Patient(first_name="SYNTHETIC", last_name="Receipt")
            db.add(patient)
            db.flush()
            encounter = create_standalone_encounter(db, patient_id=patient.id)
            visit = Visit(
                patient_id=patient.id, encounter_id=encounter.id, doctor_id=doctors[SPECIALTY].id,
                visit_date=clinic_today(db), visit_time="15:00", status="pending_confirmation",
                department=SPECIALTY, confirmation_channel="pwa", source="desk",
            )
            db.add(visit)
            db.flush()
            db.add(VisitService(
                visit_id=visit.id, service_id=service.id, name=service.name,
                code=service.code, price=service.price, currency="UZS", qty=1,
            ))
            db.flush()
            token, locator = token_hex(32), token_hex(16)
            visit.confirmation_token = token
            visit.confirmation_expires_at = datetime.now(UTC) + timedelta(minutes=10)
            db.commit()
        with TestClient(app) as client:
            assert client.post(INFO, json={"token": token}).status_code == 200
            request = {"token": token, "receipt_id": locator}
            assert client.post(CONFIRM, json=request).status_code == 200
            assert client.post(CONFIRM, json=request).status_code in {400, 404}
            response = client.post(RESULT, json={"receipt_id": locator})
            assert response.status_code == 200
            assert response.json() == {"receipt_id": locator, "queue_numbers": [1]}
        with Session(owner) as db:
            ticket = db.query(OnlineQueueEntry).one()
            assert (ticket.patient_id, ticket.visit_id, ticket.number) == (patient.id, visit.id, 1)
            assert db.get(Visit, visit.id).status == "open"
            assert db.query(PatientAccessAuditLog).filter_by(
                resource_type="visit_confirmation_receipt", outcome="success"
            ).count() == 1


def test_no_store_no_echo_on_malformed_proofs(client):
    bogus = token_hex(66)
    for path in (INFO, CONFIRM, RESULT):
        response = client.post(path, json={"token": {"invalid": bogus}})
        assert response.status_code == 422
        assert response.headers["cache-control"] == "private, no-store"
        assert bogus not in response.text


def test_invalid_browser_cookie_is_replaced_with_fresh_proof(client, prepared):
    request, _ = prepared
    client.cookies.clear()
    client.cookies.set(receipts.cookie_name(), "0" * 96)
    response = client.post(INFO, json={"token": request["token"]})
    assert response.status_code == 200
    fresh = response.cookies.get(receipts.cookie_name())
    assert fresh and receipts.browser_proof(fresh)
    assert fresh[:32] != "0" * 32


def test_preloaded_invitation_reuses_cookie_and_terminal_read_cannot_replace_it(
    client, prepared
):
    request, _ = prepared
    first = client.cookies.get(receipts.cookie_name())
    assert first and receipts.browser_proof(first)
    invite = {"token": request["token"]}
    again = client.post(INFO, json=invite)
    assert again.status_code == 200
    assert receipts.cookie_name() not in again.headers.get("set-cookie", "")
    assert client.cookies.get(receipts.cookie_name()) == first
    assert client.post(CONFIRM, json=request).status_code == 200
    replay = client.post(INFO, json=invite)
    assert replay.status_code in (400, 404)
    assert receipts.cookie_name() not in replay.headers.get("set-cookie", "")
    assert client.cookies.get(receipts.cookie_name()) == first
    assert client.post(RESULT, json=invite).status_code == 200


def test_reused_receipt_id_can_never_recover_the_previous_ticket(client, confirmed):
    request, _, _ = confirmed
    proof = receipts.browser_proof(client.cookies.get(receipts.cookie_name()))
    key = receipts._key(proof, "ref:" + request["receipt_id"])
    ttl = int(datetime.now(UTC).timestamp()) + 60
    receipts.publish_receipt((key, token_hex(32), b"another receipt", ttl))
    _denied(client, {"receipt_id": request["receipt_id"]})
