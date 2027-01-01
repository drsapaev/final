"""Scheduler contract: run_lab_notifications orchestrates all three checks.

Regression for the production warning fired every 5 minutes:
`LabNotificationService' object has no attribute 'run_all_notifications'`
— app/main.py called a method removed in the lab-service refactor while
the module-level orchestrator run_lab_notifications(db) is the canonical
entrypoint. This test pins the orchestrator's contract.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import select

from app.models.lab import (
    LabOrder,
    LabOrderTest,
    LabReportInstance,
    LabReportTemplate,
    LabReportTemplateVersion,
    LabReportValue,
    LabResult,
)
from app.models.lab_critical_communication import LabCriticalCommunication
from app.models.notification import (
    NotificationDelivery,
    NotificationEvent,
    NotificationHistory,
)
from app.models.service import Service
from app.models.visit import VisitService
from app.services import lab_notification_service as mod
from app.services.lab_critical_communication import (
    dispatch_pending,
    record_released_report,
)
from app.services.lab_reporting import LabReportingService
from app.services.notification_platform import NotificationPlatformService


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


@pytest.fixture
def cbc_draft(db_session, test_patient, test_visit, monkeypatch):
    monkeypatch.setattr(
        NotificationPlatformService, "_broadcast_delivery_with_policy", AsyncMock()
    )
    service = LabReportingService(db_session)
    template = next(t for t in service.list_templates() if t.code == "cbc_oak")
    report = service.create_instance(
        {
            "patient_id": test_patient.id,
            "visit_id": test_visit.id,
            "template_id": template.id,
        }
    )
    report, _ = service.bulk_upsert_values(
        report.id, [{"field_key": "plt", "value_text": "49"}]
    )
    return report


def test_finalized_cbc_records_doctor_inbox_and_patient_order_once(
    db_session, cbc_draft, cardio_user, test_patient, admin_user
):
    cbc_release = LabReportingService(db_session).finalize(cbc_draft.id)
    test_patient.user_id = admin_user.id
    test_patient.phone = None
    db_session.flush()
    scheduler = mod.LabNotificationService(db_session)
    assert cbc_release.order.status == "ordered"
    assert asyncio.run(scheduler.check_and_notify_ready_results()) == {
        "total_checked": 1,
        "notifications_sent": 1,
        "errors": [],
    }
    replay = asyncio.run(scheduler.check_and_notify_ready_results())
    assert replay["notifications_sent"] == 0
    # A modern explicit noncritical/unevaluated snapshot is authoritative.
    assert asyncio.run(scheduler.check_critical_values())["critical_found"] == 0
    rows = db_session.execute(
        select(NotificationEvent, NotificationDelivery.recipient_id)
        .join(
            NotificationDelivery, NotificationDelivery.event_id == NotificationEvent.id
        )
        .where(NotificationEvent.event_type == "lab_results")
    ).all()
    assert sorted(recipient for _, recipient in rows) == sorted(
        (cardio_user.id, admin_user.id)
    )
    doctor_event = next(event for event, user in rows if user == cardio_user.id)
    assert doctor_event.payload_snapshot["metadata"] == {
        "order_id": cbc_release.order_id,
        "report_instance_id": cbc_release.id,
        "visit_id": cbc_release.visit_id,
        "patient_id": test_patient.id,
    }


@pytest.mark.parametrize("material,expected", [("blood", 1), ("urine", 0)])
def test_historical_cbc_platelets_recover_catalog_unit_once_for_both_scans(
    db_session, cbc_draft, material, expected
):
    # Model a pre-snapshot projection. Its immutable CBC field omitted a unit.
    field = next(v for v in cbc_draft.values if v.field_key == "plt")
    field.evaluation_snapshot = field.result_payload = None
    cbc_draft.patient_snapshot = {"reference_material_code": material}
    db_session.flush()
    cbc_draft.status = "FINALIZED"
    cbc_draft.finalized_at = datetime.now(UTC)
    service = LabReportingService(db_session)
    service._sync_legacy_lab_results(
        cbc_draft, service._field_map(cbc_draft.template_version)
    )
    db_session.commit()
    scheduler = mod.LabNotificationService(db_session)
    immediate = asyncio.run(
        scheduler.check_critical_values(report_instance_id=cbc_draft.id)
    )
    periodic = asyncio.run(scheduler.check_critical_values())
    assert immediate["critical_found"] == periodic["critical_found"] == expected
    events = db_session.scalars(
        select(NotificationEvent).where(
            NotificationEvent.event_type == "lab_critical_result"
        )
    ).all()
    assert len(events) == expected
    if expected:
        assert immediate["critical_results"][0]["unit"] == "10^9/L"
        assert immediate["critical_results"][0]["is_low"]
        metadata = events[0].payload_snapshot["metadata"]
        assert metadata["report_instance_id"] == cbc_draft.id


def test_unlinked_platelet_alias_requires_exact_unit_and_unambiguous_sample():
    scheduler = mod.LabNotificationService(object())
    for unit in (None, "10^12/L", "10^9/L"):
        result = LabResult(
            test_name="SYNTHETIC-PLT", test_code="PLT", unit=unit, value="49"
        )
        assert bool(scheduler._historical_measurements(result)) == (unit == "10^9/L")
    urine = LabResult(
        test_name="SYNTHETIC-glucose",
        test_code="urine_glucose",
        unit="mmol/L",
        value="25",
    )
    assert scheduler._historical_measurements(urine) == []


def test_configured_cbc_routes_ready_and_critical_to_doctor_independently(
    db_session, test_patient, test_visit, cardio_user, monkeypatch
):
    monkeypatch.setattr(
        NotificationPlatformService, "_broadcast_delivery_with_policy", AsyncMock()
    )
    service = LabReportingService(db_session)
    template = next(t for t in service.list_templates() if t.code == "cbc_oak")
    published = next(v for v in template.versions if v.status == "PUBLISHED")
    draft = service.create_template_version(template.id, published.id)
    platelets = service._field_map(draft)["plt"]
    platelets.analyte_code = "plt"
    platelets.unit_code = "10e9_per_l"
    low = mod.LabNotificationService.CRITICAL_VALUES["platelets"]["low"]
    platelets.highlight_rule = {"mode": "range", "critical_low": str(low)}
    db_session.commit()
    version = service.publish_template_version(draft.id)
    report = service.create_instance(
        {
            "patient_id": test_patient.id,
            "visit_id": test_visit.id,
            "template_id": template.id,
            "template_version_id": version.id,
        }
    )
    service.bulk_upsert_values(
        report.id, [{"field_key": "plt", "value_text": str(low - 1)}]
    )
    released = service.finalize(report.id)
    task = db_session.scalar(
        select(LabCriticalCommunication).where(
            LabCriticalCommunication.report_instance_id == released.id
        )
    )
    assert task.field_keys == ["plt"]
    assert task.recipient_user_id == cardio_user.id
    scheduler = mod.LabNotificationService(db_session)
    for scope in (released.id, None):
        scan = asyncio.run(scheduler.check_critical_values(report_instance_id=scope))
        assert scan["checked"] == 0
    assert asyncio.run(dispatch_pending(db_session)) == 1
    assert asyncio.run(dispatch_pending(db_session)) == 0
    types = db_session.scalars(
        select(NotificationEvent.event_type)
        .join(
            NotificationDelivery, NotificationDelivery.event_id == NotificationEvent.id
        )
        .where(NotificationDelivery.recipient_id == cardio_user.id)
    ).all()
    assert sorted(types) == ["lab_critical_result", "lab_results"]


@pytest.fixture
def released_result(db_session, test_patient, test_visit):
    order = LabOrder(patient_id=test_patient.id, visit_id=test_visit.id)
    template = LabReportTemplate(
        code="SYNTHETIC-SCHEDULER", name="SYNTHETIC-SCHEDULER", family="SYNTHETIC"
    )
    db_session.add_all([order, template])
    db_session.flush()
    version = LabReportTemplateVersion(
        template_id=template.id, version_no=1, layout_preset="default"
    )
    db_session.add(version)
    db_session.flush()

    def create(
        *,
        previous=None,
        status="FINALIZED",
        managed=False,
        amount="25",
        evaluation="evaluated",
        interpretation="critical",
        snapshot_unit="mmol/L",
        projected_unit="mmol/L",
        test_name="SYNTHETIC-Глюкоза",
        snapshot_overrides=None,
        finalized_at=None,
        projection=None,
        text_value=None,
    ):
        source = LabReportInstance(
            order_id=order.id,
            visit_id=test_visit.id,
            patient_id=test_patient.id,
            template_id=template.id,
            template_version_id=version.id,
            supersedes_instance_id=previous.id if previous else None,
            status=status,
            managed_release=managed,
            finalized_at=finalized_at or datetime.now(UTC) - timedelta(minutes=10),
        )
        db_session.add(source)
        db_session.flush()
        snapshot = (
            None
            if evaluation is None
            else {
                "status": evaluation,
                "interpretation": interpretation,
                "visible": True,
                "template_version_id": version.id,
                "analyte_code": "glucose",
                "unit": snapshot_unit,
                "unit_code": "mmol_per_l",
                "thresholds": {"critical_high": "12"},
            }
        )
        if snapshot_overrides:
            snapshot.update(snapshot_overrides)
        payload = None
        if snapshot is not None:
            payload = {"kind": "numeric" if text_value is None else "text"}
        db_session.add(
            LabReportValue(
                instance_id=source.id,
                field_key="synthetic_analyte_slot",
                value_numeric=Decimal(amount) if text_value is None else None,
                value_text=text_value,
                result_payload=payload,
                evaluation_snapshot=snapshot,
                resolved_flag_meta={"direction": "high"},
            )
        )
        if projection is not None:
            projection.source_instance_id = source.id
            projection.value = amount
            projection.unit = projected_unit
            db_session.flush()
            return projection, source
        result = LabResult(
            order_id=order.id,
            source_root_instance_id=previous.id if previous else source.id,
            source_instance_id=source.id,
            test_code="synthetic_analyte_slot",
            test_name=test_name,
            value=amount,
            unit=projected_unit,
            created_at=datetime.now(UTC) - timedelta(days=2),
        )
        db_session.add(result)
        db_session.flush()
        return result, source

    return create


@pytest.mark.asyncio
async def test_doctor_delivery_is_not_skipped_inside_active_event_loop(
    db_session, released_result, cardio_user, monkeypatch,
):
    from app.services.lab_reporting._finalize import _pending_ready_notifications

    _, report = released_result()
    db_session.commit()
    monkeypatch.setattr(NotificationPlatformService, "_broadcast_delivery_with_policy", AsyncMock())
    service = LabReportingService(db_session)
    service._emit_lab_results_ready_notification(report)
    await asyncio.gather(*_pending_ready_notifications)
    row = db_session.scalars(select(NotificationDelivery)).one()
    assert row.recipient_id == cardio_user.id and row.event.event_type == "lab_results"


def test_results_ready_doctor_failure_is_not_success_and_checks_ownership(
    db_session, released_result, test_doctor, caplog, monkeypatch
):
    _, report = released_result()
    db_session.commit()
    sender = AsyncMock(return_value=False)
    monkeypatch.setattr(
        mod.notification_sender_service, "send_lab_event_notification", sender
    )
    service = LabReportingService(db_session)
    with caplog.at_level(logging.INFO):
        service._emit_lab_results_ready_notification(report)
    sender.assert_awaited_once()
    assert sender.await_args.kwargs["event_type"] == "lab_results"
    assert "results-ready doctor notification failed" in caplog.text
    assert "results-ready notification sent" not in caplog.text
    test_doctor.active = False
    db_session.flush()
    service._emit_lab_results_ready_notification(report)
    sender.assert_awaited_once()


@pytest.mark.asyncio
async def test_patient_order_waits_for_all_report_chains_and_uncanceled_tests(
    db_session, released_result, test_patient, test_visit, monkeypatch
):
    _, first = released_result()
    _, second = released_result(status="READY")
    order = first.order
    order.status = "done"
    service = Service(name="SYNTHETIC-LAB", service_code="L998", queue_tag="lab")
    db_session.add(service)
    db_session.flush()
    line = VisitService(
        visit_id=test_visit.id, service_id=service.id, name=service.name
    )
    db_session.add(line)
    db_session.flush()
    test = LabOrderTest(order_id=order.id, visit_service_id=line.id)
    db_session.add(test)
    scheduler = mod.LabNotificationService(db_session)
    send = AsyncMock(return_value=True)
    monkeypatch.setattr(scheduler, "_notify_patient_results_ready", send)

    async def checked():
        db_session.flush()
        return (await scheduler.check_and_notify_ready_results())["total_checked"]

    assert await checked() == 0
    assert second.status == "READY"
    second.status = "PRINTED"
    assert await checked() == 0
    test.report_instance_id = first.id
    draft = LabReportInstance(
        order_id=order.id,
        visit_id=test_visit.id,
        patient_id=test_patient.id,
        template_id=second.template_id,
        template_version_id=second.template_version_id,
        supersedes_instance_id=second.id,
    )
    db_session.add(draft)
    assert await checked() == 0
    assert draft.status == "DRAFT"
    draft.status = "FINALIZED"
    draft.finalized_at = datetime.now(UTC)
    order.status = "canceled"
    assert await checked() == 0
    order.status = "in_progress"
    assert await checked() == 1
    send.assert_awaited_once_with(order)
    db_session.add(LabOrder(patient_id=test_patient.id, status="done"))
    assert await checked() == 2


@pytest.mark.asyncio
async def test_patient_scheduler_limits_new_eligibility_and_preserves_sms_retries(
    db_session, test_patient, released_result, monkeypatch
):
    old = datetime.now(UTC) - timedelta(days=4)
    _, old_release = released_result(finalized_at=old)
    old_done = LabOrder(patient_id=test_patient.id, status="done", completed_at=old)
    db_session.add(old_done)
    db_session.flush()
    sms = AsyncMock(return_value=True)
    monkeypatch.setattr(mod.notification_sender_service, "send_sms", sms)
    scheduler = mod.LabNotificationService(db_session)
    assert (await scheduler.check_and_notify_ready_results())["total_checked"] == 0
    sms.assert_not_awaited()
    db_session.add(
        NotificationHistory(
            recipient_type="patient",
            recipient_id=test_patient.id,
            recipient_contact="SYNTHETIC",
            notification_type="lab_results",
            channel="sms",
            content="SYNTHETIC",
            status="pending",
            related_entity_type="lab_order",
            related_entity_id=old_release.order_id,
        )
    )
    db_session.flush()
    assert (await scheduler.check_and_notify_ready_results())["notifications_sent"] == 1
    assert (await scheduler.check_and_notify_ready_results())["notifications_sent"] == 0
    sms.assert_awaited_once()
    assert sms.await_args.args[1] == mod.neutral_patient_notice(has_portal=False)


@pytest.mark.asyncio
async def test_managed_critical_platelets_use_durable_task_without_legacy_duplicate(
    db_session, released_result, cardio_user, monkeypatch
):
    _, source = released_result(
        managed=True,
        amount="49",
        snapshot_unit="10^9/L",
        projected_unit="10^9/L",
        snapshot_overrides={
            "analyte_code": "plt",
            "unit_code": "10e9_per_l",
            "thresholds": {"critical_low": "50"},
        },
    )
    monkeypatch.setattr(
        NotificationPlatformService, "_broadcast_delivery_with_policy", AsyncMock()
    )
    task = record_released_report(db_session, source)
    db_session.commit()
    assert task.recipient_user_id == cardio_user.id
    assert await dispatch_pending(db_session) == 1
    assert await dispatch_pending(db_session) == 0
    scheduler = mod.LabNotificationService(db_session)
    immediate = await scheduler.check_critical_values(report_instance_id=source.id)
    assert immediate["checked"] == 0
    assert (await scheduler.check_critical_values())["checked"] == 0


@pytest.mark.asyncio
async def test_scheduler_preserves_historical_alerts_without_duplicating_task_routes(
    db_session,
    released_result,
    monkeypatch,
):
    linked, source = released_result()
    historic, historic_source = released_result()
    db_session.add(
        LabCriticalCommunication(
            report_instance_id=source.id,
            field_keys=["synthetic_analyte_slot"],
            state="needs_assignment",
            attempts=0,
        )
    )
    db_session.flush()
    sender = AsyncMock(return_value=True)
    monkeypatch.setattr(
        mod.notification_sender_service, "send_lab_event_notification", sender
    )

    outcome = await mod.LabNotificationService(db_session).check_critical_values()

    assert outcome["critical_found"] == 1
    assert outcome["critical_results"][0]["result_id"] == historic.id
    assert [
        call.kwargs["metadata"]["report_instance_id"] for call in sender.await_args_list
    ] == [
        historic_source.id,
        historic_source.id,
    ]
    assert linked.source_instance_id == source.id


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "test_name",
    [
        "SYNTHETIC-Глюкоза крови",
        "SYNTHETIC-Қондаги глюкоза",
        "SYNTHETIC-Qon glyukozasi",
    ],
)
async def test_scheduler_uses_frozen_exact_release_without_reading_display_name(
    db_session,
    released_result,
    monkeypatch,
    test_name,
):
    projected, old = released_result(
        interpretation="normal", amount="13", test_name=test_name
    )
    _, source = released_result(
        previous=old, amount="13", projection=projected, test_name=test_name
    )
    sender = AsyncMock(return_value=True)
    monkeypatch.setattr(
        mod.notification_sender_service, "send_lab_event_notification", sender
    )

    outcome = await mod.LabNotificationService(db_session).check_critical_values()

    assert outcome["critical_found"] == 1
    assert [call.kwargs["event_type"] for call in sender.await_args_list] == [
        "lab_critical_result",
        "lab_critical_finding",
    ]
    for call in sender.await_args_list:
        metadata = call.kwargs["metadata"]
        assert metadata["report_instance_id"] == source.id
        assert metadata["analyte_code"] == "glucose"
        assert metadata["unit_code"] == "mmol_per_l"
        assert metadata["value"] == 13
        assert metadata["critical_high"] == "12"
    assert outcome["critical_results"][0]["unit"] == "mmol/L"


@pytest.mark.asyncio
async def test_scheduler_uses_full_snapshot_unit_for_truncated_projection(
    db_session,
    released_result,
    monkeypatch,
):
    unit = "SYNTHETIC validation unit longer than 32 characters"
    released_result(snapshot_unit=unit, projected_unit=unit[:32])
    released_result(snapshot_unit=unit, projected_unit=unit[:31] + "X")
    sender = AsyncMock(return_value=True)
    monkeypatch.setattr(
        mod.notification_sender_service, "send_lab_event_notification", sender
    )

    outcome = await mod.LabNotificationService(db_session).check_critical_values()

    assert outcome["critical_found"] == 1
    assert outcome["critical_results"][0]["unit"] == unit
    assert sender.await_count == 2
    assert all(
        call.kwargs["metadata"]["unit"] == unit for call in sender.await_args_list
    )


@pytest.mark.asyncio
async def test_scheduler_notifies_for_exact_critical_text_without_copying_raw_finding(
    db_session,
    released_result,
    monkeypatch,
):
    finding = "SYNTHETIC critical text " * 6
    result, source = released_result(text_value=finding, amount=finding[:128])
    released_result(text_value=finding, amount=finding[1:129])
    released_result(text_value=finding, amount=finding[:128], interpretation="normal")
    broadcast = AsyncMock()
    monkeypatch.setattr(
        NotificationPlatformService, "_broadcast_delivery_with_policy", broadcast
    )
    scheduler = mod.LabNotificationService(db_session)

    outcome = await scheduler.check_critical_values()
    await scheduler.check_critical_values()

    assert outcome["critical_found"] == 1
    assert outcome["critical_results"][0]["result_id"] == result.id
    events = db_session.scalars(
        select(NotificationEvent).where(
            NotificationEvent.entity_id == str(result.id),
        )
    ).all()
    assert {event.event_type for event in events} == {
        "lab_critical_result",
        "lab_critical_finding",
    }
    assert all(
        event.payload_snapshot["metadata"]["report_instance_id"] == source.id
        for event in events
    )
    assert all(
        "SYNTHETIC critical text" not in str(event.payload_snapshot) for event in events
    )
    assert broadcast.await_count == 2


@pytest.mark.asyncio
async def test_scheduler_never_shadow_classifies_explicit_noncritical_or_unverified_evidence(
    db_session,
    released_result,
    monkeypatch,
):
    for overrides in (
        {"interpretation": "normal"},
        {"evaluation": "not_evaluated"},
        {"evaluation": "unknown"},
        {"projected_unit": "mg/dL"},
        {"status": "IN_PROGRESS"},
        {"managed": True},
        {"snapshot_overrides": {"template_version_id": 987654}},
        {"snapshot_overrides": {"visible": False}},
    ):
        released_result(test_name="SYNTHETIC-glucose", **overrides)
    mismatched_value, _ = released_result(test_name="SYNTHETIC-glucose")
    mismatched_value.value = "35"
    mismatched_lineage, _ = released_result(test_name="SYNTHETIC-glucose")
    mismatched_lineage.source_root_instance_id = None
    mismatched_scope, _ = released_result(test_name="SYNTHETIC-glucose")
    unrelated_order = LabOrder()
    db_session.add(unrelated_order)
    db_session.flush()
    mismatched_scope.order_id = unrelated_order.id
    db_session.flush()
    sender = AsyncMock(return_value=True)
    monkeypatch.setattr(
        mod.notification_sender_service, "send_lab_event_notification", sender
    )

    outcome = await mod.LabNotificationService(db_session).check_critical_values()

    assert outcome["critical_found"] == 0
    sender.assert_not_awaited()


@pytest.mark.asyncio
async def test_scheduler_keeps_valid_historical_linked_and_unlinked_fallback(
    db_session,
    released_result,
    monkeypatch,
):
    linked, source = released_result(evaluation=None, test_name="SYNTHETIC-glucose")
    unlinked = LabResult(
        order_id=linked.order_id,
        test_name="SYNTHETIC-glucose",
        value="30",
        unit=linked.unit,
    )
    db_session.add(unlinked)
    db_session.flush()
    sender = AsyncMock(return_value=True)
    monkeypatch.setattr(
        mod.notification_sender_service, "send_lab_event_notification", sender
    )

    outcome = await mod.LabNotificationService(db_session).check_critical_values()

    assert outcome["critical_found"] == 2
    metadata = [call.kwargs["metadata"] for call in sender.await_args_list]
    assert [
        item["report_instance_id"]
        for item in metadata
        if item["result_id"] == linked.id
    ] == [source.id] * 2
    assert all(
        "report_instance_id" not in item
        for item in metadata
        if item["result_id"] == unlinked.id
    )


@pytest.mark.asyncio
async def test_scheduler_does_not_apply_historical_threshold_to_a_different_or_missing_unit(
    db_session,
    released_result,
    monkeypatch,
):
    linked, _ = released_result(
        evaluation=None,
        test_name="SYNTHETIC-glucose",
        amount="30",
        projected_unit="mg/dL",
    )
    db_session.add_all(
        [
            LabResult(
                order_id=linked.order_id,
                test_name="SYNTHETIC-glucose",
                value="30",
                unit=unit,
            )
            for unit in (None, "mg/dL", "mmol/l")
        ]
    )
    db_session.flush()
    sender = AsyncMock(return_value=True)
    monkeypatch.setattr(
        mod.notification_sender_service, "send_lab_event_notification", sender
    )

    outcome = await mod.LabNotificationService(db_session).check_critical_values()

    assert outcome["checked"] == 4
    assert outcome["critical_found"] == 0
    sender.assert_not_awaited()


@pytest.mark.asyncio
async def test_scheduler_distinguishes_missing_and_dimensionless_inr_units(
    db_session,
    released_result,
    monkeypatch,
):
    linked, _ = released_result(
        evaluation=None,
        test_name="SYNTHETIC-inr",
        amount="7",
        projected_unit=None,
    )
    missing_unit = LabResult(
        order_id=linked.order_id,
        test_name="SYNTHETIC-inr",
        value="7",
        unit=None,
    )
    dimensionless = LabResult(
        order_id=linked.order_id,
        test_name="SYNTHETIC-inr",
        value="7",
        unit="",
    )
    db_session.add_all([missing_unit, dimensionless])
    db_session.flush()
    sender = AsyncMock(return_value=True)
    monkeypatch.setattr(
        mod.notification_sender_service, "send_lab_event_notification", sender
    )

    outcome = await mod.LabNotificationService(db_session).check_critical_values()

    assert outcome["checked"] == 3
    assert outcome["critical_found"] == 1
    assert outcome["critical_results"][0]["result_id"] == dimensionless.id


@pytest.fixture
def add_prior_critical_deliveries(db_session, cardio_user):
    old_time = datetime.now(UTC) - timedelta(minutes=2)

    def add(result, source, **overrides):
        metadata = {"value": 25.0, "patient_id": source.patient_id, "unit": "mmol/L"}
        metadata.update(overrides)
        for sequence, event_type in enumerate(
            ("lab_critical_result", "lab_critical_finding"), 1
        ):
            event = NotificationEvent(
                event_type=event_type,
                dedup_key=f"synthetic-old:{event_type}",
                source_module="lab",
                entity_type="lab_result",
                entity_id=str(result.id),
                title="SYNTHETIC",
                message="SYNTHETIC",
                payload_snapshot={"metadata": metadata},
                created_at=old_time,
            )
            db_session.add(
                NotificationDelivery(
                    event=event,
                    recipient_type="user",
                    recipient_id=cardio_user.id,
                    role="Doctor",
                    channel="in_app_inbox",
                    dedup_key=f"synthetic-old-delivery:{event_type}",
                    sequence_id=sequence,
                    delivery_status="delivered",
                )
            )
        db_session.flush()

    return add


@pytest.mark.asyncio
@pytest.mark.parametrize("overrides", [{"unit": "mg/dL"}, {"patient_id": -1}])
async def test_scheduler_does_not_adopt_delivery_for_another_unit_or_patient(
    db_session,
    released_result,
    add_prior_critical_deliveries,
    monkeypatch,
    overrides,
):
    result, source = released_result()
    add_prior_critical_deliveries(result, source, **overrides)
    broadcast = AsyncMock()
    monkeypatch.setattr(
        NotificationPlatformService, "_broadcast_delivery_with_policy", broadcast
    )

    await mod.LabNotificationService(db_session).check_critical_values()

    assert broadcast.await_count == 2


@pytest.mark.asyncio
async def test_scheduler_adopts_prior_delivery_and_deduplicates_identical_corrections_by_release(
    db_session,
    released_result,
    add_prior_critical_deliveries,
    monkeypatch,
):
    result, source = released_result()
    add_prior_critical_deliveries(result, source)
    broadcast = AsyncMock()
    monkeypatch.setattr(
        NotificationPlatformService, "_broadcast_delivery_with_policy", broadcast
    )
    scheduler = mod.LabNotificationService(db_session)
    await scheduler.check_critical_values()
    broadcast.assert_not_awaited()

    _, correction = released_result(
        previous=source,
        finalized_at=datetime.now(UTC),
        projection=result,
    )
    db_session.commit()
    await scheduler.check_critical_values()
    await scheduler.check_critical_values()

    events = db_session.scalars(
        select(NotificationEvent).where(
            NotificationEvent.entity_id == str(result.id),
            NotificationEvent.source_module == "lab",
        )
    ).all()
    assert len(events) == 4
    assert sorted(
        event.event_type
        for event in events
        if event.payload_snapshot["metadata"].get("report_instance_id") == correction.id
    ) == ["lab_critical_finding", "lab_critical_result"]
    assert broadcast.await_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "interleaved_change",
    [
        "correction",
        "reassignment",
        "doctor_rebound",
        "doctor_retired",
        "account_deactivated",
        "account_role_changed",
    ],
)
async def test_scheduler_rechecks_release_and_route_after_inbox_commit(
    db_session,
    released_result,
    test_visit,
    test_doctor,
    test_doctor_user,
    cardio_user,
    monkeypatch,
    interleaved_change,
):
    projection, source = released_result()
    original_recipient_id = cardio_user.id

    async def send_and_commit(**kwargs):
        assert kwargs["event_type"] == "lab_critical_result"
        assert kwargs["recipient"].id == original_recipient_id
        if interleaved_change == "correction":
            released_result(
                previous=source,
                projection=projection,
                interpretation="normal",
            )
        elif interleaved_change == "reassignment":
            test_visit.doctor_id = None
        elif interleaved_change == "doctor_rebound":
            test_doctor.user_id = test_doctor_user.id
        elif interleaved_change == "doctor_retired":
            test_doctor.active = False
        elif interleaved_change == "account_deactivated":
            cardio_user.is_active = False
        else:
            cardio_user.role = "Registrar"
        db_session.commit()
        if interleaved_change != "reassignment":
            assert test_visit.doctor_id == test_doctor.id
        return True

    sender = AsyncMock(side_effect=send_and_commit)
    monkeypatch.setattr(
        mod.notification_sender_service, "send_lab_event_notification", sender
    )

    outcome = await mod.LabNotificationService(db_session).check_critical_values()

    assert outcome["critical_found"] == 1
    sender.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "ineligible", ["doctor_retired", "account_deactivated", "account_role_changed"]
)
async def test_scheduler_skips_linked_results_with_ineligible_recipient(
    db_session,
    released_result,
    test_doctor,
    cardio_user,
    monkeypatch,
    ineligible,
):
    released_result()
    if ineligible == "doctor_retired":
        test_doctor.active = False
    elif ineligible == "account_deactivated":
        cardio_user.is_active = False
    else:
        cardio_user.role = "Registrar"
    db_session.flush()
    sender = AsyncMock(return_value=True)
    monkeypatch.setattr(
        mod.notification_sender_service, "send_lab_event_notification", sender
    )

    outcome = await mod.LabNotificationService(db_session).check_critical_values()

    assert outcome["critical_found"] == 1
    sender.assert_not_awaited()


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
            unit="mmol/L",
            source_instance_id=None,
            source_root_instance_id=None,
        ),
        SimpleNamespace(
            id=2,
            order_id=10,
            test_name="Гемоглобин концентрацияси (HGB)",
            test_code="hgb",
            value="65",
            unit="g/L",
            source_instance_id=None,
            source_root_instance_id=None,
        ),
        SimpleNamespace(
            id=3,
            order_id=10,
            test_name="Glucose blood",
            test_code=None,
            value="2",
            unit="mmol/L",
            source_instance_id=None,
            source_root_instance_id=None,
        ),
    ]
    order = SimpleNamespace(patient_id=77)

    class _Query:
        def __init__(self, rows=(), first=None):
            self.rows = rows
            self.first_row = first

        def outerjoin(self, *_args):
            return self

        def filter(self, *_criteria):
            return self

        def all(self):
            if self.rows and not isinstance(self.rows[0], tuple):
                return [(row, None, None) for row in self.rows]
            return self.rows

        def first(self):
            return self.first_row

    class _FakeDB:
        def __init__(self):
            self.commits = 0

        def query(self, *models):
            if models[0] is mod.LabResult:
                return _Query(rows=results)
            pytest.fail(f"Unexpected query models: {models}")

        def get(self, model, _identity):
            if model is mod.LabOrder:
                return order
            pytest.fail(f"Unexpected get model: {model}")

        def commit(self):
            self.commits += 1

    sent = []

    async def capture_notification(result, value, thresholds, *, source=None):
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
    source = SimpleNamespace(
        id=901,
        order_id=10,
        patient_id=77,
        visit_id=501,
        managed_release=False,
        status="FINALIZED",
        finalized_at=datetime.now(UTC),
    )
    report_value = SimpleNamespace()
    order = SimpleNamespace(patient_id=77)

    class _Query:
        def __init__(self, rows=()):
            self.rows = list(rows)
            self.filters = []

        def outerjoin(self, *_args):
            return self

        def filter(self, *criteria):
            self.filters.extend(criteria)
            return self

        def all(self):
            criteria = " ".join(str(item) for item in self.filters)
            if "source_instance_id =" in criteria:
                return self.rows
            # This sample is old and the periodic historical scan is bounded.
            return []

    class _FakeDB:
        def __init__(self):
            self.result_query = _Query(rows=[(result, source, report_value)])
            self.commits = 0

        def query(self, *models):
            if models[0] is mod.LabResult:
                return self.result_query
            pytest.fail(f"Unexpected query models: {models}")

        def get(self, model, _identity):
            if model is mod.LabOrder:
                return order
            pytest.fail(f"Unexpected get model: {model}")

        def commit(self):
            self.commits += 1

    sent = []

    async def capture_notification(result, value, thresholds, *, source=None):
        sent.append((result.id, value))

    scoped_db = _FakeDB()
    scoped_service = mod.LabNotificationService(scoped_db)  # type: ignore[arg-type]
    monkeypatch.setattr(
        scoped_service,
        "_critical_measurements",
        lambda *_args: [(65.0, {"low": 70, "high": 200, "unit": "g/L"}, "low")],
    )
    monkeypatch.setattr(scoped_service, "_source_context_matches", lambda *_args: True)
    monkeypatch.setattr(
        scoped_service, "_notify_doctor_critical_value", capture_notification
    )
    scoped = await scoped_service.check_critical_values(report_instance_id=901)

    assert scoped["checked"] == 1
    assert scoped["critical_found"] == 1
    assert sent == [(41, 65.0)]
    scoped_filter = " ".join(str(item) for item in scoped_db.result_query.filters)
    assert "source_instance_id =" in scoped_filter
    assert "created_at" not in scoped_filter

    periodic_db = _FakeDB()
    periodic_service = mod.LabNotificationService(periodic_db)  # type: ignore[arg-type]
    monkeypatch.setattr(
        periodic_service,
        "_critical_measurements",
        lambda *_args: [(65.0, {"low": 70, "high": 200, "unit": "g/L"}, "low")],
    )
    monkeypatch.setattr(
        periodic_service, "_source_context_matches", lambda *_args: True
    )
    monkeypatch.setattr(
        periodic_service, "_notify_doctor_critical_value", capture_notification
    )
    periodic = await periodic_service.check_critical_values()

    assert periodic["checked"] == 0
    assert periodic["critical_found"] == 0
    assert sent == [(41, 65.0)]
    periodic_filter = " ".join(str(item) for item in periodic_db.result_query.filters)
    assert "created_at" in periodic_filter


def test_finalize_enqueues_only_successful_legacy_report(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import Mock

    from fastapi import BackgroundTasks, HTTPException

    from app.api.v1.endpoints import lab_reporting
    from app.services.lab_reporting_service import LabReportingDomainError

    report = SimpleNamespace(id=901, managed_release=False)
    service = Mock()
    service.finalize.return_value = report
    helper = Mock()
    monkeypatch.setattr(lab_reporting, "LabReportingService", lambda _db: service)
    monkeypatch.setattr(
        lab_reporting, "_instance_out", lambda *_args: {"id": report.id}
    )
    monkeypatch.setattr(lab_reporting, "run_legacy_report_critical_scan", helper)
    user = SimpleNamespace(id=7)

    failed_tasks = BackgroundTasks()
    service.finalize.side_effect = LabReportingDomainError(409, "release blocked")
    with pytest.raises(HTTPException) as failure:
        lab_reporting.finalize_lab_report(901, failed_tasks, None, object(), user)
    assert failure.value.status_code == 409
    assert failed_tasks.tasks == []

    service.finalize.side_effect = None
    tasks = BackgroundTasks()
    response = lab_reporting.finalize_lab_report(901, tasks, None, object(), user)
    assert response == {"id": 901}
    assert [(task.func, task.args) for task in tasks.tasks] == [(helper, (901,))]

    managed_report = SimpleNamespace(id=902, managed_release=True)
    service.finalize.return_value = managed_report
    managed_tasks = BackgroundTasks()
    lab_reporting.finalize_lab_report(902, managed_tasks, None, object(), user)
    assert managed_tasks.tasks == []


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
