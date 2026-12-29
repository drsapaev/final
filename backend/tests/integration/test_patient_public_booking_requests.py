"""Authenticated, non-reserving public booking request workflow."""

from __future__ import annotations

import asyncio
import threading
from datetime import UTC, datetime, time, timedelta
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from fastapi import Request, Response
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

import app.api.v1.endpoints.patient_portal as patient_portal
import app.services.public_booking_request_service as booking_request_service_module
from app.models.appointment import Appointment
from app.models.clinic import ClinicSettings, Doctor, Schedule
from app.models.department import Department, DepartmentService
from app.models.notification import NotificationDelivery, NotificationEvent
from app.models.patient import Patient
from app.models.patient_access_audit import PatientAccessAuditLog
from app.models.public_booking_request import (
    PublicBookingRequest,
    PublicBookingRequestEvent,
    PublicBookingRequestNotificationOutbox,
)
from app.models.service import Service
from app.models.telegram_config import TelegramUser
from app.models.user import User
from app.repositories.public_booking_request_repository import (
    PublicBookingRequestRepository,
)
from app.schemas.public_booking_request import (
    PublicBookingRequestCreate,
    PublicBookingRequestResubmit,
)
from app.services import telegram_mini_app_jwt
from app.services.public_booking_availability import PUBLIC_BOOKING_TIMEZONE
from app.services.public_booking_request_notification_outbox import (
    OutboxClaim,
    PublicBookingRequestNotificationOutboxService,
)
from app.services.public_booking_request_service import (
    PublicBookingRequestError,
    PublicBookingRequestService,
)
from app.services.registrar_notification_service import RegistrarNotificationService
from app.services.telegram_mini_app_init_data import TelegramMiniAppSessionScope
from app.synthetic_seed import (
    STAGING_BOOKING_MARKER,
    seed_staging_booking_fixture,
)
from tests.conftest import mint_access_token

pytestmark = pytest.mark.usefixtures("patient_ownership_epochs")

PATIENT_REQUESTS = "/api/v1/patients/booking-requests"
PATIENT_CONFIRMED_APPOINTMENTS = "/api/v1/patients/public-booking/appointments"
STAFF_REQUESTS = "/api/v1/admin/public-booking-requests"
MINI_APP_REQUESTS = "/api/v1/telegram/mini-app/booking-requests"


@pytest.fixture
def public_booking_case(db_session: Session, test_patient):
    unique = uuid4().hex[:12]
    doctor_user = User(
        username=f"public-request-doctor-{unique}",
        hashed_password="not-used-in-this-test",
        role="Doctor",
        is_active=True,
        full_name="Синтетический врач",
    )
    patient_user = User(
        username=f"public-request-patient-{unique}",
        hashed_password="not-used-in-this-test",
        role="Patient",
        is_active=True,
        full_name="Синтетический пациент",
    )
    db_session.add_all([doctor_user, patient_user])
    db_session.flush()
    test_patient.user_id = patient_user.id

    department = Department(
        key=f"public-request-{unique}",
        name_ru="Синтетическое отделение",
        name_uz="Sintetik bo'lim",
        active=True,
    )
    db_session.add(department)
    db_session.flush()

    doctor = Doctor(
        user_id=doctor_user.id,
        department_id=department.id,
        specialty="cardiology",
        active=True,
        show_on_website=True,
        slug=f"public-request-doctor-{unique}",
        bio_ru="Врач-кардиолог",
        bio_uz="Kardiolog shifokor",
    )
    service = Service(
        name="Cardiology consultation",
        name_uz="Kardiolog maslahati",
        description_ru="Приём врача-кардиолога.",
        description_uz="Kardiolog shifokor qabuli.",
        slug=f"cardiology-consultation-{unique}",
        duration_minutes=20,
        active=True,
        show_on_website=True,
        requires_doctor=True,
    )
    db_session.add_all([doctor, service])
    db_session.flush()

    target_date = datetime.now(PUBLIC_BOOKING_TIMEZONE).date() + timedelta(days=2)
    db_session.add(
        Schedule(
            doctor_id=doctor.id,
            weekday=target_date.weekday(),
            start_time=time(9),
            end_time=time(11),
            breaks=[],
            active=True,
        )
    )
    db_session.add_all(
        [
            ClinicSettings(
                key="public_booking_settings",
                category="booking_settings",
                value={
                    "version": 1,
                    "is_enabled": True,
                    "mode": "registrar_request",
                    "booking_horizon_days": 30,
                    "service_ids": [service.id],
                    "doctor_ids": [doctor.id],
                },
                updated_by=doctor_user.id,
            ),
            ClinicSettings(
                key=f"public_booking_calendar_year_{target_date.year:04d}",
                category="booking_calendar",
                value={
                    "year": target_date.year,
                    "version": 1,
                    "is_confirmed": True,
                    "holidays": [],
                    "confirmed_at": datetime.now(UTC).isoformat(),
                    "confirmed_by": doctor_user.id,
                },
                updated_by=doctor_user.id,
            ),
        ]
    )
    db_session.flush()

    return {
        "date": target_date,
        "doctor": doctor,
        "service": service,
        "patient": test_patient,
        "patient_headers": {
            "Authorization": f"Bearer {mint_access_token(patient_user)}"
        },
        "patient_user_id": patient_user.id,
        "doctor_id": doctor.id,
        "department_id": department.id,
    }


def _create_body(case, *, hour: str = "09:00") -> dict[str, object]:
    return {
        "service_slug": case["service"].slug,
        "doctor_slug": case["doctor"].slug,
        "appointment_date": case["date"].isoformat(),
        "appointment_time": hour,
        "expected_settings_version": 1,
    }


def _enable_confirmed_mode(db_session: Session) -> int:
    settings = (
        db_session.query(ClinicSettings)
        .filter(ClinicSettings.key == "public_booking_settings")
        .one()
    )
    version = int(settings.value["version"]) + 1
    settings.value = {
        **settings.value,
        "version": version,
        "mode": "confirmed_appointment",
    }
    db_session.commit()
    return version


def _freeze_booking_clock(monkeypatch, local_now: datetime) -> None:
    class FrozenBookingDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            if tz is None:
                return local_now.replace(tzinfo=None)
            return local_now.astimezone(tz)

    monkeypatch.setattr(
        booking_request_service_module, "datetime", FrozenBookingDateTime
    )


def _request_new_time(
    client: TestClient, request_id: str, registrar_token: str, version: int = 1
):
    return client.post(
        f"{STAFF_REQUESTS}/{request_id}/request-new-time",
        headers={"Authorization": f"Bearer {registrar_token}"},
        json={"expected_version": version},
    )


def _confirm_request(
    client: TestClient, request_id: str, registrar_token: str, version: int = 1
):
    return client.post(
        f"{STAFF_REQUESTS}/{request_id}/confirm",
        headers={"Authorization": f"Bearer {registrar_token}"},
        json={"expected_version": version},
    )


def test_staging_booking_fixture_is_linked_and_does_not_reserve_an_appointment(
    client: TestClient,
    db_session: Session,
):
    chat_id = 1_000_000_000_000 + int(uuid4().hex[:10], 16)
    fixture = seed_staging_booking_fixture(db_session, chat_id)

    patient = db_session.query(Patient).filter_by(id=fixture["patient_id"]).one()
    telegram_user = (
        db_session.query(TelegramUser).filter_by(id=fixture["telegram_user_id"]).one()
    )
    assert patient.last_name.startswith("SYNTHETIC-")
    assert patient.address == STAGING_BOOKING_MARKER
    assert telegram_user.chat_id == chat_id
    assert telegram_user.patient_id == patient.id
    assert telegram_user.patient_link_epoch > 0
    assert telegram_user.active is True
    assert telegram_user.blocked is False
    assert fixture["appointment_time"] == "09:00"
    assert (
        db_session.query(Appointment)
        .filter(Appointment.patient_id == patient.id)
        .count()
        == 0
    )

    options = client.get("/api/v1/public-site/booking-options", params={"locale": "ru"})
    assert options.status_code == 200, options.text
    assert options.json()["available"] is True
    assert options.json()["mode"] == "registrar_request"
    assert options.json()["services"] == [
        {"slug": fixture["service_slug"], "name": "SYNTHETIC staging consultation"}
    ]
    assert options.json()["doctors"] == [
        {"slug": fixture["doctor_slug"], "name": "SYNTHETIC booking doctor"}
    ]
    assert options.json()["compatible_pairs"] == [
        {
            "service_slug": fixture["service_slug"],
            "doctor_slug": fixture["doctor_slug"],
        }
    ]

    availability = client.get(
        "/api/v1/public-site/availability",
        params={
            "service_slug": fixture["service_slug"],
            "doctor_slug": fixture["doctor_slug"],
            "date": fixture["appointment_date"],
        },
    )
    assert availability.status_code == 200, availability.text
    assert "09:00:00" in availability.json()["slots"]


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["create", "resubmit"])
async def test_booking_request_database_work_does_not_block_event_loop(
    operation: str, monkeypatch: pytest.MonkeyPatch
):
    request_id = uuid4()
    operation_started = threading.Event()
    release_operation = threading.Event()

    def blocking_write(*args, **kwargs):
        operation_started.set()
        if not release_operation.wait(timeout=1):
            raise AssertionError("the booking database call blocked the event loop")
        return SimpleNamespace(id=request_id, version=2)

    monkeypatch.setattr(
        patient_portal, "_require_patient_audited", lambda *args, **kwargs: 321
    )
    monkeypatch.setattr(patient_portal, "log_patient_access", lambda **kwargs: None)
    monkeypatch.setattr(
        PublicBookingRequestService, "create_for_patient", blocking_write
    )
    monkeypatch.setattr(
        PublicBookingRequestService, "resubmit_for_patient", blocking_write
    )

    path = (
        f"{PATIENT_REQUESTS}/{request_id}/resubmit"
        if operation == "resubmit"
        else PATIENT_REQUESTS
    )
    request = Request(
        {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": path,
            "raw_path": path.encode("ascii"),
            "query_string": b"",
            "headers": [],
            "server": ("testserver", 80),
            "client": ("testclient", 123),
        }
    )
    response = Response()
    current_user = SimpleNamespace(id=12)
    target_date = datetime.now(PUBLIC_BOOKING_TIMEZONE).date() + timedelta(days=2)

    async def release_after_event_loop_yields() -> bool:
        assert await asyncio.to_thread(operation_started.wait, 1)
        await asyncio.sleep(0.01)
        event_loop_remained_responsive = not release_operation.is_set()
        release_operation.set()
        return event_loop_remained_responsive

    release_task = asyncio.create_task(release_after_event_loop_yields())
    if operation == "create":
        result = await asyncio.wait_for(
            patient_portal.create_patient_public_booking_request(
                PublicBookingRequestCreate(
                    service_slug="service",
                    doctor_slug="doctor",
                    appointment_date=target_date,
                    appointment_time=time(9),
                    expected_settings_version=1,
                ),
                request,
                response,
                "event-loop-test-key",
                object(),
                current_user,
            ),
            timeout=2,
        )
    else:
        result = await asyncio.wait_for(
            patient_portal.resubmit_patient_public_booking_request(
                request_id,
                PublicBookingRequestResubmit(
                    expected_version=1,
                    appointment_date=target_date,
                    appointment_time=time(9),
                    expected_settings_version=1,
                ),
                request,
                response,
                "event-loop-test-key",
                object(),
                current_user,
            ),
            timeout=2,
        )

    assert await release_task
    assert result.id == request_id


@pytest.mark.integration
@pytest.mark.asyncio
async def test_patient_submission_is_idempotent_and_never_creates_appointment(
    client: TestClient, db_session: Session, public_booking_case, registrar_user
):
    case = public_booking_case
    idempotency_key = uuid4().hex
    headers = {
        **case["patient_headers"],
        "Idempotency-Key": idempotency_key,
    }
    body = _create_body(case)
    forged_source = client.post(
        PATIENT_REQUESTS,
        headers={**case["patient_headers"], "Idempotency-Key": uuid4().hex},
        json={**body, "source_channel": "telegram_mini_app"},
    )
    assert forged_source.status_code == 422
    assert db_session.query(PublicBookingRequest).count() == 0

    first = client.post(PATIENT_REQUESTS, headers=headers, json=body)
    replay = client.post(PATIENT_REQUESTS, headers=headers, json=body)

    assert first.status_code == 201, first.text
    assert replay.status_code == 201, replay.text
    assert replay.json()["id"] == first.json()["id"]
    assert first.headers["cache-control"] == "no-store"
    assert first.json()["status"] == "pending"
    assert "patient_id" not in first.json()
    assert "source_channel" not in first.json()
    assert "source_channel" not in replay.json()
    assert db_session.query(PublicBookingRequest).count() == 1
    assert (
        db_session.query(PublicBookingRequest).one().source_channel == "patient_portal"
    )
    assert db_session.query(PublicBookingRequestEvent).count() == 1
    outbox_item = (
        db_session.query(PublicBookingRequestNotificationOutbox)
        .filter(
            PublicBookingRequestNotificationOutbox.request_id
            == UUID(first.json()["id"])
        )
        .one()
    )
    assert outbox_item.event_type == "public_booking_request_submitted"
    assert outbox_item.request_version == 1
    assert outbox_item.attempt_count == 0
    assert outbox_item.completed_at is None
    assert db_session.query(Appointment).count() == 0
    assert db_session.query(NotificationEvent).count() == 0

    # Delivery is decoupled from the patient's response and handled by the
    # scheduled outbox worker.
    delivery_result = await PublicBookingRequestNotificationOutboxService(
        db_session
    ).process_due_batch()
    assert delivery_result == {
        "claimed": 1,
        "delivered": 1,
        "deferred": 0,
        "superseded": 0,
        "dead_lettered": 0,
    }
    db_session.refresh(outbox_item)
    assert outbox_item.attempt_count == 1
    assert outbox_item.completed_at is not None
    notification = (
        db_session.query(NotificationEvent)
        .filter(
            NotificationEvent.event_type == "public_booking_request_submitted",
            NotificationEvent.entity_id == first.json()["id"],
        )
        .one()
    )
    delivery = (
        db_session.query(NotificationDelivery)
        .filter(NotificationDelivery.event_id == notification.id)
        .one()
    )
    assert delivery.recipient_id == registrar_user.id
    assert notification.entity_type == "public_booking_request"
    assert notification.deep_link == "/registrar/booking-requests"
    assert "Синтетический пациент" not in notification.message
    assert notification.payload_snapshot["metadata"] == {
        "request_id": first.json()["id"],
        "request_version": 1,
    }

    # Exercise the persisted idempotency record directly as well: the HTTP
    # middleware may short-circuit a retry while its response cache is warm.
    service = PublicBookingRequestService(db_session)
    replayed = service.create_for_patient(
        patient_id=case["patient"].id,
        actor_user_id=case["patient_user_id"],
        service_slug=case["service"].slug,
        doctor_slug=case["doctor"].slug,
        appointment_date=case["date"],
        appointment_time=time(9),
        expected_settings_version=1,
        idempotency_key=idempotency_key,
        operation_scope=f"POST:{PATIENT_REQUESTS}",
        source_channel="patient_portal",
    )
    assert str(replayed.id) == first.json()["id"]
    with pytest.raises(PublicBookingRequestError) as exc_info:
        service.create_for_patient(
            patient_id=case["patient"].id,
            actor_user_id=case["patient_user_id"],
            service_slug=case["service"].slug,
            doctor_slug=case["doctor"].slug,
            appointment_date=case["date"],
            appointment_time=time(9, 20),
            expected_settings_version=1,
            idempotency_key=idempotency_key,
            operation_scope=f"POST:{PATIENT_REQUESTS}",
            source_channel="patient_portal",
        )
    assert exc_info.value.code == "booking_request_idempotency_conflict"

    duplicate = client.post(
        PATIENT_REQUESTS,
        headers={
            **case["patient_headers"],
            "Idempotency-Key": uuid4().hex,
        },
        json=body,
    )
    assert duplicate.status_code == 409, duplicate.text
    assert duplicate.json()["detail"]["code"] == "booking_request_duplicate"
    assert db_session.query(PublicBookingRequest).count() == 1

    changed = client.post(
        PATIENT_REQUESTS,
        headers=headers,
        json=_create_body(case, hour="09:20"),
    )
    assert changed.status_code == 409
    assert db_session.query(PublicBookingRequest).count() == 1

    patient_list = client.get(PATIENT_REQUESTS, headers=case["patient_headers"])
    assert patient_list.status_code == 200
    assert [item["id"] for item in patient_list.json()["items"]] == [first.json()["id"]]


@pytest.mark.integration
def test_telegram_mini_app_booking_request_is_patient_scoped_and_registrar_reviewed(
    client: TestClient,
    db_session: Session,
    public_booking_case,
    registrar_user,
    monkeypatch: pytest.MonkeyPatch,
):
    case = public_booking_case
    auth = SimpleNamespace(
        scope=TelegramMiniAppSessionScope(
            scope_type="patient",
            patient_id=case["patient"].id,
            telegram_user_id=7001,
            telegram_chat_id=7001,
        )
    )
    monkeypatch.setattr(
        telegram_mini_app_jwt,
        "authenticate_patient_session",
        lambda _db, _token: auth,
    )
    headers = {"Authorization": "Bearer synthetic-patient-session"}
    initial_appointments = db_session.query(Appointment).count()
    idempotency_key = uuid4().hex
    body = _create_body(case)

    forged_source = client.post(
        MINI_APP_REQUESTS,
        headers={**headers, "Idempotency-Key": uuid4().hex},
        json={**body, "source_channel": "patient_portal"},
    )
    assert forged_source.status_code == 422
    assert db_session.query(PublicBookingRequest).count() == 0

    created = client.post(
        MINI_APP_REQUESTS,
        headers={**headers, "Idempotency-Key": idempotency_key},
        json=body,
    )
    replay = client.post(
        MINI_APP_REQUESTS,
        headers={**headers, "Idempotency-Key": idempotency_key},
        json=body,
    )

    assert created.status_code == replay.status_code == 201
    assert created.headers["cache-control"] == "no-store"
    assert created.json()["status"] == "pending"
    assert replay.json() == created.json()
    assert not {"id", "patient_id", "appointment_id", "source_channel"}.intersection(
        created.json()
    )
    assert db_session.query(PublicBookingRequest).count() == 1
    assert db_session.query(PublicBookingRequestEvent).count() == 1
    request_row = db_session.query(PublicBookingRequest).one()
    assert request_row.source_channel == "telegram_mini_app"
    event = db_session.query(PublicBookingRequestEvent).one()
    assert event.actor_user_id is None
    assert db_session.query(PublicBookingRequestNotificationOutbox).count() == 1
    assert db_session.query(Appointment).count() == initial_appointments

    patient_list = client.post(f"{MINI_APP_REQUESTS}/list", headers=headers, json={})
    assert patient_list.status_code == 200, patient_list.text
    assert len(patient_list.json()["items"]) == 1
    item = patient_list.json()["items"][0]
    assert item["status"] == "pending"
    assert item["service_name_ru"] == case["service"].name
    assert item["doctor_display_name"] == "Синтетический врач"
    assert not {"id", "patient_id", "appointment_id"}.intersection(item)
    assert "source_channel" not in item

    registrar_token = mint_access_token(registrar_user)
    staff_list = client.get(
        STAFF_REQUESTS,
        headers={"Authorization": f"Bearer {registrar_token}"},
    )
    assert staff_list.status_code == 200, staff_list.text
    staff_item = next(
        entry
        for entry in staff_list.json()["items"]
        if entry["id"] == str(request_row.id)
    )
    assert staff_item["service_slug"] == case["service"].slug
    assert staff_item["source_channel"] == "telegram_mini_app"

    confirmed = _confirm_request(client, str(request_row.id), registrar_token)
    assert confirmed.status_code == 200, confirmed.text
    assert confirmed.json()["status"] == "confirmed"
    assert confirmed.json()["source_channel"] == "telegram_mini_app"
    assert db_session.query(Appointment).count() == initial_appointments + 1

    refreshed_list = client.post(f"{MINI_APP_REQUESTS}/list", headers=headers, json={})
    assert refreshed_list.status_code == 200
    assert refreshed_list.json()["items"][0]["status"] == "confirmed"
    assert "appointment_id" not in refreshed_list.json()["items"][0]

    monkeypatch.setattr(
        telegram_mini_app_jwt,
        "authenticate_patient_session",
        lambda _db, _token: SimpleNamespace(
            scope=TelegramMiniAppSessionScope(
                scope_type="patient",
                patient_id=case["patient"].id + 1_000_000,
                telegram_user_id=7002,
                telegram_chat_id=7002,
            )
        ),
    )
    other_patient_list = client.post(
        f"{MINI_APP_REQUESTS}/list", headers=headers, json={}
    )
    assert other_patient_list.status_code == 200
    assert other_patient_list.json() == {"items": []}


@pytest.mark.integration
def test_telegram_booking_request_requires_active_patient_bearer_and_disables_legacy_write(
    client: TestClient,
    db_session: Session,
    public_booking_case,
):
    case = public_booking_case
    initial_appointments = db_session.query(Appointment).count()
    missing_auth = client.post(
        MINI_APP_REQUESTS,
        headers={"Idempotency-Key": uuid4().hex},
        json=_create_body(case),
    )
    assert missing_auth.status_code == 401

    forged_init_data = client.post(
        MINI_APP_REQUESTS,
        headers={
            "Idempotency-Key": uuid4().hex,
            "Authorization": "Bearer synthetic-patient-session",
        },
        json={**_create_body(case), "initData": "untrusted"},
    )
    assert forged_init_data.status_code == 422

    legacy = client.post(
        "/api/v1/telegram/mini-app/appointments",
        json={"initData": "untrusted", **_create_body(case)},
    )
    assert legacy.status_code == 410
    assert legacy.json()["detail"]["reason"] == "registrar_review_required"
    assert db_session.query(PublicBookingRequest).count() == 0
    assert db_session.query(Appointment).count() == initial_appointments


@pytest.mark.integration
def test_staff_list_keeps_legacy_request_source_unknown(
    client: TestClient,
    db_session: Session,
    public_booking_case,
    registrar_user,
):
    case = public_booking_case
    legacy_request = PublicBookingRequest(
        patient_id=case["patient"].id,
        service_id=case["service"].id,
        doctor_id=case["doctor"].id,
        appointment_date=case["date"],
        appointment_time=time(11),
        status="pending",
        settings_version=1,
        version=1,
    )
    db_session.add(legacy_request)
    db_session.commit()

    response = client.get(
        STAFF_REQUESTS,
        headers={"Authorization": f"Bearer {mint_access_token(registrar_user)}"},
    )

    assert response.status_code == 200, response.text
    item = next(
        entry
        for entry in response.json()["items"]
        if entry["id"] == str(legacy_request.id)
    )
    assert item["source_channel"] is None


@pytest.mark.integration
def test_confirmed_public_booking_creates_regular_appointment_and_replays_safely(
    client: TestClient,
    db_session: Session,
    public_booking_case,
):
    case = public_booking_case
    version = _enable_confirmed_mode(db_session)
    body = {
        **_create_body(case),
        "expected_settings_version": version,
    }
    headers = {
        **case["patient_headers"],
        "Idempotency-Key": uuid4().hex,
    }

    created = client.post(PATIENT_CONFIRMED_APPOINTMENTS, headers=headers, json=body)
    replay = client.post(PATIENT_CONFIRMED_APPOINTMENTS, headers=headers, json=body)

    assert created.status_code == 201, created.text
    assert replay.status_code == 201, replay.text
    assert replay.json() == created.json()
    assert created.headers["cache-control"] == "no-store"
    assert created.json() == {
        "id": created.json()["id"],
        "appointment_date": case["date"].isoformat(),
        "appointment_time": "09:00:00",
        "status": "scheduled",
        "timezone": "Asia/Tashkent",
    }
    assert db_session.query(PublicBookingRequest).count() == 0
    assert db_session.query(Appointment).count() == 1
    appointment = db_session.query(Appointment).one()
    assert appointment.id == created.json()["id"]
    assert appointment.patient_id == case["patient"].id
    assert appointment.doctor_id == case["doctor_id"]
    assert appointment.department_id == case["department_id"]
    assert appointment.appointment_date == case["date"]
    assert appointment.appointment_time == "09:00"
    assert appointment.status == "scheduled"
    assert appointment.duration_minutes_snapshot == 20

    audit = (
        db_session.query(PatientAccessAuditLog)
        .filter(
            PatientAccessAuditLog.resource_type == "appointment",
            PatientAccessAuditLog.resource_id == str(appointment.id),
            PatientAccessAuditLog.action == "create",
        )
        .one()
    )
    assert audit.subject_patient_id == case["patient"].id


@pytest.mark.integration
@pytest.mark.parametrize(
    ("mode", "version", "expected_version", "expected_code"),
    [
        ("registrar_request", 1, 1, "booking_mode_changed"),
        ("confirmed_appointment", 2, 1, "booking_settings_version_conflict"),
    ],
)
def test_confirmed_public_booking_fails_closed_for_mode_or_policy_change(
    client: TestClient,
    db_session: Session,
    public_booking_case,
    mode: str,
    version: int,
    expected_version: int,
    expected_code: str,
):
    case = public_booking_case
    settings = (
        db_session.query(ClinicSettings)
        .filter(ClinicSettings.key == "public_booking_settings")
        .one()
    )
    settings.value = {**settings.value, "version": version, "mode": mode}
    db_session.commit()
    body = {
        **_create_body(case),
        "expected_settings_version": expected_version,
    }

    response = client.post(
        PATIENT_CONFIRMED_APPOINTMENTS,
        headers={**case["patient_headers"], "Idempotency-Key": uuid4().hex},
        json=body,
    )

    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == expected_code
    assert response.headers["cache-control"] == "no-store"
    assert db_session.query(Appointment).count() == 0
    assert db_session.query(PublicBookingRequest).count() == 0


@pytest.mark.integration
def test_confirmed_public_booking_rejects_an_occupied_time(
    client: TestClient,
    db_session: Session,
    public_booking_case,
):
    case = public_booking_case
    version = _enable_confirmed_mode(db_session)
    db_session.add(
        Appointment(
            patient_id=case["patient"].id,
            doctor_id=case["doctor_id"],
            department_id=case["department_id"],
            appointment_date=case["date"],
            appointment_time="09:00",
            duration_minutes_snapshot=20,
            status="scheduled",
        )
    )
    db_session.commit()

    response = client.post(
        PATIENT_CONFIRMED_APPOINTMENTS,
        headers={**case["patient_headers"], "Idempotency-Key": uuid4().hex},
        json={**_create_body(case), "expected_settings_version": version},
    )

    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "booking_time_unavailable"
    assert db_session.query(Appointment).count() == 1
    assert db_session.query(PublicBookingRequest).count() == 0


@pytest.mark.integration
def test_confirmed_public_booking_enforces_five_active_future_appointments(
    client: TestClient,
    db_session: Session,
    public_booking_case,
):
    case = public_booking_case
    version = _enable_confirmed_mode(db_session)
    now = datetime.now(UTC) - timedelta(days=1)
    db_session.add_all(
        [
            Appointment(
                patient_id=case["patient"].id,
                doctor_id=case["doctor_id"],
                department_id=case["department_id"],
                appointment_date=case["date"] + timedelta(days=offset),
                appointment_time="09:00",
                duration_minutes_snapshot=20,
                status="scheduled",
                created_at=now,
            )
            for offset in range(5)
        ]
    )
    db_session.commit()

    response = client.post(
        PATIENT_CONFIRMED_APPOINTMENTS,
        headers={**case["patient_headers"], "Idempotency-Key": uuid4().hex},
        json={**_create_body(case), "expected_settings_version": version},
    )

    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "booking_active_appointment_limit"
    assert db_session.query(Appointment).count() == 5
    assert db_session.query(PublicBookingRequest).count() == 0


@pytest.mark.integration
def test_confirmed_booking_ignores_terminal_and_past_same_day_appointments(
    client: TestClient, db_session: Session, public_booking_case, monkeypatch
):
    case = public_booking_case
    version = _enable_confirmed_mode(db_session)
    today = datetime.now(PUBLIC_BOOKING_TIMEZONE).date()
    local_now = datetime.combine(today, time(12), tzinfo=PUBLIC_BOOKING_TIMEZONE)
    _freeze_booking_clock(monkeypatch, local_now)
    for status, appointment_time in (
        ("completed", "11:00"),
        ("no_show", "11:20"),
        ("completed", "13:00"),
        ("scheduled", "11:40"),
        ("confirmed", "11:59"),
    ):
        db_session.add(
            Appointment(
                patient_id=case["patient"].id,
                doctor_id=case["doctor_id"],
                appointment_date=today,
                appointment_time=appointment_time,
                status=status,
                created_at=local_now.astimezone(UTC) - timedelta(days=1),
            )
        )
    db_session.commit()

    response = client.post(
        PATIENT_CONFIRMED_APPOINTMENTS,
        headers={**case["patient_headers"], "Idempotency-Key": uuid4().hex},
        json={**_create_body(case), "expected_settings_version": version},
    )

    assert response.status_code == 201, response.text
    assert db_session.query(Appointment).count() == 6


@pytest.mark.integration
def test_future_cap_counts_unknown_times_but_not_elapsed_same_day(
    db_session: Session, public_booking_case, monkeypatch
):
    case = public_booking_case
    today = datetime.now(PUBLIC_BOOKING_TIMEZONE).date()
    local_now = datetime.combine(today, time(12), tzinfo=PUBLIC_BOOKING_TIMEZONE)
    _freeze_booking_clock(monkeypatch, local_now)
    for status, appointment_time in (
        ("scheduled", "12:01"),
        ("pending", "12:20"),
        ("paid", "13:00"),
        ("confirmed", "23:59"),
        ("planned", "9:00"),
        ("scheduled", "12:00:00"),
    ):
        db_session.add(
            Appointment(
                patient_id=case["patient"].id,
                doctor_id=case["doctor_id"],
                appointment_date=today,
                appointment_time=appointment_time,
                status=status,
            )
        )
    db_session.commit()

    service = PublicBookingRequestService(db_session)
    service._require_active_future_appointment_limit(case["patient"].id)

    unknown = Appointment(
        patient_id=case["patient"].id,
        doctor_id=case["doctor_id"],
        appointment_date=today,
        appointment_time="invalid",
        status="scheduled",
    )
    db_session.add(unknown)
    db_session.commit()
    for value in ("invalid", None):
        unknown.appointment_time = value
        db_session.commit()
        with pytest.raises(PublicBookingRequestError) as exc_info:
            service._require_active_future_appointment_limit(case["patient"].id)
        assert exc_info.value.code == "booking_active_appointment_limit"


@pytest.mark.integration
def test_confirmed_public_booking_shares_the_per_patient_creation_rate_limit(
    client: TestClient,
    db_session: Session,
    public_booking_case,
):
    case = public_booking_case
    for hour in ("09:00", "09:20", "09:40", "10:00"):
        request_response = client.post(
            PATIENT_REQUESTS,
            headers={
                **case["patient_headers"],
                "Idempotency-Key": uuid4().hex,
            },
            json=_create_body(case, hour=hour),
        )
        assert request_response.status_code == 201, request_response.text

    now = datetime.now(UTC)
    db_session.add(
        Appointment(
            patient_id=case["patient"].id,
            doctor_id=case["doctor_id"],
            department_id=case["department_id"],
            appointment_date=case["date"],
            appointment_time="10:20",
            duration_minutes_snapshot=20,
            status="cancelled",
            created_at=now,
        )
    )
    db_session.commit()
    version = _enable_confirmed_mode(db_session)

    response = client.post(
        PATIENT_CONFIRMED_APPOINTMENTS,
        headers={**case["patient_headers"], "Idempotency-Key": uuid4().hex},
        json={**_create_body(case), "expected_settings_version": version},
    )

    assert response.status_code == 429, response.text
    assert response.json()["detail"]["code"] == "booking_request_rate_limited"
    assert response.headers["retry-after"] == "60"
    assert db_session.query(Appointment).count() == 1
    assert db_session.query(PublicBookingRequest).count() == 4


@pytest.mark.integration
def test_confirmed_requests_count_once_toward_patient_creation_rate_limit(
    client: TestClient, db_session: Session, public_booking_case, registrar_user
):
    case = public_booking_case
    registrar_token = mint_access_token(registrar_user)
    for hour in ("09:00", "09:20", "09:40"):
        created = client.post(
            PATIENT_REQUESTS,
            headers={**case["patient_headers"], "Idempotency-Key": uuid4().hex},
            json=_create_body(case, hour=hour),
        )
        assert created.status_code == 201, created.text
        confirmed = _confirm_request(client, created.json()["id"], registrar_token)
        assert confirmed.status_code == 200, confirmed.text

    for hour in ("10:00", "10:20"):
        created = client.post(
            PATIENT_REQUESTS,
            headers={**case["patient_headers"], "Idempotency-Key": uuid4().hex},
            json=_create_body(case, hour=hour),
        )
        assert created.status_code == 201, created.text

    limited = client.post(
        PATIENT_REQUESTS,
        headers={**case["patient_headers"], "Idempotency-Key": uuid4().hex},
        json=_create_body(case, hour="10:40"),
    )
    assert limited.status_code == 429, limited.text
    assert limited.json()["detail"]["code"] == "booking_request_rate_limited"
    assert db_session.query(PublicBookingRequest).count() == 5
    assert db_session.query(Appointment).count() == 3


@pytest.mark.integration
def test_old_request_confirmation_is_not_a_new_patient_creation(
    db_session: Session, public_booking_case
):
    case = public_booking_case
    now = datetime.now(UTC)
    linked = Appointment(
        patient_id=case["patient"].id,
        doctor_id=case["doctor_id"],
        appointment_date=case["date"],
        appointment_time="09:00",
        status="scheduled",
        created_at=now,
    )
    unlinked = Appointment(
        patient_id=case["patient"].id,
        doctor_id=case["doctor_id"],
        appointment_date=case["date"],
        appointment_time="09:20",
        status="cancelled",
        created_at=now,
    )
    db_session.add_all([linked, unlinked])
    db_session.flush()
    db_session.add(
        PublicBookingRequest(
            patient_id=case["patient"].id,
            doctor_id=case["doctor_id"],
            service_id=case["service"].id,
            appointment_id=linked.id,
            appointment_date=case["date"],
            appointment_time=time(9),
            status="confirmed",
            settings_version=1,
            version=1,
            created_at=now - timedelta(minutes=2),
        )
    )
    db_session.commit()

    count = PublicBookingRequestRepository(
        db_session
    ).count_patient_booking_creations_since(
        patient_id=case["patient"].id,
        created_since=now - timedelta(minutes=1),
    )
    assert count == 1


@pytest.mark.integration
def test_confirmed_public_booking_rejects_service_bound_to_another_department(
    client: TestClient,
    db_session: Session,
    public_booking_case,
):
    case = public_booking_case
    version = _enable_confirmed_mode(db_session)
    other_department = Department(
        key=f"public-request-other-{uuid4().hex[:12]}",
        name_ru="Другое отделение",
        name_uz="Boshqa bo'lim",
        active=True,
    )
    db_session.add(other_department)
    db_session.flush()
    db_session.add(
        DepartmentService(
            service_id=case["service"].id,
            department_id=other_department.id,
        )
    )
    db_session.commit()

    response = client.post(
        PATIENT_CONFIRMED_APPOINTMENTS,
        headers={**case["patient_headers"], "Idempotency-Key": uuid4().hex},
        json={**_create_body(case), "expected_settings_version": version},
    )

    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "public_booking_unavailable"
    assert response.json()["detail"]["code"] != "booking_time_unavailable"
    assert db_session.query(Appointment).count() == 0
    assert db_session.query(PublicBookingRequest).count() == 0


@pytest.mark.integration
@pytest.mark.asyncio
async def test_booking_notification_outbox_retries_without_duplicate_delivery(
    client: TestClient,
    db_session: Session,
    public_booking_case,
    registrar_user,
    monkeypatch: pytest.MonkeyPatch,
):
    case = public_booking_case
    original_notify = RegistrarNotificationService.notify_public_booking_request
    attempts = 0

    async def fail_once_then_deliver(self, **kwargs):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            return False
        return await original_notify(self, **kwargs)

    monkeypatch.setattr(
        RegistrarNotificationService,
        "notify_public_booking_request",
        fail_once_then_deliver,
    )

    response = client.post(
        PATIENT_REQUESTS,
        headers={
            **case["patient_headers"],
            "Idempotency-Key": uuid4().hex,
        },
        json=_create_body(case),
    )

    assert response.status_code == 201, response.text
    request_id = UUID(response.json()["id"])
    outbox_item = (
        db_session.query(PublicBookingRequestNotificationOutbox)
        .filter(PublicBookingRequestNotificationOutbox.request_id == request_id)
        .one()
    )
    assert outbox_item.attempt_count == 0
    assert outbox_item.completed_at is None
    assert outbox_item.last_error_code is None
    assert attempts == 0

    first_result = await PublicBookingRequestNotificationOutboxService(
        db_session
    ).process_due_batch()
    assert first_result == {
        "claimed": 1,
        "delivered": 0,
        "deferred": 1,
        "superseded": 0,
        "dead_lettered": 0,
    }
    db_session.refresh(outbox_item)
    assert outbox_item.attempt_count == 1
    assert outbox_item.last_error_code == "delivery_not_recorded"
    assert (
        db_session.query(NotificationEvent)
        .filter(NotificationEvent.entity_id == str(request_id))
        .count()
        == 0
    )

    outbox_item.next_attempt_at = datetime.now(UTC) - timedelta(seconds=1)
    db_session.commit()

    retry_result = await PublicBookingRequestNotificationOutboxService(
        db_session
    ).process_due_batch()

    assert retry_result == {
        "claimed": 1,
        "delivered": 1,
        "deferred": 0,
        "superseded": 0,
        "dead_lettered": 0,
    }
    db_session.refresh(outbox_item)
    assert outbox_item.attempt_count == 2
    assert outbox_item.completed_at is not None
    assert outbox_item.last_error_code is None
    assert attempts == 2

    repeated_result = await PublicBookingRequestNotificationOutboxService(
        db_session
    ).process_due_batch()
    assert repeated_result == {
        "claimed": 0,
        "delivered": 0,
        "deferred": 0,
        "superseded": 0,
        "dead_lettered": 0,
    }
    notification = (
        db_session.query(NotificationEvent)
        .filter(
            NotificationEvent.event_type == "public_booking_request_submitted",
            NotificationEvent.entity_id == str(request_id),
        )
        .one()
    )
    deliveries = (
        db_session.query(NotificationDelivery)
        .filter(NotificationDelivery.event_id == notification.id)
        .all()
    )
    assert [delivery.recipient_id for delivery in deliveries] == [registrar_user.id]


@pytest.mark.integration
@pytest.mark.asyncio
async def test_booking_notification_outbox_recovers_after_inbox_commit_before_ack(
    client: TestClient,
    db_session: Session,
    public_booking_case,
    registrar_user,
    monkeypatch: pytest.MonkeyPatch,
):
    case = public_booking_case
    original_mark_completed = (
        PublicBookingRequestNotificationOutboxService._mark_completed
    )
    acknowledgements = 0

    def fail_first_ack(self, claim: OutboxClaim, *, error_code=None):
        nonlocal acknowledgements
        acknowledgements += 1
        if acknowledgements == 1:
            raise RuntimeError("synthetic acknowledgement outage")
        return original_mark_completed(self, claim, error_code=error_code)

    monkeypatch.setattr(
        PublicBookingRequestNotificationOutboxService,
        "_mark_completed",
        fail_first_ack,
    )

    response = client.post(
        PATIENT_REQUESTS,
        headers={
            **case["patient_headers"],
            "Idempotency-Key": uuid4().hex,
        },
        json=_create_body(case),
    )

    assert response.status_code == 201, response.text
    request_id = UUID(response.json()["id"])
    outbox_item = (
        db_session.query(PublicBookingRequestNotificationOutbox)
        .filter(PublicBookingRequestNotificationOutbox.request_id == request_id)
        .one()
    )
    assert outbox_item.attempt_count == 0
    assert outbox_item.completed_at is None
    assert db_session.query(NotificationEvent).count() == 0
    first_result = await PublicBookingRequestNotificationOutboxService(
        db_session
    ).process_due_batch()
    assert first_result == {
        "claimed": 1,
        "delivered": 0,
        "deferred": 1,
        "superseded": 0,
        "dead_lettered": 0,
    }
    db_session.refresh(outbox_item)
    assert outbox_item.attempt_count == 1
    assert outbox_item.completed_at is None
    assert outbox_item.lease_expires_at is not None
    assert (
        db_session.query(NotificationEvent)
        .filter(
            NotificationEvent.event_type == "public_booking_request_submitted",
            NotificationEvent.entity_id == str(request_id),
        )
        .count()
        == 1
    )
    assert (
        db_session.query(NotificationDelivery)
        .join(NotificationEvent)
        .filter(NotificationEvent.entity_id == str(request_id))
        .count()
        == 1
    )

    # Model a worker restart after the canonical inbox transaction committed
    # but before the outbox acknowledgment could be persisted.
    outbox_item.next_attempt_at = datetime.now(UTC) - timedelta(seconds=1)
    outbox_item.lease_expires_at = datetime.now(UTC) - timedelta(seconds=1)
    db_session.commit()

    retry_result = await PublicBookingRequestNotificationOutboxService(
        db_session
    ).process_due_batch()

    assert retry_result == {
        "claimed": 1,
        "delivered": 1,
        "deferred": 0,
        "superseded": 0,
        "dead_lettered": 0,
    }
    db_session.refresh(outbox_item)
    assert outbox_item.attempt_count == 2
    assert outbox_item.completed_at is not None
    assert acknowledgements == 2
    assert (
        db_session.query(NotificationEvent)
        .filter(
            NotificationEvent.event_type == "public_booking_request_submitted",
            NotificationEvent.entity_id == str(request_id),
        )
        .count()
        == 1
    )
    assert (
        db_session.query(NotificationDelivery)
        .join(NotificationEvent)
        .filter(NotificationEvent.entity_id == str(request_id))
        .count()
        == 1
    )


@pytest.mark.integration
@pytest.mark.asyncio
async def test_stale_worker_cannot_clear_reclaimed_outbox_lease(
    client: TestClient,
    db_session: Session,
    public_booking_case,
):
    case = public_booking_case
    response = client.post(
        PATIENT_REQUESTS,
        headers={
            **case["patient_headers"],
            "Idempotency-Key": uuid4().hex,
        },
        json=_create_body(case),
    )
    assert response.status_code == 201, response.text
    request_id = UUID(response.json()["id"])
    outbox_item = (
        db_session.query(PublicBookingRequestNotificationOutbox)
        .filter(PublicBookingRequestNotificationOutbox.request_id == request_id)
        .one()
    )

    first_worker = PublicBookingRequestNotificationOutboxService(db_session)
    first_claims = first_worker._claim_due(
        limit=1,
        request_id=request_id,
        request_version=1,
    )
    assert len(first_claims) == 1
    stale_claim = first_claims[0]

    # Model the first worker pausing past its lease while a second worker
    # re-claims the row: attempt_count becomes the claim generation.
    outbox_item.next_attempt_at = datetime.now(UTC) - timedelta(seconds=1)
    outbox_item.lease_expires_at = datetime.now(UTC) - timedelta(seconds=1)
    db_session.commit()

    second_worker = PublicBookingRequestNotificationOutboxService(db_session)
    second_claims = second_worker._claim_due(
        limit=1,
        request_id=request_id,
        request_version=1,
    )
    assert len(second_claims) == 1
    fresh_claim = second_claims[0]
    assert fresh_claim.attempt_count == stale_claim.attempt_count + 1

    # A stale deferral must not release the second worker's live lease.
    assert first_worker._defer(stale_claim, error_code="stale_worker") is None
    db_session.refresh(outbox_item)
    assert outbox_item.completed_at is None
    assert outbox_item.lease_expires_at is not None
    assert outbox_item.last_error_code is None

    # Nor may a stale completion acknowledge the re-claimed row.
    assert first_worker._mark_completed(stale_claim) is False
    db_session.refresh(outbox_item)
    assert outbox_item.completed_at is None
    assert outbox_item.lease_expires_at is not None

    # The current lease owner can still complete.
    assert second_worker._mark_completed(fresh_claim) is True
    db_session.refresh(outbox_item)
    assert outbox_item.completed_at is not None
    assert outbox_item.lease_expires_at is None


@pytest.mark.integration
def test_patient_request_creation_is_limited_per_patient(
    client: TestClient, db_session: Session, public_booking_case
):
    case = public_booking_case
    for minute in (0, 20, 40, 60, 80):
        hour = 9 + minute // 60
        minute_of_hour = minute % 60
        response = client.post(
            PATIENT_REQUESTS,
            headers={
                **case["patient_headers"],
                "Idempotency-Key": uuid4().hex,
            },
            json=_create_body(
                case,
                hour=f"{hour:02d}:{minute_of_hour:02d}",
            ),
        )
        assert response.status_code == 201, response.text

    limited = client.post(
        PATIENT_REQUESTS,
        headers={
            **case["patient_headers"],
            "Idempotency-Key": uuid4().hex,
        },
        json=_create_body(case, hour="10:40"),
    )

    assert limited.status_code == 429, limited.text
    assert limited.json()["detail"]["code"] == "booking_request_rate_limited"
    assert limited.headers["retry-after"] == "60"
    assert db_session.query(PublicBookingRequest).count() == 5
    assert db_session.query(Appointment).count() == 0


@pytest.mark.integration
@pytest.mark.asyncio
async def test_staff_can_ask_for_new_time_and_patient_resubmits_same_request(
    client: TestClient, db_session: Session, public_booking_case, registrar_user
):
    case = public_booking_case
    idempotency_key = uuid4().hex
    created = client.post(
        PATIENT_REQUESTS,
        headers={
            **case["patient_headers"],
            "Idempotency-Key": idempotency_key,
        },
        json=_create_body(case),
    )
    assert created.status_code == 201, created.text
    second_created = client.post(
        PATIENT_REQUESTS,
        headers={
            **case["patient_headers"],
            "Idempotency-Key": uuid4().hex,
        },
        json=_create_body(case, hour="10:40"),
    )
    assert second_created.status_code == 201, second_created.text

    registrar_token = mint_access_token(registrar_user)

    staff_list = client.get(
        STAFF_REQUESTS,
        headers={"Authorization": f"Bearer {registrar_token}"},
    )
    assert staff_list.status_code == 200, staff_list.text
    assert len(staff_list.json()["items"]) == 2
    assert {row["source_channel"] for row in staff_list.json()["items"]} == {
        "patient_portal"
    }
    request_id = created.json()["id"]
    audited = (
        db_session.query(PatientAccessAuditLog)
        .filter(
            PatientAccessAuditLog.resource_type == "public_booking_request",
            PatientAccessAuditLog.action == "view",
        )
        .all()
    )
    assert {row.resource_id for row in audited} == {
        request_id,
        second_created.json()["id"],
    }
    assert all(row.subject_patient_id == case["patient"].id for row in audited)
    needs_new_time = _request_new_time(client, request_id, registrar_token)
    assert needs_new_time.status_code == 200, needs_new_time.text
    assert needs_new_time.json()["status"] == "needs_new_time"
    assert needs_new_time.json()["source_channel"] == "patient_portal"
    assert len(needs_new_time.json()["history"]) == 2
    duplicate_while_waiting = client.post(
        PATIENT_REQUESTS,
        headers={
            **case["patient_headers"],
            "Idempotency-Key": uuid4().hex,
        },
        json=_create_body(case),
    )
    assert duplicate_while_waiting.status_code == 409
    assert (
        duplicate_while_waiting.json()["detail"]["code"] == "booking_request_duplicate"
    )

    unchanged = client.post(
        f"{PATIENT_REQUESTS}/{request_id}/resubmit",
        headers={
            **case["patient_headers"],
            "Idempotency-Key": uuid4().hex,
        },
        json={
            "expected_version": 2,
            "appointment_date": case["date"].isoformat(),
            "appointment_time": "09:00",
            "expected_settings_version": 1,
        },
    )
    assert unchanged.status_code == 409
    assert unchanged.json()["detail"]["code"] == "booking_time_unavailable"

    # Simulate the registrar finding a new conflict after the first request.
    db_session.add(
        Appointment(
            patient_id=case["patient"].id,
            doctor_id=case["doctor_id"],
            appointment_date=case["date"],
            appointment_time="09:00",
            duration_minutes_snapshot=20,
            status="scheduled",
        )
    )
    db_session.flush()

    resubmitted = client.post(
        f"{PATIENT_REQUESTS}/{request_id}/resubmit",
        headers={
            **case["patient_headers"],
            "Idempotency-Key": idempotency_key,
        },
        json={
            "expected_version": 2,
            "appointment_date": case["date"].isoformat(),
            "appointment_time": "09:20",
            "expected_settings_version": 1,
        },
    )
    assert resubmitted.status_code == 200, resubmitted.text
    assert resubmitted.json()["status"] == "pending"
    assert resubmitted.json()["appointment_time"] == "09:20:00"
    assert "source_channel" not in resubmitted.json()
    assert (
        db_session.get(PublicBookingRequest, UUID(request_id)).source_channel
        == "patient_portal"
    )
    assert [item["event_type"] for item in resubmitted.json()["history"]] == [
        "submitted",
        "staff_requested_new_time",
        "resubmitted",
    ]
    assert db_session.query(PublicBookingRequest).count() == 2
    assert db_session.query(Appointment).count() == 1
    notification_result = await PublicBookingRequestNotificationOutboxService(
        db_session
    ).process_due_batch()
    assert notification_result == {
        "claimed": 3,
        "delivered": 2,
        "deferred": 0,
        "superseded": 1,
        "dead_lettered": 0,
    }
    request_notifications = (
        db_session.query(NotificationEvent)
        .filter(NotificationEvent.entity_id == request_id)
        .order_by(NotificationEvent.id)
        .all()
    )
    # NOTIFYPBROUTSTALE-BE-001: the version-1 submitted event was superseded
    # by the resubmit; only the current version-3 event reaches the inbox.
    assert [event.event_type for event in request_notifications] == [
        "public_booking_request_resubmitted",
    ]
    assert all(
        event.entity_type == "public_booking_request"
        and event.deep_link == "/registrar/booking-requests"
        and "Синтетический пациент" not in event.message
        for event in request_notifications
    )
    request_notification_deliveries = (
        db_session.query(NotificationDelivery)
        .filter(
            NotificationDelivery.event_id.in_(
                [event.id for event in request_notifications]
            )
        )
        .all()
    )
    assert {delivery.recipient_id for delivery in request_notification_deliveries} == {
        registrar_user.id
    }
    assert len(request_notification_deliveries) == 1
    request_outbox = (
        db_session.query(PublicBookingRequestNotificationOutbox)
        .filter(PublicBookingRequestNotificationOutbox.request_id == UUID(request_id))
        .order_by(PublicBookingRequestNotificationOutbox.request_version)
        .all()
    )
    assert [item.event_type for item in request_outbox] == [
        "public_booking_request_submitted",
        "public_booking_request_resubmitted",
    ]
    assert [item.request_version for item in request_outbox] == [1, 3]
    assert all(item.completed_at is not None for item in request_outbox)
    assert [item.last_error_code for item in request_outbox] == ["superseded", None]

    rejected = client.post(
        f"{STAFF_REQUESTS}/{request_id}/reject",
        headers={"Authorization": f"Bearer {registrar_token}"},
        json={"expected_version": 3},
    )
    assert rejected.status_code == 200, rejected.text
    assert rejected.json()["status"] == "rejected"
    assert len(rejected.json()["history"]) == 4
    released_slot = client.post(
        PATIENT_REQUESTS,
        headers={
            **case["patient_headers"],
            "Idempotency-Key": uuid4().hex,
        },
        json=_create_body(case, hour="09:20"),
    )
    assert released_slot.status_code == 201, released_slot.text
    assert db_session.query(PublicBookingRequest).count() == 3


@pytest.mark.integration
def test_staff_confirmation_creates_regular_appointment_after_settings_change(
    client: TestClient,
    db_session: Session,
    public_booking_case,
    registrar_user,
):
    case = public_booking_case
    created = client.post(
        PATIENT_REQUESTS,
        headers={
            **case["patient_headers"],
            "Idempotency-Key": uuid4().hex,
        },
        json=_create_body(case),
    )
    assert created.status_code == 201, created.text

    # Disabling the intake channel and changing its mode applies to new
    # submissions; it does not invalidate an already-submitted request.
    settings = (
        db_session.query(ClinicSettings)
        .filter(ClinicSettings.key == "public_booking_settings")
        .one()
    )
    settings.value = {
        **settings.value,
        "version": 2,
        "is_enabled": False,
        "mode": "confirmed_appointment",
    }
    db_session.commit()

    registrar_token = mint_access_token(registrar_user)
    patient_denied = client.post(
        f"{STAFF_REQUESTS}/{created.json()['id']}/confirm",
        headers=case["patient_headers"],
        json={"expected_version": 1},
    )
    assert patient_denied.status_code == 403

    confirmed = _confirm_request(client, created.json()["id"], registrar_token)

    assert confirmed.status_code == 200, confirmed.text
    payload = confirmed.json()
    assert payload["status"] == "confirmed"
    assert payload["appointment_id"] is not None
    assert [event["event_type"] for event in payload["history"]] == [
        "submitted",
        "confirmed",
    ]
    assert confirmed.headers["cache-control"] == "no-store"

    appointment = db_session.query(Appointment).one()
    assert appointment.id == payload["appointment_id"]
    assert appointment.patient_id == case["patient"].id
    assert appointment.doctor_id == case["doctor_id"]
    assert appointment.department_id == case["department_id"]
    assert appointment.appointment_date == case["date"]
    assert appointment.appointment_time == "09:00"
    assert appointment.duration_minutes_snapshot == 20
    assert appointment.status == "scheduled"

    patient_requests = client.get(
        PATIENT_REQUESTS,
        headers=case["patient_headers"],
    )
    assert patient_requests.status_code == 200, patient_requests.text
    patient_item = patient_requests.json()["items"][0]
    assert patient_item["status"] == "confirmed"
    assert patient_item["appointment_id"] == appointment.id

    replay = _confirm_request(client, created.json()["id"], registrar_token)
    assert replay.status_code == 409
    assert replay.json()["detail"]["code"] == "booking_request_version_conflict"
    assert db_session.query(Appointment).count() == 1

    audit = (
        db_session.query(PatientAccessAuditLog)
        .filter(
            PatientAccessAuditLog.resource_type == "public_booking_request",
            PatientAccessAuditLog.resource_id == created.json()["id"],
            PatientAccessAuditLog.action == "confirm",
        )
        .one()
    )
    assert audit.subject_patient_id == case["patient"].id


@pytest.mark.integration
def test_confirmation_moves_unavailable_time_to_needs_new_time_then_confirms(
    client: TestClient,
    db_session: Session,
    public_booking_case,
    registrar_user,
):
    case = public_booking_case
    created = client.post(
        PATIENT_REQUESTS,
        headers={
            **case["patient_headers"],
            "Idempotency-Key": uuid4().hex,
        },
        json=_create_body(case),
    )
    assert created.status_code == 201, created.text

    db_session.add(
        Appointment(
            patient_id=case["patient"].id,
            doctor_id=case["doctor_id"],
            department_id=case["department_id"],
            appointment_date=case["date"],
            appointment_time="09:00",
            duration_minutes_snapshot=20,
            status="scheduled",
        )
    )
    db_session.flush()

    registrar_token = mint_access_token(registrar_user)
    unavailable = _confirm_request(client, created.json()["id"], registrar_token)
    assert unavailable.status_code == 200, unavailable.text
    assert unavailable.json()["status"] == "needs_new_time"
    assert unavailable.json()["appointment_id"] is None
    assert unavailable.json()["history"][-1]["event_type"] == (
        "confirmation_slot_unavailable"
    )
    assert db_session.query(Appointment).count() == 1

    resubmitted = client.post(
        f"{PATIENT_REQUESTS}/{created.json()['id']}/resubmit",
        headers={
            **case["patient_headers"],
            "Idempotency-Key": uuid4().hex,
        },
        json={
            "expected_version": 2,
            "appointment_date": case["date"].isoformat(),
            "appointment_time": "09:20",
            "expected_settings_version": 1,
        },
    )
    assert resubmitted.status_code == 200, resubmitted.text
    assert resubmitted.json()["status"] == "pending"

    confirmed = _confirm_request(
        client, created.json()["id"], registrar_token, version=3
    )
    assert confirmed.status_code == 200, confirmed.text
    assert confirmed.json()["status"] == "confirmed"
    assert confirmed.json()["appointment_time"] == "09:20:00"
    assert confirmed.json()["appointment_id"] is not None
    assert db_session.query(Appointment).count() == 2


@pytest.mark.integration
def test_confirmation_failure_rolls_back_appointment_and_request_transition(
    client: TestClient,
    db_session: Session,
    public_booking_case,
    registrar_user,
    monkeypatch,
):
    case = public_booking_case
    created = client.post(
        PATIENT_REQUESTS,
        headers={
            **case["patient_headers"],
            "Idempotency-Key": uuid4().hex,
        },
        json=_create_body(case),
    )
    assert created.status_code == 201, created.text

    service = PublicBookingRequestService(db_session)
    add_event = service._add_event

    def fail_after_appointment_flush(**kwargs):
        if kwargs["event_type"] == "confirmed":
            raise RuntimeError("synthetic confirmation rollback")
        add_event(**kwargs)

    monkeypatch.setattr(service, "_add_event", fail_after_appointment_flush)
    with pytest.raises(RuntimeError, match="synthetic confirmation rollback"):
        service.confirm_for_staff(
            request_id=UUID(created.json()["id"]),
            actor_user_id=case["patient_user_id"],
            expected_version=1,
        )

    db_session.expire_all()
    request = (
        db_session.query(PublicBookingRequest)
        .filter(PublicBookingRequest.id == UUID(created.json()["id"]))
        .one()
    )
    assert request.status == "pending"
    assert request.appointment_id is None
    assert db_session.query(Appointment).count() == 0


@pytest.mark.integration
def test_patient_can_withdraw_own_request_but_another_patient_cannot(
    client: TestClient,
    db_session: Session,
    public_booking_case,
):
    case = public_booking_case
    idempotency_key = uuid4().hex
    created = client.post(
        PATIENT_REQUESTS,
        headers={
            **case["patient_headers"],
            "Idempotency-Key": idempotency_key,
        },
        json=_create_body(case),
    )
    assert created.status_code == 201, created.text

    other_user = User(
        username=f"other-patient-{uuid4().hex[:12]}",
        hashed_password="not-used-in-this-test",
        role="Patient",
        is_active=True,
    )
    db_session.add(other_user)
    db_session.flush()
    other_patient = Patient(
        first_name="Синтетический",
        last_name="Пациент",
        phone=f"+9989{uuid4().int % 100000000:08d}",
    )
    db_session.add(other_patient)
    db_session.flush()
    other_patient.user_id = other_user.id
    db_session.flush()
    other_headers = {"Authorization": f"Bearer {mint_access_token(other_user)}"}

    other_list = client.get(PATIENT_REQUESTS, headers=other_headers)
    assert other_list.status_code == 200
    assert all(
        item["id"] != created.json()["id"] for item in other_list.json()["items"]
    )

    denied = client.post(
        f"{PATIENT_REQUESTS}/{created.json()['id']}/withdraw",
        headers=other_headers,
        json={"expected_version": 1},
    )
    assert denied.status_code == 404
    assert denied.json()["detail"]["code"] == "booking_request_not_found"

    withdrawn = client.post(
        f"{PATIENT_REQUESTS}/{created.json()['id']}/withdraw",
        headers=case["patient_headers"],
        json={"expected_version": 1},
    )
    assert withdrawn.status_code == 200, withdrawn.text
    assert withdrawn.json()["status"] == "withdrawn"
    assert [item["event_type"] for item in withdrawn.json()["history"]] == [
        "submitted",
        "withdrawn",
    ]


@pytest.mark.integration
def test_unlinked_patient_gets_the_declared_profile_required_response(
    client: TestClient, db_session: Session, public_booking_case
):
    user = User(
        username=f"unlinked-public-patient-{uuid4().hex[:12]}",
        hashed_password="not-used-in-this-test",
        role="Patient",
        is_active=True,
    )
    db_session.add(user)
    db_session.flush()

    response = client.post(
        PATIENT_REQUESTS,
        headers={
            "Authorization": f"Bearer {mint_access_token(user)}",
            "Idempotency-Key": uuid4().hex,
        },
        json=_create_body(public_booking_case),
    )

    assert response.status_code == 404
    assert response.json()["detail"]["reason"] == "patient_profile_required"


@pytest.mark.integration
def test_public_booking_request_openapi_routes_and_idempotency_contract(
    client: TestClient,
):
    response = client.get("/openapi.json")
    assert response.status_code == 200
    schema = response.json()
    patient_output = schema["components"]["schemas"]["PublicBookingRequestOut"]
    staff_output = schema["components"]["schemas"]["PublicBookingRequestPatientOut"]
    create_input = schema["components"]["schemas"]["PublicBookingRequestCreate"]
    mini_app_output = schema["components"]["schemas"]["PublicBookingRequestMiniAppOut"]
    display_fields = {"service_name_ru", "service_name_uz", "doctor_display_name"}
    assert display_fields <= patient_output["properties"].keys()
    assert not display_fields.intersection(patient_output.get("required", []))
    assert "source_channel" in staff_output["properties"]
    assert "source_channel" not in staff_output.get("required", [])
    assert "source_channel" not in create_input["properties"]
    assert "source_channel" not in patient_output["properties"]
    assert "source_channel" not in mini_app_output["properties"]
    create = schema["paths"][PATIENT_REQUESTS]["post"]
    confirmed_create = schema["paths"][PATIENT_CONFIRMED_APPOINTMENTS]["post"]
    resubmit = schema["paths"][f"{PATIENT_REQUESTS}/{{request_id}}/resubmit"]["post"]
    staff_list = schema["paths"][STAFF_REQUESTS]["get"]
    confirm = schema["paths"][f"{STAFF_REQUESTS}/{{request_id}}/confirm"]["post"]

    assert create["operationId"] == "patient_create_public_booking_request"
    assert confirmed_create["operationId"] == (
        "patient_create_confirmed_public_booking_appointment"
    )
    assert "201" in confirmed_create["responses"]
    assert "409" in confirmed_create["responses"]
    assert "Idempotency-Key" in {
        parameter["name"] for parameter in confirmed_create["parameters"]
    }
    confirmed_schema = confirmed_create["responses"]["201"]["content"][
        "application/json"
    ]["schema"]["$ref"]
    assert confirmed_schema.endswith("PatientConfirmedPublicBookingOut")
    assert "429" in confirmed_create["responses"]
    assert confirmed_create["responses"]["429"]["content"]["application/json"][
        "schema"
    ]["$ref"].endswith("PublicBookingRequestErrorOut")
    assert resubmit["operationId"] == "patient_resubmit_public_booking_request"
    assert staff_list["operationId"] == "staff_list_public_booking_requests"
    assert confirm["operationId"] == "staff_confirm_public_booking_request"
    assert "200" in confirm["responses"]
    assert "409" in confirm["responses"]
    assert "Idempotency-Key" in {
        parameter["name"] for parameter in create["parameters"]
    }
    assert "201" in create["responses"]
    assert "409" in create["responses"]
    assert "429" in create["responses"]
    assert create["responses"]["429"]["content"]["application/json"]["schema"][
        "$ref"
    ].endswith("PublicBookingRequestErrorOut")
    error_codes = set(
        schema["components"]["schemas"]["PublicBookingRequestErrorDetail"][
            "properties"
        ]["code"]["enum"]
    )
    assert {
        "booking_request_duplicate",
        "booking_request_rate_limited",
        "booking_active_appointment_limit",
        "booking_request_unavailable",
    } <= error_codes
    not_found_schema = create["responses"]["404"]["content"]["application/json"][
        "schema"
    ]
    assert {"anyOf", "oneOf"}.intersection(not_found_schema)
    assert staff_list.get("security") or schema.get("security")


@pytest.mark.integration
def test_patient_request_names_survive_unpublication_and_handle_unlinked_doctor(
    client: TestClient, db_session: Session, public_booking_case
):
    case = public_booking_case
    created = client.post(
        PATIENT_REQUESTS,
        headers={**case["patient_headers"], "Idempotency-Key": uuid4().hex},
        json=_create_body(case),
    )
    assert created.status_code == 201, created.text
    assert created.json()["service_name_ru"] == "Cardiology consultation"
    assert created.json()["service_name_uz"] == "Kardiolog maslahati"
    assert created.json()["doctor_display_name"] == "Синтетический врач"

    case["service"].show_on_website = False
    case["doctor"].show_on_website = False
    db_session.flush()
    listed = client.get(PATIENT_REQUESTS, headers=case["patient_headers"])
    assert listed.status_code == 200, listed.text
    item = next(
        item for item in listed.json()["items"] if item["id"] == created.json()["id"]
    )
    assert item["service_name_ru"] == "Cardiology consultation"
    assert item["service_name_uz"] == "Kardiolog maslahati"
    assert item["doctor_display_name"] == "Синтетический врач"

    case["doctor"].user_id = None
    db_session.flush()
    db_session.expire_all()
    listed = client.get(PATIENT_REQUESTS, headers=case["patient_headers"])
    assert listed.status_code == 200, listed.text
    item = next(
        item for item in listed.json()["items"] if item["id"] == created.json()["id"]
    )
    assert item["doctor_display_name"] is None


def _seed_dead_letter(
    db_session: Session, case
) -> PublicBookingRequestNotificationOutbox:
    request = PublicBookingRequest(
        patient_id=case["patient"].id,
        service_id=case["service"].id,
        doctor_id=case["doctor_id"],
        appointment_date=case["date"],
        appointment_time=time(9, 0),
        status="withdrawn",
        settings_version=1,
        version=2,
    )
    db_session.add(request)
    db_session.flush()
    item = PublicBookingRequestNotificationOutbox(
        request_id=request.id,
        request_version=1,
        event_type="public_booking_request_submitted",
        attempt_count=20,
        next_attempt_at=datetime.now(UTC) - timedelta(seconds=1),
        dead_lettered_at=datetime.now(UTC),
        last_error_code="RuntimeError",
    )
    db_session.add(item)
    db_session.commit()
    return item


def test_admin_lists_and_replays_dead_lettered_notifications(
    client: TestClient,
    db_session: Session,
    public_booking_case,
    admin_auth_headers,
    registrar_user,
):
    item = _seed_dead_letter(db_session, public_booking_case)
    dead_letters = f"{STAFF_REQUESTS}/notification-outbox/dead-letters"

    registrar_headers = {"Authorization": f"Bearer {mint_access_token(registrar_user)}"}
    denied = client.get(dead_letters, headers=registrar_headers)
    assert denied.status_code == 403

    listing = client.get(dead_letters, headers=admin_auth_headers)
    assert listing.status_code == 200
    items = listing.json()["items"]
    assert [entry["id"] for entry in items] == [item.id]
    assert items[0]["last_error_code"] is not None

    replayed = client.post(
        f"{dead_letters}/{item.id}/replay", headers=admin_auth_headers
    )
    assert replayed.status_code == 200
    assert replayed.json()["attempt_count"] == 0
    assert replayed.json()["dead_lettered_at"] is None

    repeated = client.post(
        f"{dead_letters}/{item.id}/replay", headers=admin_auth_headers
    )
    assert repeated.status_code == 404
