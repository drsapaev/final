from __future__ import annotations

import hashlib
import hmac
import json
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlencode, urlsplit

import pytest
from sqlalchemy import func

from app.api.v1.endpoints import admin_telegram, telegram_webhook
from app.models.appointment import Appointment
from app.models.audit import AuditLog
from app.models.department import Department
from app.models.lab import (
    LabReportInstance,
    LabReportTemplate,
    LabReportTemplateVersion,
)
from app.models.online_queue import OnlineQueueEntry
from app.models.patient import Patient
from app.models.payment import Payment
from app.models.telegram_config import (
    TelegramConfig,
    TelegramMessage,
    TelegramPatientFormSubmission,
    TelegramStaffLinkToken,
    TelegramUser,
)
from app.models.visit import Visit
from app.schemas.notifications import SendMessageRequest
from app.services import telegram_bot
from app.services.telegram_templates import TelegramTemplatesService
from app.services.visit_confirmation_service import (
    build_telegram_ticket_start_token,
    parse_telegram_ticket_start_token,
)


class FakeTelegramBotService:
    def __init__(self, active: bool = True):
        self.active = active
        self.initialize = AsyncMock(return_value=True)
        self.process_webhook_update = AsyncMock(return_value=None)
        self._send_message = AsyncMock(return_value=True)
        self._send_document = AsyncMock(return_value=(True, 77, None))
        self.bot_token = "bot-token"
        self.webhook_url = "https://example.com/webhook"


MINI_APP_BOT_TOKEN = "123456:test-mini-app-token"


def _signed_mini_app_init_data(
    telegram_id: int,
    *,
    bot_token: str = MINI_APP_BOT_TOKEN,
    auth_date: datetime | None = None,
) -> str:
    checked_at = auth_date or datetime.now(UTC)
    params = {
        "auth_date": str(int(checked_at.timestamp())),
        "query_id": "AAEAAAE",
        "user": json.dumps({"id": telegram_id}, separators=(",", ":")),
    }
    data_check_string = "\n".join(
        f"{key}={value}" for key, value in sorted(params.items())
    )
    secret_key = hmac.new(
        b"WebAppData",
        bot_token.encode("utf-8"),
        hashlib.sha256,
    ).digest()
    payload_hash = hmac.new(
        secret_key,
        data_check_string.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return urlencode({**params, "hash": payload_hash})


@pytest.fixture(autouse=True)
def _deterministic_bot_identity(monkeypatch):
    """The webhook endpoint resolves the bot identity before claiming;
    tests must not depend on the real getMe (round 24-26)."""
    from app.services import telegram_webhook_dedup as dedup_module

    async def fake_resolve(token):
        return dedup_module.ledger_bot_identity(token)

    monkeypatch.setattr(
        dedup_module,
        "resolve_ledger_bot_identity",
        fake_resolve,
    )


def _add_mini_app_telegram_config(db_session) -> None:
    db_session.add(TelegramConfig(bot_token=MINI_APP_BOT_TOKEN, active=True))
    db_session.commit()


def _future_mini_app_appointment_date() -> date:
    return date.today() + timedelta(days=1)


def _seed_department(db_session, *, key: str = "cardio", active: bool = True):
    """Round-11 parity tests need a canonical Department row (unique `key`)."""
    row = db_session.query(Department).filter(Department.key == key).first()
    if not row:
        row = Department(
            key=key,
            name_ru="Кардиология" if key == "cardio" else key,
            name_uz="Kardiologiya" if key == "cardio" else key,
            active=active,
        )
        db_session.add(row)
        db_session.commit()
        db_session.refresh(row)
    elif row.active != active:
        row.active = active
        db_session.commit()
        db_session.refresh(row)
    return row


def _bind_doctor_department(db_session, doctor, department) -> None:
    doctor.department_id = department.id
    db_session.commit()
    db_session.refresh(doctor)


def _link_patient_to_chat(
    db_session,
    *,
    chat_id: int,
    patient_id: int,
    language_code: str = "ru",
) -> TelegramUser:
    telegram_user = TelegramUser(
        chat_id=chat_id,
        patient_id=patient_id,
        username="patient_chat",
        first_name="Patient",
        language_code=language_code,
        notifications_enabled=True,
        appointment_reminders=True,
        lab_notifications=True,
        active=True,
        blocked=False,
    )
    db_session.add(telegram_user)
    db_session.commit()
    db_session.refresh(telegram_user)
    return telegram_user


def _seed_ticket_qr(db_session, visit) -> str:
    token = build_telegram_ticket_start_token(
        expires_at=datetime.now(UTC) + timedelta(minutes=5),
    )
    parsed = parse_telegram_ticket_start_token(token)
    assert parsed is not None
    visit.confirmation_token = parsed["token_hash"]
    visit.confirmation_expires_at = parsed["expires_at"]
    db_session.commit()
    return token


@pytest.fixture
def qr_test_visit(db_session):
    # Earlier tests can leave a Telegram profile referencing a recycled chart
    # ID in the shared unit-test database. Start with a fresh synthetic chart.
    patient_id = 1 + max(
        db_session.query(func.max(Patient.id)).scalar() or 0,
        db_session.query(func.max(TelegramUser.patient_id)).scalar() or 0,
    )
    patient = Patient(
        id=patient_id,
        first_name="SYNTHETIC",
        last_name="QR fixture",
        phone="+998000000000",
    )
    visit = Visit(
        patient=patient,
        status="pending_confirmation",
        confirmation_channel="telegram",
    )
    db_session.add(visit)
    db_session.commit()
    return visit


@pytest.fixture
def qr_test_chat_id(db_session) -> int:
    return 1 + max(
        8000,
        db_session.query(func.max(TelegramUser.chat_id)).scalar() or 0,
        db_session.query(func.max(TelegramMessage.chat_id)).scalar() or 0,
    )


def _published_booking_service(db_session, *, name: str, slug: str):
    from app.models.service import Service

    row = Service(
        name=name,
        name_uz=f"Uz {name}",
        description_ru="Опубликованная услуга.",
        description_uz="Ommaviy xizmat.",
        slug=slug,
        duration_minutes=30,
        active=True,
        show_on_website=True,
        requires_doctor=True,
        department_key="cardio",
    )
    db_session.add(row)
    db_session.flush()
    return row


def _store_booking_service_allowlist(db_session, service_ids: list[int]) -> None:
    from app.models.clinic import ClinicSettings

    db_session.add(
        ClinicSettings(
            key="public_booking_settings",
            category="booking_settings",
            value={
                "version": 1,
                "is_enabled": False,
                "mode": None,
                "booking_horizon_days": None,
                "service_ids": service_ids,
                "doctor_ids": [],
            },
        )
    )
    db_session.commit()


def _reply_keyboard_texts(reply_markup):
    return [
        button["text"] for row in reply_markup.get("keyboard", []) for button in row
    ]


def _expected_onboarding_menu(language: str) -> dict:
    contact, clinic = (
        ("📱 Telefon raqamni ulashish", "☎️ Klinika")
        if language == "uz-Latn"
        else ("📱 Поделиться номером", "☎️ Клиника")
    )
    return {
        "keyboard": [[{"text": contact, "request_contact": True}], [{"text": clinic}]],
        "resize_keyboard": True,
        "one_time_keyboard": False,
    }


def _create_lab_report_instance(
    db_session,
    *,
    patient_id: int,
    template: LabReportTemplate,
    version: LabReportTemplateVersion,
    status_value: str,
    created_at: datetime,
) -> LabReportInstance:
    instance = LabReportInstance(
        patient_id=patient_id,
        template_id=template.id,
        template_version_id=version.id,
        status=status_value,
        patient_snapshot={},
        branding_snapshot={},
        signer_snapshot={},
        created_at=created_at,
        finalized_at=created_at if status_value == "FINALIZED" else None,
        printed_at=created_at if status_value == "PRINTED" else None,
    )
    db_session.add(instance)
    db_session.flush()
    return instance


def _assert_staff_link_rejection_audit(
    audit_log: AuditLog | None, *, chat_id: int, update_id: int, reason: str
) -> None:
    assert audit_log is not None
    payload = audit_log.payload
    timestamp = payload["timestamp"]
    assert datetime.fromisoformat(timestamp).utcoffset() == timedelta(0)
    digest = hashlib.sha256(f"staff-telegram-chat:{chat_id}".encode()).hexdigest()
    chat_reference = f"telegram_chat:{digest[:24]}"
    assert payload == {
        "actor_role": None,
        "telegram_user_id_hash": chat_reference,
        "action_key": "staff_link_token_rejected",
        "target_type": "telegram_user",
        "target_reference_hash": chat_reference,
        "result": "rejected",
        "timestamp": timestamp,
        "request_id": f"telegram-update:{update_id}",
        "reason": reason,
    }


@pytest.mark.unit
class TestTelegramWebhookSecurity:
    def test_admin_webhook_info_response_hides_raw_telegram_payload(
        self, db_session, monkeypatch
    ):
        db_session.add(
            TelegramConfig(
                bot_token="bot-token",
                webhook_secret="topsecret",
                active=True,
            )
        )
        db_session.commit()

        class FakeResponse:
            status_code = 200

            def json(self):
                return {
                    "ok": True,
                    "result": {
                        "url": "https://clinic.example/api/v1/telegram/webhook",
                        "pending_update_count": 3,
                        "last_error_message": "provider-secret-detail",
                        "ip_address": "203.0.113.10",
                        "allowed_updates": ["message"],
                        "unexpected_secret": "raw-provider-secret",
                    },
                }

        monkeypatch.setattr(
            admin_telegram.requests,
            "get",
            lambda *_args, **_kwargs: FakeResponse(),
        )

        response = admin_telegram.get_telegram_webhook_info(
            db_session,
            SimpleNamespace(id=1),
        )

        assert response == {
            "webhook_set": True,
            "webhook_info": {
                "url": "https://clinic.example/api/v1/telegram/webhook",
                "pending_update_count": 3,
            },
        }
        assert "last_error_message" not in str(response)
        assert "ip_address" not in str(response)
        assert "allowed_updates" not in str(response)
        assert "raw-provider-secret" not in str(response)

    def test_webhook_rejects_missing_secret_configuration(self, client, monkeypatch):
        fake_service = FakeTelegramBotService(active=True)
        monkeypatch.setattr(
            telegram_webhook,
            "get_telegram_bot_service",
            AsyncMock(return_value=fake_service),
        )

        response = client.post(
            "/api/v1/telegram/webhook",
            json={"update_id": 10},
        )

        assert response.status_code == 503
        assert response.json()["detail"] == "Telegram webhook secret is not configured"
        assert fake_service.process_webhook_update.await_count == 0

    def test_webhook_rejects_invalid_secret(self, client, db_session, monkeypatch):
        db_session.add(
            TelegramConfig(
                bot_token="bot-token",
                webhook_secret="topsecret",
                active=True,
            )
        )
        db_session.commit()

        fake_service = FakeTelegramBotService(active=True)
        monkeypatch.setattr(
            telegram_webhook,
            "get_telegram_bot_service",
            AsyncMock(return_value=fake_service),
        )

        response = client.post(
            "/api/v1/telegram/webhook",
            json={"update_id": 1},
            headers={"x-telegram-bot-api-secret-token": "wrong-secret"},
        )

        assert response.status_code == 403
        assert response.json()["detail"] == "Invalid Telegram webhook secret"
        assert fake_service.process_webhook_update.await_count == 0

    def test_webhook_accepts_valid_secret(self, client, db_session, monkeypatch):
        db_session.add(
            TelegramConfig(
                bot_token="bot-token",
                webhook_secret="topsecret",
                active=True,
            )
        )
        db_session.commit()

        fake_service = FakeTelegramBotService(active=True)
        monkeypatch.setattr(
            telegram_webhook,
            "get_telegram_bot_service",
            AsyncMock(return_value=fake_service),
        )

        update_payload = {
            "update_id": 2,
            "callback_query": {"id": "synthetic-callback"},
        }

        response = client.post(
            "/api/v1/telegram/webhook",
            json=update_payload,
            headers={"x-telegram-bot-api-secret-token": "topsecret"},
        )

        assert response.status_code == 200
        assert response.json() == {"status": "ok"}
        fake_service.process_webhook_update.assert_awaited_once()

    def test_webhook_does_not_log_full_payload(
        self, client, db_session, monkeypatch, caplog
    ):
        db_session.add(
            TelegramConfig(
                bot_token="bot-token",
                webhook_secret="topsecret",
                active=True,
            )
        )
        db_session.commit()

        fake_service = FakeTelegramBotService(active=True)
        monkeypatch.setattr(
            telegram_webhook,
            "get_telegram_bot_service",
            AsyncMock(return_value=fake_service),
        )

        caplog.set_level("INFO", logger="app.api.v1.endpoints.telegram_webhook")
        response = client.post(
            "/api/v1/telegram/webhook",
            json={
                "update_id": 3,
                "message": {
                    "message_id": 12,
                    "text": "Sensitive Patient Diagnosis",
                },
            },
            headers={"x-telegram-bot-api-secret-token": "topsecret"},
        )

        assert response.status_code == 200
        assert "Telegram webhook update accepted" in caplog.text
        assert "Sensitive Patient Diagnosis" not in caplog.text

    def test_mini_app_booking_preview_endpoint_returns_non_mutating_payload(
        self,
        client,
        db_session,
        test_patient,
    ):
        _add_mini_app_telegram_config(db_session)
        chat_id = 880201
        _link_patient_to_chat(db_session, chat_id=chat_id, patient_id=test_patient.id)
        # Round-11: the submitted department resolves to an ACTIVE row
        # (doctor id 12 has NO Doctor row — the pre-round-11 shape is kept;
        # create's eligibility gate answers 404 for it).
        cardio = _seed_department(db_session)
        initial_appointments = db_session.query(Appointment).count()
        appointment_date = _future_mini_app_appointment_date()

        response = client.post(
            "/api/v1/telegram/mini-app/appointments/preview",
            json={
                "initData": _signed_mini_app_init_data(chat_id),
                "patientId": test_patient.id,
                "doctorId": 12,
                "appointmentDate": appointment_date.isoformat(),
                "appointmentTime": "09:30",
                "department": cardio.key,
                "notes": "Mini App request",
            },
        )

        assert response.status_code == 200
        payload = response.json()
        appointment = payload["appointment"]
        assert payload["preview_only"] is True
        assert payload["mutation_allowed"] is False
        assert payload["scope"] == {"type": "patient", "patient_id": test_patient.id}
        assert "appointment_id" not in appointment
        assert appointment["patient_id"] == test_patient.id
        assert appointment["appointment_date"] == appointment_date.isoformat()
        assert appointment["appointment_time"] == "09:30"
        assert appointment["status"] == "scheduled"
        assert appointment["payment_type"] == "cash"
        assert appointment["payment_currency"] == "UZS"
        assert appointment["payment_provider"] is None
        assert appointment["payment_transaction_id"] is None
        assert appointment["payment_webhook_id"] is None
        # Round-11 parity: the preview echoes the RESOLVED routing context.
        assert appointment["department_id"] == cardio.id
        assert db_session.query(Appointment).count() == initial_appointments

    def test_mini_app_booking_preview_endpoint_rejects_forged_init_data(
        self,
        client,
        db_session,
        test_patient,
    ):
        _add_mini_app_telegram_config(db_session)
        chat_id = 880202
        _link_patient_to_chat(db_session, chat_id=chat_id, patient_id=test_patient.id)
        initial_appointments = db_session.query(Appointment).count()

        response = client.post(
            "/api/v1/telegram/mini-app/appointments/preview",
            json={
                "initData": _signed_mini_app_init_data(chat_id).replace(
                    "hash=",
                    "hash=forged",
                    1,
                ),
                "patientId": test_patient.id,
                "appointmentDate": "2026-05-20",
            },
        )

        assert response.status_code == 403
        assert response.json()["detail"] == {"reason": "hash_mismatch"}
        assert db_session.query(Appointment).count() == initial_appointments

    def test_mini_app_booking_preview_endpoint_rejects_staff_scope(
        self,
        client,
        db_session,
        admin_user,
    ):
        _add_mini_app_telegram_config(db_session)
        chat_id = 880203
        db_session.add(
            TelegramUser(
                chat_id=chat_id,
                user_id=admin_user.id,
                language_code="ru",
                active=True,
                blocked=False,
            )
        )
        db_session.commit()
        initial_appointments = db_session.query(Appointment).count()

        response = client.post(
            "/api/v1/telegram/mini-app/appointments/preview",
            json={
                "initData": _signed_mini_app_init_data(chat_id),
                "appointmentDate": "2026-05-20",
            },
        )

        assert response.status_code == 403
        assert response.json()["detail"] == {"reason": "patient_scope_required"}
        assert db_session.query(Appointment).count() == initial_appointments

    def test_mini_app_booking_preview_endpoint_requires_configured_bot_token(
        self,
        client,
        db_session,
    ):
        initial_appointments = db_session.query(Appointment).count()

        response = client.post(
            "/api/v1/telegram/mini-app/appointments/preview",
            json={
                "initData": _signed_mini_app_init_data(880204),
                "appointmentDate": "2026-05-20",
            },
        )

        assert response.status_code == 503
        assert response.json()["detail"] == {"reason": "bot_token_required"}
        assert db_session.query(Appointment).count() == initial_appointments

    def test_mini_app_booking_preview_endpoint_maps_invalid_booking_field_to_400(
        self,
        client,
        db_session,
        test_patient,
    ):
        _add_mini_app_telegram_config(db_session)
        chat_id = 880205
        _link_patient_to_chat(db_session, chat_id=chat_id, patient_id=test_patient.id)
        initial_appointments = db_session.query(Appointment).count()

        response = client.post(
            "/api/v1/telegram/mini-app/appointments/preview",
            json={
                "initData": _signed_mini_app_init_data(chat_id),
                "patientId": test_patient.id,
                "appointmentDate": "2000-01-01",
            },
        )

        assert response.status_code == 400
        assert response.json()["detail"] == {"reason": "appointment_date_in_past"}
        assert db_session.query(Appointment).count() == initial_appointments

    def test_mini_app_patient_forms_preview_endpoint_returns_safe_schema(
        self,
        client,
        db_session,
        test_patient,
    ):
        _add_mini_app_telegram_config(db_session)
        chat_id = 880211
        _link_patient_to_chat(db_session, chat_id=chat_id, patient_id=test_patient.id)
        initial_appointments = db_session.query(Appointment).count()

        response = client.post(
            "/api/v1/telegram/mini-app/forms/preview",
            json={
                "initData": _signed_mini_app_init_data(chat_id),
                "patientId": test_patient.id,
            },
        )

        assert response.status_code == 200
        payload = response.json()
        assert payload["preview_only"] is True
        assert payload["mutation_allowed"] is False
        assert payload["message_key"] == "telegram_mini_app_patient_forms_preview_ready"
        assert payload["scope"] == {"type": "patient", "patient_id": test_patient.id}
        assert payload["policy"] == {
            "plain_telegram_chat_allowed": False,
            "medical_details_in_chat": False,
            "storage_enabled": True,
        }
        assert payload["forms"][0]["id"] == "patient_intake"
        assert {field["key"] for field in payload["forms"][0]["fields"]} == {
            "chief_complaint",
            "allergies",
            "current_medications",
            "medical_history",
            "consent_to_contact",
        }
        assert "patient_id" not in payload["forms"][0]
        assert "submission" not in payload["forms"][0]
        assert db_session.query(Appointment).count() == initial_appointments

    def test_mini_app_patient_forms_preview_endpoint_rejects_untrusted_scope(
        self,
        client,
        db_session,
        test_patient,
        admin_user,
    ):
        _add_mini_app_telegram_config(db_session)
        patient_chat_id = 880212
        staff_chat_id = 880213
        _link_patient_to_chat(
            db_session, chat_id=patient_chat_id, patient_id=test_patient.id
        )
        db_session.add(
            TelegramUser(
                chat_id=staff_chat_id,
                user_id=admin_user.id,
                language_code="ru",
                active=True,
                blocked=False,
            )
        )
        db_session.commit()
        initial_appointments = db_session.query(Appointment).count()

        forged_response = client.post(
            "/api/v1/telegram/mini-app/forms/preview",
            json={
                "initData": _signed_mini_app_init_data(patient_chat_id).replace(
                    "hash=",
                    "hash=forged",
                    1,
                ),
                "patientId": test_patient.id,
            },
        )
        staff_response = client.post(
            "/api/v1/telegram/mini-app/forms/preview",
            json={"initData": _signed_mini_app_init_data(staff_chat_id)},
        )
        wrong_patient_response = client.post(
            "/api/v1/telegram/mini-app/forms/preview",
            json={
                "initData": _signed_mini_app_init_data(patient_chat_id),
                "patientId": test_patient.id + 1,
            },
        )

        assert forged_response.status_code == 403
        assert forged_response.json()["detail"] == {"reason": "hash_mismatch"}
        assert staff_response.status_code == 403
        assert staff_response.json()["detail"] == {"reason": "patient_scope_required"}
        assert wrong_patient_response.status_code == 403
        assert wrong_patient_response.json()["detail"] == {
            "reason": "patient_scope_mismatch"
        }
        assert db_session.query(Appointment).count() == initial_appointments

    def test_mini_app_patient_form_submission_endpoint_creates_and_updates_submission(
        self,
        client,
        db_session,
        test_patient,
    ):
        _add_mini_app_telegram_config(db_session)
        chat_id = 880214
        telegram_user = _link_patient_to_chat(
            db_session,
            chat_id=chat_id,
            patient_id=test_patient.id,
        )

        create_response = client.post(
            "/api/v1/telegram/mini-app/forms/submissions",
            json={
                "initData": _signed_mini_app_init_data(chat_id),
                "patientId": test_patient.id,
                "formId": "patient_intake",
                "status": "draft",
                "answers": {
                    "chief_complaint": "  Headache  ",
                    "allergies": "None",
                    "consent_to_contact": True,
                },
            },
        )

        assert create_response.status_code == 200
        created_payload = create_response.json()
        assert created_payload["stored"] is True
        assert created_payload["created"] is True
        assert created_payload["scope"] == {
            "type": "patient",
            "patient_id": test_patient.id,
        }
        assert created_payload["submission"]["form_id"] == "patient_intake"
        assert created_payload["submission"]["status"] == "draft"
        assert created_payload["submission"]["answers"] == {
            "chief_complaint": "Headache",
            "allergies": "None",
            "consent_to_contact": True,
        }
        assert "telegram_chat_id" not in created_payload["submission"]
        assert "telegram_user_id" not in created_payload["submission"]

        submission = db_session.query(TelegramPatientFormSubmission).one()
        assert submission.patient_id == test_patient.id
        assert submission.telegram_user_id == telegram_user.id
        assert submission.telegram_chat_id == chat_id
        assert submission.status == "draft"
        assert submission.submitted_at is None

        update_response = client.post(
            "/api/v1/telegram/mini-app/forms/submissions",
            json={
                "initData": _signed_mini_app_init_data(chat_id),
                "patientId": test_patient.id,
                "formId": "patient_intake",
                "status": "submitted",
                "answers": {
                    "chief_complaint": "Headache improved",
                    "allergies": "",
                    "current_medications": "Ibuprofen",
                    "medical_history": "No chronic conditions",
                    "consent_to_contact": False,
                },
            },
        )

        assert update_response.status_code == 200
        updated_payload = update_response.json()
        assert updated_payload["created"] is False
        assert (
            updated_payload["submission"]["id"] == created_payload["submission"]["id"]
        )
        assert updated_payload["submission"]["status"] == "submitted"
        assert (
            updated_payload["submission"]["answers"]["chief_complaint"]
            == "Headache improved"
        )
        assert updated_payload["submission"]["submitted_at"] is not None
        assert db_session.query(TelegramPatientFormSubmission).count() == 1

        preview_response = client.post(
            "/api/v1/telegram/mini-app/forms/preview",
            json={
                "initData": _signed_mini_app_init_data(chat_id),
                "patientId": test_patient.id,
            },
        )

        assert preview_response.status_code == 200
        hydrated_form = preview_response.json()["forms"][0]
        assert hydrated_form["id"] == "patient_intake"
        assert hydrated_form["submission"]["id"] == created_payload["submission"]["id"]
        assert hydrated_form["submission"]["form_id"] == "patient_intake"
        assert hydrated_form["submission"]["status"] == "submitted"
        assert (
            hydrated_form["submission"]["answers"]["chief_complaint"]
            == "Headache improved"
        )
        assert hydrated_form["submission"]["submitted_at"] is not None
        assert "telegram_chat_id" not in hydrated_form["submission"]
        assert "telegram_user_id" not in hydrated_form["submission"]

    def test_mini_app_patient_form_submission_endpoint_rejects_invalid_answers(
        self,
        client,
        db_session,
        test_patient,
    ):
        _add_mini_app_telegram_config(db_session)
        chat_id = 880215
        _link_patient_to_chat(db_session, chat_id=chat_id, patient_id=test_patient.id)

        unknown_field_response = client.post(
            "/api/v1/telegram/mini-app/forms/submissions",
            json={
                "initData": _signed_mini_app_init_data(chat_id),
                "patientId": test_patient.id,
                "formId": "patient_intake",
                "answers": {"diagnosis": "do not accept"},
            },
        )
        bool_type_response = client.post(
            "/api/v1/telegram/mini-app/forms/submissions",
            json={
                "initData": _signed_mini_app_init_data(chat_id),
                "patientId": test_patient.id,
                "formId": "patient_intake",
                "answers": {"consent_to_contact": "yes"},
            },
        )
        wrong_patient_response = client.post(
            "/api/v1/telegram/mini-app/forms/submissions",
            json={
                "initData": _signed_mini_app_init_data(chat_id),
                "patientId": test_patient.id + 1,
                "formId": "patient_intake",
                "answers": {"chief_complaint": "Headache"},
            },
        )

        assert unknown_field_response.status_code == 400
        assert unknown_field_response.json()["detail"] == {
            "reason": "patient_form_answer_unknown_field"
        }
        assert bool_type_response.status_code == 400
        assert bool_type_response.json()["detail"] == {
            "reason": "patient_form_answer_type_invalid"
        }
        assert wrong_patient_response.status_code == 403
        assert wrong_patient_response.json()["detail"] == {
            "reason": "patient_scope_mismatch"
        }
        assert db_session.query(TelegramPatientFormSubmission).count() == 0

    def test_mini_app_patient_cabinet_summary_endpoint_returns_safe_summary(
        self,
        client,
        db_session,
        test_patient,
    ):
        _add_mini_app_telegram_config(db_session)
        chat_id = 880216
        _link_patient_to_chat(db_session, chat_id=chat_id, patient_id=test_patient.id)
        db_session.add(
            Appointment(
                patient_id=test_patient.id,
                appointment_date=date(2026, 5, 20),
                appointment_time="10:00",
                status="scheduled",
                visit_type="paid",
                payment_type="cash",
                payment_currency="UZS",
            )
        )
        db_session.commit()

        response = client.post(
            "/api/v1/telegram/mini-app/cabinet/summary",
            json={
                "initData": _signed_mini_app_init_data(chat_id),
                "patientId": test_patient.id,
            },
        )
        wrong_patient_response = client.post(
            "/api/v1/telegram/mini-app/cabinet/summary",
            json={
                "initData": _signed_mini_app_init_data(chat_id),
                "patientId": test_patient.id + 1,
            },
        )

        assert response.status_code == 200
        payload = response.json()
        assert payload["scope"] == {"type": "patient", "patient_id": test_patient.id}
        assert payload["patient"]["name"] == test_patient.short_name()
        assert payload["appointments"][0] == {
            "id": payload["appointments"][0]["id"],
            "date": "2026-05-20",
            "time": "10:00",
            "status": "scheduled",
            "department": None,
        }
        assert payload["payments"]["debt"] == "0"
        assert payload["policy"] == {
            "plain_telegram_chat_allowed": False,
            "medical_details_in_chat": False,
            "pdf_included": False,
        }
        assert "telegram_chat_id" not in str(payload)
        assert "telegram_user_id" not in str(payload)
        assert wrong_patient_response.status_code == 403
        assert wrong_patient_response.json()["detail"] == {
            "reason": "patient_scope_mismatch"
        }

    def test_mini_app_patient_report_download_endpoint_returns_safe_pdf(
        self,
        client,
        db_session,
        test_patient,
        monkeypatch,
    ):
        _add_mini_app_telegram_config(db_session)
        chat_id = 880217
        _link_patient_to_chat(db_session, chat_id=chat_id, patient_id=test_patient.id)
        other_patient = Patient(first_name="Other", last_name="Report")
        template = LabReportTemplate(
            code="TG_MINI_APP_REPORT",
            name="Mini App Report",
            family="test",
        )
        db_session.add_all([other_patient, template])
        db_session.flush()
        version = LabReportTemplateVersion(
            template_id=template.id,
            version_no=1,
            status="PUBLISHED",
            layout_preset="default",
            page_settings={},
            branding_overrides={},
            signer_defaults={},
        )
        db_session.add(version)
        db_session.flush()
        ready_report = _create_lab_report_instance(
            db_session,
            patient_id=test_patient.id,
            template=template,
            version=version,
            status_value="FINALIZED",
            created_at=datetime.utcnow(),
        )
        other_report = _create_lab_report_instance(
            db_session,
            patient_id=other_patient.id,
            template=template,
            version=version,
            status_value="FINALIZED",
            created_at=datetime.utcnow(),
        )
        db_session.commit()
        monkeypatch.setattr(
            telegram_webhook,
            "_build_lab_report_pdf",
            lambda db, instance: (
                f"report-{instance.id}.pdf",
                b"%PDF-1.4 mini app",
                "Ready report",
            ),
        )

        response = client.post(
            "/api/v1/telegram/mini-app/reports/download",
            json={
                "initData": _signed_mini_app_init_data(chat_id),
                "patientId": test_patient.id,
                "reportId": ready_report.id,
            },
        )
        other_patient_response = client.post(
            "/api/v1/telegram/mini-app/reports/download",
            json={
                "initData": _signed_mini_app_init_data(chat_id),
                "patientId": test_patient.id,
                "reportId": other_report.id,
            },
        )

        assert response.status_code == 200
        assert response.headers["content-type"] == "application/pdf"
        assert response.content == b"%PDF-1.4 mini app"
        assert (
            f"report-{ready_report.id}.pdf" in response.headers["content-disposition"]
        )
        assert other_patient_response.status_code == 404
        assert other_patient_response.json()["detail"] == {
            "reason": "report_not_ready_or_not_found"
        }

    def test_mini_app_legacy_appointment_create_is_disabled_without_writing(
        self, client, db_session
    ):
        initial_appointments = db_session.query(Appointment).count()

        response = client.post(
            "/api/v1/telegram/mini-app/appointments",
            json={"appointmentDate": "2099-01-01", "patientId": 1},
        )

        assert response.status_code == 410, response.json()
        assert response.json()["detail"]["reason"] == "registrar_review_required"
        assert db_session.query(Appointment).count() == initial_appointments

    def test_send_message_requires_admin_auth(self, client):
        response = client.post(
            "/api/v1/telegram/send-message",
            params={"chat_id": 123456, "message": "Привет"},
        )

        assert response.status_code in {401, 403}


class TestMiniAppBookingPreviewReadOnly:
    """Preview remains non-mutating; patient booking requests use the Registrar flow."""

    future_date = str(date.today() + timedelta(days=3))

    def test_preview_resolves_canonical_department_without_creating_appointment(
        self, client, db_session, test_patient, test_doctor
    ):
        _add_mini_app_telegram_config(db_session)
        chat_id = 880221
        _link_patient_to_chat(db_session, chat_id=chat_id, patient_id=test_patient.id)
        cardio = _seed_department(db_session)
        _bind_doctor_department(db_session, test_doctor, cardio)
        initial_appointments = db_session.query(Appointment).count()

        preview = client.post(
            "/api/v1/telegram/mini-app/appointments/preview",
            json={
                "initData": _signed_mini_app_init_data(chat_id),
                "patientId": test_patient.id,
                "doctorId": test_doctor.id,
                "appointmentDate": self.future_date,
            },
        )

        assert preview.status_code == 200, preview.json()
        assert preview.json()["appointment"]["department_id"] == cardio.id
        assert db_session.query(Appointment).count() == initial_appointments

    def test_preview_uses_only_allowlisted_catalog_service_ids_without_creating(
        self, client, db_session, test_patient, test_doctor
    ):
        from app.models.service import Service

        _add_mini_app_telegram_config(db_session)
        chat_id = 880229
        _link_patient_to_chat(db_session, chat_id=chat_id, patient_id=test_patient.id)
        cardio = _seed_department(db_session)
        _bind_doctor_department(db_session, test_doctor, cardio)
        service = Service(
            name="Каталожная услуга Mini App",
            name_uz="Mini App katalog xizmati",
            description_ru="Опубликованная услуга.",
            description_uz="Ommaviy xizmat.",
            slug="mini-app-catalog-service",
            price=100000,
            duration_minutes=25,
            active=True,
            show_on_website=True,
            requires_doctor=True,
            department_key="cardio",
        )
        db_session.add(service)
        db_session.flush()
        _store_booking_service_allowlist(db_session, [service.id])
        db_session.commit()

        preview = client.post(
            "/api/v1/telegram/mini-app/appointments/preview",
            json={
                "initData": _signed_mini_app_init_data(chat_id),
                "patientId": test_patient.id,
                "doctorId": test_doctor.id,
                "appointmentDate": self.future_date,
                "department": cardio.key,
                "services": ["подменённое клиентом название"],
                "serviceIds": [service.id],
            },
        )

        assert preview.status_code == 200, preview.json()
        assert preview.json()["appointment"]["service_ids"] == [service.id]
        assert db_session.query(Appointment).count() == 0


class TestMiniAppBookingRound12:
    """Canonical department references remain available for onboarding."""

    def test_departments_endpoint_requires_identity(self, client, db_session):
        _add_mini_app_telegram_config(db_session)
        response = client.post("/api/v1/telegram/mini-app/booking/departments", json={})
        assert response.status_code == 403
        assert "reason" in response.json()["detail"]

    def test_departments_endpoint_lists_active_canonical_rows(
        self, client, db_session, test_patient
    ):
        _add_mini_app_telegram_config(db_session)
        chat_id = 880241
        _link_patient_to_chat(db_session, chat_id=chat_id, patient_id=test_patient.id)
        cardio = _seed_department(db_session, key="cardio")
        _seed_department(db_session, key="retired-dept", active=False)

        response = client.post(
            "/api/v1/telegram/mini-app/booking/departments",
            json={"initData": _signed_mini_app_init_data(chat_id)},
        )

        assert response.status_code == 200, response.json()
        rows = response.json()["departments"]
        by_key = {row["key"]: row["name"] for row in rows}
        assert by_key.get("cardio") == cardio.name_ru
        assert "retired-dept" not in by_key

    def test_departments_endpoint_includes_uzbek_names(
        self, client, db_session, test_patient
    ):
        _add_mini_app_telegram_config(db_session)
        chat_id = 880243
        _link_patient_to_chat(db_session, chat_id=chat_id, patient_id=test_patient.id)
        cardio = _seed_department(db_session, key="cardio")

        response = client.post(
            "/api/v1/telegram/mini-app/booking/departments",
            json={"initData": _signed_mini_app_init_data(chat_id)},
        )

        assert response.status_code == 200, response.json()
        rows = {row["key"]: row for row in response.json()["departments"]}
        assert rows["cardio"]["name"] == cardio.name_ru
        assert rows["cardio"]["name_uz"] == "Kardiologiya"


class TestMiniAppClinicCalendarDateValidation:
    """Read-only booking preview uses the clinic calendar."""

    def _shift_clinic_today(self, monkeypatch):
        from app.api.v1.endpoints.telegram_webhook import _clinic_bot

        monkeypatch.setattr(
            _clinic_bot,
            "clinic_today",
            lambda db: date.today() + timedelta(days=1),
        )

    def test_previous_clinic_day_is_refused_without_mutation(
        self, client, db_session, test_patient, monkeypatch
    ):
        _add_mini_app_telegram_config(db_session)
        chat_id = 880231
        _link_patient_to_chat(db_session, chat_id=chat_id, patient_id=test_patient.id)
        self._shift_clinic_today(monkeypatch)
        initial_appointments = db_session.query(Appointment).count()

        preview = client.post(
            "/api/v1/telegram/mini-app/appointments/preview",
            json={
                "initData": _signed_mini_app_init_data(chat_id),
                "patientId": test_patient.id,
                "appointmentDate": str(date.today()),
            },
        )

        assert preview.status_code == 400, preview.json()
        assert preview.json()["detail"]["reason"] == "appointment_date_in_past"
        assert db_session.query(Appointment).count() == initial_appointments

    def test_clinic_today_can_be_previewed_without_creating_appointment(
        self, client, db_session, test_patient, monkeypatch
    ):
        _add_mini_app_telegram_config(db_session)
        chat_id = 880232
        _link_patient_to_chat(db_session, chat_id=chat_id, patient_id=test_patient.id)
        cardio = _seed_department(db_session)
        self._shift_clinic_today(monkeypatch)

        preview = client.post(
            "/api/v1/telegram/mini-app/appointments/preview",
            json={
                "initData": _signed_mini_app_init_data(chat_id),
                "patientId": test_patient.id,
                "appointmentDate": str(date.today() + timedelta(days=1)),
                "department": cardio.key,
            },
        )

        assert preview.status_code == 200, preview.json()
        assert db_session.query(Appointment).count() == 0

    @pytest.mark.asyncio
    async def test_send_message_response_hides_chat_id(self, monkeypatch):
        fake_service = FakeTelegramBotService(active=True)
        monkeypatch.setattr(
            telegram_webhook,
            "get_telegram_bot_service",
            AsyncMock(return_value=fake_service),
        )

        response = await telegram_webhook.send_message_to_user(
            chat_id=123456,
            message="Private follow-up",
            parse_mode="HTML",
            body=SendMessageRequest(),
            db=object(),
            current_user=SimpleNamespace(role="Admin"),
        )

        assert response == {"status": "sent"}
        assert "chat_id" not in response
        assert "123456" not in str(response)
        fake_service._send_message.assert_awaited_once_with(
            chat_id=123456,
            text="Private follow-up",
            reply_markup=None,
        )

    @pytest.mark.parametrize(
        "contact_fields,message_fields",
        [
            ({"user_id": 222, "phone_number": "+998000000000"}, {}),
            ({"phone_number": "+998000000000"}, {}),
            ({"user_id": 7001}, {}),
            (
                {"user_id": 7001, "phone_number": "+998000000000"},
                {"forward_origin": {"type": "user"}},
            ),
        ],
    )
    @pytest.mark.asyncio
    async def test_invalid_contact_is_rejected(
        self, db_session, contact_fields, message_fields
    ):
        fake_service = FakeTelegramBotService(active=True)
        update = {
            "update_id": 101,
            "message": {
                "message_id": 1,
                "chat": {"id": 7001, "type": "private"},
                "from": {"id": 7001},
                "contact": contact_fields,
                **message_fields,
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            update, db_session, fake_service
        )

        assert handled is True
        fake_service._send_message.assert_awaited_once()
        assert (
            fake_service._send_message.await_args.args[1]
            == telegram_webhook.TELEGRAM_CONTACT_REJECTED_MESSAGE
        )
        assert (
            db_session.query(TelegramUser).filter(TelegramUser.chat_id == 7001).first()
            is None
        )

    def test_patient_language_normalization_uses_canonical_uz_latn(self):
        assert telegram_webhook._normalize_patient_language("uz") == "uz-Latn"
        assert telegram_webhook._normalize_patient_language("uz_Latn") == "uz-Latn"
        assert telegram_webhook._normalize_patient_language("uzbek") == "uz-Latn"
        assert telegram_webhook._normalize_patient_language("ru") == "ru"

    def test_legacy_templates_accept_canonical_uz_latn(self):
        templates = TelegramTemplatesService()

        template = templates.get_template(
            "welcome",
            "uz-Latn",
            {"first_name": "Ali"},
        )

        assert "Programma Clinic-ga" in template["text"]
        assert "Ali" in template["text"]
        assert "Dobro" not in template["text"]

    @pytest.mark.parametrize(
        "language_code,main_expected,services_expected",
        [
            (
                "ru",
                [
                    "🏥 Записаться",
                    "📲 Мой кабинет",
                    "📄 Результаты",
                    "☎️ Клиника",
                    "⚙️ Настройки",
                ],
                [
                    "📋 Анкеты пациента",
                    "🧾 Документы и чеки",
                    "🧑‍⚕️ Врачи и расписание",
                    "📲 Кабинет пациента",
                    "👥 Режим сотрудника",
                    "⬅️ Главное меню",
                ],
            ),
            (
                "uz-Latn",
                [
                    "🏥 Qabulga yozilish",
                    "📲 Mening kabinetim",
                    "📄 Natijalar",
                    "☎️ Klinika",
                    "⚙️ Sozlamalar",
                ],
                [
                    "📋 Bemor anketalari",
                    "🧾 Hujjatlar va cheklar",
                    "🧑‍⚕️ Shifokorlar jadvali",
                    "📲 Bemor kabineti",
                    "👥 Xodim rejimi",
                    "⬅️ Asosiy menyu",
                ],
            ),
        ],
    )
    def test_patient_menus_offer_primary_actions_and_legacy_services(
        self, language_code, main_expected, services_expected
    ):
        main_texts = _reply_keyboard_texts(
            telegram_webhook._localized_main_menu(language_code)
        )
        service_texts = _reply_keyboard_texts(
            telegram_webhook._localized_services_menu(language_code)
        )

        assert main_texts == main_expected
        for expected in services_expected:
            assert expected in service_texts

    @pytest.mark.asyncio
    async def test_uzbek_language_choice_stores_canonical_uz_latn(self, db_session):
        fake_service = FakeTelegramBotService(active=True)
        update = {
            "update_id": 102,
            "message": {
                "message_id": 1,
                "chat": {"id": 7006, "type": "private"},
                "from": {"id": 7006, "language_code": "uz"},
                "text": "🇺🇿 O'zbekcha",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            update, db_session, fake_service
        )

        assert handled is True
        telegram_user = (
            db_session.query(TelegramUser).filter(TelegramUser.chat_id == 7006).one()
        )
        assert telegram_user.language_code == "uz-Latn"
        assert telegram_user.notifications_enabled is False
        assert telegram_user.appointment_reminders is False
        assert telegram_user.lab_notifications is False
        assert "O'zbekchaga" in fake_service._send_message.await_args.args[1]
        reply_markup = fake_service._send_message.await_args.args[2]
        assert reply_markup == _expected_onboarding_menu("uz-Latn")
        log = (
            db_session.query(TelegramMessage)
            .filter(TelegramMessage.chat_id == 7006)
            .one()
        )
        assert log.template_key == "telegram_patient_language_selected_needs_contact"
        assert log.message_type == "patient_bot_reply"
        assert log.status == "sent"

    @pytest.mark.asyncio
    async def test_unknown_start_creates_only_telegram_user_not_patient(
        self, db_session
    ):
        initial_patients = db_session.query(Patient).count()
        fake_service = FakeTelegramBotService(active=True)
        update = {
            "update_id": 119,
            "message": {
                "message_id": 1,
                "chat": {"id": 7018, "type": "private"},
                "from": {"id": 7018, "username": "first_start"},
                "text": "/start",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            update, db_session, fake_service
        )

        assert handled is True
        telegram_user = (
            db_session.query(TelegramUser).filter(TelegramUser.chat_id == 7018).one()
        )
        assert telegram_user.patient_id is None
        assert telegram_user.notifications_enabled is False
        assert db_session.query(Patient).count() == initial_patients
        fake_service._send_message.assert_awaited_once_with(
            7018,
            telegram_webhook._localized_text("language_prompt", "ru"),
            telegram_webhook.TELEGRAM_LANGUAGE_MENU,
        )
        reply_text = fake_service._send_message.await_args.args[1]
        assert "entryToken" not in reply_text
        assert "patient_id" not in reply_text
        assert "payment_id" not in reply_text
        assert "diagnosis" not in reply_text
        log = (
            db_session.query(TelegramMessage)
            .filter(TelegramMessage.chat_id == 7018)
            .one()
        )
        assert log.template_key == "telegram_patient_language_prompt"

    @pytest.mark.asyncio
    async def test_plain_uzbek_button_switches_next_visible_menu(self, db_session):
        fake_service = FakeTelegramBotService(active=True)
        language_update = {
            "update_id": 120,
            "message": {
                "message_id": 1,
                "chat": {"id": 7020, "type": "private"},
                "from": {"id": 7020, "language_code": "ru"},
                "text": "O'zbekcha",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            language_update, db_session, fake_service
        )

        assert handled is True
        telegram_user = (
            db_session.query(TelegramUser).filter(TelegramUser.chat_id == 7020).one()
        )
        assert telegram_user.language_code == "uz-Latn"
        reply_text = fake_service._send_message.await_args.args[1]
        assert (
            telegram_webhook._localized_text("language_selected", "uz-Latn")
            in reply_text
        )
        assert (
            telegram_webhook._localized_text("share_contact", "uz-Latn") in reply_text
        )
        assert fake_service._send_message.await_args.args[
            2
        ] == _expected_onboarding_menu("uz-Latn")

        fake_service._send_message.reset_mock()
        help_update = {
            "update_id": 121,
            "message": {
                "message_id": 2,
                "chat": {"id": 7020, "type": "private"},
                "from": {"id": 7020, "language_code": "ru"},
                "text": "Yordam",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            help_update, db_session, fake_service
        )

        assert handled is True
        fake_service._send_message.assert_awaited_once_with(
            7020,
            telegram_webhook._localized_text("help", "uz-Latn"),
            _expected_onboarding_menu("uz-Latn"),
        )

    @pytest.mark.asyncio
    async def test_menu_command_refreshes_unlinked_patient_menu_without_staff_intercept(
        self, db_session
    ):
        telegram_user = TelegramUser(
            chat_id=7026,
            username="patient_chat",
            first_name="Patient",
            language_code="uz-Latn",
            notifications_enabled=True,
            appointment_reminders=True,
            lab_notifications=True,
            active=True,
            blocked=False,
        )
        db_session.add(telegram_user)
        db_session.commit()
        fake_service = FakeTelegramBotService(active=True)
        update = {
            "update_id": 126,
            "message": {
                "message_id": 1,
                "chat": {"id": 7026, "type": "private"},
                "from": {"id": 7026, "language_code": "uz"},
                "text": "/menu",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            update, db_session, fake_service
        )

        assert handled is True
        fake_service._send_message.assert_awaited_once_with(
            7026,
            telegram_webhook._localized_text("main_menu_refreshed", "uz-Latn"),
            _expected_onboarding_menu("uz-Latn"),
        )
        latest_log = (
            db_session.query(TelegramMessage)
            .filter(TelegramMessage.chat_id == 7026)
            .order_by(TelegramMessage.id.desc())
            .first()
        )
        assert latest_log.template_key == "telegram_patient_main_menu_refreshed"

    @pytest.mark.asyncio
    async def test_settings_language_choice_keeps_localized_settings_menu(
        self, db_session
    ):
        telegram_user = TelegramUser(
            chat_id=7021,
            username="patient_chat",
            first_name="Patient",
            language_code="ru",
            notifications_enabled=True,
            appointment_reminders=True,
            lab_notifications=True,
            active=True,
            blocked=False,
        )
        db_session.add(telegram_user)
        db_session.add(
            TelegramMessage(
                chat_id=7021,
                message_type="patient_bot_reply",
                template_key="telegram_patient_settings",
                message_text="settings",
                status="sent",
                sent_at=datetime.utcnow(),
            )
        )
        db_session.commit()
        fake_service = FakeTelegramBotService(active=True)
        language_update = {
            "update_id": 122,
            "message": {
                "message_id": 3,
                "chat": {"id": 7021, "type": "private"},
                "from": {"id": 7021, "language_code": "ru"},
                "text": "O'zbekcha",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            language_update, db_session, fake_service
        )

        assert handled is True
        db_session.refresh(telegram_user)
        assert telegram_user.language_code == "uz-Latn"
        reply_text = fake_service._send_message.await_args.args[1]
        assert (
            telegram_webhook._localized_text("language_selected", "uz-Latn")
            in reply_text
        )
        assert "Joriy til: O'zbekcha" in reply_text
        assert fake_service._send_message.await_args.args[2] == (
            telegram_webhook._localized_settings_menu(
                "uz-Latn", navigation_menu=_expected_onboarding_menu("uz-Latn")
            )
        )
        latest_log = (
            db_session.query(TelegramMessage)
            .filter(TelegramMessage.chat_id == 7021)
            .order_by(TelegramMessage.id.desc())
            .first()
        )
        assert latest_log.template_key == "telegram_patient_settings_language_selected"

    @pytest.mark.asyncio
    async def test_language_choice_preserves_existing_notification_consent(
        self, db_session
    ):
        telegram_user = TelegramUser(
            chat_id=7015,
            username="patient_chat",
            first_name="Patient",
            language_code="uz-Latn",
            notifications_enabled=True,
            appointment_reminders=True,
            lab_notifications=True,
            active=True,
            blocked=False,
        )
        db_session.add(telegram_user)
        db_session.commit()
        fake_service = FakeTelegramBotService(active=True)
        update = {
            "update_id": 109,
            "message": {
                "message_id": 1,
                "chat": {"id": 7015, "type": "private"},
                "from": {"id": 7015, "language_code": "uz"},
                "text": "🇷🇺 Русский",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            update, db_session, fake_service
        )

        assert handled is True
        db_session.refresh(telegram_user)
        assert telegram_user.language_code == "ru"
        assert telegram_user.notifications_enabled is True
        assert telegram_user.appointment_reminders is True
        assert telegram_user.lab_notifications is True
        assert "русский" in fake_service._send_message.await_args.args[1]

    @pytest.mark.asyncio
    async def test_notification_consent_accept_enables_patient_notifications(
        self, db_session
    ):
        telegram_user = TelegramUser(
            chat_id=7007,
            username="patient_chat",
            first_name="Patient",
            language_code="uz-Latn",
            notifications_enabled=False,
            appointment_reminders=False,
            lab_notifications=False,
            active=True,
            blocked=False,
        )
        db_session.add(telegram_user)
        db_session.commit()
        fake_service = FakeTelegramBotService(active=True)
        update = {
            "update_id": 103,
            "message": {
                "message_id": 1,
                "chat": {"id": 7007, "type": "private"},
                "from": {"id": 7007},
                "text": "🔔 Xabarnomalarga roziman",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            update, db_session, fake_service
        )

        assert handled is True
        db_session.refresh(telegram_user)
        assert telegram_user.notifications_enabled is True
        assert telegram_user.appointment_reminders is True
        assert telegram_user.lab_notifications is True
        assert fake_service._send_message.await_args.args[1] == "Xabarnomalar yoqildi."

    @pytest.mark.asyncio
    async def test_notification_consent_decline_disables_patient_notifications(
        self, db_session
    ):
        telegram_user = TelegramUser(
            chat_id=7008,
            username="patient_chat",
            first_name="Patient",
            language_code="ru",
            notifications_enabled=True,
            appointment_reminders=True,
            lab_notifications=True,
            active=True,
            blocked=False,
        )
        db_session.add(telegram_user)
        db_session.commit()
        fake_service = FakeTelegramBotService(active=True)
        update = {
            "update_id": 104,
            "message": {
                "message_id": 1,
                "chat": {"id": 7008, "type": "private"},
                "from": {"id": 7008},
                "text": "Без уведомлений",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            update, db_session, fake_service
        )

        assert handled is True
        db_session.refresh(telegram_user)
        assert telegram_user.notifications_enabled is False
        assert telegram_user.appointment_reminders is False
        assert telegram_user.lab_notifications is False

    @pytest.mark.asyncio
    async def test_settings_notification_choice_keeps_localized_settings_menu(
        self, db_session
    ):
        telegram_user = TelegramUser(
            chat_id=7022,
            username="patient_chat",
            first_name="Patient",
            language_code="ru",
            notifications_enabled=True,
            appointment_reminders=True,
            lab_notifications=True,
            active=True,
            blocked=False,
        )
        db_session.add(telegram_user)
        db_session.add(
            TelegramMessage(
                chat_id=7022,
                message_type="patient_bot_reply",
                template_key="telegram_patient_settings",
                message_text="settings",
                status="sent",
                sent_at=datetime.utcnow(),
            )
        )
        db_session.commit()
        fake_service = FakeTelegramBotService(active=True)
        update = {
            "update_id": 123,
            "message": {
                "message_id": 4,
                "chat": {"id": 7022, "type": "private"},
                "from": {"id": 7022},
                "text": "Без уведомлений",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            update, db_session, fake_service
        )

        assert handled is True
        db_session.refresh(telegram_user)
        assert telegram_user.notifications_enabled is False
        assert telegram_user.appointment_reminders is False
        assert telegram_user.lab_notifications is False
        reply_text = fake_service._send_message.await_args.args[1]
        assert (
            telegram_webhook._localized_text("notifications_disabled", "ru")
            in reply_text
        )
        assert (
            telegram_webhook._telegram_settings_message(db_session, 7022) in reply_text
        )
        assert fake_service._send_message.await_args.args[2] == (
            telegram_webhook._localized_settings_menu(
                "ru", navigation_menu=_expected_onboarding_menu("ru")
            )
        )
        latest_log = (
            db_session.query(TelegramMessage)
            .filter(TelegramMessage.chat_id == 7022)
            .order_by(TelegramMessage.id.desc())
            .first()
        )
        assert (
            latest_log.template_key
            == "telegram_patient_settings_notifications_disabled"
        )

    @pytest.mark.asyncio
    async def test_settings_command_returns_localized_settings_menu(self, db_session):
        telegram_user = TelegramUser(
            chat_id=7009,
            username="patient_chat",
            first_name="Patient",
            language_code="uz-Latn",
            notifications_enabled=True,
            appointment_reminders=True,
            lab_notifications=True,
            active=True,
            blocked=False,
        )
        db_session.add(telegram_user)
        db_session.commit()
        fake_service = FakeTelegramBotService(active=True)
        update = {
            "update_id": 105,
            "message": {
                "message_id": 1,
                "chat": {"id": 7009, "type": "private"},
                "from": {"id": 7009},
                "text": "/settings",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            update, db_session, fake_service
        )

        assert handled is True
        fake_service._send_message.assert_awaited_once_with(
            7009,
            telegram_webhook._telegram_settings_message(db_session, 7009),
            telegram_webhook._localized_settings_menu(
                "uz-Latn", navigation_menu=_expected_onboarding_menu("uz-Latn")
            ),
        )
        settings_message = fake_service._send_message.await_args.args[1]
        assert "Joriy til: O'zbekcha" in settings_message
        assert "Xabarnomalar: yoqilgan" in settings_message

    @pytest.mark.asyncio
    async def test_support_command_returns_localized_safe_contact_guidance(
        self, db_session
    ):
        telegram_user = TelegramUser(
            chat_id=7019,
            username="patient_chat",
            first_name="Patient",
            language_code="uz-Latn",
            notifications_enabled=True,
            appointment_reminders=True,
            lab_notifications=True,
            active=True,
            blocked=False,
        )
        db_session.add(telegram_user)
        db_session.commit()
        fake_service = FakeTelegramBotService(active=True)
        update = {
            "update_id": 125,
            "message": {
                "message_id": 1,
                "chat": {"id": 7019, "type": "private"},
                "from": {"id": 7019},
                "text": "/support",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            update, db_session, fake_service
        )

        assert handled is True
        fake_service._send_message.assert_awaited_once()
        chat_id, message, reply_markup = fake_service._send_message.await_args.args
        assert chat_id == 7019
        assert message.startswith(
            telegram_webhook._localized_text("clinic_title", "uz-Latn")
        )
        assert _reply_keyboard_texts(reply_markup) == ["⬅️ Asosiy menyu"]
        assert "inline_keyboard" not in reply_markup
        log = (
            db_session.query(TelegramMessage)
            .filter(TelegramMessage.chat_id == 7019)
            .one()
        )
        assert log.template_key == "telegram_patient_support"

    @pytest.mark.asyncio
    async def test_book_command_returns_localized_safe_booking_entrypoint(
        self, db_session, test_patient, monkeypatch
    ):
        _link_patient_to_chat(
            db_session,
            chat_id=7022,
            patient_id=test_patient.id,
            language_code="uz-Latn",
        )
        monkeypatch.setattr(
            telegram_webhook.settings,
            "FRONTEND_URL",
            "https://clinic.example",
            raising=False,
        )
        fake_service = FakeTelegramBotService(active=True)
        update = {
            "update_id": 126,
            "message": {
                "message_id": 1,
                "chat": {"id": 7022, "type": "private"},
                "from": {"id": 7022},
                "text": "/book",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            update, db_session, fake_service
        )

        assert handled is True
        fake_service._send_message.assert_awaited_once()
        chat_id, message, reply_markup = fake_service._send_message.await_args.args
        assert chat_id == 7022
        assert message == telegram_webhook._localized_text(
            "patient_open_booking", "uz-Latn"
        )
        assert reply_markup == {
            "inline_keyboard": [
                [
                    {
                        "text": telegram_webhook._localized_text(
                            "booking_entry_button", "uz-Latn"
                        ),
                        "web_app": {
                            "url": "https://clinic.example"
                            + admin_telegram.PATIENT_BOOKING_ENTRY_ROUTE,
                        },
                    }
                ]
            ]
        }
        assert str(test_patient.id) not in str(reply_markup)
        log = (
            db_session.query(TelegramMessage)
            .filter(TelegramMessage.chat_id == 7022)
            .one()
        )
        assert log.template_key == "telegram_patient_book"

    @pytest.mark.parametrize(
        "command,text_key,button_key,template_key,section,chat_id,update_id",
        [
            (
                "/forms",
                "patient_forms",
                "patient_forms_entry_button",
                "telegram_patient_forms",
                "forms",
                7050,
                1270,
            ),
            (
                "/documents",
                "patient_open_results",
                "results_entry_button",
                "telegram_patient_results",
                "results",
                7051,
                1271,
            ),
            (
                "/doctors",
                "patient_open_booking",
                "booking_entry_button",
                "telegram_patient_book",
                "appointments",
                7052,
                1272,
            ),
            (
                "/cabinet",
                "patient_open_cabinet",
                "patient_cabinet_entry_button",
                "telegram_patient_cabinet",
                "cabinet",
                7053,
                1273,
            ),
        ],
    )
    @pytest.mark.asyncio
    async def test_patient_service_commands_return_protected_section_entry_button(
        self,
        db_session,
        test_patient,
        monkeypatch,
        command,
        text_key,
        button_key,
        template_key,
        section,
        chat_id,
        update_id,
    ):
        _link_patient_to_chat(
            db_session,
            chat_id=chat_id,
            patient_id=test_patient.id,
            language_code="uz-Latn",
        )
        monkeypatch.setattr(
            telegram_webhook.settings,
            "FRONTEND_URL",
            "https://clinic.example",
            raising=False,
        )
        fake_service = FakeTelegramBotService(active=True)
        update = {
            "update_id": update_id,
            "message": {
                "message_id": 1,
                "chat": {"id": chat_id, "type": "private"},
                "from": {"id": chat_id},
                "text": command,
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            update, db_session, fake_service
        )

        assert handled is True
        fake_service._send_message.assert_awaited_once()
        reply_chat_id, message, reply_markup = (
            fake_service._send_message.await_args.args
        )
        assert reply_chat_id == chat_id
        assert message == telegram_webhook._localized_text(text_key, "uz-Latn")
        assert reply_markup == {
            "inline_keyboard": [
                [
                    {
                        "text": telegram_webhook._localized_text(button_key, "uz-Latn"),
                        "web_app": {
                            "url": (
                                "https://clinic.example"
                                f"{admin_telegram.PATIENT_MINI_APP_ENTRY_ROUTE}?section={section}"
                            ),
                        },
                    }
                ]
            ]
        }
        assert str(test_patient.id) not in str(reply_markup)
        log = (
            db_session.query(TelegramMessage)
            .filter(TelegramMessage.chat_id == chat_id)
            .one()
        )
        assert log.template_key == template_key

    @pytest.mark.parametrize(
        "command,template_key,chat_id,update_id",
        [
            ("/forms", "telegram_patient_forms", 7054, 1274),
            ("/documents", "telegram_patient_results", 7055, 1275),
            ("/doctors", "telegram_patient_book", 7056, 1276),
            ("/cabinet", "telegram_patient_cabinet", 7057, 1277),
        ],
    )
    @pytest.mark.asyncio
    async def test_patient_service_commands_without_frontend_return_to_linked_menu(
        self,
        db_session,
        test_patient,
        monkeypatch,
        command,
        template_key,
        chat_id,
        update_id,
    ):
        _link_patient_to_chat(
            db_session,
            chat_id=chat_id,
            patient_id=test_patient.id,
            language_code="uz-Latn",
        )
        monkeypatch.setattr(
            telegram_webhook.settings,
            "FRONTEND_URL",
            "",
            raising=False,
        )
        fake_service = FakeTelegramBotService(active=True)
        update = {
            "update_id": update_id,
            "message": {
                "message_id": 1,
                "chat": {"id": chat_id, "type": "private"},
                "from": {"id": chat_id},
                "text": command,
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            update, db_session, fake_service
        )

        assert handled is True
        fake_service._send_message.assert_awaited_once_with(
            chat_id,
            telegram_webhook._localized_text("patient_app_unavailable", "uz-Latn"),
            telegram_webhook._localized_main_menu("uz-Latn"),
        )
        log = (
            db_session.query(TelegramMessage)
            .filter(TelegramMessage.chat_id == chat_id)
            .one()
        )
        assert log.template_key == template_key

    @pytest.mark.asyncio
    async def test_book_command_without_link_uses_request_review_onboarding_cta(
        self, db_session, monkeypatch
    ):
        monkeypatch.setattr(telegram_webhook.settings, "ENV", "dev")
        monkeypatch.setattr(
            telegram_webhook.settings, "FRONTEND_URL", "http://127.0.0.1:5173"
        )
        telegram_user = TelegramUser(
            chat_id=7030,
            username="unlinked_patient",
            first_name="NoLink",
            language_code="uz-Latn",
            notifications_enabled=True,
            appointment_reminders=True,
            lab_notifications=True,
            active=True,
            blocked=False,
        )
        db_session.add(telegram_user)
        db_session.commit()
        fake_service = FakeTelegramBotService(active=True)
        update = {
            "update_id": 127,
            "message": {
                "message_id": 1,
                "chat": {"id": 7030, "type": "private"},
                "from": {"id": 7030},
                "text": "/book",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            update, db_session, fake_service
        )

        assert handled is True
        fake_service._send_message.assert_awaited_once()
        chat_id, message, reply_markup = fake_service._send_message.await_args.args
        assert chat_id == 7030
        assert message == telegram_webhook._localized_text(
            "patient_open_onboarding", "uz-Latn"
        )
        button = reply_markup["inline_keyboard"][0][0]
        assert button["text"] == telegram_webhook._localized_text(
            "onboarding_entry_button",
            "uz-Latn",
        )
        entry_url = button["url"]
        assert entry_url.startswith(
            "http://127.0.0.1:5173" + admin_telegram.PATIENT_BOOKING_ENTRY_ROUTE
        )
        assert "web_app" not in button
        assert "entryToken=pmo_" in entry_url
        assert "pma_" not in entry_url
        entry_token = parse_qs(urlsplit(entry_url).query)["entryToken"][0]
        parsed_onboarding = telegram_webhook._parse_patient_onboarding_entry_token(
            entry_token,
            expected_section="appointments",
        )
        assert parsed_onboarding["chat_id"] == 7030
        assert (
            telegram_webhook._parse_patient_onboarding_entry_token(
                entry_token,
                expected_section="results",
            )
            is None
        )
        assert (
            telegram_webhook._parse_patient_mini_app_entry_token(
                entry_token,
                expected_section="appointments",
            )
            is None
        )
        db_session.refresh(telegram_user)
        assert telegram_user.patient_id is None
        log = (
            db_session.query(TelegramMessage)
            .filter(TelegramMessage.chat_id == 7030)
            .one()
        )
        assert log.template_key == "telegram_patient_book"

    @pytest.mark.parametrize(
        "command,template_key,chat_id,update_id",
        [
            ("/queue", "telegram_patient_queue", 7031, 1281),
            ("/payments", "telegram_patient_payments", 7032, 1282),
            ("/documents", "telegram_patient_results", 7033, 1283),
        ],
    )
    @pytest.mark.asyncio
    async def test_unlinked_protected_commands_use_request_review_onboarding_cta(
        self,
        db_session,
        monkeypatch,
        command,
        template_key,
        chat_id,
        update_id,
    ):
        telegram_user = TelegramUser(
            chat_id=chat_id,
            username=f"unlinked_{chat_id}",
            first_name="NoLink",
            language_code="uz-Latn",
            notifications_enabled=True,
            appointment_reminders=True,
            lab_notifications=True,
            active=True,
            blocked=False,
        )
        db_session.add(telegram_user)
        db_session.commit()
        monkeypatch.setattr(telegram_webhook.settings, "ENV", "dev")
        monkeypatch.setattr(
            telegram_webhook.settings,
            "FRONTEND_URL",
            "http://localhost:5173",
            raising=False,
        )
        fake_service = FakeTelegramBotService(active=True)
        update = {
            "update_id": update_id,
            "message": {
                "message_id": 1,
                "chat": {"id": chat_id, "type": "private"},
                "from": {"id": chat_id},
                "text": command,
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            update, db_session, fake_service
        )

        assert handled is True
        fake_service._send_message.assert_awaited_once()
        reply_chat_id, message, reply_markup = (
            fake_service._send_message.await_args.args
        )
        assert reply_chat_id == chat_id
        assert message == telegram_webhook._localized_text(
            "patient_link_prompt",
            "uz-Latn",
        )
        assert "payment_id" not in message
        assert "patient_id" not in message
        assert "diagnosis" not in message
        assert "Traceback" not in message
        button = reply_markup["inline_keyboard"][0][0]
        assert button["text"] == telegram_webhook._localized_text(
            "onboarding_entry_button",
            "uz-Latn",
        )
        entry_url = button["url"]
        assert entry_url.startswith(
            "http://localhost:5173" + admin_telegram.PATIENT_BOOKING_ENTRY_ROUTE
        )
        assert "web_app" not in button
        assert "entryToken=pmo_" in entry_url
        assert "pma_" not in entry_url
        entry_token = parse_qs(urlsplit(entry_url).query)["entryToken"][0]
        parsed_onboarding = telegram_webhook._parse_patient_onboarding_entry_token(
            entry_token,
            expected_section="appointments",
        )
        assert parsed_onboarding["chat_id"] == chat_id
        assert (
            telegram_webhook._parse_patient_mini_app_entry_token(
                entry_token,
                expected_section="appointments",
            )
            is None
        )
        db_session.refresh(telegram_user)
        assert telegram_user.patient_id is None
        log = (
            db_session.query(TelegramMessage)
            .filter(TelegramMessage.chat_id == chat_id)
            .one()
        )
        assert log.template_key == template_key

    @pytest.mark.asyncio
    async def test_staff_start_token_links_user_and_writes_audit(
        self, db_session, admin_user
    ):
        token = admin_telegram.issue_staff_link_start_token(
            db_session,
            user_id=admin_user.id,
            chat_id=7010,
            expires_at=datetime.now(UTC) + timedelta(minutes=10),
            issued_by_user_id=admin_user.id,
            request_id="staff-link-webhook-test",
            nonce="staffwebhook",
        )
        fake_service = FakeTelegramBotService(active=True)
        update = {
            "update_id": 106,
            "message": {
                "message_id": 1,
                "chat": {"id": 7010, "type": "private"},
                "from": {
                    "id": 7010,
                    "username": "staff_chat",
                    "first_name": "Staff",
                    "language_code": "ru",
                },
                "text": f"/start {token}",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            update, db_session, fake_service
        )

        assert handled is True
        telegram_user = (
            db_session.query(TelegramUser).filter(TelegramUser.chat_id == 7010).one()
        )
        assert telegram_user.user_id == admin_user.id
        assert telegram_user.patient_id is None
        assert telegram_user.notifications_enabled is False

        token_record = (
            db_session.query(TelegramStaffLinkToken)
            .filter(
                TelegramStaffLinkToken.staff_user_id == admin_user.id,
                TelegramStaffLinkToken.telegram_chat_id == 7010,
            )
            .one()
        )
        assert token_record.consumed_at is not None

        audit_log = (
            db_session.query(AuditLog)
            .filter(
                AuditLog.action == "staff_link_created",
                AuditLog.actor_user_id == admin_user.id,
                AuditLog.entity_id == telegram_user.id,
            )
            .one()
        )
        payload_text = str(audit_log.payload)
        assert audit_log.payload["result"] == "success"
        assert audit_log.payload["actor_role"] == "admin"
        assert "telegram_chat:" in audit_log.payload["telegram_user_id_hash"]
        assert "7010" not in payload_text
        assert token not in payload_text
        fake_service._send_message.assert_awaited_once()
        assert (
            fake_service._send_message.await_args.args[1]
            == f"{telegram_webhook.TELEGRAM_STAFF_LINKED_MESSAGE}\nРоль: admin"
        )
        reply_markup = fake_service._send_message.await_args.args[2]
        assert "keyboard" in reply_markup
        assert reply_markup["resize_keyboard"] is True
        assert reply_markup["keyboard"][-1] == [{"text": "/staff"}, {"text": "/help"}]

    @pytest.mark.asyncio
    async def test_staff_start_token_replay_is_rejected_before_patient_onboarding(
        self, db_session, admin_user
    ):
        token = admin_telegram.issue_staff_link_start_token(
            db_session,
            user_id=admin_user.id,
            chat_id=7011,
            expires_at=datetime.now(UTC) + timedelta(minutes=10),
            issued_by_user_id=admin_user.id,
            nonce="staffreplay",
        )
        update = {
            "update_id": 107,
            "message": {
                "message_id": 1,
                "chat": {"id": 7011, "type": "private"},
                "from": {"id": 7011, "first_name": "Staff"},
                "text": f"/start {token}",
            },
        }

        first_service = FakeTelegramBotService(active=True)
        second_service = FakeTelegramBotService(active=True)
        first = await telegram_webhook._handle_clinic_bot_update(
            update, db_session, first_service
        )
        replay = await telegram_webhook._handle_clinic_bot_update(
            {**update, "update_id": 108}, db_session, second_service
        )

        assert first is True
        assert replay is True
        second_service._send_message.assert_awaited_once_with(
            7011,
            telegram_webhook.TELEGRAM_STAFF_LINK_REJECTED_MESSAGE,
            telegram_webhook.TELEGRAM_STAFF_LINK_REPLY_MARKUP,
        )
        assert second_service._send_message.await_args.args[1] != (
            telegram_webhook._localized_text("language_prompt", "ru")
        )
        rejection_audit = (
            db_session.query(AuditLog)
            .filter(AuditLog.action == "staff_link_token_rejected")
            .order_by(AuditLog.id.desc())
            .first()
        )
        _assert_staff_link_rejection_audit(
            rejection_audit, chat_id=7011, update_id=108, reason="already_used"
        )

    @pytest.mark.asyncio
    async def test_invalid_staff_start_token_does_not_create_telegram_user(
        self, db_session
    ):
        fake_service = FakeTelegramBotService(active=True)
        update = {
            "update_id": 109,
            "message": {
                "message_id": 1,
                "chat": {"id": 7013, "type": "private"},
                "from": {"id": 7013, "first_name": "Staff"},
                "text": "/start stl_invalid",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            update, db_session, fake_service
        )

        assert handled is True
        assert (
            db_session.query(TelegramUser).filter(TelegramUser.chat_id == 7013).first()
            is None
        )
        fake_service._send_message.assert_awaited_once_with(
            7013,
            telegram_webhook.TELEGRAM_STAFF_LINK_REJECTED_MESSAGE,
            telegram_webhook.TELEGRAM_STAFF_LINK_REPLY_MARKUP,
        )
        rejection_audit = (
            db_session.query(AuditLog)
            .filter(AuditLog.action == "staff_link_token_rejected")
            .order_by(AuditLog.id.desc())
            .first()
        )
        _assert_staff_link_rejection_audit(
            rejection_audit, chat_id=7013, update_id=109, reason="signature_invalid"
        )

    @pytest.mark.asyncio
    async def test_patient_dispatch_routes_staff_start_before_generic_start(
        self, db_session
    ):
        service = telegram_bot.TelegramBotService()
        calls = []
        update = {
            "update_id": 110,
            "message": {
                "message_id": 1,
                "chat": {"id": 7012, "type": "private"},
                "from": {"id": 7012},
                "text": "/start stl_test",
            },
        }

        async def staff_start_handler(update_arg, db_arg, bot_arg):
            assert update_arg is update
            assert db_arg is db_session
            assert bot_arg is service
            calls.append("staff")
            return True

        async def ticket_start_handler(_update, _db, _bot):
            calls.append("ticket")
            return False

        async def contact_handler(_message, _db, _bot):
            calls.append("contact")
            return False

        async def start_handler(_chat_id, _message):
            calls.append("start")

        handled = await service.process_patient_bot_update(
            update,
            db_session,
            staff_start_handler=staff_start_handler,
            ticket_start_handler=ticket_start_handler,
            contact_handler=contact_handler,
            start_handler=start_handler,
            command_handlers={},
            text_handlers={},
        )

        assert handled is True
        assert calls == ["staff"]

    @pytest.mark.parametrize("matches_patient", [True, False])
    @pytest.mark.asyncio
    async def test_contact_requests_verification_regardless_of_phone_match(
        self, db_session, test_patient, monkeypatch, matches_patient
    ):
        monkeypatch.setattr(
            telegram_webhook.settings, "FRONTEND_URL", "https://example.test"
        )
        fake_service = FakeTelegramBotService(active=True)
        phone_number = test_patient.phone if matches_patient else "+998000000000"
        message = {
            "message_id": 1,
            "chat": {"id": 7024, "type": "private"},
            "from": {"id": 7024, "language_code": "ru"},
            "contact": {
                "user_id": 7024,
                "phone_number": phone_number,
            },
        }

        handled = await telegram_webhook._handle_contact_link(
            message, db_session, fake_service
        )

        assert handled is True
        telegram_user = (
            db_session.query(TelegramUser).filter(TelegramUser.chat_id == 7024).one()
        )
        assert telegram_user.patient_id is None
        assert telegram_user.notifications_enabled is False
        assert telegram_user.appointment_reminders is False
        assert telegram_user.lab_notifications is False
        chat_id, text, reply_markup = fake_service._send_message.await_args.args
        assert chat_id == 7024
        assert text == telegram_webhook._localized_text(
            "contact_verification_required", "ru"
        )
        assert phone_number not in text
        assert test_patient.short_name() not in text
        button = reply_markup["inline_keyboard"][0][0]
        assert button["text"] == telegram_webhook._localized_text(
            "onboarding_entry_button", "ru"
        )
        assert button["web_app"]["url"] == (
            "https://example.test" + telegram_webhook.PATIENT_BOOKING_ENTRY_ROUTE
        )

    @pytest.mark.asyncio
    async def test_ticket_qr_link_new_user_prompts_notification_consent(
        self, db_session, qr_test_visit, qr_test_chat_id
    ):
        fake_service = FakeTelegramBotService(active=True)
        token = _seed_ticket_qr(db_session, qr_test_visit)
        update = {
            "update_id": 128,
            "message": {
                "message_id": 1,
                "chat": {"id": qr_test_chat_id, "type": "private"},
                "from": {"id": qr_test_chat_id, "language_code": "uz"},
                "text": f"/start {token}",
            },
        }

        handled = await telegram_webhook._handle_ticket_qr_start(
            update, db_session, fake_service
        )

        assert handled is True
        telegram_user = (
            db_session.query(TelegramUser)
            .filter(TelegramUser.chat_id == qr_test_chat_id)
            .one()
        )
        assert telegram_user.patient_id == qr_test_visit.patient_id
        assert telegram_user.notifications_enabled is False
        assert telegram_user.appointment_reminders is False
        assert telegram_user.lab_notifications is False
        chat_id, text, reply_markup = fake_service._send_message.await_args.args
        assert chat_id == qr_test_chat_id
        assert telegram_webhook._localized_text("ticket_qr_linked", "uz-Latn") in text
        assert (
            telegram_webhook._localized_text("notification_consent", "uz-Latn") in text
        )
        assert reply_markup == telegram_webhook._localized_notification_consent_menu(
            "uz-Latn"
        )
        db_session.refresh(qr_test_visit)
        assert qr_test_visit.confirmation_token is None

        fake_service._send_message.reset_mock()
        assert await telegram_webhook._handle_ticket_qr_start(
            update, db_session, fake_service
        )
        assert fake_service._send_message.await_args.args[1] == (
            telegram_webhook._localized_text("ticket_qr_expired", "uz-Latn")
        )

    @pytest.mark.parametrize(
        "chat,sender_id",
        [
            ({"id": 7025, "type": "group"}, 7025),
            ({"id": 7025, "type": "private"}, 7027),
            ({"id": "7025", "type": "private"}, "7025"),
            ({"id": True, "type": "private"}, True),
        ],
    )
    @pytest.mark.asyncio
    async def test_qr_and_contact_require_matching_private_chat(
        self, db_session, qr_test_visit, chat, sender_id
    ):
        fake_service = FakeTelegramBotService(active=True)
        token = _seed_ticket_qr(db_session, qr_test_visit)
        token_hash = qr_test_visit.confirmation_token
        sender = {"id": sender_id}
        profiles = (
            db_session.query(TelegramUser.id, TelegramUser.patient_id)
            .filter(TelegramUser.chat_id.in_({int(chat["id"]), int(sender_id)}))
            .order_by(TelegramUser.id)
        )
        original_profiles = profiles.all()
        assert await telegram_webhook._handle_ticket_qr_start(
            {"message": {"chat": chat, "from": sender, "text": f"/start {token}"}},
            db_session,
            fake_service,
        )
        assert await telegram_webhook._handle_contact_link(
            {
                "chat": chat,
                "from": sender,
                "contact": {"user_id": sender_id, "phone_number": "+998000000000"},
            },
            db_session,
            fake_service,
        )
        db_session.refresh(qr_test_visit)
        assert qr_test_visit.confirmation_token == token_hash
        assert profiles.all() == original_profiles
        assert (
            db_session.query(TelegramUser)
            .filter(TelegramUser.patient_id == qr_test_visit.patient_id)
            .one_or_none()
            is None
        )
        fake_service._send_message.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_qr_link_conflict_rolls_back_token_consumption(
        self, db_session, qr_test_visit, qr_test_chat_id
    ):
        fake_service = FakeTelegramBotService(active=True)
        token = _seed_ticket_qr(db_session, qr_test_visit)
        token_hash = qr_test_visit.confirmation_token
        expires_at = qr_test_visit.confirmation_expires_at
        linked_chat_id = qr_test_chat_id + 1
        linked_user = _link_patient_to_chat(
            db_session,
            chat_id=linked_chat_id,
            patient_id=qr_test_visit.patient_id,
        )
        assert await telegram_webhook._handle_ticket_qr_start(
            {
                "message": {
                    "chat": {"id": qr_test_chat_id, "type": "private"},
                    "from": {"id": qr_test_chat_id},
                    "text": f"/start {token}",
                }
            },
            db_session,
            fake_service,
        )
        db_session.refresh(qr_test_visit)
        assert qr_test_visit.confirmation_token == token_hash
        assert qr_test_visit.confirmation_expires_at == expires_at
        db_session.refresh(linked_user)
        assert linked_user.patient_id == qr_test_visit.patient_id
        assert linked_user.notifications_enabled is True
        assert (
            db_session.query(TelegramUser)
            .filter(TelegramUser.chat_id == qr_test_chat_id)
            .one_or_none()
            is None
        )
        assert db_session.query(TelegramUser.chat_id).filter(
            TelegramUser.patient_id == qr_test_visit.patient_id
        ).all() == [(linked_chat_id,)]
        assert fake_service._send_message.await_args.args[1] == (
            telegram_webhook._localized_text("ticket_qr_link_failed", "ru")
        )

    @pytest.mark.asyncio
    async def test_contact_and_ordinary_start_preserve_link_and_profile_flags(
        self, db_session, test_patient, monkeypatch
    ):
        monkeypatch.setattr(
            telegram_webhook.settings, "FRONTEND_URL", "https://example.test"
        )
        fake_service = FakeTelegramBotService(active=True)
        chat_id = 7028
        profile = _link_patient_to_chat(
            db_session, chat_id=chat_id, patient_id=test_patient.id
        )
        profile.active = False
        profile.blocked = True
        profile.lab_notifications = False
        db_session.commit()

        message = {
            "chat": {"id": chat_id, "type": "private"},
            "from": {"id": chat_id},
        }
        assert await telegram_webhook._handle_contact_link(
            {
                **message,
                "contact": {
                    "user_id": chat_id,
                    "phone_number": test_patient.phone,
                },
            },
            db_session,
            fake_service,
        )
        assert await telegram_webhook._handle_clinic_bot_update(
            {"message": {**message, "text": "/start"}},
            db_session,
            fake_service,
        )
        db_session.refresh(profile)
        assert profile.patient_id == test_patient.id
        assert profile.active is False
        assert profile.blocked is True
        assert profile.notifications_enabled is True
        assert profile.appointment_reminders is True
        assert profile.lab_notifications is False

    @pytest.mark.asyncio
    async def test_contact_guidance_then_qr_consent_reaches_localized_menu(
        self, db_session, qr_test_visit, qr_test_chat_id, monkeypatch
    ):
        monkeypatch.setattr(
            telegram_webhook.settings, "FRONTEND_URL", "https://example.test"
        )
        chat_id = qr_test_chat_id
        fake_service = FakeTelegramBotService(active=True)
        start_update = {
            "update_id": 129,
            "message": {
                "message_id": 1,
                "chat": {"id": chat_id, "type": "private"},
                "from": {"id": chat_id, "language_code": "ru"},
                "text": "/start",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            start_update, db_session, fake_service
        )

        assert handled is True
        fake_service._send_message.assert_awaited_once_with(
            chat_id,
            telegram_webhook._localized_text("language_prompt", "ru"),
            telegram_webhook.TELEGRAM_LANGUAGE_MENU,
        )
        fake_service._send_message.reset_mock()

        language_update = {
            "update_id": 130,
            "message": {
                "message_id": 2,
                "chat": {"id": chat_id, "type": "private"},
                "from": {"id": chat_id, "language_code": "ru"},
                "text": "O'zbekcha",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            language_update, db_session, fake_service
        )

        assert handled is True
        telegram_user = (
            db_session.query(TelegramUser).filter(TelegramUser.chat_id == chat_id).one()
        )
        assert telegram_user.language_code == "uz-Latn"
        assert telegram_user.patient_id is None
        assert telegram_user.notifications_enabled is False
        chat_arg, text_arg, reply_markup = fake_service._send_message.await_args.args
        assert chat_arg == chat_id
        assert (
            telegram_webhook._localized_text("language_selected", "uz-Latn") in text_arg
        )
        assert telegram_webhook._localized_text("share_contact", "uz-Latn") in text_arg
        assert reply_markup == _expected_onboarding_menu("uz-Latn")
        fake_service._send_message.reset_mock()

        contact_update = {
            "update_id": 131,
            "message": {
                "message_id": 3,
                "chat": {"id": chat_id, "type": "private"},
                "from": {"id": chat_id, "language_code": "uz"},
                "contact": {
                    "user_id": chat_id,
                    "phone_number": qr_test_visit.patient.phone,
                },
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            contact_update, db_session, fake_service
        )

        assert handled is True
        db_session.refresh(telegram_user)
        assert telegram_user.patient_id is None
        assert telegram_user.notifications_enabled is False
        chat_arg, text_arg, reply_markup = fake_service._send_message.await_args.args
        assert chat_arg == chat_id
        assert text_arg == telegram_webhook._localized_text(
            "contact_verification_required", "uz-Latn"
        )
        assert reply_markup["inline_keyboard"][0][0]["text"] == (
            telegram_webhook._localized_text("onboarding_entry_button", "uz-Latn")
        )
        fake_service._send_message.reset_mock()

        token = _seed_ticket_qr(db_session, qr_test_visit)
        qr_update = {
            "update_id": 132,
            "message": {
                "message_id": 4,
                "chat": {"id": chat_id, "type": "private"},
                "from": {"id": chat_id, "language_code": "uz"},
                "text": f"/start {token}",
            },
        }
        assert await telegram_webhook._handle_clinic_bot_update(
            qr_update, db_session, fake_service
        )
        db_session.refresh(telegram_user)
        assert telegram_user.patient_id == qr_test_visit.patient_id
        assert telegram_user.notifications_enabled is False
        chat_arg, text_arg, reply_markup = fake_service._send_message.await_args.args
        assert chat_arg == chat_id
        assert (
            telegram_webhook._localized_text("ticket_qr_linked", "uz-Latn") in text_arg
        )
        assert (
            telegram_webhook._localized_text("notification_consent", "uz-Latn")
            in text_arg
        )
        assert reply_markup == telegram_webhook._localized_notification_consent_menu(
            "uz-Latn"
        )
        fake_service._send_message.reset_mock()

        consent_update = {
            "update_id": 133,
            "message": {
                "message_id": 5,
                "chat": {"id": chat_id, "type": "private"},
                "from": {"id": chat_id, "language_code": "uz"},
                "text": "Xabarnomalarga roziman",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            consent_update, db_session, fake_service
        )

        assert handled is True
        db_session.refresh(telegram_user)
        assert telegram_user.notifications_enabled is True
        assert telegram_user.appointment_reminders is True
        assert telegram_user.lab_notifications is True
        fake_service._send_message.assert_awaited_once_with(
            chat_id,
            telegram_webhook._localized_text("notifications_enabled", "uz-Latn"),
            telegram_webhook._localized_main_menu("uz-Latn"),
        )
        template_keys = [
            row.template_key
            for row in (
                db_session.query(TelegramMessage)
                .filter(TelegramMessage.chat_id == chat_id)
                .order_by(TelegramMessage.id.asc())
                .all()
            )
        ]
        assert template_keys == [
            "telegram_patient_language_prompt",
            "telegram_patient_language_selected_needs_contact",
            "telegram_patient_contact_verification_required",
            "telegram_patient_notifications_enabled",
        ]

    def test_queue_message_reports_linked_patient_position_and_cabinet(
        self, db_session, test_patient, test_daily_queue, test_queue_entry
    ):
        _link_patient_to_chat(db_session, chat_id=7002, patient_id=test_patient.id)
        now = datetime.utcnow()
        test_daily_queue.cabinet_number = "205"
        test_queue_entry.number = 2
        test_queue_entry.status = "waiting"
        test_queue_entry.queue_time = now
        earlier_entry = OnlineQueueEntry(
            queue_id=test_daily_queue.id,
            number=1,
            patient_id=None,
            patient_name="Earlier Patient",
            source="desk",
            status="waiting",
            queue_time=now - timedelta(minutes=5),
        )
        db_session.add(earlier_entry)
        db_session.commit()

        message = telegram_webhook._clinic_queue_message(db_session, 7002)

        assert "№2" in message
        assert "позиция: 2" in message
        assert "Кабинет 205" in message
        assert "Кардиология" in message

    def test_queue_status_refresh_preserves_ordering_and_queue_time(
        self, db_session, test_patient, test_daily_queue, test_queue_entry
    ):
        _link_patient_to_chat(db_session, chat_id=7003, patient_id=test_patient.id)
        test_daily_queue.day = date.today()
        first_time = datetime.utcnow().replace(microsecond=0) - timedelta(minutes=20)
        linked_time = first_time + timedelta(minutes=10)
        later_time = linked_time + timedelta(minutes=10)
        test_queue_entry.number = 2
        test_queue_entry.status = "waiting"
        test_queue_entry.queue_time = linked_time
        test_queue_entry.patient_id = test_patient.id
        first_entry = OnlineQueueEntry(
            queue_id=test_daily_queue.id,
            number=1,
            patient_id=None,
            patient_name="First Patient",
            source="desk",
            status="waiting",
            queue_time=first_time,
        )
        later_entry = OnlineQueueEntry(
            queue_id=test_daily_queue.id,
            number=3,
            patient_id=None,
            patient_name="Later Patient",
            source="desk",
            status="waiting",
            queue_time=later_time,
        )
        db_session.add_all([later_entry, first_entry])
        db_session.commit()
        db_session.refresh(test_queue_entry)
        db_session.refresh(first_entry)
        db_session.refresh(later_entry)
        original_snapshot = [
            (entry.id, entry.number, entry.status, entry.queue_time)
            for entry in [first_entry, test_queue_entry, later_entry]
        ]

        first_message = telegram_webhook._clinic_queue_message(db_session, 7003)
        second_message = telegram_webhook._clinic_queue_message(db_session, 7003)

        assert first_message == second_message
        assert str(test_queue_entry.number) in second_message
        assert telegram_webhook._queue_entry_position(db_session, test_queue_entry) == 2
        db_session.refresh(first_entry)
        db_session.refresh(test_queue_entry)
        db_session.refresh(later_entry)
        assert [
            (entry.id, entry.number, entry.status, entry.queue_time)
            for entry in [first_entry, test_queue_entry, later_entry]
        ] == original_snapshot
        assert (
            db_session.query(OnlineQueueEntry)
            .filter(OnlineQueueEntry.queue_id == test_daily_queue.id)
            .order_by(
                OnlineQueueEntry.priority.desc(),
                OnlineQueueEntry.queue_time.asc(),
                OnlineQueueEntry.id.asc(),
            )
            .all()
        ) == [first_entry, test_queue_entry, later_entry]

    def test_visits_message_lists_linked_patient_visits_without_medical_details(
        self, db_session, test_patient, test_visit
    ):
        _link_patient_to_chat(db_session, chat_id=7005, patient_id=test_patient.id)
        test_visit.status = "open"
        test_visit.notes = "diagnosis: private clinical note"
        db_session.commit()

        message = telegram_webhook._clinic_visits_message(db_session, 7005)

        assert f"#{test_visit.id}" in message
        assert test_visit.visit_date.isoformat() in message
        assert "open" in message
        assert "diagnosis" not in message
        assert "private clinical note" not in message
        if test_patient.phone:
            assert test_patient.phone not in message

    @pytest.mark.asyncio
    async def test_profile_command_opens_cabinet_without_patient_data(
        self, db_session, test_patient, test_visit, monkeypatch
    ):
        monkeypatch.setattr(
            telegram_webhook.settings, "FRONTEND_URL", "https://clinic.example"
        )
        _link_patient_to_chat(db_session, chat_id=7022, patient_id=test_patient.id)
        test_visit.status = "open"
        test_visit.notes = "diagnosis: private clinical note"
        db_session.commit()
        fake_service = FakeTelegramBotService(active=True)
        update = {
            "update_id": 122,
            "message": {
                "message_id": 1,
                "chat": {"id": 7022, "type": "private"},
                "from": {"id": 7022},
                "text": "/profile",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            update, db_session, fake_service
        )

        assert handled is True
        fake_service._send_message.assert_awaited_once()
        chat_id, message, reply_markup = fake_service._send_message.await_args.args
        assert chat_id == 7022
        assert message == telegram_webhook._localized_text("patient_open_cabinet", "ru")
        assert reply_markup == {
            "inline_keyboard": [
                [
                    {
                        "text": telegram_webhook._localized_text(
                            "patient_cabinet_entry_button", "ru"
                        ),
                        "web_app": {
                            "url": "https://clinic.example"
                            + admin_telegram.PATIENT_MINI_APP_ENTRY_ROUTE
                            + "?section=cabinet"
                        },
                    }
                ]
            ]
        }
        assert test_patient.first_name not in message
        assert f"#{test_visit.id}" not in message
        assert "open" not in message
        assert "diagnosis" not in message
        assert "private clinical note" not in message
        if test_patient.phone:
            assert test_patient.phone not in message

    def test_payments_message_calculates_debt_from_queue_total_and_payments(
        self, db_session, test_patient, test_visit, test_queue_entry
    ):
        _link_patient_to_chat(db_session, chat_id=7003, patient_id=test_patient.id)
        test_queue_entry.visit_id = test_visit.id
        test_queue_entry.total_amount = 120000
        db_session.add_all(
            [
                Payment(
                    visit_id=test_visit.id,
                    amount=Decimal("50000"),
                    status="paid",
                    method="cash",
                ),
                Payment(
                    visit_id=test_visit.id,
                    amount=Decimal("10000"),
                    status="pending",
                    method="cash",
                ),
            ]
        )
        db_session.commit()

        message = telegram_webhook._clinic_payments_message(db_session, 7003)

        assert "Начислено: 120 000 сум" in message
        assert "Оплачено: 50 000 сум" in message
        assert "Долг: 70 000 сум" in message
        assert "Ожидает подтверждения: 10 000 сум" in message

    def test_payments_message_uses_protected_entry_without_visit_ids(
        self, db_session, test_patient, test_visit, test_queue_entry, monkeypatch
    ):
        monkeypatch.setattr(
            telegram_webhook.settings,
            "FRONTEND_URL",
            "https://clinic.example",
            raising=False,
        )
        _link_patient_to_chat(db_session, chat_id=7023, patient_id=test_patient.id)
        test_queue_entry.visit_id = test_visit.id
        test_queue_entry.total_amount = 120000
        db_session.commit()

        message = telegram_webhook._clinic_payments_message(db_session, 7023)

        assert (
            telegram_webhook._localized_text("payments_visits", "ru").format(count=1)
            in message
        )
        assert (
            telegram_webhook._localized_text("payments_protected_entry", "ru")
            in message
        )
        assert (
            telegram_webhook._localized_text("payments_online_unavailable", "ru")
            not in message
        )
        assert f"#{test_visit.id}" not in message

    @pytest.mark.asyncio
    async def test_payments_command_sends_protected_entry_button_without_internal_ids(
        self, db_session, test_patient, test_visit, test_queue_entry, monkeypatch
    ):
        monkeypatch.setattr(
            telegram_webhook.settings,
            "FRONTEND_URL",
            "https://clinic.example/",
            raising=False,
        )
        _link_patient_to_chat(db_session, chat_id=7024, patient_id=test_patient.id)
        test_queue_entry.visit_id = test_visit.id
        test_queue_entry.total_amount = 120000
        payment = Payment(
            visit_id=test_visit.id,
            amount=Decimal("10000"),
            status="pending",
            method="cash",
        )
        db_session.add(payment)
        db_session.commit()
        db_session.refresh(payment)
        fake_service = FakeTelegramBotService(active=True)
        update = {
            "update_id": 124,
            "message": {
                "message_id": 1,
                "chat": {"id": 7024, "type": "private"},
                "from": {"id": 7024},
                "text": "/payments",
            },
        }

        handled = await telegram_webhook._handle_clinic_bot_update(
            update, db_session, fake_service
        )

        assert handled is True
        fake_service._send_message.assert_awaited_once()
        chat_id, message, reply_markup = fake_service._send_message.await_args.args
        assert chat_id == 7024
        assert message == telegram_webhook._localized_text(
            "patient_open_payments", "ru"
        )
        assert "120 000" not in message
        assert "10 000" not in message
        assert reply_markup == {
            "inline_keyboard": [
                [
                    {
                        "text": telegram_webhook._localized_text(
                            "payments_entry_button", "ru"
                        ),
                        "web_app": {
                            "url": "https://clinic.example"
                            + admin_telegram.PATIENT_PAYMENT_ENTRY_ROUTE,
                        },
                    }
                ]
            ]
        }
        assert str(test_patient.id) not in str(reply_markup)
        assert str(test_visit.id) not in str(reply_markup)
        assert str(payment.id) not in str(reply_markup)
        telegram_payload = f"{message} {reply_markup}"
        assert f"#{test_visit.id}" not in telegram_payload
        assert "patient_id" not in telegram_payload
        assert "visit_id" not in telegram_payload
        assert "payment_id" not in telegram_payload
        assert "invoice_id" not in telegram_payload
        assert "/payment/success" not in telegram_payload
        assert "/payment/cancel" not in telegram_payload
        assert "/internal-demo/payment-test" not in telegram_payload

    def test_ready_lab_reports_are_filtered_by_patient_status_and_limited(
        self, db_session, test_patient
    ):
        other_patient = Patient(first_name="Other", last_name="Patient")
        template = LabReportTemplate(
            code="TG_TEST_REPORT",
            name="Telegram Test Report",
            family="test",
        )
        db_session.add_all([other_patient, template])
        db_session.flush()
        version = LabReportTemplateVersion(
            template_id=template.id,
            version_no=1,
            status="PUBLISHED",
            layout_preset="default",
            page_settings={},
            branding_overrides={},
            signer_defaults={},
        )
        db_session.add(version)
        db_session.flush()
        base_time = datetime.utcnow()
        ready_instances = [
            _create_lab_report_instance(
                db_session,
                patient_id=test_patient.id,
                template=template,
                version=version,
                status_value=status_value,
                created_at=base_time + timedelta(minutes=index),
            )
            for index, status_value in enumerate(
                ["FINALIZED", "PRINTED", "FINALIZED", "PRINTED"], start=1
            )
        ]
        _create_lab_report_instance(
            db_session,
            patient_id=test_patient.id,
            template=template,
            version=version,
            status_value="DRAFT",
            created_at=base_time + timedelta(minutes=99),
        )
        _create_lab_report_instance(
            db_session,
            patient_id=other_patient.id,
            template=template,
            version=version,
            status_value="FINALIZED",
            created_at=base_time + timedelta(minutes=100),
        )
        db_session.commit()

        result = telegram_webhook._latest_ready_lab_report_instances(
            db_session, test_patient.id
        )

        assert len(result) == 3
        assert {item.patient_id for item in result} == {test_patient.id}
        assert {item.status for item in result} <= {"FINALIZED", "PRINTED"}
        assert [item.id for item in result] == [
            ready_instances[3].id,
            ready_instances[2].id,
            ready_instances[1].id,
        ]

    @pytest.mark.asyncio
    async def test_lab_results_flow_opens_protected_section_without_sending_pdf(
        self, db_session, test_patient, monkeypatch
    ):
        monkeypatch.setattr(
            telegram_webhook.settings, "FRONTEND_URL", "https://clinic.example"
        )
        _link_patient_to_chat(db_session, chat_id=7004, patient_id=test_patient.id)
        fake_service = FakeTelegramBotService(active=True)
        fake_instance = SimpleNamespace(id=456)
        monkeypatch.setattr(
            telegram_webhook,
            "_latest_ready_lab_report_instances",
            lambda db, patient_id: [fake_instance],
        )
        monkeypatch.setattr(
            telegram_webhook,
            "_build_lab_report_pdf",
            lambda db, instance: (
                "result.pdf",
                b"%PDF-1.4",
                "Ready result",
            ),
        )

        assert await telegram_webhook._handle_clinic_bot_update(
            {
                "message": {
                    "chat": {"id": 7004, "type": "private"},
                    "from": {"id": 7004},
                    "text": "/results",
                },
            },
            db_session,
            fake_service,
        )
        fake_service._send_document.assert_not_awaited()
        fake_service._send_message.assert_awaited_once()
        chat_id, message, reply_markup = fake_service._send_message.await_args.args
        assert chat_id == 7004
        assert message == telegram_webhook._localized_text("patient_open_results", "ru")
        assert "Ready result" not in message
        assert reply_markup == {
            "inline_keyboard": [
                [
                    {
                        "text": telegram_webhook._localized_text(
                            "results_entry_button", "ru"
                        ),
                        "web_app": {
                            "url": "https://clinic.example"
                            + admin_telegram.PATIENT_MINI_APP_ENTRY_ROUTE
                            + "?section=results"
                        },
                    }
                ]
            ]
        }
        log = (
            db_session.query(TelegramMessage)
            .filter(TelegramMessage.chat_id == 7004)
            .one()
        )
        assert log.related_entity_id is None
        assert log.related_entity_type is None
        assert log.message_type == "patient_bot_reply"
        assert log.template_key == "telegram_patient_results"
        assert log.status == "sent"
        assert log.message_id is None

    @pytest.mark.asyncio
    async def test_telegram_bot_service_send_document_posts_pdf_bytes(
        self, monkeypatch
    ):
        captured = {}

        class FakeResponse:
            status_code = 200

            def json(self):
                return {"ok": True, "result": {"message_id": 88}}

        def fake_post(url, data, files, timeout):
            captured["url"] = url
            captured["data"] = data
            captured["files"] = files
            captured["timeout"] = timeout
            return FakeResponse()

        monkeypatch.setattr(telegram_bot.requests, "post", fake_post)
        service = telegram_bot.TelegramBotService()
        service.bot_token = "bot-token"

        ok, message_id, error = await service._send_document(
            7005,
            "service-result.pdf",
            b"%PDF-1.4 service",
            "Service result",
        )

        assert ok is True
        assert message_id == 88
        assert error is None
        assert captured["url"].endswith("/sendDocument")
        assert captured["data"] == {
            "chat_id": 7005,
            "caption": "Service result",
            "parse_mode": "HTML",
        }
        assert captured["files"]["document"] == (
            "service-result.pdf",
            b"%PDF-1.4 service",
            "application/pdf",
        )
        assert captured["timeout"] == 20

    @pytest.mark.asyncio
    async def test_telegram_bot_service_blocks_corrupted_send_message(
        self, monkeypatch
    ):
        captured = []

        class FakeResponse:
            status_code = 200

            def json(self):
                return {"ok": True}

        def fake_post(url, json, timeout):
            captured.append({"url": url, "json": json, "timeout": timeout})
            return FakeResponse()

        monkeypatch.setattr(telegram_bot.requests, "post", fake_post)
        service = telegram_bot.TelegramBotService()
        service.bot_token = "bot-token"

        assert await service._send_message(7006, "???? Mini App") is False
        assert captured == []

        valid_ru_text = "\u041a\u0430\u0431\u0438\u043d\u0435\u0442 \u043f\u0430\u0446\u0438\u0435\u043d\u0442\u0430"
        assert telegram_bot.telegram_text_corruption_reason(valid_ru_text) is None
        assert await service._send_message(7006, valid_ru_text) is True
        assert len(captured) == 1
        assert captured[0]["json"]["text"] == valid_ru_text

    @pytest.mark.asyncio
    async def test_patient_bot_reply_blocks_corrupted_log_text(self, db_session):
        fake_service = FakeTelegramBotService(active=True)

        sent = await telegram_webhook._send_patient_bot_reply(
            db_session,
            fake_service,
            7007,
            "???? Mini App",
            telegram_webhook._localized_main_menu("ru"),
            "telegram_patient_help",
        )

        assert sent is False
        fake_service._send_message.assert_not_awaited()
        log = (
            db_session.query(TelegramMessage)
            .filter(TelegramMessage.chat_id == 7007)
            .one()
        )
        assert log.status == "failed"
        assert log.message_text == "[blocked_corrupted_text]"
        assert log.error_message == "blocked_corrupted_text:question_mark_run"

    def test_patient_facing_localized_templates_have_no_corruption_markers(self):
        for key, values in telegram_webhook.TELEGRAM_LOCALIZED_TEXTS.items():
            for language, text in values.items():
                assert telegram_bot.telegram_text_corruption_reason(text) is None, (
                    key,
                    language,
                    telegram_bot.telegram_text_corruption_reason(text),
                )

    @pytest.mark.asyncio
    async def test_telegram_bot_service_registers_patient_commands(self, monkeypatch):
        captured = []

        class FakeResponse:
            status_code = 200

            def json(self):
                return {"ok": True, "result": True}

        def fake_post(url, json, timeout):
            captured.append({"url": url, "json": json, "timeout": timeout})
            return FakeResponse()

        monkeypatch.setattr(telegram_bot.requests, "post", fake_post)
        service = telegram_bot.TelegramBotService()
        service.bot_token = "bot-token"

        ok, error = await service.set_patient_bot_commands()

        assert ok is True
        assert error is None
        assert len(captured) == 3 + len(telegram_bot.PATIENT_BOT_PROFILE_TEXTS)
        assert [item["json"].get("language_code") for item in captured[:2]] == [
            None,
            "uz",
        ]
        assert captured[0]["url"].endswith("/setMyCommands")
        assert captured[1]["url"].endswith("/setMyCommands")
        assert captured[2]["url"].endswith("/setChatMenuButton")
        assert captured[0]["json"]["commands"] == telegram_bot.PATIENT_BOT_COMMANDS_RU
        assert captured[1]["json"]["commands"] == telegram_bot.PATIENT_BOT_COMMANDS_UZ
        assert captured[2]["json"] == {
            "menu_button": telegram_bot.PATIENT_BOT_MENU_BUTTON
        }
        profile_calls = captured[3:]
        assert [item["url"].rsplit("/", 1)[-1] for item in profile_calls] == [
            item["method"] for item in telegram_bot.PATIENT_BOT_PROFILE_TEXTS
        ]
        assert [item["json"] for item in profile_calls] == [
            item["payload"] for item in telegram_bot.PATIENT_BOT_PROFILE_TEXTS
        ]
        ru_command_names = [
            command["command"] for command in captured[0]["json"]["commands"]
        ]
        uz_command_names = [
            command["command"] for command in captured[1]["json"]["commands"]
        ]
        assert len(ru_command_names) == len(set(ru_command_names))
        assert len(uz_command_names) == len(set(uz_command_names))
        assert {command["command"] for command in captured[0]["json"]["commands"]} == {
            "start",
            "menu",
            "book",
            "queue",
            "visits",
            "payments",
            "results",
            "services",
            "forms",
            "documents",
            "doctors",
            "cabinet",
            "profile",
            "settings",
            "support",
            "help",
        }
        assert {command["command"] for command in captured[1]["json"]["commands"]} == {
            "start",
            "menu",
            "book",
            "queue",
            "visits",
            "payments",
            "results",
            "services",
            "forms",
            "documents",
            "doctors",
            "cabinet",
            "profile",
            "settings",
            "support",
            "help",
        }
