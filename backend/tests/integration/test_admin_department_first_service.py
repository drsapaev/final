"""One atomic, explicitly configured service for a new department."""

from decimal import Decimal

import pytest

from app.models.department import Department, DepartmentService
from app.models.online_queue import QueueResource
from app.models.queue_profile import QueueProfile
from app.models.service import Service

URL = "/api/v1/admin/departments"


def _create(client, headers, key="syn_room", **integration):
    body = {"key": key, "name_ru": "SYNTHETIC room"}
    if integration:
        body["integration"] = integration
    return client.post(URL, headers=headers, json=body)


@pytest.mark.parametrize("kind", ["doctor", "resource"])
def test_explicit_first_service(client, auth_headers, db_session, kind):
    response = _create(
        client,
        auth_headers,
        service_kind=kind,
        service_name="SYNTHETIC exam",
        service_code="SYNTHEX",
        service_price="18000.25",
        service_currency="UZS",
        service_category_code="O",
        queue_tag="syn_exam",
    )
    assert response.status_code == 201, response.text
    dept = db_session.query(Department).filter_by(key="syn_room").one()
    service = db_session.query(Service).filter_by(department_id=dept.id).one()
    assert service.name == "SYNTHETIC exam"
    assert service.price == Decimal("18000.25")
    assert service.currency == "UZS"
    assert service.code == service.service_code == "SYNTHEX"
    assert service.category_code == "O"
    assert service.department_key == dept.key
    assert service.queue_tag == "syn_exam"
    assert service.is_consultation is service.requires_doctor is (kind == "doctor")
    link = db_session.query(DepartmentService).filter_by(department_id=dept.id).one()
    assert link.is_default and link.service_id == service.id
    profile = db_session.query(QueueProfile).filter_by(key=dept.key).one()
    assert service.queue_tag in profile.queue_tags
    assert not profile.show_on_qr_page


def test_existing_contract_and_explicit_tag_default(client, auth_headers, db_session):
    assert _create(client, auth_headers, key="syn_legacy").status_code == 201
    old = db_session.query(Service).filter_by(department_key="syn_legacy").one()
    assert old.is_consultation and not old.requires_doctor and not old.queue_tag
    result = _create(
        client, auth_headers, service_kind="resource", service_name="SYNTHETIC exam"
    )
    assert result.status_code == 201, result.text
    new = db_session.query(Service).filter_by(department_key="syn_room").one()
    assert new.queue_tag == "syn_room"
    assert not new.is_consultation


@pytest.mark.parametrize(
    "values",
    [
        {"service_name": "  "},
        {"service_code": "WAY_TOO_LONG"},
        {"service_price": "-1"},
        {"service_price": "1.234"},
        {"queue_tag": "not valid"},
        {"queue_tag": "x" * 33},
    ],
)
def test_invalid_custom_service_is_rejected(client, auth_headers, db_session, values):
    options = {"service_kind": "resource", "service_name": "SYNTHETIC exam"}
    response = _create(client, auth_headers, **{**options, **values})
    assert response.status_code == 422
    assert not db_session.query(Department).filter_by(key="syn_room").first()


def test_service_code_conflict_rolls_back_department(client, auth_headers, db_session):
    db_session.add(Service(name="SYNTHETIC", code="SYNTHEX", service_code="SYNTHEX"))
    db_session.commit()
    response = _create(
        client, auth_headers, service_kind="resource",
        service_name="SYNTHETIC exam", service_code="SYNTHEX",
    )
    assert response.status_code == 409
    assert not db_session.query(Department).filter_by(key="syn_room").first()
    assert db_session.query(Service).filter_by(service_code="SYNTHEX").count() == 1


def test_doctor_service_cannot_capture_live_room(client, auth_headers, db_session):
    db_session.add(QueueResource(
        code="syn_shared", queue_tag="syn_shared", display_name="SYNTHETIC", active=True
    ))
    db_session.add(Service(
        name="SYNTHETIC", queue_tag="syn_shared", active=True, requires_doctor=False,
    ))
    db_session.commit()
    response = _create(
        client, auth_headers, service_kind="doctor",
        service_name="SYNTHETIC exam", queue_tag="syn_shared",
    )
    assert response.status_code == 409
    assert not db_session.query(Department).filter_by(key="syn_room").first()
    assert not db_session.query(QueueProfile).filter_by(key="syn_room").first()
