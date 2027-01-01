"""Legacy appointment buckets expose a department key, never an ORM object."""

from datetime import date, datetime
from types import SimpleNamespace

from app.api.v1.endpoints.registrar_integration import _queue_ops
from app.models.appointment import Appointment
from app.models.department import Department


def _appointment(department=None, services=None):
    return Appointment(
        id=1,
        department=department,
        services=services or [],
        appointment_date=date(2026, 1, 1),
        created_at=datetime(2026, 1, 1, 9),
    )


def test_legacy_appointment_uses_department_key_for_bucket():
    appointment = _appointment(Department(key="dental", name_ru="Стоматология"))
    buckets = {}

    _queue_ops._process_legacy_appointments(
        SimpleNamespace(), [appointment], buckets, set(), date(2026, 1, 1)
    )

    assert list(buckets) == ["dental"]
    assert buckets["dental"]["entries"][0]["data"] is appointment


def test_legacy_appointment_without_department_uses_general():
    buckets = {}
    _queue_ops._process_legacy_appointments(
        SimpleNamespace(), [_appointment()], buckets, set(), date(2026, 1, 1)
    )
    assert list(buckets) == ["general"]


def test_service_department_keeps_precedence(monkeypatch):
    monkeypatch.setattr(
        _queue_ops,
        "_cached_service_by_id",
        lambda _db, _id: SimpleNamespace(department_key="cardiology"),
    )
    appointment = _appointment(
        Department(key="dental", name_ru="Стоматология"), services=[{"id": 1}]
    )
    buckets = {}
    _queue_ops._process_legacy_appointments(
        SimpleNamespace(), [appointment], buckets, set(), date(2026, 1, 1)
    )
    assert list(buckets) == ["cardiology"]
