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
