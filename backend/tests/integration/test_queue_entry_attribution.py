"""QF-1 (queue entry operator attribution) — integration pins.

Foundation change under test (blueprint 2026-09-05):
- `called_by_user_id` becomes a REAL nullable FK column on queue_entries
  (it used to be a transient attribute set by QRQueueService.call_next_patient
  and persisted only via the GraphQL critical-audit path — Codex round-7 P1).
- `served_by_user_id` / `served_at` capture who completed the entry.
- REST call-next now writes the row-level critical audit row (GQL parity).
- Existing queue call role vocabulary is preserved; doctor role aliases must
  reach the canonical exact-owner check instead of failing the route gate.

The persistence proofs deliberately use RAW SQL (bypassing the ORM identity
map): the pre-QF-1 transient attribute could satisfy ORM-level asserts on a
shared session (see test_qr_queue_full_update.py history), so only a
column-level SELECT proves the attribution is durable.
"""

from __future__ import annotations

import re
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import pytest
from sqlalchemy import inspect, text

from app.core.security import get_password_hash
from app.crud.clinic import clinic_today
from app.models.emr_v2 import EMRRecord
from app.models.online_queue import DailyQueue, OnlineQueueEntry
from app.models.user import User
from app.models.user_profile import UserAuditLog
from app.services.emr_completion_policy import EMR_REQUIRED_DETAIL

BACKEND_ROOT = Path(__file__).resolve().parents[2]

CALL_NEXT_ROLES = 'require_roles("Admin", "Doctor", "Registrar")'
COMPLETE_ROUTE_MARK = '@router.post("/doctor/queue/{entry_id}/complete"'
EXPECTED_COMPLETE_ROLES = {
    "Admin",
    "Doctor",
    "Registrar",
    "Cashier",
    "cardio",
    "cardiology",
    "Cardiologist",
    "derma",
    "dentist",
    "Lab",
}
EXPECTED_QUEUE_MUTATION_ROLES = {
    "doctor",
    "cardio",
    "cardiology",
    "cardiologist",
    "derma",
    "dermatologist",
    "dentist",
}


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------


def _create_staff_user(db_session, username: str, password: str) -> User:
    existing = db_session.query(User).filter(User.username == username).first()
    if existing:
        return existing
    user = User(
        username=username,
        email=f"{username}@test.example",
        full_name=username.replace("_", " ").title(),
        hashed_password=get_password_hash(password),
        role="Registrar",
        is_active=True,
        is_superuser=False,
    )
    db_session.add(user)
    db_session.commit()
    db_session.refresh(user)
    return user


def _login_headers(client, username: str, password: str) -> dict[str, str]:
    resp = client.post(
        "/api/v1/authentication/login",
        json={"username": username, "password": password},
    )
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


def _make_queue(
    db_session, doctor_id: int, tag: str = "procedures", day: date | None = None
) -> DailyQueue:
    # Day convention (QD-2C round-25): BOTH call surfaces now resolve
    # the day via clinic_today (Asia/Tashkent SSOT) — the REST default
    # (host date.today()) was unified with the queue_svc/GQL/quick-call
    # paths, so the default fixture day follows the SSOT too (the two
    # diverge in the 19:00-24:00Z window; the staff-call test hit that
    # window in main CI red 2026-09-04 19:05Z and 2026-09-06 19:04Z).
    queue = DailyQueue(
        day=day or clinic_today(db_session),
        specialist_id=doctor_id,
        queue_tag=tag,
        active=True,
    )
    db_session.add(queue)
    db_session.commit()
    db_session.refresh(queue)
    return queue


def _make_entry(
    db_session,
    queue_id: int,
    number: int,
    *,
    queue_time: datetime | None = None,
    patient_id: int | None = None,
) -> OnlineQueueEntry:
    entry = OnlineQueueEntry(
        queue_id=queue_id,
        number=number,
        patient_id=patient_id,
        patient_name=f"Пациент {number}",
        phone="+998900000000",
        status="waiting",
        source="desk",
        queue_time=queue_time or datetime.now(UTC) - timedelta(minutes=30),
    )
    db_session.add(entry)
    db_session.commit()
    db_session.refresh(entry)
    return entry


def _raw_attribution(db_session, entry_id: int):
    """ORM-bypassing column-level proof (identity-map-proof)."""
    return db_session.execute(
        text(
            "SELECT called_by_user_id, served_by_user_id, served_at "
            "FROM queue_entries WHERE id = :eid"
        ),
        {"eid": entry_id},
    ).first()


# ---------------------------------------------------------------------------
# schema / model parity
# ---------------------------------------------------------------------------


@pytest.mark.queue
@pytest.mark.integration
def test_queue_entry_attribution_columns_in_schema(db_session):
    inspector = inspect(db_session.get_bind())
    columns = {col["name"] for col in inspector.get_columns("queue_entries")}
    assert {"called_by_user_id", "served_by_user_id", "served_at"} <= columns


@pytest.mark.queue
@pytest.mark.integration
def test_attribution_columns_are_nullable_no_backfill(db_session, test_doctor):
    queue = _make_queue(db_session, test_doctor.id)
    entry = _make_entry(db_session, queue.id, number=1)

    called_by, served_by, served_at = _raw_attribution(db_session, entry.id)

    # No backfill contract: rows created without an operator stay NULL.
    assert called_by is None
    assert served_by is None
    assert served_at is None


# ---------------------------------------------------------------------------
# call-next attribution (REST)
# ---------------------------------------------------------------------------


@pytest.mark.queue
@pytest.mark.integration
def test_rest_call_next_persists_called_by_column(
    client, db_session, test_doctor, cardio_auth_headers
):
    queue = _make_queue(db_session, test_doctor.id)
    entry = _make_entry(db_session, queue.id, number=1)

    resp = client.post(
        f"/api/v1/queue/{test_doctor.id}/call-next",
        headers=cardio_auth_headers,
    )

    assert resp.status_code == 200, resp.text
    assert resp.json()["success"] is True
    called_by, served_by, served_at = _raw_attribution(db_session, entry.id)
    assert called_by == test_doctor.user_id
    assert served_by is None
    assert served_at is None


@pytest.mark.queue
@pytest.mark.integration
@pytest.mark.parametrize("stale_case", ["sibling", "day"])
def test_rest_call_next_rejects_changed_expected_queue_without_transition(
    client, db_session, test_doctor, cardio_auth_headers, monkeypatch, stale_case
):
    from unittest.mock import AsyncMock

    from app.services import display_websocket, queue_position_notifications
    from app.ws import queue_ws

    first = _make_queue(db_session, test_doctor.id, "synthetic_call_a")
    snapshot_id = first.id
    earlier = datetime.now(UTC) - timedelta(hours=1)
    entry_a = _make_entry(
        db_session, first.id, 1, queue_time=earlier + timedelta(minutes=20)
    )
    second = _make_queue(db_session, test_doctor.id, "synthetic_call_b")
    entry_b = _make_entry(db_session, second.id, 1, queue_time=earlier)
    display = AsyncMock()
    notify = AsyncMock()
    broadcast = AsyncMock()
    monkeypatch.setattr(display_websocket, "get_display_manager", display)
    monkeypatch.setattr(
        queue_position_notifications, "get_queue_position_service", notify
    )
    monkeypatch.setattr(queue_ws, "broadcast_queue_update", broadcast)

    target_day = first.day if stale_case == "sibling" else first.day - timedelta(days=1)
    response = client.post(
        f"/api/v1/queue/{test_doctor.id}/call-next",
        params={
            "target_date": target_day.isoformat(),
            "expected_daily_queue_id": snapshot_id,
        },
        headers=cardio_auth_headers,
    )
    assert response.status_code == 409, response.text
    for entry in (entry_a, entry_b):
        db_session.refresh(entry)
        assert entry.status == "waiting"
        assert _raw_attribution(db_session, entry.id)[0] is None
    display.assert_not_called()
    notify.assert_not_called()
    broadcast.assert_not_called()


@pytest.mark.queue
@pytest.mark.integration
def test_non_owner_cannot_call_second_entry_or_change_attribution(
    client, db_session, test_doctor, cardio_auth_headers
):
    """A registrar cannot take another entry from a doctor's private queue."""
    registrar = _create_staff_user(db_session, "qf1_operator_b", "operator-b-pass")
    registrar_headers = _login_headers(client, "qf1_operator_b", "operator-b-pass")

    queue = _make_queue(db_session, test_doctor.id)
    base_time = datetime.now(UTC) - timedelta(hours=2)
    earliest = _make_entry(db_session, queue.id, number=1, queue_time=base_time)
    later = _make_entry(
        db_session,
        queue.id,
        number=2,
        queue_time=base_time + timedelta(minutes=15),
    )

    resp_a = client.post(
        f"/api/v1/queue/{test_doctor.id}/call-next",
        headers=cardio_auth_headers,
    )
    resp_b = client.post(
        f"/api/v1/queue/{test_doctor.id}/call-next",
        headers=registrar_headers,
    )

    assert resp_a.status_code == 200, resp_a.text
    assert resp_b.status_code == 403, resp_b.text
    assert resp_a.json()["patient"]["id"] == earliest.id

    earliest_row = _raw_attribution(db_session, earliest.id)
    later_row = _raw_attribution(db_session, later.id)
    assert earliest_row[0] == test_doctor.user_id
    assert later_row[0] is None
    db_session.refresh(later)
    assert later.status == "waiting"
    assert registrar.id != test_doctor.user_id


# ---------------------------------------------------------------------------
# complete attribution (served_by / served_at)
# ---------------------------------------------------------------------------


@pytest.mark.queue
@pytest.mark.integration
def test_complete_flow_persists_served_by_and_served_at(
    client,
    db_session,
    test_doctor,
    test_patient,
    cardio_auth_headers,
    admin_auth_headers,
):
    """Real operator flow: owning doctor calls/starts → admin completes.

    served_by must record the COMPLETER (the live human operator), not the
    routing owner (specialist_id / resource doctor).
    """
    queue = _make_queue(db_session, test_doctor.id)
    entry = _make_entry(db_session, queue.id, number=1, patient_id=test_patient.id)

    call_resp = client.post(
        f"/api/v1/queue/{test_doctor.id}/call-next",
        headers=cardio_auth_headers,
    )
    assert call_resp.status_code == 200, call_resp.text
    assert call_resp.json()["patient"]["id"] == entry.id

    start_resp = client.post(
        f"/api/v1/doctor/queue/{entry.id}/start-visit",
        headers=cardio_auth_headers,
    )
    assert start_resp.status_code == 200, start_resp.text

    complete_url = f"/api/v1/doctor/queue/{entry.id}/complete"
    incomplete = client.post(complete_url, headers=admin_auth_headers)
    assert incomplete.status_code == 409, incomplete.text
    assert incomplete.json()["detail"] == EMR_REQUIRED_DETAIL
    assert _raw_attribution(db_session, entry.id)[1:] == (None, None)

    visit_id = (
        db_session.query(OnlineQueueEntry.visit_id)
        .filter(OnlineQueueEntry.id == entry.id)
        .scalar()
    )
    assert visit_id is not None
    db_session.add(
        EMRRecord(
            visit_id=visit_id,
            patient_id=test_patient.id,
            status="in_progress",
            data={},
            created_by=test_doctor.user_id,
        )
    )
    db_session.commit()

    admin_user_id = (
        db_session.query(User).filter(User.username == "test_admin").first().id
    )
    complete_resp = client.post(complete_url, headers=admin_auth_headers)
    assert complete_resp.status_code == 200, complete_resp.text
    assert complete_resp.json()["success"] is True

    called_by, served_by, served_at = _raw_attribution(db_session, entry.id)
    assert called_by == test_doctor.user_id
    assert served_by == admin_user_id
    assert served_at is not None


# ---------------------------------------------------------------------------
# Telegram/admin staff path (service level)
# ---------------------------------------------------------------------------


@pytest.mark.queue
@pytest.mark.integration
def test_registrar_staff_call_rejects_physician_queue_without_mutation(
    db_session, test_doctor
):
    from app.services.queue_call_authorization import QueueCallAuthorizationError
    from app.services.queue_service import queue_service

    operator = _create_staff_user(db_session, "qf1_operator_d", "operator-d-pass")
    # queue_svc resolves the day via clinic_today — the queue must be on
    # the clinic day or the test flakes in the 19:00-24:00Z window.
    queue = _make_queue(db_session, test_doctor.id, day=clinic_today(db_session))
    entry = _make_entry(db_session, queue.id, number=1)

    with pytest.raises(QueueCallAuthorizationError):
        queue_service.staff_call_next_patient(
            db_session,
            queue_id=queue.id,
            actor_user_id=operator.id,
            commit=True,
        )

    db_session.refresh(entry)
    assert entry.status == "waiting"
    called_by, _, _ = _raw_attribution(db_session, entry.id)
    assert called_by is None


# ---------------------------------------------------------------------------
# REST/GQL audit parity
# ---------------------------------------------------------------------------


@pytest.mark.queue
@pytest.mark.integration
def test_rest_call_next_writes_critical_audit_row(
    client, db_session, test_doctor, cardio_auth_headers
):
    from app.core.audit import CRITICAL_TABLES

    assert "online_queue_entries" in CRITICAL_TABLES  # GQL round-7 P1 pin

    queue = _make_queue(db_session, test_doctor.id)
    entry = _make_entry(db_session, queue.id, number=1)

    resp = client.post(
        f"/api/v1/queue/{test_doctor.id}/call-next",
        headers=cardio_auth_headers,
    )
    assert resp.status_code == 200, resp.text

    audit_row = (
        db_session.query(UserAuditLog)
        .filter(
            UserAuditLog.action == "CALL_NEXT",
            UserAuditLog.resource_type == "online_queue_entries",
            UserAuditLog.resource_id == entry.id,
            UserAuditLog.user_id == test_doctor.user_id,
        )
        .first()
    )
    assert audit_row is not None, (
        "REST call-next must write the same row-level critical audit the "
        "GraphQL path writes (Codex round-7 P1 / round-15 parity)"
    )


# ---------------------------------------------------------------------------
# Codex QF-1 round-1 P1 closure: the REMAINING call surfaces
# (doctor-panel call route, display-board call service, legacy queue call)
# must persist the caller too — otherwise real operator actions produce
# durable NULLs despite the column existing.
# ---------------------------------------------------------------------------


@pytest.mark.queue
@pytest.mark.integration
def test_doctor_panel_call_persists_called_by(
    client, db_session, test_doctor, cardio_auth_headers
):
    queue = _make_queue(db_session, test_doctor.id)
    entry = _make_entry(db_session, queue.id, number=1)

    resp = client.post(
        f"/api/v1/doctor/queue/{entry.id}/call",
        headers=cardio_auth_headers,
    )

    assert resp.status_code == 200, resp.text
    assert resp.json()["success"] is True
    cardio_user_id = (
        db_session.query(User).filter(User.username == "test_cardio").first().id
    )
    called_by, _, _ = _raw_attribution(db_session, entry.id)
    assert called_by == cardio_user_id


@pytest.mark.queue
@pytest.mark.integration
def test_display_call_patient_persists_called_by(
    client, db_session, test_doctor, cardio_auth_headers
):
    queue = _make_queue(db_session, test_doctor.id)
    entry = _make_entry(db_session, queue.id, number=1)

    resp = client.post(
        "/api/v1/display/call-patient",
        json={"entry_id": entry.id, "board_ids": []},
        headers=cardio_auth_headers,
    )

    assert resp.status_code == 200, resp.text
    assert resp.json()["success"] is True
    called_by, _, _ = _raw_attribution(db_session, entry.id)
    assert called_by == test_doctor.user_id


@pytest.mark.queue
@pytest.mark.integration
def test_legacy_queue_call_persists_called_by(
    client, db_session, test_doctor, cardio_auth_headers
):
    queue = _make_queue(db_session, test_doctor.id)
    entry = _make_entry(db_session, queue.id, number=1)

    resp = client.post(
        f"/api/v1/queue/legacy/call/{entry.id}",
        headers=cardio_auth_headers,
    )

    assert resp.status_code == 200, resp.text
    assert resp.json()["success"] is True
    called_by, _, _ = _raw_attribution(db_session, entry.id)
    assert called_by == test_doctor.user_id


@pytest.mark.queue
@pytest.mark.integration
def test_registrar_batch_update_cannot_call_physician_queue(
    client, db_session, test_doctor, test_patient
):
    """The legacy batch update path cannot bypass physician queue ownership."""
    operator = _create_staff_user(db_session, "qf1_operator_h", "operator-h-pass")
    headers = _login_headers(client, "qf1_operator_h", "operator-h-pass")
    queue = _make_queue(db_session, test_doctor.id)
    entry = _make_entry(db_session, queue.id, number=1, patient_id=test_patient.id)

    resp = client.patch(
        f"/api/v1/registrar/batch/patients/{test_patient.id}/entries/"
        f"{queue.day.isoformat()}",
        json={"entries": [{"id": entry.id, "action": "update", "status": "called"}]},
        headers=headers,
    )

    assert resp.status_code == 403, resp.text
    assert resp.json()["detail"]["code"] == "queue_call_forbidden"
    called_by, _, _ = _raw_attribution(db_session, entry.id)
    assert called_by is None
    db_session.refresh(entry)
    assert entry.status == "waiting"


# ---------------------------------------------------------------------------
# RBAC vocabulary untouched (tripwire)
# ---------------------------------------------------------------------------


@pytest.mark.queue
@pytest.mark.integration
def test_qf1_did_not_touch_rbac_vocabulary():
    from app.core.roles import Roles

    # Enum-level pin: the canonical role set on main before/after QF-1.
    # NURSE-V2 N2-2 (owner design-GO 2026-09-19): 'Nurse' re-opened as a
    # NEW product capability — the only vocabulary change since QF-1;
    # QF-1's own surfaces (queue ops guards) are untouched by it.
    assert {role.value for role in Roles} == {
        "Admin",
        "Registrar",
        "Doctor",
        "Lab",
        "Cashier",
        "cardio",
        "derma",
        "dentist",
        "Nurse",
        "Patient",
        "SuperAdmin",
    }

    qr_ops = (BACKEND_ROOT / "app/api/v1/endpoints/qr_queue/_queue_ops.py").read_text(
        encoding="utf-8"
    )
    # The status route keeps its read policy. The call route accepts the full
    # doctor role family so its canonical owner check decides who may call.
    assert qr_ops.count(CALL_NEXT_ROLES) == 1
    assert "DOCTOR_FAMILY_GATE_ROLES" in qr_ops

    qr_helpers = (BACKEND_ROOT / "app/api/v1/endpoints/qr_queue/_helpers.py").read_text(
        encoding="utf-8"
    )
    match = re.search(
        r"QUEUE_DOCTOR_MUTATION_ROLES\s*=\s*\{(.*?)\}",
        qr_helpers,
        re.S,
    )
    assert match is not None
    members = set(re.findall(r'"([a-z_]+)"', match.group(1)))
    assert members == EXPECTED_QUEUE_MUTATION_ROLES

    doc_ops = (
        BACKEND_ROOT / "app/api/v1/endpoints/doctor_integration/_queue_ops.py"
    ).read_text(encoding="utf-8")
    complete_block = doc_ops.split(COMPLETE_ROUTE_MARK, 1)[1][:2000]
    guard_match = re.search(
        r"require_roles\((.*?)\)",
        complete_block,
        re.S,
    )
    assert guard_match is not None
    guard_roles = set(re.findall(r'"([^"]+)"', guard_match.group(1)))
    assert guard_roles == EXPECTED_COMPLETE_ROLES
