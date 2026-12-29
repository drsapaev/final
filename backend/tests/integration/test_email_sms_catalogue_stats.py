"""Regressions for DB-backed Email/SMS stats and template catalogue (#4063).

Covers NOTIFYEMAILSMSSTATSVOLATILE-BE-001 and
NOTIFYEMAILSMSTEMPLATECAT-BE-001:
- daily counters persist in the DB across calls and aggregate across days;
- send endpoints record counters without depending on the process singleton;
- reset clears DB counters and persists last_reset;
- /templates reads active DB rows only, paginates, filters, derives variables,
  and reports renderability instead of returning a hardcoded stub;
- DB templates are rendered by name on the send path, sandboxed, and inactive
  rows are never used.
"""

from __future__ import annotations

import asyncio
import smtplib
from datetime import date, datetime
from email.message import Message
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from app.api.v1.endpoints import email_sms_enhanced as endpoint
from app.models.notification import NotificationTemplate
from app.services.email_sms_enhanced import EmailSMSEnhancedService
from tests.conftest import mint_access_token


def auth(user):
    return {"Authorization": "Bearer " + mint_access_token(user)}


@pytest.fixture(autouse=True)
def reset_rate_limiter():
    from app.core.rate_limiter import limiter

    limiter.reset()
    yield
    limiter.reset()


def _template(
    name: str,
    *,
    type_: str,
    channel: str,
    body: str,
    subject: str | None = None,
    active: bool = True,
) -> NotificationTemplate:
    return NotificationTemplate(
        name=name,
        type=type_,
        channel=channel,
        subject=subject,
        template=body,
        is_active=active,
    )


class _RecordingSMTP:
    instances: list[_RecordingSMTP] = []

    def __init__(self, server, port, timeout=None):
        self.sent: list[Message] = []
        self.timeout = timeout
        _RecordingSMTP.instances.append(self)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def starttls(self, context=None):
        pass

    def login(self, user, password):
        pass

    def send_message(self, msg):
        self.sent.append(msg)


class _FakeAsyncClient:
    instances: list[_FakeAsyncClient] = []

    def __init__(self, *args, **kwargs):
        self.calls: list[tuple[str, dict]] = []
        _FakeAsyncClient.instances.append(self)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def post(self, url, **kwargs):
        self.calls.append((url, kwargs))

        class _Response:
            def raise_for_status(self):
                pass

            def json(self):
                return {"success": True}

        return _Response()


@pytest.fixture
def smtp_env(monkeypatch):
    _RecordingSMTP.instances = []
    monkeypatch.setattr(smtplib, "SMTP", _RecordingSMTP)
    return _RecordingSMTP


@pytest.fixture
def sms_http_env(monkeypatch):
    _FakeAsyncClient.instances = []
    monkeypatch.setattr(httpx, "AsyncClient", _FakeAsyncClient)
    return _FakeAsyncClient


def _smtp_service() -> EmailSMSEnhancedService:
    svc = EmailSMSEnhancedService()
    svc.smtp_username = "synthetic-user"
    svc.smtp_password = "synthetic-password"
    svc.smtp_from = "clinic@example.com"
    svc.smtp_server = "smtp.example.com"
    svc.smtp_port = 587
    svc.smtp_use_tls = True
    return svc


def _sms_service() -> EmailSMSEnhancedService:
    svc = EmailSMSEnhancedService()
    svc.sms_api_key = "synthetic-key"
    svc.sms_api_url = "https://sms.example.com/send"
    svc.sms_sender = "Clinic"
    return svc


def _email_parts(msg: Message) -> dict[str, str]:
    parts: dict[str, str] = {}
    for part in msg.walk():
        content_type = part.get_content_type()
        if content_type in {"text/plain", "text/html"}:
            payload = part.get_payload(decode=True) or b""
            parts[content_type] = payload.decode("utf-8")
    return parts


def test_statistics_are_db_backed_daily_and_aggregated(client, db_session, admin_user):
    from app.models.notification import NotificationDeliveryStat
    from app.services.notification_delivery_stats import record_delivery_counts

    initial = client.get("/api/v1/email-sms/statistics", headers=auth(admin_user))
    assert initial.status_code == 200
    stats = initial.json()["statistics"]
    assert stats["emails_sent"] == 0
    assert stats["emails_failed"] == 0
    assert stats["sms_sent"] == 0
    assert stats["sms_failed"] == 0
    assert stats["last_reset"] is None

    record_delivery_counts(
        db_session,
        {"email": (2, 1), "unknown": (9, 9), "sms": (1, 0)},
        stat_date=date(2026, 12, 14),
    )
    record_delivery_counts(
        db_session,
        {"email": (1, 1)},
        stat_date=date(2026, 12, 15),
    )
    # Same day + channel increments the existing daily row (upsert).
    record_delivery_counts(
        db_session,
        {"sms": (2, 1)},
        stat_date=date(2026, 12, 14),
    )

    rows = (
        db_session.query(NotificationDeliveryStat)
        .order_by(
            NotificationDeliveryStat.stat_date,
            NotificationDeliveryStat.channel,
        )
        .all()
    )
    assert [
        (row.stat_date, row.channel, row.sent_count, row.failed_count) for row in rows
    ] == [
        (date(2026, 12, 14), "email", 2, 1),
        (date(2026, 12, 14), "sms", 3, 1),
        (date(2026, 12, 15), "email", 1, 1),
    ]

    response = client.get("/api/v1/email-sms/statistics", headers=auth(admin_user))
    assert response.status_code == 200
    stats = response.json()["statistics"]
    assert stats["emails_sent"] == 3
    assert stats["emails_failed"] == 2
    assert stats["sms_sent"] == 3
    assert stats["sms_failed"] == 1
    assert stats["email_success_rate"] == pytest.approx(60.0)
    assert stats["sms_success_rate"] == pytest.approx(75.0)


def test_send_endpoints_persist_db_stats_without_service_stats_methods(
    client, db_session, admin_user, monkeypatch
):
    fake = SimpleNamespace(
        send_bulk_email=AsyncMock(
            return_value={"total": 3, "sent": 2, "failed": 1, "errors": ["x"]}
        ),
        send_email_enhanced=AsyncMock(return_value=(True, "OK")),
        send_sms_enhanced=AsyncMock(return_value=(False, "rejected")),
        send_bulk_sms=AsyncMock(
            return_value={"total": 2, "sent": 0, "failed": 2, "errors": ["x", "y"]}
        ),
    )
    assert not hasattr(fake, "get_statistics")
    assert not hasattr(fake, "reset_statistics")
    monkeypatch.setattr(endpoint, "get_email_sms_enhanced_service", lambda: fake)

    bulk = client.post(
        "/api/v1/email-sms/send-bulk-email",
        headers=auth(admin_user),
        json={
            "recipients": [
                {"email": "one@example.com"},
                {"email": "two@example.com"},
            ],
            "subject": "SYNTHETIC",
        },
    )
    assert bulk.status_code == 200
    assert "db" in fake.send_bulk_email.await_args.kwargs

    test_email = client.post(
        "/api/v1/email-sms/test-email",
        headers=auth(admin_user),
        json={
            "to_email": "admin@example.com",
            "subject": "SYNTHETIC",
            "message": "SYNTHETIC",
        },
    )
    assert test_email.status_code == 200
    assert "db" in fake.send_email_enhanced.await_args.kwargs

    test_sms = client.post(
        "/api/v1/email-sms/test-sms",
        headers=auth(admin_user),
        json={"phone": "+998901234567", "message": "SYNTHETIC"},
    )
    assert test_sms.status_code == 200
    assert "db" in fake.send_sms_enhanced.await_args.kwargs

    bulk_sms = client.post(
        "/api/v1/email-sms/send-bulk-sms",
        headers=auth(admin_user),
        json={
            "recipients": [{"phone": "+998901234567"}],
            "message": "SYNTHETIC",
        },
    )
    assert bulk_sms.status_code == 200
    assert "db" in fake.send_bulk_sms.await_args.kwargs

    stats = client.get("/api/v1/email-sms/statistics", headers=auth(admin_user)).json()[
        "statistics"
    ]
    assert stats["emails_sent"] == 3  # 2 bulk + 1 test
    assert stats["emails_failed"] == 1
    assert stats["sms_sent"] == 0
    assert stats["sms_failed"] == 3  # 1 test + 2 bulk


def test_unattempted_channel_is_not_counted_as_failed_or_sent(db_session):
    from app.models.notification import NotificationDeliveryStat

    endpoint._record_channel_results(
        db_session,
        {
            "channels": {
                "email": {"success": True, "attempted": True},
                "sms": {"success": False, "attempted": False, "message": "stale"},
            }
        },
    )
    row = db_session.query(NotificationDeliveryStat).one()
    assert (row.channel, row.sent_count, row.failed_count) == ("email", 1, 0)


def test_reset_statistics_clears_db_rows_and_persists_last_reset(
    client, db_session, admin_user, monkeypatch
):
    from app.models.notification import NotificationDeliveryStat
    from app.models.setting import Setting
    from app.services.notification_delivery_stats import record_delivery_counts

    record_delivery_counts(
        db_session,
        {"email": (2, 1), "sms": (1, 1)},
        stat_date=date(2026, 12, 14),
    )
    # Endpoint must not depend on the in-process singleton having reset().
    monkeypatch.setattr(
        endpoint, "get_email_sms_enhanced_service", lambda: SimpleNamespace()
    )

    reset = client.post("/api/v1/email-sms/reset-statistics", headers=auth(admin_user))
    assert reset.status_code == 200
    assert reset.json()["success"] is True

    assert db_session.query(NotificationDeliveryStat).count() == 0
    setting = (
        db_session.query(Setting)
        .filter(Setting.category == "email_sms", Setting.key == "stats_last_reset")
        .one()
    )
    parsed = datetime.fromisoformat(setting.value)
    assert parsed.tzinfo is not None

    stats = client.get("/api/v1/email-sms/statistics", headers=auth(admin_user)).json()[
        "statistics"
    ]
    assert stats["emails_sent"] == 0
    assert stats["emails_failed"] == 0
    assert stats["sms_sent"] == 0
    assert stats["sms_failed"] == 0
    assert stats["last_reset"] is not None


def test_templates_catalogue_is_db_backed_filtered_paginated_and_honest(
    client, db_session, admin_user, monkeypatch
):
    monkeypatch.setattr(
        endpoint, "get_email_sms_enhanced_service", lambda: SimpleNamespace()
    )

    empty = client.get("/api/v1/email-sms/templates", headers=auth(admin_user))
    assert empty.status_code == 200
    assert empty.json()["templates"] == {"email": [], "sms": []}

    db_session.add_all(
        [
            _template(
                "a_alpha_email",
                type_="welcome",
                channel="email",
                subject="Alpha Subject",
                body="Hello {{ patient_name }}, balance {{ amount }}",
            ),
            _template(
                "b_beta_email",
                type_="plain_notice",
                channel="email",
                subject=None,
                body="Plain notice for {{ patient_name }}",
            ),
            _template(
                "c_broken_email",
                type_="broken_notice",
                channel="email",
                body="{% if patient_name %}unterminated",
            ),
            _template(
                "d_inactive_email",
                type_="old_notice",
                channel="email",
                body="Old {{ patient_name }}",
                active=False,
            ),
            _template(
                "s_sms",
                type_="reminder",
                channel="sms",
                subject=None,
                body="Code {{ code }}",
            ),
            _template(
                "t_tg",
                type_="telegram_notice",
                channel="telegram",
                body="Telegram {{ code }}",
            ),
        ]
    )
    db_session.commit()

    all_response = client.get("/api/v1/email-sms/templates", headers=auth(admin_user))
    assert all_response.status_code == 200
    templates = all_response.json()["templates"]
    assert [item["name"] for item in templates["email"]] == [
        "a_alpha_email",
        "b_beta_email",
        "c_broken_email",
    ]
    assert [item["name"] for item in templates["sms"]] == ["s_sms"]

    alpha = templates["email"][0]
    assert alpha == {
        "name": "a_alpha_email",
        "title": "Alpha Subject",
        "description": "welcome",
        "type": "welcome",
        "channel": "email",
        "variables": ["amount", "patient_name"],
        "renderable": True,
    }
    beta = templates["email"][1]
    assert beta["title"] == "B beta email"
    assert beta["variables"] == ["patient_name"]
    assert beta["renderable"] is True
    broken = templates["email"][2]
    assert broken["variables"] == []
    assert broken["renderable"] is False
    assert templates["sms"][0]["variables"] == ["code"]
    assert templates["sms"][0]["title"] == "S sms"
    assert templates["sms"][0]["renderable"] is True
    names = {item["name"] for bucket in templates.values() for item in bucket}
    assert "d_inactive_email" not in names
    assert "t_tg" not in names
    assert "appointment_reminder" not in names

    email_only = client.get(
        "/api/v1/email-sms/templates",
        params={"template_type": "email"},
        headers=auth(admin_user),
    )
    assert email_only.status_code == 200
    assert [i["name"] for i in email_only.json()["templates"]["email"]] == [
        "a_alpha_email",
        "b_beta_email",
        "c_broken_email",
    ]
    assert email_only.json()["templates"]["sms"] == []

    sms_only = client.get(
        "/api/v1/email-sms/templates",
        params={"template_type": "sms"},
        headers=auth(admin_user),
    )
    assert sms_only.status_code == 200
    assert sms_only.json()["templates"]["email"] == []
    assert [i["name"] for i in sms_only.json()["templates"]["sms"]] == ["s_sms"]

    page_one = client.get(
        "/api/v1/email-sms/templates",
        params={"template_type": "email", "limit": 2, "offset": 0},
        headers=auth(admin_user),
    )
    assert [i["name"] for i in page_one.json()["templates"]["email"]] == [
        "a_alpha_email",
        "b_beta_email",
    ]
    page_two = client.get(
        "/api/v1/email-sms/templates",
        params={"template_type": "email", "limit": 2, "offset": 2},
        headers=auth(admin_user),
    )
    assert [i["name"] for i in page_two.json()["templates"]["email"]] == [
        "c_broken_email"
    ]
    page_three = client.get(
        "/api/v1/email-sms/templates",
        params={"template_type": "email", "limit": 2, "offset": 4},
        headers=auth(admin_user),
    )
    assert page_three.json()["templates"]["email"] == []

    invalid = client.get(
        "/api/v1/email-sms/templates",
        params={"template_type": "push"},
        headers=auth(admin_user),
    )
    assert invalid.status_code == 400


def test_db_templates_render_by_name_on_send_path(
    client, db_session, admin_user, monkeypatch, smtp_env, sms_http_env
):
    db_session.add_all(
        [
            _template(
                "appointment_reminder",
                type_="appointment_reminder",
                channel="email",
                subject="DB Subject",
                body="<p>DB-EMAIL {{ patient_name }}</p><p>{{ note }}</p>",
            ),
            _template(
                "appointment_reminder_sms",
                type_="appointment_reminder",
                channel="sms",
                body="DB-SMS {{ patient_name }} {{ code }}",
            ),
            _template(
                "custom_ep_email",
                type_="custom_notice",
                channel="email",
                subject="Endpoint Subject",
                body="<p>ENDPOINT {{ patient_name }}</p>",
            ),
        ]
    )
    db_session.commit()

    svc = _smtp_service()
    ok, _ = asyncio.run(
        svc.send_email_enhanced(
            to_email="patient@example.com",
            subject="Synthetic",
            template_name="appointment_reminder",
            template_data={"patient_name": "A<script>", "note": "B"},
            db=db_session,
        )
    )
    assert ok is True
    assert len(smtp_env.instances) == 1
    parts = _email_parts(smtp_env.instances[0].sent[0])
    assert parts["text/html"].count("DB-EMAIL A&lt;script&gt;") == 1
    assert "A<script>" not in parts["text/html"]
    assert "DB-EMAIL" in parts["text/plain"]

    sms_svc = _sms_service()
    result = asyncio.run(
        sms_svc.send_sms_enhanced(
            phone="+998901234567",
            message="",
            template_name="appointment_reminder_sms",
            template_data={"patient_name": "A<script>", "code": "42"},
            db=db_session,
        )
    )
    assert result[0] is True
    assert len(sms_http_env.instances) == 1
    sent_payload = sms_http_env.instances[0].calls[0][1]["json"]
    assert sent_payload["message"] == "DB-SMS A<script> 42"

    # Real endpoint wiring: service receives db and renders DB template by name,
    # then the send is persisted in DB statistics.
    monkeypatch.setattr(endpoint, "get_email_sms_enhanced_service", lambda: svc)
    response = client.post(
        "/api/v1/email-sms/send-custom-email",
        headers=auth(admin_user),
        json={
            "to_email": "patient@example.com",
            "subject": "Synthetic",
            "template_name": "custom_ep_email",
            "template_data": {"patient_name": "Endpoint Patient"},
        },
    )
    assert response.status_code == 200
    assert response.json()["success"] is True
    endpoint_parts = _email_parts(smtp_env.instances[-1].sent[0])
    assert "ENDPOINT Endpoint Patient" in endpoint_parts["text/html"]
    stats = client.get("/api/v1/email-sms/statistics", headers=auth(admin_user)).json()[
        "statistics"
    ]
    assert stats["emails_sent"] == 1


def test_inactive_and_sandbox_blocked_db_templates_are_not_sent(
    db_session, sms_http_env
):
    db_session.add_all(
        [
            _template(
                "inactive_only_sms",
                type_="inactive_only",
                channel="sms",
                body="INACTIVE",
                active=False,
            ),
            _template(
                "sandbox_probe_sms",
                type_="sandbox_probe",
                channel="sms",
                body="{{ ''.__class__.__mro__ }}",
            ),
        ]
    )
    db_session.commit()
    svc = _sms_service()

    inactive_ok, inactive_msg = asyncio.run(
        svc.send_sms_enhanced(
            phone="+998901234567",
            message="",
            template_name="inactive_only_sms",
            db=db_session,
        )
    )
    assert inactive_ok is False
    assert inactive_msg == "Не удалось подготовить SMS"

    sandbox_ok, sandbox_msg = asyncio.run(
        svc.send_sms_enhanced(
            phone="+998901234567",
            message="",
            template_name="sandbox_probe_sms",
            db=db_session,
        )
    )
    assert sandbox_ok is False
    assert sandbox_msg == "Не удалось подготовить SMS"
    assert sms_http_env.instances == []


def test_notification_stats_migration_is_in_the_single_head_history():
    from alembic.config import Config
    from alembic.script import ScriptDirectory

    config = Config("alembic.ini")
    script = ScriptDirectory.from_config(config)

    revision = script.get_revision("0171_notification_stats")
    assert revision.down_revision == "0170_booking_outbox_dead_letter"
    heads = script.get_heads()
    assert len(heads) == 1
    assert revision.revision in {
        step.revision for step in script.walk_revisions(head=heads[0])
    }
