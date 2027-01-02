"""Per-row ownership contract for the registrar's specialty-grouped worklist."""

from datetime import date
from types import SimpleNamespace

from app.api.v1.endpoints.registrar_integration._queue_ops import (
    _resolve_registrar_row_owner,
)
from app.api.v1.endpoints.registrar_integration._today_queues import (
    get_today_queues_page,
)
from app.crud.clinic import clinic_today
from app.models.appointment import Appointment
from app.models.clinic import Doctor
from app.models.online_queue import DailyQueue, OnlineQueueEntry, QueueResource
from app.models.patient import Patient
from app.models.service import Service
from app.models.user import User
from app.models.visit import Visit, VisitService


def test_today_queues_preserves_served_and_in_progress_lab_tickets(
    client,
    db_session,
    auth_headers,
    admin_user,
):
    today = clinic_today(db_session)
    patient = Patient(first_name="SYNTHETIC", last_name="LAB")
    other = Patient(first_name="SYNTHETIC", last_name="OTHER")
    resource = QueueResource(
        code="test_registrar_lab",
        queue_tag="laboratory",
        display_name="SYNTHETIC LAB",
        active=True,
    )
    db_session.add_all([patient, other, resource])
    db_session.flush()
    queue = DailyQueue(day=today, queue_resource_id=resource.id, queue_tag="laboratory")
    db_session.add(queue)
    db_session.flush()
    expected = {}
    entries = []
    for number, (visit_status, ticket_status, owner) in enumerate(
        [
            ("completed", "served", patient),
            ("in_progress", "in_progress", patient),
            ("canceled", "canceled", patient),
            ("no_show", "no_show", patient),
            ("canceled", "served", patient),
            ("completed", "served", other),
        ],
        start=1,
    ):
        visit = Visit(
            patient_id=patient.id,
            visit_date=today,
            department="laboratory",
            status=visit_status,
        )
        db_session.add(visit)
        db_session.flush()
        entry = OnlineQueueEntry(
            queue_id=queue.id,
            number=number,
            patient_id=owner.id,
            visit_id=visit.id,
            source="desk",
            status=ticket_status,
        )
        db_session.add(entry)
        db_session.flush()
        entries.append(entry.id)
        if number <= 2:
            expected[entry.id] = (visit.id, visit_status, ticket_status)
    db_session.commit()

    response = client.get(
        "/api/v1/registrar/queues/today",
        params={"target_date": today.isoformat()},
        headers=auth_headers,
    )
    assert response.status_code == 200, response.text
    page = get_today_queues_page(
        db=db_session,
        current_user=admin_user,
        target_date=today.isoformat(),
        department="laboratory",
        limit=100,
        offset=0,
    )
    for payload in (response.json(), page):
        rows = [
            row
            for bucket in payload["queues"]
            for row in bucket["entries"]
            if row["queue_entry_id"] in entries
        ]
        assert len(rows) == 2
        for row in rows:
            assert row["record_kind"] == "online_queue"
            assert row["queue_owner_id"] == resource.id
            assert row["queue_status"] == row["canonical_status"]
            assert (row["visit_id"], row["visit_status"], row["queue_status"]) == (
                expected[row["queue_entry_id"]]
            )
            assert "transfer_queue" not in row["available_actions"]
            assert "start_visit" not in row["available_actions"]
            if row["queue_status"] == "served":
                assert "cancel" not in row["available_actions"]


def test_today_queues_exposes_actual_owner_for_each_entry(
    client, db_session, auth_headers, admin_user, test_doctor, test_service
):
    today = clinic_today(db_session)
    second_user = User(
        username="queue_owner_second_doctor",
        full_name="Второй врач",
        hashed_password="disabled",
        role="Doctor",
        is_active=True,
    )
    db_session.add(second_user)
    db_session.flush()
    test_doctor.cabinet = "205"
    second_doctor = Doctor(
        user_id=second_user.id,
        specialty=test_doctor.specialty,
        active=True,
        cabinet="306",
    )
    db_session.add(second_doctor)

    ecg_service = Service(
        name="Синтетическая ЭКГ",
        queue_tag="ecg",
        department_key="echokg",
        requires_doctor=False,
        active=True,
    )
    resource = QueueResource(
        code="test_registrar_owner_ecg",
        queue_tag="ecg",
        display_name="ЭКГ",
        default_cabinet="407",
        active=True,
    )
    db_session.add_all([ecg_service, resource])
    db_session.flush()

    doctor_queue_a = DailyQueue(
        day=today, specialist_id=test_doctor.id, queue_tag="cardiology_common"
    )
    doctor_queue_b = DailyQueue(
        day=today, specialist_id=second_doctor.id, queue_tag="cardiology_common"
    )
    resource_queue = DailyQueue(
        day=today, queue_resource_id=resource.id, queue_tag="ecg"
    )
    db_session.add_all([doctor_queue_a, doctor_queue_b, resource_queue])
    db_session.flush()

    patients = [Patient(first_name="Тест", last_name=f"Пациент{i}") for i in range(10)]
    patients[0].birth_date = date(1990, 5, 16)
    patients[0].address = "SYNTHETIC-A address"
    patients[1].birth_date = date(1989, 7, 11)
    patients[1].address = "SYNTHETIC-B address"
    db_session.add_all(patients)
    db_session.flush()

    # The linked Visit points to doctor B and has both doctor and ECG
    # services, but its actual OQE queue belongs to doctor A. The worklist
    # must emit only the linked OQE row, without assigning its owner to a
    # second visit service slice.
    linked_visit = Visit(
        patient_id=patients[0].id,
        doctor_id=second_doctor.id,
        visit_date=today,
        department="cardiology",
        status="open",
    )
    doctor_visit = Visit(
        patient_id=patients[3].id,
        doctor_id=test_doctor.id,
        visit_date=today,
        department="cardiology",
        status="open",
    )
    resource_visit = Visit(
        patient_id=patients[4].id,
        doctor_id=second_doctor.id,
        visit_date=today,
        department="echokg",
        status="open",
    )
    mixed_unlinked_visit = Visit(
        patient_id=patients[9].id,
        doctor_id=second_doctor.id,
        visit_date=today,
        department="cardiology",
        status="open",
    )
    db_session.add_all(
        [linked_visit, doctor_visit, resource_visit, mixed_unlinked_visit]
    )
    db_session.flush()
    db_session.add_all(
        [
            VisitService(
                visit_id=linked_visit.id,
                service_id=test_service.id,
                name=test_service.name,
            ),
            VisitService(
                visit_id=linked_visit.id,
                service_id=ecg_service.id,
                name=ecg_service.name,
            ),
            VisitService(
                visit_id=doctor_visit.id,
                service_id=test_service.id,
                name=test_service.name,
            ),
            VisitService(
                visit_id=resource_visit.id,
                service_id=ecg_service.id,
                name=ecg_service.name,
            ),
            VisitService(
                visit_id=mixed_unlinked_visit.id,
                service_id=ecg_service.id,
                name=ecg_service.name,
            ),
            VisitService(
                visit_id=mixed_unlinked_visit.id,
                service_id=test_service.id,
                name=test_service.name,
            ),
        ]
    )

    entries = [
        OnlineQueueEntry(
            queue_id=doctor_queue_a.id,
            number=1,
            patient_id=patients[0].id,
            visit_id=linked_visit.id,
            source="online",
            status="waiting",
        ),
        OnlineQueueEntry(
            queue_id=doctor_queue_b.id,
            number=1,
            patient_id=patients[1].id,
            source="online",
            status="waiting",
        ),
        OnlineQueueEntry(
            queue_id=resource_queue.id,
            number=1,
            patient_id=patients[2].id,
            source="online",
            status="waiting",
        ),
    ]
    appointments = [
        Appointment(
            patient_id=patients[5].id,
            doctor_id=second_doctor.id,
            appointment_date=today,
            status="scheduled",
            services=[test_service.name],
        ),
        Appointment(
            patient_id=patients[6].id,
            appointment_date=today,
            status="scheduled",
            services=[ecg_service.name],
        ),
        Appointment(
            patient_id=patients[7].id,
            doctor_id=test_doctor.id,
            appointment_date=today,
            status="scheduled",
            services=[ecg_service.name, test_service.name],
        ),
        Appointment(
            patient_id=patients[8].id,
            appointment_date=today,
            status="scheduled",
            services=[],
        ),
    ]
    db_session.add_all([*entries, *appointments])
    db_session.commit()

    response = client.get(
        f"/api/v1/registrar/queues/today?target_date={today.isoformat()}",
        headers=auth_headers,
    )
    assert response.status_code == 200, response.text
    queues = response.json()["queues"]
    all_rows = [row for queue in queues for row in queue["entries"]]
    rows = {(row["record_kind"], row["id"]): row for row in all_rows}

    # Migration 0055 defines the ЭКГ profile as key='echokg', tags=['ecg'].
    # The UI matches the row's queue_tag before the legacy bucket specialty.
    ecg_bucket = next(queue for queue in queues if queue["specialty"] == "echokg")
    ecg_row = rows[("online_queue", entries[2].id)]
    assert ecg_row in ecg_bucket["entries"]
    assert ecg_row["queue_tag"] == "ecg"
    assert rows[("online_queue", entries[0].id)].get("queue_tag") != "ecg"
    owner_keys = {"queue_owner_kind", "queue_owner_id", "daily_queue_id"}
    assert all(owner_keys <= row.keys() for row in all_rows)

    def owner(kind, row_id):
        row = rows[(kind, row_id)]
        return tuple(
            row[key] for key in ("queue_owner_kind", "queue_owner_id", "daily_queue_id")
        )

    assert owner("online_queue", entries[0].id) == (
        "doctor",
        test_doctor.id,
        doctor_queue_a.id,
    )
    for entry, cabinet in zip(entries, ("205", "306", "407"), strict=True):
        row = rows[("online_queue", entry.id)]
        assert row["queue_cabinet"] == cabinet
        assert row["number"] == row["queue_position"] == 1
    for entry, year, address in zip(
        entries,
        (1990, 1989, None),
        ("SYNTHETIC-A address", "SYNTHETIC-B address", None),
        strict=True,
    ):
        row = rows[("online_queue", entry.id)]
        assert row["patient_birth_year"] == year
        assert row["address"] == address
    assert rows[("online_queue", entries[0].id)]["visit_id"] == linked_visit.id
    assert ("visit", linked_visit.id) not in rows
    assert owner("online_queue", entries[1].id) == (
        "doctor",
        second_doctor.id,
        doctor_queue_b.id,
    )
    assert owner("online_queue", entries[2].id) == (
        "resource",
        resource.id,
        resource_queue.id,
    )
    assert owner("visit", doctor_visit.id) == ("doctor", test_doctor.id, None)
    assert owner("visit", resource_visit.id) == ("resource", resource.id, None)
    assert owner("appointment", appointments[0].id) == (
        "doctor",
        second_doctor.id,
        None,
    )
    assert owner("appointment", appointments[1].id) == ("resource", resource.id, None)
    assert owner("appointment", appointments[2].id) == (None, None, None)
    assert owner("appointment", appointments[3].id) == (None, None, None)

    mixed_rows = [
        row
        for row in all_rows
        if row["record_kind"] == "visit" and row["id"] == mixed_unlinked_visit.id
    ]
    assert len(mixed_rows) == 2
    assert {
        (
            row["queue_owner_kind"],
            row["queue_owner_id"],
            row["daily_queue_id"],
            tuple(detail["id"] for detail in row["service_details"]),
        )
        for row in mixed_rows
    } == {
        ("resource", resource.id, None, (ecg_service.id,)),
        ("doctor", second_doctor.id, None, (test_service.id,)),
    }

    page = get_today_queues_page(
        target_date=today.isoformat(),
        department=None,
        limit=100,
        offset=0,
        db=db_session,
        current_user=admin_user,
    )
    page_rows = [row for queue in page["queues"] for row in queue["entries"]]
    assert page["total_entries"] == len(all_rows)
    assert (
        sum(
            row["record_kind"] == "visit" and row["id"] == mixed_unlinked_visit.id
            for row in page_rows
        )
        == 2
    )


def test_today_queues_projects_actions_from_the_linked_visit(
    client, db_session, registrar_auth_headers, test_patient, test_doctor, test_service
):
    today = clinic_today(db_session)
    visits = [
        Visit(
            patient_id=test_patient.id,
            doctor_id=test_doctor.id,
            visit_date=today,
            department="cardiology",
            status=status,
        )
        for status in (
            "pending_confirmation",
            "confirmed",
            "completed",
            "closed",
            "in_progress",
        )
    ]
    db_session.add_all(visits)
    db_session.flush()
    db_session.add_all(
        [
            VisitService(
                visit_id=visit.id, service_id=test_service.id, name="SYNTHETIC", price=0
            )
            for visit in visits
        ]
    )
    db_session.commit()

    response = client.get(
        "/api/v1/registrar/queues/today",
        params={"target_date": today.isoformat()},
        headers=registrar_auth_headers,
    )
    assert response.status_code == 200, response.text
    rows = {
        row["visit_id"]: row
        for queue in response.json()["queues"]
        for row in queue["entries"]
    }
    for visit in visits[:2]:
        assert rows[visit.id]["queue_status"] is None
        assert rows[visit.id]["visit_status"] == visit.status
        assert rows[visit.id]["canonical_status"] == "scheduled"
        assert not rows[visit.id]["can_start_visit"]
        assert rows[visit.id]["can_reschedule"] and rows[visit.id]["can_cancel"]
        assert {"reschedule", "cancel"} <= set(rows[visit.id]["available_actions"])
    for visit in visits[2:4]:
        assert not rows[visit.id]["can_reschedule"]
        assert not rows[visit.id]["can_cancel"]
    assert not rows[visits[4].id]["can_reschedule"]

    doctor_view = get_today_queues_page(
        db=db_session,
        current_user=SimpleNamespace(role="Doctor"),
        target_date=today.isoformat(),
        department=None,
        limit=100,
        offset=0,
    )
    doctor_rows = [row for queue in doctor_view["queues"] for row in queue["entries"]]
    assert doctor_rows
    assert all(not row["can_reschedule"] for row in doctor_rows)


def test_owner_resolver_rejects_duplicate_service_names_and_inactive_resources(
    db_session,
):
    db_session.add_all(
        [
            Service(name="Одинаковое имя", queue_tag="ecg", active=True),
            Service(name="Одинаковое имя", queue_tag="cardiology", active=True),
            Service(name="Неактивный ресурс", queue_tag="inactive_tag", active=True),
            QueueResource(
                code="test_owner_duplicate_ecg",
                queue_tag="ecg",
                display_name="ЭКГ",
                active=True,
            ),
            QueueResource(
                code="test_owner_inactive",
                queue_tag="inactive_tag",
                display_name="Неактивен",
                active=False,
            ),
        ]
    )
    db_session.flush()

    duplicate_name = SimpleNamespace(doctor_id=42, services=["Одинаковое имя"])
    assert _resolve_registrar_row_owner(
        db=db_session,
        entry_type="appointment",
        entry_data=duplicate_name,
        service_details=[],
    ) == (None, None, None)

    inactive_resource = SimpleNamespace(doctor_id=42, services=["Неактивный ресурс"])
    assert _resolve_registrar_row_owner(
        db=db_session,
        entry_type="appointment",
        entry_data=inactive_resource,
        service_details=[],
    ) == ("doctor", 42, None)


def test_online_intake_direction_code_is_display_only(
    client, db_session, auth_headers, test_doctor
):
    today = clinic_today(db_session)
    test_doctor.cabinet = "6"
    queue = DailyQueue(day=today, specialist_id=test_doctor.id, queue_tag="cardiology")
    db_session.add(queue)
    db_session.flush()
    ticket = OnlineQueueEntry(
        queue_id=queue.id,
        number=1,
        patient_name="SYNTHETIC-QR",
        source="online",
        status="waiting",
    )
    desk = OnlineQueueEntry(
        queue_id=queue.id,
        number=2,
        patient_name="SYNTHETIC-DESK",
        source="desk",
        status="waiting",
    )
    procedure = Service(
        name="SYNTHETIC procedure",
        queue_tag="cardiology",
        service_code="K02",
        active=True,
        is_consultation=False,
    )
    consultation = Service(
        name="SYNTHETIC consultation",
        queue_tag="cardiology",
        service_code="K01",
        active=False,
        is_consultation=True,
    )
    other_consultation = Service(
        name="SYNTHETIC other consultation",
        queue_tag="cardiology",
        service_code="K03",
        active=False,
        is_consultation=True,
    )
    db_session.add_all([ticket, desk, procedure, consultation, other_consultation])
    db_session.commit()

    def fetch():
        response = client.get(
            f"/api/v1/registrar/queues/today?target_date={today.isoformat()}",
            headers=auth_headers,
        )
        assert response.status_code == 200
        return {
            row["id"]: row
            for group in response.json()["queues"]
            for row in group["entries"]
            if row["record_kind"] == "online_queue"
        }

    assert fetch()[ticket.id]["online_direction_code"] is None

    consultation.active = True
    db_session.commit()
    rows = fetch()
    assert rows[desk.id]["online_direction_code"] is None
    row = rows[ticket.id]
    assert row["online_direction_code"] == "K01"
    assert row["number"] == row["queue_position"] == 1
    assert row["queue_cabinet"] == "6"
    assert row["services"] == row["service_codes"] == row["service_details"] == []
    assert row["cost"] == 0

    other_consultation.active = True
    db_session.commit()
    assert fetch()[ticket.id]["online_direction_code"] is None

    other_consultation.active = False
    patient = Patient(first_name="SYNTHETIC", last_name="QR")
    db_session.add(patient)
    db_session.flush()
    visit = Visit(patient_id=patient.id, doctor_id=test_doctor.id, visit_date=today)
    db_session.add(visit)
    db_session.flush()
    db_session.add(
        VisitService(
            visit_id=visit.id,
            service_id=procedure.id,
            name=procedure.name,
            price=20,
        )
    )
    ticket.patient_id = patient.id
    ticket.visit_id = visit.id
    db_session.commit()
    assert fetch()[ticket.id]["online_direction_code"] is None

    ticket.services = [{"code": "K02", "name": "SYNTHETIC procedure", "price": 20}]
    db_session.commit()
    row = fetch()[ticket.id]
    assert row["online_direction_code"] is None
    assert "K02" in row["service_codes"]
