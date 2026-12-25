"""A diagnostics interruption must not replace or close the started visit."""

import secrets
from datetime import date, datetime, time

import pytest
from sqlalchemy import event, update

from app.api.v1.endpoints.qr_queue import _entries
from app.core.security import get_password_hash
from app.crud import clinic
from app.models.appointment import Appointment
from app.models.clinic import Doctor
from app.models.online_queue import DailyQueue, OnlineQueueEntry
from app.models.user import User
from app.models.visit import Visit

pytestmark = pytest.mark.integration


def _fixture(
    client,
    db,
    doctor_user,
    patient,
    *,
    visit_status="in_progress",
    entry_status="in_progress",
    exact=True,
):
    doctor = Doctor(user_id=doctor_user.id, active=True, specialty="general")
    db.add(doctor)
    db.flush()
    today = clinic.clinic_today(db)
    queue = DailyQueue(
        day=today,
        specialist_id=doctor.id,
        queue_tag="general",
        active=True,
    )
    db.add(queue)
    db.flush()
    visit = Visit(
        patient_id=patient.id,
        doctor_id=doctor.id if exact else None,
        visit_date=today,
        status=visit_status,
        visit_time="09:15",
        notes="SYNTHETIC UNCHANGED NOTE",
    )
    db.add(visit)
    db.flush()
    entry = OnlineQueueEntry(
        queue_id=queue.id,
        number=1,
        status=entry_status,
        patient_id=patient.id,
        visit_id=visit.id,
        patient_name="SYNTHETIC",
    )
    db.add(entry)
    db.commit()
    login = client.post(
        "/api/v1/authentication/login",
        json={"username": doctor_user.username, "password": "doctor123"},
    )
    assert login.status_code == 200
    return entry, visit, {"Authorization": f"Bearer {login.json()['access_token']}"}


def _queue_row(client, url, headers, entry_id):
    response = client.get(url, headers=headers)
    assert response.status_code == 200
    rows = [row for row in response.json()["entries"] if row["id"] == entry_id]
    assert len(rows) == 1, "Expected exactly one seeded queue entry"
    return rows[0]


@pytest.mark.parametrize("clinic_day", [date(2026, 12, 10), date(2026, 12, 11)])
def test_fixture_uses_clinic_day_for_queue_and_visit(
    client, db_session, test_doctor_user, test_patient, monkeypatch, clinic_day
):
    monkeypatch.setattr(clinic, "clinic_today", lambda _db: clinic_day)
    entry, visit, headers = _fixture(client, db_session, test_doctor_user, test_patient)
    assert entry.queue.day == visit.visit_date == clinic_day
    assert (
        _queue_row(client, "/api/v1/doctor/general/queue/today", headers, entry.id)[
            "can_send_to_diagnostics"
        ]
        is True
    )


def test_started_visit_can_pause_and_resume_without_restarting(
    client,
    db_session,
    test_doctor_user,
    test_patient,
):
    db = db_session
    entry, visit, headers = _fixture(client, db, test_doctor_user, test_patient)
    id_pair = entry.id, visit.id
    original_visit_count = db.query(Visit).count()
    original_visit_updated_at = visit.updated_at

    queue_url = "/api/v1/doctor/general/queue/today"
    row = _queue_row(client, queue_url, headers, entry.id)
    assert row["can_send_to_diagnostics"] is True

    pause = client.post(f"/api/v1/queue/entry/{entry.id}/diagnostics", headers=headers)
    assert pause.status_code == 200
    assert pause.json()["new_status"] == "diagnostics"
    db.refresh(entry)
    assert entry.diagnostics_started_at is not None
    row = _queue_row(client, queue_url, headers, entry.id)
    assert row["can_start_visit"] is True
    assert row["visit_id"] == id_pair[1]

    resume = client.post(
        f"/api/v1/doctor/queue/{entry.id}/start-visit", headers=headers
    )
    assert resume.status_code == 200
    assert resume.json()["visit_id"] == id_pair[1]
    assert resume.json()["patient_id"] == test_patient.id
    db.refresh(entry)
    db.refresh(visit)
    assert entry.status == "in_progress"
    assert entry.diagnostics_started_at is None
    assert visit.status == "in_progress"
    assert visit.visit_time == "09:15"
    assert visit.notes == "SYNTHETIC UNCHANGED NOTE"
    assert visit.updated_at == original_visit_updated_at
    assert db.query(Visit).count() == original_visit_count


@pytest.mark.parametrize(
    ("exact", "visit_status"), [(False, "in_progress"), (True, "completed")]
)
def test_bad_or_terminal_visit_is_not_offered_or_resumed(
    client,
    db_session,
    test_doctor_user,
    test_patient,
    exact,
    visit_status,
):
    db = db_session
    entry, visit, headers = _fixture(
        client,
        db,
        test_doctor_user,
        test_patient,
        exact=exact,
        visit_status=visit_status,
        entry_status="diagnostics",
    )
    row = _queue_row(client, "/api/v1/doctor/general/queue/today", headers, entry.id)
    assert row["can_start_visit"] is False
    old_count = db.query(Visit).count()
    response = client.post(
        f"/api/v1/doctor/queue/{entry.id}/start-visit", headers=headers
    )
    assert response.status_code == 409
    db.refresh(entry)
    db.refresh(visit)
    assert entry.status == "diagnostics"
    assert visit.status == visit_status
    assert db.query(Visit).count() == old_count


def test_same_specialty_doctor_cannot_resume_another_doctors_visit(
    client,
    db_session,
    test_doctor_user,
    test_patient,
):
    entry, _, _ = _fixture(
        client, db_session, test_doctor_user, test_patient, entry_status="diagnostics"
    )
    password = secrets.token_urlsafe(24)
    colleague = User(
        username="synthetic_diagnostics_colleague",
        email="diagnostics-colleague@example.test",
        role="Doctor",
        is_active=True,
        hashed_password=get_password_hash(password),
    )
    db_session.add(colleague)
    db_session.flush()
    db_session.add(Doctor(user_id=colleague.id, active=True, specialty="general"))
    db_session.commit()
    login = client.post(
        "/api/v1/authentication/login",
        json={"username": colleague.username, "password": password},
    )
    assert login.status_code == 200
    response = client.post(
        f"/api/v1/doctor/queue/{entry.id}/start-visit",
        headers={"Authorization": f"Bearer {login.json()['access_token']}"},
    )
    assert response.status_code == 403
    db_session.refresh(entry)
    assert entry.status == "diagnostics"


def test_incomplete_cannot_strand_a_paused_doctor_visit(
    client,
    db_session,
    test_doctor_user,
    test_patient,
):
    db = db_session
    entry, visit, headers = _fixture(client, db, test_doctor_user, test_patient)
    target_visit_id = visit.id
    assert (
        client.post(
            f"/api/v1/queue/entry/{entry.id}/diagnostics",
            headers=headers,
        ).status_code
        == 200
    )
    db.refresh(entry)
    diagnostic_start = entry.diagnostics_started_at

    response = client.post(
        f"/api/v1/queue/entry/{entry.id}/incomplete",
        json={"reason": "SYNTHETIC UNFINISHED"},
        headers=headers,
    )
    assert response.status_code == 409
    db.refresh(entry)
    db.refresh(visit)
    assert entry.status == "diagnostics"
    assert entry.diagnostics_started_at == diagnostic_start
    assert entry.incomplete_reason is None
    assert visit.status == "in_progress"

    resume = client.post(
        f"/api/v1/doctor/queue/{entry.id}/start-visit",
        headers=headers,
    )
    assert resume.status_code == 200
    assert resume.json()["visit_id"] == target_visit_id


def test_only_exact_active_diagnostics_omits_queue_only_incomplete_action(
    client,
    db_session,
    test_doctor_user,
    test_patient,
):
    db = db_session
    entry, _, headers = _fixture(
        client,
        db,
        test_doctor_user,
        test_patient,
        entry_status="diagnostics",
    )
    url = "/api/v1/doctor/general/queue/today"
    exact = _queue_row(client, url, headers, entry.id)
    assert exact["can_mark_incomplete"] is False
    assert "mark_incomplete" not in exact["available_actions"]
    assert exact["can_start_visit"] is True
    assert exact["can_complete"] is True

    entry.visit_id = None
    db.commit()
    legacy = _queue_row(client, url, headers, entry.id)
    assert legacy["can_mark_incomplete"] is True
    assert legacy["can_start_visit"] is False
    response = client.post(
        f"/api/v1/queue/entry/{entry.id}/incomplete",
        json={"reason": "SYNTHETIC LEGACY"},
        headers=headers,
    )
    assert response.status_code == 200
    assert response.json()["new_status"] == "incomplete"


def test_pause_and_resume_lock_queue_before_visit(
    client,
    db_session,
    test_doctor_user,
    test_patient,
):
    entry, visit, headers = _fixture(
        client,
        db_session,
        test_doctor_user,
        test_patient,
    )
    entry_id, visit_id = entry.id, visit.id

    def locked_tables():
        tables = []

        def capture(_, __, ___, ____, context, _____):
            compiled = getattr(context, "compiled", None)
            lock = getattr(
                getattr(compiled, "statement", None), "_for_update_arg", None
            )
            if lock is not None:
                tables.extend(table.name for table in lock.of or ())

        return tables, capture

    bind = db_session.get_bind()
    for url in (
        f"/api/v1/queue/entry/{entry_id}/diagnostics",
        f"/api/v1/doctor/queue/{entry_id}/start-visit",
    ):
        tables, capture = locked_tables()
        event.listen(bind, "before_cursor_execute", capture)
        try:
            response = client.post(url, headers=headers)
        finally:
            event.remove(bind, "before_cursor_execute", capture)
        assert response.status_code == 200, response.text
        # SQLite omits the rendered FOR UPDATE clause, so inspect the actual
        # SQLAlchemy statement issued by the HTTP path instead of SQL text.
        assert tables[:2] == [OnlineQueueEntry.__tablename__, Visit.__tablename__]

    db_session.expire_all()
    assert db_session.get(OnlineQueueEntry, entry_id).visit_id == visit_id
    assert db_session.get(OnlineQueueEntry, entry_id).status == "in_progress"


@pytest.mark.parametrize("stale", [False, True], ids=["ordinary", "stale"])
def test_legacy_diagnostics_does_not_overwrite_newer_queue_status(
    client, db_session, test_doctor_user, test_patient, monkeypatch, stale
):
    entry, visit, headers = _fixture(
        client, db_session, test_doctor_user, test_patient, entry_status="called"
    )
    entry_id = entry.id
    visit_id = visit.id
    original_authorize = _entries._ensure_doctor_can_mutate_queue_entry

    def authorize_and_change_queue(db, *, entry, current_user):
        original_authorize(db, entry=entry, current_user=current_user)
        if stale:
            # Make the persisted state newer than the request's ORM snapshot.
            db.execute(
                update(OnlineQueueEntry)
                .where(OnlineQueueEntry.id == entry_id)
                .values(status="served")
                .execution_options(synchronize_session=False)
            )
            assert entry.status == "called"

    monkeypatch.setattr(
        _entries, "_ensure_doctor_can_mutate_queue_entry", authorize_and_change_queue
    )
    response = client.post(
        f"/api/v1/queue/entry/{entry_id}/diagnostics", headers=headers
    )
    assert response.status_code == (409 if stale else 200), response.text
    db_session.expire_all()
    row = db_session.get(OnlineQueueEntry, entry_id)
    assert row.status == ("served" if stale else "diagnostics")
    assert (row.diagnostics_started_at is None) is stale
    assert row.visit_id == visit_id
    assert db_session.get(Visit, visit_id).notes == "SYNTHETIC UNCHANGED NOTE"


@pytest.mark.parametrize("has_pair", [True, False], ids=["paired", "checked-no-pair"])
@pytest.mark.parametrize(
    "actions",
    [
        ("pause", "complete"),
        ("complete", "pause"),
        ("resume", "complete"),
        ("complete", "resume"),
        ("resume", "resume", "complete"),
    ],
    ids=[
        "pause-first",
        "complete-first",
        "resume-first",
        "complete-while-paused",
        "repeat-resume",
    ],
)
def test_joint_ordered_pair_completion(
    client, db_session, test_doctor_user, test_patient, monkeypatch, has_pair, actions
):
    """Ordered HTTP cases; SQLite is not a PostgreSQL lock/concurrency proof."""
    entry, visit, headers = _fixture(
        client,
        db_session,
        test_doctor_user,
        test_patient,
        entry_status="called",
        visit_status="open",
    )
    db = db_session
    day = visit.visit_date
    visit.department = "general"
    monkeypatch.setattr(
        "app.api.v1.endpoints.doctor_integration._queue_ops._clinic_now",
        lambda _db: datetime.combine(day, time(13)),
    )

    def appointment(slot):
        return Appointment(
            patient_id=visit.patient_id,
            doctor_id=visit.doctor_id,
            appointment_date=day,
            appointment_time=slot,
            status="paid",
            visit_type="paid",
            payment_type="cash",
            services=["consultation"],
        )

    adjacent = appointment("13:00")
    original = appointment("09:15") if has_pair else None
    db.add(adjacent)
    if original is not None:
        db.add(original)
    db.commit()
    entry_id, visit_id = entry.id, visit.id
    adjacent_id = adjacent.id
    original_id = original.id if original is not None else None
    count_before = db.query(Visit).count()
    base = f"/api/v1/doctor/queue/{entry_id}"
    urls = {
        "pause": f"/api/v1/queue/entry/{entry_id}/diagnostics",
        "resume": f"{base}/start-visit",
        "complete": f"{base}/complete",
    }

    def post(action):
        return client.post(urls[action], headers=headers)

    started = post("resume")
    assert started.status_code == 200, started.text
    assert started.json()["visit_id"] == visit_id
    db.refresh(visit)
    assert visit.started_appointment_checked is True
    assert visit.started_appointment_id == original_id
    assert visit.visit_time == "13:00"
    stamped_note = visit.notes

    if "resume" in actions:
        paused = post("pause")
        assert paused.status_code == 200, paused.text
        expected_state = "diagnostics"
    else:
        expected_state = "in_progress"

    for action in actions:
        allowed = (
            (action == "pause" and expected_state == "in_progress")
            or (action == "resume" and expected_state == "diagnostics")
            or (
                action == "complete"
                and expected_state in {"in_progress", "diagnostics"}
            )
        )
        response = post(action)
        if allowed:
            assert response.status_code == 200, response.text
            if action == "resume":
                assert response.json()["visit_id"] == visit_id
            expected_state = {
                "pause": "diagnostics",
                "resume": "in_progress",
                "complete": "served",
            }[action]
        else:
            assert response.status_code in {400, 409}, response.text
        db.expire_all()
        entry = db.get(OnlineQueueEntry, entry_id)
        visit = db.get(Visit, visit_id)
        assert entry.status == expected_state
        assert entry.visit_id == visit_id
        assert visit.status == (
            "completed" if expected_state == "served" else "in_progress"
        )
        assert visit.started_appointment_checked is True
        assert visit.started_appointment_id == original_id
        assert visit.visit_time == "13:00"
        assert visit.notes == stamped_note
        assert db.query(Visit).count() == count_before
        assert db.get(Appointment, adjacent_id).status == "paid"
        if original_id is not None:
            assert db.get(Appointment, original_id).status == (
                "completed" if expected_state == "served" else "paid"
            )
    assert expected_state == "served"


def test_joint_legacy_unchecked_pair(
    client, db_session, test_doctor_user, test_patient
):
    """A legacy unchecked visit can use its exact slot; explicit no-pair cannot."""
    entry, visit, headers = _fixture(client, db_session, test_doctor_user, test_patient)
    db = db_session
    visit.department = "general"
    original = Appointment(
        patient_id=visit.patient_id,
        doctor_id=visit.doctor_id,
        appointment_date=visit.visit_date,
        appointment_time="09:15",
        status="paid",
        visit_type="paid",
        payment_type="cash",
        services=["consultation"],
    )
    adjacent = Appointment(
        patient_id=visit.patient_id,
        doctor_id=visit.doctor_id,
        appointment_date=visit.visit_date,
        appointment_time="13:00",
        status="paid",
        visit_type="paid",
        payment_type="cash",
        services=["consultation"],
    )
    db.add_all([original, adjacent])
    db.commit()
    assert visit.started_appointment_checked is False
    entry_id, visit_id = entry.id, visit.id
    original_id, adjacent_id = original.id, adjacent.id
    count_before = db.query(Visit).count()
    response = client.post(f"/api/v1/doctor/queue/{entry_id}/complete", headers=headers)
    assert response.status_code == 200, response.text
    db.expire_all()
    assert db.get(OnlineQueueEntry, entry_id).visit_id == visit_id
    assert db.get(OnlineQueueEntry, entry_id).status == "served"
    visit = db.get(Visit, visit_id)
    assert visit.status == "completed"
    assert visit.started_appointment_checked is False
    assert visit.started_appointment_id is None
    assert db.get(Appointment, original_id).status == "completed"
    assert db.get(Appointment, adjacent_id).status == "paid"
    assert db.query(Visit).count() == count_before
