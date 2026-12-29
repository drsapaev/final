"""A public paper code is reusable on one morning, not a queue ticket."""

from datetime import datetime, timedelta
from urllib.parse import parse_qs, urlparse

import pytest

from app.models.online_queue import (
    DailyQueue,
    OnlineQueueEntry,
    QueueJoinSession,
    QueueToken,
)
from app.services import morning_qr
from app.services.queue_service import queue_service

BASE = "/api/v1/queue"
PRINT = f"{BASE}/admin/morning-qr"
START = f"{BASE}/morning-qr/start"


@pytest.fixture
def clock(monkeypatch):
    point = [
        datetime.now(morning_qr.TASHKENT).replace(
            hour=7, minute=0, second=0, microsecond=0
        )
    ]
    monkeypatch.setattr(morning_qr, "now", lambda: point[0])
    return point


def issue(client, headers, day, doctor=None):
    data = {"target_date": day.isoformat(), "scope": "clinic"}
    if doctor:
        data.update(scope="doctor", specialist_id=doctor.id)
    result = client.post(PRINT, headers=headers, json=data)
    assert result.status_code == 200
    poster = result.json()
    assert poster["opens_at"] == f"{day}T07:00:00+05:00"
    assert poster["qr_code_base64"].startswith("data:image/png;base64,")
    url = urlparse(poster["qr_url"])
    assert url.path == "/queue/join"
    return parse_qs(url.query)["token"][0]


def test_print_after_holidays_does_not_open_or_reserve(
    client,
    db_session,
    registrar_auth_headers,
    test_doctor,
    clock,
):
    target = clock[0].date()
    clock[0] -= timedelta(days=4)
    models = (DailyQueue, QueueToken, QueueJoinSession, OnlineQueueEntry)
    before = [db_session.query(model).count() for model in models]
    address = issue(client, registrar_auth_headers, target, test_doctor)
    preview = client.get(f"{BASE}/qr-tokens/{address}/info")
    assert preview.status_code == 200
    assert preview.json()["status"] == "before_start_time"
    assert preview.json()["target_date"] == str(target)
    assert client.post(START, json={"token": address}).status_code == 409
    clock[0] += timedelta(days=4, seconds=-1)
    assert client.post(START, json={"token": address}).status_code == 409
    assert [db_session.query(model).count() for model in models] == before
    clock[0] += timedelta(seconds=1)
    started = client.post(START, json={"token": address})
    assert started.status_code == 200
    info = started.json()["queue_info"]
    assert info["specialist_id"] == test_doctor.id
    assert info["target_date"] == str(target)
    assert info["token"] == address
    assert info["start_time"] == "07:00" and info["end_time"] is None
    assert not info["is_clinic_wide"]
    second = client.post(START, json={"token": address})
    assert second.status_code == 200
    assert second.json()["session_token"] != started.json()["session_token"]
    assert db_session.query(OnlineQueueEntry).count() == before[-1]
    assert db_session.query(QueueToken).count() == before[1] + 2
    clock[0] += timedelta(days=1)
    assert client.post(START, json={"token": address}).status_code == 409
    # A form left open overnight must not turn into a next-day ticket.
    submission = {
        "session_token": second.json()["session_token"],
        "patient_name": "SYNTHETIC-MIDNIGHT",
        "phone": "+998000000000",
    }
    assert client.post(f"{BASE}/join/complete", json=submission).status_code in (
        400,
        409,
    )
    assert db_session.query(OnlineQueueEntry).count() == before[-1]


def test_scope_signature_roles_and_past_day(
    client, registrar_auth_headers, test_doctor, clock
):
    today = clock[0].date()
    req = {"target_date": str(today), "scope": "clinic"}
    assert client.post(PRINT, json=req).status_code in (401, 403)
    for fields in (
        {"target_date": str(today - timedelta(days=1))},
        {"scope": "doctor"},
        {"specialist_id": test_doctor.id},
        {"expires_hours": 58},
    ):
        assert (
            client.post(
                PRINT, headers=registrar_auth_headers, json={**req, **fields}
            ).status_code
            == 422
        )
    address = issue(client, registrar_auth_headers, today, test_doctor)
    for altered in (
        address.replace(str(today), str(today + timedelta(days=1))),
        address.replace(f".{test_doctor.id}.", ".0."),
        address + "x",
    ):
        assert client.post(START, json={"token": altered}).status_code == 404
    assert client.post(f"{BASE}/join/start", json={"token": address}).status_code == 400


def test_reception_between_scan_and_submit_blocks_new_ticket(
    client,
    db_session,
    registrar_auth_headers,
    test_doctor,
    clock,
):
    today = clock[0].date()
    address = issue(client, registrar_auth_headers, today, test_doctor)
    started = client.post(START, json={"token": address})
    assert started.status_code == 200
    row = (
        db_session.query(DailyQueue)
        .filter_by(day=today, specialist_id=test_doctor.id)
        .one()
    )
    before = db_session.query(OnlineQueueEntry).filter_by(queue_id=row.id).count()
    params = {"day": str(today), "specialist_id": test_doctor.id}
    opened = client.post(
        "/api/v1/registrar/open-reception",
        params=params,
        headers=registrar_auth_headers,
    )
    assert opened.status_code == 200
    preview = client.get(f"{BASE}/qr-tokens/{address}/info")
    assert preview.json()["allowed"] is False
    assert preview.json()["status"] == "closed_reception_opened"
    submission = {
        "session_token": started.json()["session_token"],
        "patient_name": "SYNTHETIC-MORNING",
        "phone": "+998000000000",
    }
    assert client.post(f"{BASE}/join/complete", json=submission).status_code in (
        400,
        409,
    )
    assert client.post(START, json={"token": address}).status_code == 409
    assert (
        client.post(
            f"{BASE}/legacy/close", params=params, headers=registrar_auth_headers
        ).status_code
        == 200
    )
    db_session.refresh(row)
    assert row.opened_at is None and row.morning_qr_closed_at is not None
    assert client.post(START, json={"token": address}).status_code == 409
    assert (
        db_session.query(OnlineQueueEntry).filter_by(queue_id=row.id).count() == before
    )


@pytest.mark.parametrize(
    "clinic, other_opened", [(False, False), (True, False), (True, True)]
)
def test_real_form_receives_one_number_and_can_replay(
    client,
    db_session,
    registrar_auth_headers,
    test_doctor,
    clock,
    clinic,
    other_opened,
):
    day = clock[0].date()
    if clinic:
        from app.models.department import Department
        from app.models.queue_profile import QueueProfile

        test_doctor.specialty = "cardiology"
        db_session.add(
            Department(key="cardiology", name_ru="SYNTHETIC-Cardio", active=True)
        )
        db_session.flush()
        db_session.add(
            QueueProfile(
                key="cardiology",
                department_key="cardiology",
                title="SYNTHETIC-Cardio",
                title_ru="SYNTHETIC-Cardio",
                queue_tags=["cardiology"],
                display_order=1,
                is_active=True,
                show_on_qr_page=True,
            )
        )
        if other_opened:
            from tests.integration.test_qr_least_loaded_routing import _make_doctor

            first = _make_doctor(db_session, "cardiology")
            db_session.add(
                DailyQueue(
                    specialist_id=first.id,
                    day=day,
                    active=True,
                    queue_tag="cardiology",
                    opened_at=clock[0],
                )
            )
        db_session.commit()
    address = issue(
        client, registrar_auth_headers, day, None if clinic else test_doctor
    )
    started = client.post(START, json={"token": address})
    assert started.status_code == 200
    body = {
        "session_token": started.json()["session_token"],
        "patient_name": "SYNTHETIC-MORNING",
        "phone": "+998000000000",
    }
    if clinic:
        options = started.json()["queue_info"]["selectable_specialists"]
        assert any(item["id"] == test_doctor.id for item in options)
        if other_opened:
            assert all(item["id"] != first.id for item in options)
        body.update(specialist_ids=[test_doctor.id], specialist_entity_types=["doctor"])
    before = db_session.query(OnlineQueueEntry).count()
    for _ in range(2):
        assert client.post(f"{BASE}/join/complete", json=body).status_code == 200
        assert db_session.query(OnlineQueueEntry).count() == before + 1


def test_late_desk_and_short_session_do_not_change_ordinary_cutoff(clock):
    clock[0] = clock[0].replace(hour=10)
    row = DailyQueue(
        day=clock[0].date(),
        active=True,
        policy_version="daily_online_issuances_v1",
        online_start_time="07:00",
        online_end_time="09:00",
    )
    assert morning_qr.refusal(row.day, row) is None
    assert (
        morning_qr.admission_window(daily_queue=row, settings={}, morning=True).end_time
        is None
    )
    assert (
        morning_qr.admission_window(
            daily_queue=row, settings={}, morning=False
        ).end_time.hour
        == 9
    )
    assert queue_service._bounded_queue_token_ttl_minutes(1000) == 15
    row.opened_at = clock[0]
    assert morning_qr.refusal(row.day, row)
