"""Clinic-wide QR creation uses the admin calendar, not the host clock."""

from datetime import date, timedelta

import pytest

from app.api.v1.endpoints.qr_queue import _tokens
from app.core.config import settings
from app.crud.clinic import clinic_today, update_queue_settings
from app.models.online_queue import QueueToken


@pytest.mark.integration
@pytest.mark.parametrize(
    ("timezone", "host_day_delta"),
    [("Pacific/Auckland", -1), ("America/Los_Angeles", 1)],
)
@pytest.mark.parametrize("explicit_day", [False, True])
def test_clinic_qr_token_preserves_selected_calendar(
    client,
    db_session,
    registrar_auth_headers,
    registrar_user,
    admin_user,
    monkeypatch,
    timezone,
    host_day_delta,
    explicit_day,
):
    update_queue_settings(db_session, {"timezone": timezone}, admin_user.id)
    day = clinic_today(db_session)

    class HostDate(date):
        @classmethod
        def today(cls):
            return day + timedelta(days=host_day_delta)

    monkeypatch.setattr(_tokens, "date", HostDate)
    # Avoid even an IP-discovery socket while generating the synthetic QR.
    monkeypatch.setattr(settings, "FRONTEND_URL", "http://127.0.0.1:18641")
    expected = day + timedelta(days=3) if explicit_day else day
    payload = {"expires_hours": 24}
    if explicit_day:
        payload["target_date"] = expected.isoformat()

    response = client.post(
        "/api/v1/queue/admin/qr-tokens/generate-clinic",
        headers=registrar_auth_headers,
        json=payload,
    )

    assert response.status_code == 200
    result = response.json()
    row = db_session.query(QueueToken).filter_by(token=result["token"]).one()
    assert row.day == expected
    assert result["day"] == expected.isoformat()
    assert row.is_clinic_wide and row.specialist_id is None and row.active
    assert row.generated_by_user_id == registrar_user.id
    assert row.expires_at is not None
    assert result["qr_url"].startswith("http://127.0.0.1:18641/queue/join?")
    assert result["qr_code_base64"].startswith("data:image/png;base64,")


@pytest.mark.integration
def test_clinic_qr_token_generation_remains_restricted(
    client, db_session, cardio_auth_headers
):
    count = db_session.query(QueueToken).count()
    response = client.post(
        "/api/v1/queue/admin/qr-tokens/generate-clinic",
        headers=cardio_auth_headers,
        json={"expires_hours": 24},
    )
    assert response.status_code == 403
    assert db_session.query(QueueToken).count() == count
