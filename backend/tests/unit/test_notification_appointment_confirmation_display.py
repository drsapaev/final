"""Synthetic group 59 regressions; all transport and database calls are recorded only."""

from datetime import date, datetime
from unittest.mock import Mock

import pytest

from app.models.appointment import Appointment
from app.models.clinic import Doctor
from app.models.patient import Patient
from app.models.user import User
from app.services.notifications_pkg._appointments import AppointmentsMixin


class _Query:
    def __init__(self, value):
        self.value = value

    def filter(self, *_args):
        return self

    def first(self):
        return self.value


class _Session:
    def __init__(self, appointment, user):
        self.appointment = appointment
        self.user = user

    def query(self, model):
        if model is Appointment:
            return _Query(self.appointment)
        if model is User:
            return _Query(self.user)
        if model is Patient:
            return _Query(self.appointment.patient)
        raise AssertionError("Unexpected query; no database connections allowed")


class _RecordingSender(AppointmentsMixin):
    def __init__(self):
        self.push = []
        self.email = []
        self.sms = []
        self.telegram = []
        self.channel_checks = []

    def _patient_channel_opted_in(self, **kwargs):
        # Select the synthetic opted-in branch; never call a live transport.
        self.channel_checks.append(kwargs)
        return True

    async def send_push(self, **kwargs):
        self.push.append(kwargs)
        return True

    async def send_email(self, *args):
        self.email.append(args)
        return True

    async def send_sms(self, *args):
        self.sms.append(args)
        return True

    async def send_patient_telegram_event_notification(self, **kwargs):
        self.telegram.append(kwargs)
        return True


@pytest.fixture
def blocked_connections(monkeypatch):
    def blocked(*_args, **_kwargs):
        raise AssertionError("External connections are prohibited in this synthetic test")

    mocks = [Mock(side_effect=blocked) for _ in range(3)]
    for target, recording in zip(
        ("socket.socket.connect", "socket.socket.connect_ex", "socket.create_connection"),
        mocks,
    ):
        monkeypatch.setattr(target, recording)
    yield
    for recording in mocks:
        recording.assert_not_called()


def _fixture(doctor, appointment_time):
    recipient = User(id=101, full_name="SYNTHETIC recipient")
    patient = Patient(id=102, user_id=101, email="SYNTHETIC_EMAIL", phone="SYNTHETIC_PHONE")
    appointment = Appointment(
        id=103, patient_id=102, patient=patient, doctor=doctor,
        appointment_date=date(2026, 11, 14), appointment_time=appointment_time,
    )
    return appointment, _Session(appointment, recipient)


def _assert_four_channels(sender, result, *, reports_inbox=False):
    expected = {"email": True, "sms": True, "telegram": True}
    if reports_inbox:
        expected["inbox"] = True
    assert result == expected
    assert len(sender.push) == len(sender.email) == len(sender.sms) == len(sender.telegram) == 1
    assert [check["channel"] for check in sender.channel_checks] == ["email", "sms"]


def _messages(sender):
    return [
        sender.push[0]["message"], sender.email[0][2],
        sender.sms[0][1], sender.telegram[0]["metadata"]["visit_date"],
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("kind", "expected_name"),
    [("full", "SYNTHETIC doctor"), ("username", "SYNTHETIC username"),
     ("no_user", "Врач"), ("no_doctor", "Врач")],
)
async def test_appointment_confirmation_uses_canonical_doctor_name(
    blocked_connections, kind, expected_name
):
    doctor = None
    if kind != "no_doctor":
        doctor_user = None
        if kind != "no_user":
            doctor_user = User(
                id=105, full_name="SYNTHETIC doctor" if kind == "full" else None,
                username="SYNTHETIC username",
            )
        doctor = Doctor(id=104, user=doctor_user)
    appointment, db = _fixture(doctor, "15:30")
    sender = _RecordingSender()
    result = await sender.send_appointment_confirmation(db, appointment.id)
    _assert_four_channels(sender, result, reports_inbox=True)
    assert expected_name in sender.push[0]["message"]
    assert expected_name in sender.email[0][2]
    assert expected_name in sender.sms[0][1]
    assert sender.telegram[0]["metadata"]["doctor_name"] == expected_name


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("appointment_time", "expected_time"),
    [("15:30", "15:30"), ("00:00", "00:00"), (None, None), ("", None), ("invalid", None)],
)
async def test_appointment_confirmation_does_not_invent_midnight(
    blocked_connections, appointment_time, expected_time
):
    appointment, db = _fixture(None, appointment_time)
    sender = _RecordingSender()
    result = await sender.send_appointment_confirmation(db, appointment.id)
    _assert_four_channels(sender, result, reports_inbox=True)
    messages = _messages(sender)
    assert all("14.11" in message for message in messages)
    if expected_time is None:
        assert all("00:00" not in message for message in messages)
        assert "придите за 10 минут" not in sender.email[0][2]
    else:
        assert all(expected_time in message for message in messages)
        assert "придите за 10 минут" in sender.email[0][2]
    assert appointment.appointment_time == appointment_time
    assert appointment.appointment_date == date(2026, 11, 14)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("visit_date", "expected_date", "expected_time"),
    [
        (datetime(2026, 11, 14, 0, 0), "2026-11-14T00:00:00", "00:00"),
        (datetime(2026, 11, 14, 15, 30), "2026-11-14T15:30:00", "15:30"),
        (date(2026, 11, 14), "2026-11-14", None),
    ],
)
async def test_direct_confirmation_preserves_explicit_midnight_and_date_payload(
    blocked_connections, visit_date, expected_date, expected_time
):
    appointment, db = _fixture(None, None)
    sender = _RecordingSender()
    result = await sender.send_visit_confirmation(
        patient_email=appointment.patient.email,
        patient_phone=appointment.patient.phone,
        visit_date=visit_date,
        doctor_name="SYNTHETIC doctor", department="SYNTHETIC department",
        db=db, patient_id=appointment.patient_id,
    )
    _assert_four_channels(sender, result)
    assert sender.push[0]["data"]["visit_date"] == expected_date
    messages = _messages(sender)
    assert all("14.11" in message for message in messages)
    if expected_time is None:
        assert all("00:00" not in message for message in messages)
    else:
        assert all(expected_time in message for message in messages)


@pytest.mark.asyncio
@pytest.mark.parametrize("language", ["ru", "uz-Latn"])
@pytest.mark.parametrize("appointment_time", [None, "00:00"])
async def test_appointment_confirmation_opt_out_and_real_telegram_renderer(
    blocked_connections, language, appointment_time
):
    from app.services.notifications_pkg._helpers import _patient_telegram_event_message

    appointment, db = _fixture(None, appointment_time)
    sender = _RecordingSender()
    sender._patient_channel_opted_in = Mock(return_value=False)

    result = await sender.send_appointment_confirmation(db, appointment.id)

    assert result == {"telegram": True, "inbox": True}
    assert sender.email == sender.sms == []
    assert len(sender.push) == len(sender.telegram) == 1
    assert [
        call.kwargs["channel"]
        for call in sender._patient_channel_opted_in.call_args_list
    ] == ["email", "sms"]

    message = _patient_telegram_event_message(
        sender.telegram[0]["event_type"], language, sender.telegram[0]["metadata"]
    )
    assert message is not None
    assert "14.11.2026" in message
    assert ("00:00" in message) is (appointment_time == "00:00")
