"""Provider-free, read-only invoice projection on an isolated migrated PG."""

from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.api.v1.endpoints.registrar_wizard import _invoice
from app.models.online_queue import DailyQueue, OnlineQueueEntry
from app.models.patient import Patient
from app.models.payment import Payment
from app.models.payment_invoice import PaymentInvoice, PaymentInvoiceVisit
from app.models.visit import Visit
from app.services.nurse_serving_api_service import NurseServingApiService
from tests.integration.test_rq24b_cross_panel_s21_pg import pg_engine  # noqa: F401
from tests.unit.test_nurse_serving_service import (
    TestOwnerFollowupLatePendingRejoin as _NurseRejoinScenario,
)
from tests.unit.test_nurse_serving_service import (
    _entry,
    _resource,
    _service,
    _station_queue,
    _visit_service,
)

pytestmark = pytest.mark.integration


def test_invoice_reticket_projection(pg_engine, monkeypatch):
    with Session(pg_engine) as db:
        assert db.bind.dialect.name == 'postgresql'
        assert db.execute(text('select version_num from alembic_version')).scalar_one()
        # The station verifies even an ordinary visit against visible referrals.
        # The isolated migration fixture has no application policies by default.
        db.execute(text(
            "CREATE POLICY reticket_referral_read ON diagnostic_referrals "
            "FOR SELECT TO CURRENT_USER USING (true)"
        ))
        nurse, resource, queue, visit, old, _late_vs, service = (
            _NurseRejoinScenario()._served_with_late_service(db, suffix='synthetic_rt')
        )
        assert old.status == 'served'
        patient = db.get(Patient, visit.patient_id)
        assert (
            service.get_station_state(nurse.id, resource.id)['counts']['late_pending']
            == 1
        )
        # Add a legitimate separate service on another resource/queue for the same visit.
        resource2 = _resource(db, 'synthetic_invoice_other', 'synthetic_other')
        queue2 = _station_queue(db, resource2, visit.visit_date)
        _visit_service(
            db, visit, _service(db, 'SYNTHETIC-OTHER', queue_tag=resource2.queue_tag)
        )
        _entry(db, queue2, 2, patient=patient, visit=visit)
        invoice = PaymentInvoice(
            patient_id=patient.id,
            total_amount=Decimal('125.45'),
            currency='UZS',
            status='paid',
            payment_method='cash',
        )
        db.add(invoice)
        db.flush()
        db.add(
            PaymentInvoiceVisit(
                invoice_id=invoice.id, visit_id=visit.id, visit_amount=Decimal('125.45')
            )
        )
        db.commit()
        iid, vid, q1, q2 = invoice.id, visit.id, queue.id, queue2.id
        nurse_id, resource_id = nurse.id, resource.id

    provider = Mock(
        side_effect=AssertionError('stored paid must never call payment provider')
    )
    monkeypatch.setattr(_invoice, 'get_payment_manager', provider)
    registrar = SimpleNamespace(id=71, role='Registrar')

    def read():
        with Session(pg_engine, autoflush=False) as db:
            db.execute(text('SET TRANSACTION READ ONLY'))
            assert db.execute(text('SHOW transaction_read_only')).scalar_one() == 'on'
            first = _invoice.check_invoice_status(iid, db, registrar)
            second = _invoice.check_invoice_status(iid, db, registrar)
            assert first == second and first['status'] == 'paid'
            return [(t['queue_id'], t['queue_number']) for t in first['print_tickets']]

    before = read()
    assert set(before) == {(q1, 1), (q2, 2)}, before
    with Session(pg_engine) as db:
        visit = db.get(Visit, vid)
        patient = db.get(Patient, visit.patient_id)
        new = _entry(db, db.get(DailyQueue, q1), 2, patient=patient, visit=visit)
        board = NurseServingApiService(db).get_station_state(nurse_id, resource_id)
        assert board['counts']['late_pending'] == 0
        assert [row['id'] for row in board['waiting']] == [new.id]
        count_before = db.query(Payment).count()
    after = read()
    with Session(pg_engine) as db:
        assert db.query(Payment).count() == count_before
        assert [
            (e.number, e.status)
            for e in db.query(OnlineQueueEntry)
            .filter_by(queue_id=q1)
            .order_by(OnlineQueueEntry.number)
        ] == [(1, 'served'), (2, 'waiting')]
    provider.assert_not_called()
    assert set(after) == {(q1, 2), (q2, 2)} and len(after) == 2
