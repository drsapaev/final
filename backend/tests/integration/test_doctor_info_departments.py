from __future__ import annotations

from datetime import date

import pytest

from app.core.security import get_password_hash
from app.models.appointment import Appointment
from app.models.clinic import Doctor
from app.models.department import Department
from app.models.user import User
from app.services.doctor_info_service import DoctorInfoService


def _department(
    db_session,
    *,
    key: str,
    name: str,
    active: bool = True,
) -> Department:
    department = Department(
        key=key,
        name_ru=name,
        active=active,
        display_order=10,
    )
    db_session.add(department)
    db_session.commit()
    db_session.refresh(department)
    return department


def _doctor(db_session, *, department_id: int, specialty: str) -> Doctor:
    user = User(
        username=f"dept_doctor_{department_id}",
        email=f"dept_doctor_{department_id}@example.test",
        full_name="Department Doctor",
        hashed_password=get_password_hash("doctor123"),
        role="Doctor",
        is_active=True,
        is_superuser=False,
    )
    db_session.add(user)
    db_session.commit()
    db_session.refresh(user)

    doctor = Doctor(
        user_id=user.id,
        specialty=specialty,
        department_id=department_id,
        active=True,
        cabinet="201",
    )
    db_session.add(doctor)
    db_session.commit()
    db_session.refresh(doctor)
    return doctor


@pytest.mark.integration
class TestDoctorInfoDepartments:
    def test_department_by_id_returns_registry_dto(
        self, client, db_session, auth_headers
    ):
        department = _department(db_session, key="cardio_unit", name="Cardio Unit")

        response = client.get(
            f"/api/v1/doctor-info/departments/{department.id}",
            headers=auth_headers,
        )

        assert response.status_code == 200, response.text
        payload = response.json()
        assert payload["id"] == department.id
        assert payload["name"] == department.name_ru
        assert payload["is_active"] is True
        assert payload["description"] is None

    def test_department_by_id_missing_returns_404(self, client, auth_headers):
        response = client.get(
            "/api/v1/doctor-info/departments/999999",
            headers=auth_headers,
        )

        assert response.status_code == 404

    def test_inactive_department_by_id_is_explicit(
        self, client, db_session, auth_headers
    ):
        department = _department(
            db_session,
            key="inactive_unit",
            name="Inactive Unit",
            active=False,
        )

        response = client.get(
            f"/api/v1/doctor-info/departments/{department.id}",
            headers=auth_headers,
        )

        assert response.status_code == 200, response.text
        payload = response.json()
        assert payload["id"] == department.id
        assert payload["is_active"] is False

    def test_department_list_includes_doctorless_registry_rows(
        self, client, db_session, auth_headers
    ):
        department = _department(
            db_session,
            key="doctorless_unit",
            name="Doctorless Unit",
        )

        response = client.get(
            "/api/v1/doctor-info/departments",
            headers=auth_headers,
        )

        assert response.status_code == 200, response.text
        payload = response.json()
        row = next(
            item for item in payload["departments"] if item["id"] == department.id
        )
        assert row["name"] == department.name_ru
        assert row["is_active"] is True

        service_rows = DoctorInfoService(db_session).get_all_departments()
        service_row = next(item for item in service_rows if item["id"] == department.id)
        assert service_row["doctors_count"] == 0

    def test_appointment_doctor_info_serializes_department_dto(
        self, client, db_session, auth_headers, test_patient
    ):
        department = _department(
            db_session,
            key="appointment_unit",
            name="Appointment Unit",
        )
        doctor = _doctor(
            db_session,
            department_id=department.id,
            specialty="cardiology",
        )
        appointment = Appointment(
            patient_id=test_patient.id,
            doctor_id=doctor.id,
            department_id=department.id,
            appointment_date=date.today(),
            appointment_time="10:00",
            status="scheduled",
            visit_type="paid",
            payment_type="cash",
            services=["consultation"],
        )
        db_session.add(appointment)
        db_session.commit()
        db_session.refresh(appointment)

        response = client.get(
            f"/api/v1/doctor-info/appointments/{appointment.id}/doctor-info",
            headers=auth_headers,
        )

        assert response.status_code == 200, response.text
        payload = response.json()
        assert payload["department"]["id"] == department.id
        assert payload["department"]["name"] == department.name_ru
        assert payload["department"]["is_active"] is True
        assert payload["doctor"]["department_id"] == department.id

    def test_doctors_by_department_uses_registry_link(self, db_session):
        department = _department(
            db_session,
            key="linked_unit",
            name="Linked Unit",
        )
        doctor = _doctor(
            db_session,
            department_id=department.id,
            specialty="therapy",
        )

        doctors = DoctorInfoService(db_session).get_doctors_by_department("linked_unit")

        assert [row["id"] for row in doctors] == [doctor.id]
