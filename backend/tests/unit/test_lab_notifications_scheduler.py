"""Scheduler contract: run_lab_notifications orchestrates all three checks.

Regression for the production warning fired every 5 minutes:
`LabNotificationService' object has no attribute 'run_all_notifications'`
— app/main.py called a method removed in the lab-service refactor while
the module-level orchestrator run_lab_notifications(db) is the canonical
entrypoint. This test pins the orchestrator's contract.
"""

from __future__ import annotations

import pytest

from app.services import lab_notification_service as mod


@pytest.mark.asyncio
async def test_run_lab_notifications_calls_all_three_checks(monkeypatch):
    calls: list[str] = []

    async def fake_ready(self):
        calls.append("ready")
        return {"notified": 1}

    async def fake_critical(self):
        calls.append("critical")
        return {"alerted": 0}

    async def fake_follow_up(self, days_before: int = 3):
        calls.append("follow_up")
        return {"sent": 0}

    monkeypatch.setattr(
        mod.LabNotificationService, "check_and_notify_ready_results", fake_ready
    )
    monkeypatch.setattr(
        mod.LabNotificationService, "check_critical_values", fake_critical
    )
    monkeypatch.setattr(
        mod.LabNotificationService, "send_follow_up_reminders", fake_follow_up
    )

    class _FakeDB:
        pass

    result = await mod.run_lab_notifications(_FakeDB())  # type: ignore[arg-type]

    assert calls == ["ready", "critical", "follow_up"]
    assert set(result) == {
        "ready_results",
        "critical_values",
        "follow_up_reminders",
        "timestamp",
    }


@pytest.mark.asyncio
async def test_follow_up_reminders_skip_without_data_layer():
    """follow_up_date не существует в модели/БД — метод обязан явно
    возвращать skipped и НЕ бросать исключение (Sentry-регрессия)."""
    result = await mod.LabNotificationService(object()).send_follow_up_reminders()

    assert result == {"skipped": "LabOrder.follow_up_date column does not exist"}


def test_scheduler_module_exposes_orchestrator_not_the_ghost_method():
    # Защита от регрессии вызова: оркестратор существует, «призрак» — нет.
    assert hasattr(mod, "run_lab_notifications")
    assert not hasattr(mod.LabNotificationService, "run_all_notifications")


@pytest.mark.asyncio
async def test_critical_scan_matches_projected_test_codes_and_legacy_names(monkeypatch):
    from types import SimpleNamespace

    results = [
        SimpleNamespace(
            id=1,
            order_id=10,
            test_name="Глюкоза",
            test_code="glucose",
            value="21",
        ),
        SimpleNamespace(
            id=2,
            order_id=10,
            test_name="Гемоглобин концентрацияси (HGB)",
            test_code="hgb",
            value="65",
        ),
        SimpleNamespace(
            id=3,
            order_id=10,
            test_name="Glucose blood",
            test_code=None,
            value="2",
        ),
    ]
    order = SimpleNamespace(patient_id=77)

    class _Query:
        def __init__(self, rows=(), first=None):
            self.rows = rows
            self.first_row = first

        def filter(self, *_criteria):
            return self

        def all(self):
            return self.rows

        def first(self):
            return self.first_row

    class _FakeDB:
        def __init__(self):
            self.commits = 0

        def query(self, model):
            if model is mod.LabResult:
                return _Query(rows=results)
            if model is mod.LabOrder:
                return _Query(first=order)
            pytest.fail(f"Unexpected query model: {model}")

        def commit(self):
            self.commits += 1

    sent = []

    async def capture_notification(result, value, thresholds):
        sent.append((result.id, value, thresholds["low"], thresholds["high"]))

    db = _FakeDB()
    service = mod.LabNotificationService(db)  # type: ignore[arg-type]
    monkeypatch.setattr(service, "_notify_doctor_critical_value", capture_notification)

    summary = await service.check_critical_values()

    assert summary["checked"] == 3
    assert summary["critical_found"] == 3
    assert [item["patient_id"] for item in summary["critical_results"]] == [77] * 3
    assert sent == [(1, 21.0, 3.0, 20.0), (2, 65.0, 70, 200), (3, 2.0, 3.0, 20.0)]


@pytest.mark.asyncio
async def test_report_scoped_scan_includes_old_projection_but_periodic_scan_stays_bounded(
    monkeypatch,
):
    from datetime import UTC, datetime, timedelta
    from types import SimpleNamespace

    result = SimpleNamespace(
        id=41,
        order_id=10,
        test_name="Гемоглобин (HGB)",
        test_code="hgb",
        value="65",
        source_instance_id=901,
        created_at=datetime.now(UTC) - timedelta(days=30),
    )
    order = SimpleNamespace(patient_id=77)

    class _Query:
        def __init__(self, rows=(), first=None):
            self.rows = list(rows)
            self.first_row = first
            self.filters = []

        def filter(self, *criteria):
            self.filters.extend(criteria)
            for criterion in criteria:
                column = getattr(criterion.left, "key", None)
                expected = getattr(criterion.right, "value", None)
                if column == "created_at":
                    self.rows = [row for row in self.rows if row.created_at >= expected]
                elif column == "source_instance_id":
                    self.rows = [
                        row for row in self.rows if row.source_instance_id == expected
                    ]
            return self

        def all(self):
            return self.rows

        def first(self):
            return self.first_row

    class _FakeDB:
        def __init__(self):
            self.result_query = _Query(rows=[result])
            self.commits = 0

        def query(self, model):
            if model is mod.LabResult:
                return self.result_query
            if model is mod.LabOrder:
                return _Query(first=order)
            pytest.fail(f"Unexpected query model: {model}")

        def commit(self):
            self.commits += 1

    sent = []

    async def capture_notification(result, value, thresholds):
        sent.append((result.id, value))

    scoped_db = _FakeDB()
    scoped_service = mod.LabNotificationService(scoped_db)  # type: ignore[arg-type]
    monkeypatch.setattr(
        scoped_service, "_notify_doctor_critical_value", capture_notification
    )
    scoped = await scoped_service.check_critical_values(report_instance_id=901)

    assert scoped["checked"] == 1
    assert scoped["critical_found"] == 1
    assert sent == [(41, 65.0)]
    assert [item.left.key for item in scoped_db.result_query.filters] == [
        "source_instance_id"
    ]

    periodic_db = _FakeDB()
    periodic_service = mod.LabNotificationService(periodic_db)  # type: ignore[arg-type]
    monkeypatch.setattr(
        periodic_service, "_notify_doctor_critical_value", capture_notification
    )
    periodic = await periodic_service.check_critical_values()

    assert periodic["checked"] == 0
    assert periodic["critical_found"] == 0
    assert sent == [(41, 65.0)]
    assert [item.left.key for item in periodic_db.result_query.filters] == [
        "created_at"
    ]


def test_finalize_enqueues_only_successful_report(
    client, auth_headers, test_patient, test_visit, monkeypatch
):
    from app.api.v1.endpoints import lab_reporting

    queued: list[int] = []
    monkeypatch.setattr(lab_reporting, "run_legacy_report_critical_scan", queued.append)

    base = "/api/v1/lab"
    templates = client.get(f"{base}/templates", headers=auth_headers)
    assert templates.status_code == 200
    template = next(t for t in templates.json() if t["code"] == "cbc_oak")
    draft = client.post(
        f"{base}/report-instances",
        headers=auth_headers,
        json={
            "patient_id": test_patient.id,
            "visit_id": test_visit.id,
            "template_id": template["id"],
        },
    )
    assert draft.status_code == 200, draft.text
    report_id = draft.json()["id"]
    report = f"{base}/report-instances/{report_id}"

    invalid = client.post(
        f"{base}/report-instances/2000000000/finalize", headers=auth_headers
    )
    assert invalid.status_code == 404
    assert not queued

    response = client.post(
        f"{report}/bulk-values",
        headers=auth_headers,
        json=[
            {"field_key": "wbc", "value_text": "6.1"},
            {"field_key": "hgb", "value_text": "140"},
        ],
    )
    assert response.status_code == 200, response.text
    released = client.post(f"{report}/finalize", headers=auth_headers)
    assert released.status_code == 200, released.text
    assert released.json()["status"] == "FINALIZED"
    assert queued == [report_id]

    repeated = client.post(f"{report}/finalize", headers=auth_headers)
    assert repeated.status_code == 409
    assert queued == [report_id]


def test_immediate_scan_owns_context_and_exact_job_scope(monkeypatch):
    from contextlib import contextmanager

    calls = []
    worker_db = object()

    @contextmanager
    def open_session():
        calls.append("open")
        try:
            yield worker_db
        finally:
            calls.append("close")

    async def scan(self, *, report_instance_id):
        calls.append((self.db, report_instance_id))

    monkeypatch.setattr(mod, "SessionLocal", open_session)
    monkeypatch.setattr(mod.LabNotificationService, "check_critical_values", scan)
    mod.run_legacy_report_critical_scan(123)
    assert calls == ["open", (worker_db, 123), "close"]
