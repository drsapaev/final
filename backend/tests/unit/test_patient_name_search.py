"""Registry suggestions should find previously entered synthetic full names."""

from app.crud.patient import patient
from app.models.patient import Patient


def test_full_name_search_handles_whitespace_absent_middle_and_deleted_rows(db_session):
    target = Patient(last_name="SYNTHETIC-Launch", first_name="Тест")
    db_session.add_all(
        [
            target,
            Patient(last_name="SYNTHETIC-Launch", first_name="Иное"),
            Patient(last_name="SYNTHETIC-Launch", first_name="Тест", is_deleted=True),
        ]
    )
    db_session.flush()
    assert patient.get_patients(db_session, search_query="SYNTHETIC-Launch Тест") == [target]
    assert patient.get_patients(db_session, search_query=" synthetic-launch   Тес ") == [target]
    assert patient.get_patients(db_session, search_query="SYNTHETIC-Launch Тест", skip=1) == []


def test_full_name_search_preserves_doctor_scope_and_phone_precedence(db_session, test_visit):
    target = db_session.get(Patient, test_visit.patient_id)
    target.last_name = "SYNTHETIC-Scoped"
    target.first_name = "Alpha"
    target.middle_name = "Beta"
    query = "SYNTHETIC-Scoped Alpha Beta"
    db_session.add(
        Patient(last_name="SYNTHETIC-Scoped", first_name="Alpha", middle_name="Beta")
    )
    db_session.flush()
    assert patient.get_patients(
        db_session, search_query=query, doctor_ids={test_visit.doctor_id}
    ) == [target]
    assert patient.get_patients(db_session, search_query=query, doctor_ids=set()) == []
    assert patient.get_patients(
        db_session, search_query="SYNTHETIC-Unrelated", phone=target.phone
    ) == [target]
