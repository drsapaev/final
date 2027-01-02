"""Synthetic test-only regression: read visibility is not lock visibility.

This test drives the actual context mixin with mock result/repository objects.
No database role, query, order persistence, notification or clinical data is used.
"""
from __future__ import annotations

import socket
import sqlite3
import subprocess
from types import SimpleNamespace
from unittest.mock import Mock

import psycopg
import pytest
from sqlalchemy.dialects import postgresql
from sqlalchemy.engine import Engine

PATIENT_ID = 101
VISIT_ID = 202
ORDER_ID = 303


@pytest.fixture
def context(monkeypatch):
    def forbidden(*args, **kwargs):
        raise AssertionError("external DB, network or process is forbidden")

    monkeypatch.setattr(Engine, "connect", forbidden)
    monkeypatch.setattr(psycopg, "connect", forbidden)
    monkeypatch.setattr(sqlite3, "connect", forbidden)
    monkeypatch.setattr(sqlite3.dbapi2, "connect", forbidden)
    monkeypatch.setattr(socket.socket, "connect", forbidden)
    monkeypatch.setattr(socket.socket, "connect_ex", forbidden)
    monkeypatch.setattr(socket, "create_connection", forbidden)
    monkeypatch.setattr(socket, "getaddrinfo", forbidden)
    monkeypatch.setattr(subprocess, "Popen", forbidden)

    from app.services.lab_reporting._base import LabReportingDomainError
    from app.services.lab_reporting._context import ContextMixin

    service = ContextMixin()
    service.db = Mock()
    service.repository = Mock()
    existing = SimpleNamespace(
        id=ORDER_ID, patient_id=PATIENT_ID, visit_id=VISIT_ID, status="ordered"
    )
    service.repository.get_visit.return_value = SimpleNamespace(
        id=VISIT_ID, patient_id=PATIENT_ID
    )
    service.repository.get_order.return_value = existing
    service.repository.add_order.side_effect = lambda order: order

    # A normal read has already proved that this synthetic visit belongs to
    # the patient. The separate, locking statement can return no row under RLS.
    service._assert_visit_belongs_to_patient(visit_id=VISIT_ID, patient_id=PATIENT_ID)
    service.repository.get_visit.assert_called_once_with(VISIT_ID)
    return SimpleNamespace(service=service, existing=existing, error=LabReportingDomainError)


def _lock_result(row_id):
    result = Mock()
    result.scalar_one_or_none.return_value = row_id
    result.scalar.return_value = row_id
    result.first.return_value = None if row_id is None else (row_id,)
    result.scalars.return_value.one_or_none.return_value = row_id
    return result


def _assert_exact_visit_lock(service):
    service.db.execute.assert_called_once()
    statement = service.db.execute.call_args.args[0]
    compiled = statement.compile(dialect=postgresql.dialect())
    assert "FOR NO KEY UPDATE" in str(compiled)
    assert list(compiled.params.values()) == [VISIT_ID]


@pytest.mark.parametrize("existing_order", [False, True])
def test_implicit_order_refuses_when_readable_visit_has_no_locked_row(context, existing_order):
    service = context.service
    service.db.execute.return_value = _lock_result(None)
    service.repository.find_active_orders_by_visit_and_patient.return_value = (
        [context.existing] if existing_order else []
    )
    try:
        service._resolve_or_create_order(
            order_id=None, patient_id=PATIENT_ID, visit_id=VISIT_ID
        )
    except context.error as exc:
        assert exc.status_code == 404
    else:
        pytest.fail(
            "Implicit order path continued without a locked visit row: "
            f"order_lookup_calls={service.repository.find_active_orders_by_visit_and_patient.call_count}, "
            f"order_write_calls={service.repository.add_order.call_count}"
        )
    _assert_exact_visit_lock(service)
    service.repository.find_active_orders_by_visit_and_patient.assert_not_called()
    service.repository.add_order.assert_not_called()


@pytest.mark.parametrize("existing_order", [False, True])
def test_visible_locked_visit_keeps_implicit_order_behavior(context, existing_order):
    service = context.service
    service.db.execute.return_value = _lock_result(VISIT_ID)
    service.repository.find_active_orders_by_visit_and_patient.return_value = (
        [context.existing] if existing_order else []
    )
    order, created = service._resolve_or_create_order(
        order_id=None, patient_id=PATIENT_ID, visit_id=VISIT_ID
    )
    _assert_exact_visit_lock(service)
    service.repository.find_active_orders_by_visit_and_patient.assert_called_once_with(
        visit_id=VISIT_ID, patient_id=PATIENT_ID
    )
    if existing_order:
        assert order is context.existing and created is False
        service.repository.add_order.assert_not_called()
    else:
        assert (order.visit_id, order.patient_id, order.status) == (VISIT_ID, PATIENT_ID, "ordered")
        assert created is True
        service.repository.add_order.assert_called_once_with(order)


def test_explicit_order_id_reuses_context_without_implicit_creation_lock(context):
    service = context.service
    service.db.execute.return_value = _lock_result(None)
    order, created = service._resolve_or_create_order(
        order_id=ORDER_ID, patient_id=PATIENT_ID, visit_id=VISIT_ID
    )
    assert order is context.existing and created is False
    service.repository.get_order.assert_called_once_with(ORDER_ID)
    service.db.execute.assert_not_called()
    service.repository.find_active_orders_by_visit_and_patient.assert_not_called()
    service.repository.add_order.assert_not_called()


@pytest.fixture
def api_context(context, monkeypatch):
    """Use actual handler and creation methods with incidental reads mocked.

    Request/response transport, authorization dependencies and output rendering
    are not exercised here; actual domain/access checks and receipt identity are.
    """
    from fastapi import Request, Response

    from app.api.v1.endpoints import lab_reporting as endpoint
    from app.schemas.lab_reporting import LabReportCreationLookupIn, LabReportInstanceCreate
    from app.services.lab_reporting_service import LabReportingService

    service = LabReportingService(context.service.db, repository=context.service.repository)
    repo = service.repository
    repo.reset_mock()
    repo.get_patient.return_value = SimpleNamespace(id=PATIENT_ID)
    repo.get_creation_receipt.return_value = None
    repo.find_active_orders_by_visit_and_patient.return_value = []
    service.db.execute.return_value = _lock_result(None)
    actor = SimpleNamespace(
        id=404, role="Lab", is_superuser=False, is_active=True, full_name="SYNTHETIC"
    )
    service.db.get.return_value = actor
    # Skip unrelated template seeding and configuration reads; the implicit
    # visit lock, order behavior and creation-receipt HMAC are actual code.
    monkeypatch.setattr(service, "get_template", Mock(return_value=SimpleNamespace(id=505)))
    monkeypatch.setattr(service, "_resolve_instance_version", Mock(return_value=SimpleNamespace(id=506)))
    monkeypatch.setattr(service, "_validate_template_selection_for_context", Mock())
    emit = Mock()
    monkeypatch.setattr(service, "_emit_lab_new_study_notification", emit)
    monkeypatch.setattr(endpoint, "LabReportingService", Mock(return_value=service))
    render = Mock(return_value=SimpleNamespace(id=606))
    monkeypatch.setattr(endpoint, "_instance_out", render)
    payload = LabReportInstanceCreate(patient_id=PATIENT_ID, visit_id=VISIT_ID, template_id=505)
    key = "synthetic-lab-hidden-lock-replay"
    request = Request({"type": "http", "headers": [(b"idempotency-key", key.encode())]})
    lookup = LabReportCreationLookupIn(idempotency_key=key, request=payload)
    return SimpleNamespace(
        service=service, repo=repo, emit=emit, render=render, actor=actor,
        endpoint=endpoint, payload=payload, request=request, lookup=lookup,
        response=Response(), key=key,
    )


def _assert_no_creation_effects(api):
    api.repo.find_active_orders_by_visit_and_patient.assert_not_called()
    api.repo.add_order.assert_not_called()
    api.repo.add_instance.assert_not_called()
    api.repo.add_creation_receipt.assert_not_called()
    api.repo.commit.assert_not_called()
    api.service.db.add.assert_not_called()
    api.service.db.commit.assert_not_called()
    api.emit.assert_not_called()


def test_create_handler_hidden_lock_returns_404_and_key_stays_uncommitted(api_context):
    from fastapi import HTTPException

    api = api_context
    with pytest.raises(HTTPException) as exc:
        api.endpoint.create_lab_report_instance(api.payload, api.request, api.service.db, api.actor)
    assert (exc.value.status_code, exc.value.detail) == (404, "Visit not found")
    _assert_exact_visit_lock(api.service)
    assert api.repo.get_visit.call_count == 2  # context resolution + ownership read
    assert api.repo.get_creation_receipt.call_count == 2  # before and after advisory lock
    api.repo.lock_creation_request.assert_called_once()
    _assert_no_creation_effects(api)
    api.render.assert_not_called()
    # The original key cannot be reconciled into a phantom committed instance.
    with pytest.raises(HTTPException) as missing:
        api.endpoint.get_lab_report_creation_result(api.lookup, api.response, api.service.db, api.actor)
    assert (missing.value.status_code, missing.value.detail) == (404, "No committed report for this creation request")
    api.repo.get_instance.assert_not_called()
    _assert_no_creation_effects(api)
    api.render.assert_not_called()


def test_create_handler_hidden_lock_without_key_is_still_404(api_context):
    from fastapi import HTTPException, Request

    api = api_context
    request = Request({"type": "http", "headers": []})
    with pytest.raises(HTTPException) as exc:
        api.endpoint.create_lab_report_instance(api.payload, request, api.service.db, api.actor)
    assert (exc.value.status_code, exc.value.detail) == (404, "Visit not found")
    _assert_exact_visit_lock(api.service)
    api.repo.get_creation_receipt.assert_not_called()
    api.repo.lock_creation_request.assert_not_called()
    _assert_no_creation_effects(api)
    api.render.assert_not_called()


def test_create_handler_committed_replay_returns_original_without_implicit_lock(api_context):
    api = api_context
    identity = api.service._creation_receipt_identity(
        api.payload.model_dump(exclude_unset=True), api.actor.id, api.key
    )
    original = SimpleNamespace(id=606, patient_id=PATIENT_ID, visit_id=VISIT_ID)
    api.repo.get_creation_receipt.reset_mock()
    api.repo.get_creation_receipt.return_value = SimpleNamespace(
        request_digest=identity.request_digest, instance_id=original.id
    )
    api.repo.get_instance.return_value = original
    response = api.endpoint.create_lab_report_instance(api.payload, api.request, api.service.db, api.actor)
    assert response is api.render.return_value
    assert response.id == original.id
    api.repo.get_creation_receipt.assert_called_once_with(api.actor.id, identity.key_digest)
    api.repo.get_instance.assert_called_once_with(original.id)
    api.render.assert_called_once_with(api.service, original, api.actor.id)
    api.service.db.execute.assert_not_called()
    api.repo.get_visit.assert_not_called()
    api.repo.lock_creation_request.assert_not_called()
    _assert_no_creation_effects(api)
    reconciled = api.endpoint.get_lab_report_creation_result(api.lookup, api.response, api.service.db, api.actor)
    assert reconciled is response
    assert api.response.headers["Cache-Control"] == "no-store"
    assert api.repo.get_instance.call_count == 2
    assert api.render.call_count == 2
    api.service.db.execute.assert_not_called()
    _assert_no_creation_effects(api)
