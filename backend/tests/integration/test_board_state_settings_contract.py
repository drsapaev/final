"""Contract tests — board-scoped /board/state settings snapshot (audit #3961).

Findings covered:

- DISPLAYCONFIG-FE-001 (P2): the public board snapshot always selected
  ``main_board``'s privacy setting — a kiosk board configured ``full``/
  ``none`` had its frontend gate driven by ANOTHER board. ``?board=`` now
  selects that board's row (missing board → 404).
- DISPLAYOPTIONS-FE-001 (P2, backend half): the admin's saved
  ``queue_display_count``/``show_announcements``/``voice_announcements``
  /``sound_enabled`` are exposed so the live TV screen can apply them.
- DISPLAYDEPT-FE-001 (P2, backend half): a multi-department kiosk without
  a configured department gets an honest suppressed stats snapshot
  (``stats_available: false``) instead of counters inferred from literal
  ``undefined`` URL text.
"""

from __future__ import annotations

from datetime import UTC, date, datetime

import pytest
from sqlalchemy.orm import Session

from app.models.clinic import ClinicSettings
from app.models.display_config import DisplayBoard
from app.models.setting import Setting


def _make_board(db: Session, name: str, **overrides) -> DisplayBoard:
    defaults = {
        "name": name,
        "display_name": f"Табло {name}",
        "location": "Синтетика",
        "theme": "light",
        "show_patient_names": "full",
        "queue_display_count": 12,
        "sound_enabled": True,
        "voice_announcements": True,
        "show_announcements": False,
        "active": True,
    }
    defaults.update(overrides)
    board = DisplayBoard(**defaults)
    db.add(board)
    db.flush()
    return board


def _seed_counters(
    db: Session, department: str, date_str: str, last_ticket: str = "17"
) -> None:
    for key, value in {
        "last_ticket": last_ticket,
        "waiting": "4",
        "serving": "2",
        "done": "1",
    }.items():
        db.add(
            Setting(
                category="queue",
                key=f"{department}::{date_str}::{key}",
                value=value,
            )
        )
    db.commit()


def test_board_param_returns_that_boards_settings(client, db_session):
    """?board=waiting_room_1 returns THAT board's privacy + presentation
    settings, not main_board's."""
    day = datetime.now(UTC).date().isoformat()
    _make_board(db_session, "waiting_room_1", voice_language="uz", volume_level=25)
    _make_board(db_session, "main_board", show_patient_names="none")
    db_session.commit()

    response = client.get(
        "/api/v1/board/state",
        params={"department": "Reg", "date": day, "board": "waiting_room_1"},
    )

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["show_patient_names"] == "full"
    assert payload["queue_display_count"] == 12
    assert payload["show_announcements"] is False
    assert payload["voice_announcements"] is True
    assert payload["sound_enabled"] is True
    assert payload["voice_language"] == "uz"
    assert payload["volume_level"] == 25
    assert payload["stats_available"] is True


def test_missing_board_name_404(client, db_session):
    """An unknown board name is an honest 404 — never a silent main_board
    fallback for an explicitly requested board."""
    day = datetime.now(UTC).date().isoformat()
    response = client.get(
        "/api/v1/board/state",
        params={"department": "Reg", "date": day, "board": "ghost_board"},
    )
    assert response.status_code == 404, response.text


def test_no_department_suppresses_stats_honestly(client, db_session):
    """Without a department the legacy counters are suppressed
    (stats_available: false, zeros) — never inferred from 'undefined'."""
    day = datetime.now(UTC).date().isoformat()
    _make_board(db_session, "waiting_room_1")
    db_session.commit()

    response = client.get(
        "/api/v1/board/state",
        params={"date": day, "board": "waiting_room_1"},
    )

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["stats_available"] is False
    assert payload["last_ticket"] == 0
    assert payload["waiting"] == 0
    assert payload["show_patient_names"] == "full"
    assert payload["queue_display_count"] == 12


def test_department_payload_unchanged_with_new_keys(client, db_session):
    """Legacy department-scoped behavior keeps its counters; only additive
    settings keys appear (stats_available true)."""
    department = "Reg"
    date_str = "2026-05-23"
    _seed_counters(db_session, department, date_str)

    response = client.get(
        "/api/v1/board/state",
        params={"department": department, "date": date_str},
    )

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["department"] == department
    assert payload["last_ticket"] == 17
    assert payload["stats_available"] is True
    assert "queue_entries" not in payload
    assert "current_call" not in payload
    assert "announcements" not in payload


@pytest.mark.parametrize("department", [None, "Reg"])
def test_board_uses_admin_clinic_timezone_after_settings_save(
    client, db_session, admin_auth_headers, department
):
    db_session.add(
        ClinicSettings(category="queue", key="timezone", value="Asia/Tashkent")
    )
    db_session.commit()
    params = {"date": "2026-12-21"}
    if department is not None:
        params["department"] = department

    legacy = client.get("/api/v1/board/state", params=params)
    assert legacy.status_code == 200, legacy.text
    assert legacy.json()["clinic_timezone"] == "Asia/Tashkent"

    for timezone, expected in [
        ("Asia/Dubai", "Asia/Dubai"),
        ("Europe/Moscow", "Europe/Moscow"),
        ("Invalid/TimeZone", None),
    ]:
        saved = client.put(
            "/api/v1/admin/clinic/settings",
            json={"settings": {"clinic_timezone": timezone}},
            headers=admin_auth_headers,
        )
        assert saved.status_code == 200, saved.text
        response = client.get("/api/v1/board/state", params=params)
        assert response.status_code == 200, response.text
        payload = response.json()
        assert payload["clinic_timezone"] == expected
        assert payload["stats_available"] == (department is not None)
        assert {"queue_entries", "current_call", "announcements"}.isdisjoint(payload)


def test_board_snapshot_defaults_to_queue_day_but_preserves_explicit_date(
    client, db_session, monkeypatch
):
    from app.api.v1.endpoints import board

    monkeypatch.setattr(board, "clinic_today", lambda db: date(2026, 12, 22))
    db_session.add(
        ClinicSettings(category="clinic", key="clinic_timezone", value="Asia/Dubai")
    )
    _seed_counters(db_session, "Reg", "2026-12-21", last_ticket="47")
    _seed_counters(db_session, "Reg", "2026-12-22", last_ticket="3")

    latest = client.get("/api/v1/board/state", params={"department": "Reg"})
    past = client.get(
        "/api/v1/board/state", params={"department": "Reg", "date": "2026-12-21"}
    )
    kiosk = client.get("/api/v1/board/state")
    assert latest.status_code == past.status_code == kiosk.status_code == 200
    assert latest.json()["date_str"] == kiosk.json()["date_str"] == "2026-12-22"
    assert latest.json()["clinic_timezone"] == "Asia/Dubai"
    assert latest.json()["last_ticket"] == 3
    assert past.json()["date_str"] == "2026-12-21"
    assert past.json()["last_ticket"] == 47
    assert kiosk.json()["stats_available"] is False


def test_board_snapshot_does_not_guess_an_invalid_queue_day(client, monkeypatch):
    from zoneinfo import ZoneInfoNotFoundError

    from app.api.v1.endpoints import board

    def invalid_zone(db):
        raise ZoneInfoNotFoundError("synthetic invalid queue timezone")

    def unexpected_stats(*args, **kwargs):
        pytest.fail("No stats lookup without an authoritative queue day")

    monkeypatch.setattr(board, "clinic_today", invalid_zone)
    monkeypatch.setattr(board, "load_stats", unexpected_stats)

    response = client.get("/api/v1/board/state", params={"department": "Reg"})
    assert response.status_code == 200
    assert response.json()["date_str"] is None
    assert response.json()["stats_available"] is False
