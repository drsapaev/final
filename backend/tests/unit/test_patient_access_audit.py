"""
Unit tests for Patient Access Audit Service (M4-P0-1).

Tests the log_patient_access() wrapper function and the
PatientAccessAuditLog model.

Covers:
- Basic audit log creation with patient self-access
- Audit log for staff access
- Audit log for denied access (auth failure)
- Non-blocking behavior when db fails
- IP/User-Agent extraction from FastAPI Request
- subject_patient_id derivation from scope
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from sqlalchemy.exc import StatementError

from app.services.patient_access_audit import (
    PatientAccessAuditError,
    _get_client_ip,
    _get_user_agent,
    log_patient_access,
    log_patient_access_many,
    stage_registrar_cart_access,
)


def test_cart_access_requires_identified_staff_and_caller_commit():
    db = MagicMock()
    fields = dict(patient_id=42, invoice_id=17, request=None)
    with pytest.raises(PatientAccessAuditError):
        stage_registrar_cart_access(db, actor_user=SimpleNamespace(id=None), **fields)
    db.add.assert_not_called()

    stage_registrar_cart_access(
        db, actor_user=SimpleNamespace(id=9, role="Registrar"), **fields
    )
    entry = db.add.call_args.args[0]
    assert (entry.actor_staff_user_id, entry.subject_patient_id) == (9, 42)
    assert (entry.resource_type, entry.resource_id) == ("registrar_cart", "17")
    db.flush.assert_called_once_with([entry])
    db.commit.assert_not_called()
    db.rollback.assert_not_called()


class TestPatientAccessAuditService:
    """Tests for log_patient_access() wrapper function."""

    @pytest.mark.parametrize(
        ("scope", "actor_user"),
        [
            (None, None),
            (
                SimpleNamespace(
                    scope_type="patient", patient_id=None, telegram_user_id=None
                ),
                None,
            ),
            (
                SimpleNamespace(
                    scope_type="staff", staff_user_id=None, telegram_user_id=None
                ),
                None,
            ),
            (None, SimpleNamespace(id=100, role="Patient", patient=None)),
            (
                None,
                SimpleNamespace(id=100, role="Patient", patient=SimpleNamespace(id=0)),
            ),
            (None, SimpleNamespace(id=-1, role="Registrar")),
            (None, SimpleNamespace(id=True, role="Registrar")),
        ],
    )
    def test_denied_subject_does_not_identify_actor(self, scope, actor_user):
        db = MagicMock()
        log_patient_access(
            db,
            scope=scope,
            actor_user=actor_user,
            subject_patient_id=42,
            resource_type="cabinet_summary",
            action="view",
            outcome="denied",
        )
        entry = db.add.call_args.args[0]
        assert entry.subject_patient_id == 42
        assert entry.outcome == "denied"
        assert entry.actor_type == "unknown"
        assert entry.actor_patient_id is None
        assert entry.actor_staff_user_id is None
        db.commit.assert_called_once()

    def test_denied_miniapp_access_keeps_authenticated_patient(self):
        db = MagicMock()
        scope = SimpleNamespace(
            scope_type="patient", patient_id=42, telegram_user_id=123
        )
        log_patient_access(
            db,
            scope=scope,
            subject_patient_id=43,
            resource_type="cabinet_summary",
            action="view",
            outcome="denied",
        )
        entry = db.add.call_args.args[0]
        assert entry.actor_type == "patient"
        assert entry.actor_patient_id == 42
        assert entry.subject_patient_id == 43
        assert entry.actor_telegram_user_id == 123

    def test_authenticated_patient_is_self_only_for_own_record(self):
        db = MagicMock()
        actor = SimpleNamespace(id=100, role="Patient", patient=SimpleNamespace(id=42))
        log_patient_access_many(
            db,
            actor_user=actor,
            subject_patient_ids=[42, 43],
            resource_type="cabinet_summary",
            action="view",
        )
        entries = [call.args[0] for call in db.add.call_args_list]
        assert [
            (e.actor_type, e.actor_patient_id, e.subject_patient_id) for e in entries
        ] == [
            ("self", 42, 42),
            ("patient", 42, 43),
        ]
        db.commit.assert_called_once()

    def test_log_patient_access_creates_entry_for_self_access(self):
        """Basic audit log creation for patient self-access."""
        db = MagicMock()
        scope = MagicMock()
        scope.scope_type = "patient"
        scope.patient_id = 42
        scope.telegram_user_id = 123456
        scope.staff_user_id = None

        log_patient_access(
            db=db,
            scope=scope,
            resource_type="cabinet_summary",
            action="view",
            outcome="success",
            request=None,
        )

        # Verify db.add was called with a PatientAccessAuditLog
        assert db.add.called
        audit_entry = db.add.call_args[0][0]

        assert audit_entry.subject_patient_id == 42
        assert audit_entry.actor_patient_id == 42
        assert audit_entry.actor_staff_user_id is None
        assert audit_entry.actor_type == "self"
        assert audit_entry.actor_telegram_user_id == 123456
        assert audit_entry.resource_type == "cabinet_summary"
        assert audit_entry.action == "view"
        assert audit_entry.outcome == "success"

        # Verify commit was called
        assert db.commit.called

    def test_log_patient_access_creates_entry_for_staff_access(self):
        """Audit log creation for staff access to patient PHI."""
        db = MagicMock()
        scope = MagicMock()
        scope.scope_type = "staff"
        scope.patient_id = None
        scope.telegram_user_id = 789
        scope.staff_user_id = 100
        scope.staff_role = "doctor"

        log_patient_access(
            db=db,
            scope=scope,
            subject_patient_id=42,  # explicit subject for staff access
            resource_type="lab_report",
            resource_id="123",
            action="download",
            outcome="success",
            request=None,
        )

        audit_entry = db.add.call_args[0][0]
        assert audit_entry.subject_patient_id == 42
        assert audit_entry.actor_patient_id is None
        assert audit_entry.actor_staff_user_id == 100
        assert audit_entry.actor_type == "staff"
        assert audit_entry.actor_telegram_user_id == 789
        assert audit_entry.resource_type == "lab_report"
        assert audit_entry.resource_id == "123"
        assert audit_entry.action == "download"

    def test_jwt_patient_access_is_attributed_to_patient_actor(self):
        db = MagicMock()
        actor = SimpleNamespace(
            id=100,
            role="Patient",
            patient=SimpleNamespace(id=42),
        )

        log_patient_access(
            db=db,
            actor_user=actor,
            subject_patient_id=42,
            resource_type="patient",
            action="view",
        )

        audit_entry = db.add.call_args[0][0]
        assert audit_entry.actor_type == "self"
        assert audit_entry.actor_patient_id == 42
        assert audit_entry.actor_staff_user_id is None

    def test_jwt_staff_access_remains_attributed_to_staff_actor(self):
        db = MagicMock()
        actor = SimpleNamespace(id=100, role="Registrar", patient=None)

        log_patient_access(
            db=db,
            actor_user=actor,
            subject_patient_id=42,
            resource_type="patient",
            action="view",
        )

        audit_entry = db.add.call_args[0][0]
        assert audit_entry.actor_type == "staff"
        assert audit_entry.actor_patient_id is None
        assert audit_entry.actor_staff_user_id == 100

    def test_patient_list_audit_uses_a_separate_session(self, monkeypatch):
        from app.api.v1.endpoints import patients as patients_endpoint

        request_db = MagicMock()
        audit_db = MagicMock()
        request = MagicMock()
        actor = SimpleNamespace(id=100, role="Registrar")
        returned_patients = [SimpleNamespace(id=41), SimpleNamespace(id=42)]
        audit_many = MagicMock()

        monkeypatch.setattr("app.db.session.SessionLocal", lambda: audit_db)
        monkeypatch.setattr(
            patients_endpoint.patient_crud,
            "get_patients",
            lambda *args, **kwargs: returned_patients,
        )
        monkeypatch.setattr(
            patients_endpoint,
            "log_patient_access_many",
            audit_many,
        )

        result = patients_endpoint.list_patients(
            request=request,
            db=request_db,
            skip=0,
            limit=100,
            q=None,
            phone=None,
            current_user=actor,
        )

        assert result == returned_patients
        audit_many.assert_called_once_with(
            audit_db,
            actor_user=actor,
            subject_patient_ids=[41, 42],
            resource_type="patient",
            action="view",
            request=request,
        )
        audit_db.close.assert_called_once_with()
        request_db.commit.assert_not_called()

    def test_log_patient_access_derives_subject_from_scope(self):
        """When subject_patient_id is None, derive from scope.patient_id."""
        db = MagicMock()
        scope = MagicMock()
        scope.scope_type = "patient"
        scope.patient_id = 99
        scope.telegram_user_id = 111
        scope.staff_user_id = None

        log_patient_access(
            db=db,
            scope=scope,
            resource_type="forms_preview",
            action="view",
            request=None,
        )

        audit_entry = db.add.call_args[0][0]
        assert audit_entry.subject_patient_id == 99

    def test_log_patient_access_skips_when_no_subject(self):
        """Skip audit log when subject_patient_id cannot be determined."""
        db = MagicMock()

        log_patient_access(
            db=db,
            scope=None,
            subject_patient_id=None,
            resource_type="manifest",
            action="view",
            request=None,
        )

        # Verify db.add was NOT called
        assert not db.add.called

    def test_log_patient_access_non_blocking_on_db_failure(self):
        """Audit log failure must NOT raise — non-blocking."""
        db = MagicMock()
        db.add.side_effect = Exception("Database connection lost")

        # Should not raise
        log_patient_access(
            db=db,
            subject_patient_id=42,
            resource_type="cabinet_summary",
            action="view",
            request=None,
        )

        # Verify rollback was attempted
        assert db.rollback.called

    def test_single_and_batch_failure_logs_do_not_expose_sql_parameters(self, caplog):
        patient = "SYNTHETIC-PATIENT-IDENTIFIER"
        credential = "SYNTHETIC-JTI-SECRET"
        for batched in (False, True):
            db = MagicMock()
            db.commit.side_effect = StatementError(
                "synthetic failure",
                "INSERT INTO audit VALUES (:patient, :jti)",
                {"patient": patient, "jti": credential},
                Exception("failure"),
            )
            if batched:
                log_patient_access_many(
                    db, subject_patient_ids=[42], resource_type="patient", action="view"
                )
            else:
                log_patient_access(
                    db, subject_patient_id=42, resource_type="patient", action="view"
                )
            db.rollback.assert_called_once()
        assert patient not in caplog.text and credential not in caplog.text
        assert caplog.text.count("error_type=StatementError") == 2
        assert all(record.exc_info is None for record in caplog.records)

    def test_batched_resource_audit_preserves_ids_for_same_patient(self):
        db = MagicMock()
        actor = SimpleNamespace(id=100, role="Registrar", patient=None)

        log_patient_access_many(
            db,
            actor_user=actor,
            resource_entries=[(42, "request-a"), (42, "request-b")],
            resource_type="public_booking_request",
            action="view",
            request=None,
        )

        entries = [mock_call.args[0] for mock_call in db.add.call_args_list]
        assert len(entries) == 2
        assert [entry.subject_patient_id for entry in entries] == [42, 42]
        assert [entry.resource_id for entry in entries] == [
            "request-a",
            "request-b",
        ]
        assert db.commit.call_count == 1
        db.rollback.assert_not_called()

    def test_log_patient_access_captures_extra_data(self):
        """Extra data is stored in audit log entry."""
        db = MagicMock()
        scope = MagicMock()
        scope.scope_type = "patient"
        scope.patient_id = 42
        scope.telegram_user_id = 123
        scope.staff_user_id = None

        log_patient_access(
            db=db,
            scope=scope,
            resource_type="form_submission",
            resource_id="form_abc",
            action="submit",
            request=None,
            extra_data={
                "form_status": "draft",
                "submission_id": 789,
            },
        )

        audit_entry = db.add.call_args[0][0]
        assert audit_entry.extra_data == {
            "form_status": "draft",
            "submission_id": 789,
        }

    def test_log_patient_access_captures_correlation_id(self):
        """Correlation ID is stored in audit log entry."""
        db = MagicMock()
        scope = MagicMock()
        scope.scope_type = "patient"
        scope.patient_id = 42
        scope.telegram_user_id = 123
        scope.staff_user_id = None

        log_patient_access(
            db=db,
            scope=scope,
            resource_type="lab_report",
            resource_id="123",
            action="download",
            request=None,
            correlation_id="req-abc-123",
        )

        audit_entry = db.add.call_args[0][0]
        assert audit_entry.correlation_id == "req-abc-123"


class TestClientIpExtraction:
    """Tests for _get_client_ip() helper."""

    def test_get_client_ip_ignores_xff_from_untrusted_peer(self):
        """X-Forwarded-For from a NON-trusted peer is ignored (spoof guard,
        Codex round-4 P2): the audit row records the direct peer instead of
        the attacker-controlled header value."""
        request = MagicMock()
        request.headers = {"x-forwarded-for": "203.0.113.50, 70.41.0.1"}
        request.client = MagicMock()
        request.client.host = "192.168.1.100"

        ip = _get_client_ip(request)
        assert ip == "192.168.1.100"

    def test_get_client_ip_honors_xff_from_trusted_proxy(self, monkeypatch):
        """X-Forwarded-For is honored ONLY when the direct peer is a trusted
        proxy (rate_limiter PR-34 semantics) — the RIGHTMOST validated entry
        wins (client IP as seen by the nearest trusted hop)."""
        from app.core import rate_limiter as rate_limiter_module

        monkeypatch.setattr(rate_limiter_module, "TRUSTED_PROXIES", {"10.0.0.9"})
        request = MagicMock()
        request.headers = {"X-Forwarded-For": "203.0.113.50, 70.41.0.1"}
        request.client = MagicMock()
        request.client.host = "10.0.0.9"

        ip = _get_client_ip(request)
        assert ip == "70.41.0.1"

    def test_get_client_ip_rightmost_survives_client_supplied_xff_prefix(
        self, monkeypatch
    ):
        """Cloudflare Tunnel contour (Codex P2, Cloudflare deploy runbook):
        the edge APPENDS the connecting client IP to any client-supplied
        X-Forwarded-For prefix, so the LEFTMOST entry is attacker-chosen.
        The audit row must record the rightmost (edge-observed) entry —
        the only non-forgeable one on this contour."""
        from app.core import rate_limiter as rate_limiter_module

        monkeypatch.setattr(
            rate_limiter_module, "TRUSTED_PROXIES", {"127.0.0.1", "::1"}
        )
        request = MagicMock()
        # Attacker sent "6.6.6.6" themselves; Cloudflare appended the real
        # connecting IP "203.0.113.50"; cloudflared forwarded loopback.
        request.headers = {"X-Forwarded-For": "6.6.6.6, 203.0.113.50"}
        request.client = MagicMock()
        request.client.host = "127.0.0.1"

        ip = _get_client_ip(request)
        assert ip == "203.0.113.50"

    def test_get_client_ip_single_entry_xff_nginx_overwrite_chain(self, monkeypatch):
        """nginx contour (ops template overwrites XFF with $remote_addr):
        a single-entry chain resolves to that entry — rightmost == leftmost."""
        from app.core import rate_limiter as rate_limiter_module

        monkeypatch.setattr(rate_limiter_module, "TRUSTED_PROXIES", {"127.0.0.1"})
        request = MagicMock()
        request.headers = {"X-Forwarded-For": "203.0.113.77"}
        request.client = MagicMock()
        request.client.host = "127.0.0.1"

        ip = _get_client_ip(request)
        assert ip == "203.0.113.77"

    def test_get_client_ip_multi_hop_chain_recovers_client_ip(self, monkeypatch):
        """Codex P2 round-7 (#2966): with two reverse-proxy hops the direct
        peer is the LAST hop and the rightmost XFF entry is that hop's view
        (the previous hop), not the client. The walk must skip trusted-hop
        entries and recover the client IP — otherwise every user behind the
        hop shares one rate-limit budget and audit rows record the proxy."""
        from app.core import rate_limiter as rate_limiter_module

        monkeypatch.setattr(
            rate_limiter_module, "TRUSTED_PROXIES", {"10.0.0.2", "10.0.0.1"}
        )
        request = MagicMock()
        # proxy2 -> backend (direct peer), proxy1 -> proxy2, client -> proxy1
        request.headers = {"X-Forwarded-For": "203.0.113.50, 10.0.0.1"}
        request.client = MagicMock()
        request.client.host = "10.0.0.2"

        ip = _get_client_ip(request)
        assert ip == "203.0.113.50"

    def test_get_client_ip_all_trusted_chain_falls_back_to_peer(self, monkeypatch):
        """Every chain entry being a trusted proxy means there is nothing
        attributable beyond the direct peer — record the peer, not a hop."""
        from app.core import rate_limiter as rate_limiter_module

        monkeypatch.setattr(
            rate_limiter_module, "TRUSTED_PROXIES", {"10.0.0.2", "10.0.0.1"}
        )
        request = MagicMock()
        request.headers = {"X-Forwarded-For": "10.0.0.1"}
        request.client = MagicMock()
        request.client.host = "10.0.0.2"

        ip = _get_client_ip(request)
        assert ip == "10.0.0.2"

    def test_get_client_ip_malformed_rightmost_falls_back_to_peer(self, monkeypatch):
        """Strict fallback: a malformed RIGHTMOST entry must record the direct
        peer, NOT a leftward entry — everything left of a malformed hop is
        client-controlled again."""
        from app.core import rate_limiter as rate_limiter_module

        monkeypatch.setattr(rate_limiter_module, "TRUSTED_PROXIES", {"127.0.0.1"})
        request = MagicMock()
        request.headers = {"X-Forwarded-For": "203.0.113.50, not-an-ip"}
        request.client = MagicMock()
        request.client.host = "127.0.0.1"

        ip = _get_client_ip(request)
        assert ip == "127.0.0.1"

    def test_get_client_ip_from_client_host(self):
        """IP extracted from request.client.host when no X-Forwarded-For."""
        request = MagicMock()
        request.headers = {}
        request.client = MagicMock()
        request.client.host = "192.168.1.100"

        ip = _get_client_ip(request)
        assert ip == "192.168.1.100"

    def test_get_client_ip_returns_none_for_no_request(self):
        """Returns None when request is None."""
        ip = _get_client_ip(None)
        assert ip is None

    def test_get_client_ip_returns_none_on_exception(self):
        """Returns None when request access raises."""
        from unittest.mock import PropertyMock

        request = MagicMock()
        type(request).client = PropertyMock(side_effect=Exception("peer access failed"))

        ip = _get_client_ip(request)
        assert ip is None


class TestUserAgentExtraction:
    """Tests for _get_user_agent() helper."""

    def test_get_user_agent_from_header(self):
        """User-Agent extracted from headers."""
        request = MagicMock()
        request.headers = {"user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)"}

        ua = _get_user_agent(request)
        assert ua == "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)"

    def test_get_user_agent_returns_none_for_no_request(self):
        """Returns None when request is None."""
        ua = _get_user_agent(None)
        assert ua is None

    def test_get_user_agent_returns_none_when_missing(self):
        """Returns None when User-Agent header is missing."""
        request = MagicMock()
        request.headers = {}

        ua = _get_user_agent(request)
        assert ua is None
