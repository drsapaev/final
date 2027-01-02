"""Opt-in HTTP checks on a disposable RQ24b database, never on SQLite."""

import os
from unittest.mock import Mock

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from app.api.deps import get_db
from app.models.patient import Patient
from app.models.service import Service
from app.models.visit import Visit
from tests._pg_admin_guard import is_local_admin_dsn
from tests._rq_cashier_runtime import cashier_request
from tests.integration import test_rbac_matrix as matrix
from tests.integration import test_rq24b_cross_panel_s21_pg as rq

pg_engine = rq.pg_engine
pg_session = rq.pg_session
pg_client = rq.pg_client


@pytest.fixture(scope="module", autouse=True)
def isolated_target():
    url = os.getenv("RQ_ONLINE_PG_ADMIN_URL")
    if not url:
        pytest.skip("Requires explicit disposable PostgreSQL admin URL")
    if not is_local_admin_dsn(url):
        pytest.fail("Only a local disposable server is supported")
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(rq, "_candidate_admin_urls", lambda: [url])
        yield


def test_online_payment_and_denial(pg_client, pg_session, monkeypatch):
    doctor = rq._get_or_create_user(pg_session, "SYNTHETIC-doctor", "Doctor")
    cashier = rq._get_or_create_user(pg_session, "SYNTHETIC-cashier", "Cashier")
    patient = Patient(last_name="SYNTHETIC-online", first_name="SYNTHETIC")
    pg_session.add(patient)
    if not pg_session.get(Service, 1):
        pg_session.add(
            Service(id=1, code="SYNTHETIC-online", name="SYNTHETIC", price=100000)
        )
    pg_session.flush()
    visit = Visit(patient_id=patient.id, status="open", confirmation_context_epoch=1)
    pg_session.add(visit)
    pg_session.commit()
    actors = cashier.id, doctor.id
    token = rq._auth_headers(cashier)["Authorization"].split()[1]
    with cashier_request(pg_client, pg_session, online_actors=actors) as client:
        lookup = Mock()
        monkeypatch.setattr("app.api.v1.endpoints.payments.get_payment_manager", lookup)
        denied = client.post(
            "/api/v1/payments/init",
            headers=rq._auth_headers(doctor),
            json={
                "visit_id": visit.id,
                "provider": "click",
                "amount": 100000,
                "currency": "UZS",
            },
        )
        assert denied.status_code == 403
        lookup.assert_not_called()
        assert pg_session.scalar(text("SELECT count(*) FROM payments")) == 0
        matrix.TestPositiveRBAC().test_cashier_can_init_payment(
            client, token, patient, pg_session, monkeypatch
        )
        rows = pg_session.execute(
            text("SELECT id, status, provider_payment_id, paid_at FROM payments")
        ).all()
        assert len(rows) == 1
        assert tuple(rows[0])[1:] == ("pending", "SYNTHETIC-CLICK", None)
        events = pg_session.execute(
            text(
                """
            SELECT user_id, action, resource_id FROM user_audit_logs
            WHERE resource_type='payments' AND request_id=session_id ORDER BY id
        """
            )
        ).all()
        assert events == [
            (doctor.id, "ACCESS_DENIED", None),
            (cashier.id, "CREATE", rows[0].id),
        ]

        sessions = client.app.dependency_overrides[get_db]()
        db = next(sessions)
        try:
            assert db.scalar(text("SELECT count(id) FROM user_audit_logs")) == 0
            for query in (
                "SELECT new_values FROM user_audit_logs",
                "DELETE FROM user_audit_logs",
                "UPDATE user_audit_logs SET action='DELETE'",
                "INSERT INTO user_audit_logs (action,resource_type,user_id,request_id,session_id) "
                "VALUES ('ACCESS_DENIED','patients',:actor,'SYNTHETIC','SYNTHETIC')",
                "UPDATE payments SET amount=1",
            ):
                with pytest.raises(DBAPIError) as caught:
                    db.execute(text(query), {"actor": doctor.id})
                assert caught.value.orig.sqlstate == "42501"
                db.rollback()
        finally:
            sessions.close()
