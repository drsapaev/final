"""Contract regressions for email/SMS bulk, test, and priority endpoints.

Covers the NOTIFYEMAILSMS audit cluster (#4063):
- truthful bulk acknowledgements (no "launched" after awaited completion);
- bounded batch controls;
- recipient contact requirements (no KeyError -> 500);
- typed JSON bodies for test-email/test-sms;
- HTML escaping in the admin test email;
- body priority actually reaching the transport;
- attachment failures fail the send;
- one HTTP client per SMS request, always closed.
"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.api.v1.endpoints import email_sms_enhanced as endpoint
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


@pytest.fixture
def service(monkeypatch):
    fake = SimpleNamespace(
        send_bulk_email=AsyncMock(
            return_value={"total": 1, "sent": 1, "failed": 0, "errors": []}
        ),
        send_bulk_sms=AsyncMock(
            return_value={"total": 1, "sent": 1, "failed": 0, "errors": []}
        ),
        send_email_enhanced=AsyncMock(return_value=(True, "OK")),
        send_sms_enhanced=AsyncMock(return_value=(True, "OK")),
    )
    monkeypatch.setattr(endpoint, "get_email_sms_enhanced_service", lambda: fake)
    return fake


def _bulk_email_body() -> dict:
    return {"recipients": [{"email": "synthetic@example.com"}], "subject": "SYNTHETIC"}


def _bulk_sms_body() -> dict:
    return {"recipients": [{"phone": "+998901234567"}], "message": "SYNTHETIC"}


def test_bulk_email_zero_sent_is_not_reported_as_launched(
    client, admin_user, service
):
    service.send_bulk_email.return_value = {
        "total": 1,
        "sent": 0,
        "failed": 1,
        "errors": ["provider rejected"],
    }
    response = client.post(
        "/api/v1/email-sms/send-bulk-email",
        headers=auth(admin_user),
        json=_bulk_email_body(),
    )
    assert response.status_code == 200
    payload = response.json()
    assert payload["success"] is False
    assert "запущена" not in payload["message"]
    assert payload["details"]["sent"] == 0


def test_bulk_email_partial_delivery_is_not_success(client, admin_user, service):
    service.send_bulk_email.return_value = {
        "total": 2,
        "sent": 1,
        "failed": 1,
        "errors": ["one failed"],
    }
    response = client.post(
        "/api/v1/email-sms/send-bulk-email",
        headers=auth(admin_user),
        json=_bulk_email_body(),
    )
    payload = response.json()
    assert payload["success"] is False
    assert "с ошибками" in payload["message"]


def test_bulk_sms_complete_delivery_is_success(client, admin_user, service):
    response = client.post(
        "/api/v1/email-sms/send-bulk-sms",
        headers=auth(admin_user),
        json=_bulk_sms_body(),
    )
    payload = response.json()
    assert payload["success"] is True
    assert "завершена" in payload["message"]
    service.send_bulk_sms.assert_awaited_once()


@pytest.mark.parametrize(
    "endpoint_path,body",
    [
        ("send-bulk-email", _bulk_email_body),
        ("send-bulk-sms", _bulk_sms_body),
    ],
)
@pytest.mark.parametrize(
    "query",
    [
        {"batch_size": 0},
        {"batch_size": -1},
        {"batch_size": 501},
        {"delay_between_batches": -1},
        {"delay_between_batches": 61},
    ],
)
def test_bulk_batch_controls_are_bounded(
    client, admin_user, service, endpoint_path, body, query
):
    response = client.post(
        f"/api/v1/email-sms/{endpoint_path}",
        headers=auth(admin_user),
        params=query,
        json=body(),
    )
    assert response.status_code == 422
    service.send_bulk_email.assert_not_awaited()
    service.send_bulk_sms.assert_not_awaited()


def test_bulk_recipient_without_contact_is_rejected_before_service(
    client, admin_user, service
):
    response = client.post(
        "/api/v1/email-sms/send-bulk-email",
        headers=auth(admin_user),
        json={"recipients": [{}], "subject": "SYNTHETIC"},
    )
    assert response.status_code == 422
    service.send_bulk_email.assert_not_awaited()


def test_bulk_email_forwards_recipient_objects_and_bounds(
    client, admin_user, service
):
    response = client.post(
        "/api/v1/email-sms/send-bulk-email",
        headers=auth(admin_user),
        params={"batch_size": 10, "delay_between_batches": 0.5},
        json={
            "recipients": [
                {"email": "one@example.com"},
                {"email": "two@example.com"},
            ],
            "subject": "SYNTHETIC",
        },
    )
    assert response.status_code == 200
    kwargs = service.send_bulk_email.await_args.kwargs
    assert kwargs["recipients"] == [
        {"email": "one@example.com"},
        {"email": "two@example.com"},
    ]
    assert kwargs["batch_size"] == 10
    assert kwargs["delay_between_batches"] == 0.5


def test_test_email_accepts_json_body_and_escapes_html(
    client, admin_user, service
):
    response = client.post(
        "/api/v1/email-sms/test-email",
        headers=auth(admin_user),
        json={
            "to_email": "synthetic@example.com",
            "subject": "SYNTHETIC",
            "message": "<script>alert(1)</script>",
        },
    )
    assert response.status_code == 200
    kwargs = service.send_email_enhanced.await_args.kwargs
    assert "&lt;script&gt;alert(1)&lt;/script&gt;" in kwargs["html_content"]
    assert "<script>alert(1)</script>" not in kwargs["html_content"]
    # Plain text must remain unescaped (it is not parsed as HTML).
    assert "<script>alert(1)</script>" in kwargs["text_content"]


def test_test_email_query_only_shape_is_rejected(client, admin_user, service):
    response = client.post(
        "/api/v1/email-sms/test-email",
        headers=auth(admin_user),
        params={"to_email": "synthetic@example.com"},
    )
    assert response.status_code == 422
    service.send_email_enhanced.assert_not_awaited()


def test_test_sms_accepts_json_body(client, admin_user, service):
    response = client.post(
        "/api/v1/email-sms/test-sms",
        headers=auth(admin_user),
        json={"phone": "+998901234567", "message": "SYNTHETIC"},
    )
    assert response.status_code == 200
    kwargs = service.send_sms_enhanced.await_args.kwargs
    assert kwargs["phone"] == "+998901234567"
    assert kwargs["message"].startswith("SYNTHETIC - ")


def test_custom_email_body_priority_reaches_transport(client, admin_user, service):
    response = client.post(
        "/api/v1/email-sms/send-custom-email",
        headers=auth(admin_user),
        params={"priority": "normal"},
        json={
            "to_email": "synthetic@example.com",
            "subject": "SYNTHETIC",
            "text_content": "SYNTHETIC",
            "priority": "high",
        },
    )
    assert response.status_code == 200
    assert service.send_email_enhanced.await_args.kwargs["priority"] == "high"


def test_custom_sms_body_priority_reaches_transport(client, admin_user, service):
    response = client.post(
        "/api/v1/email-sms/send-custom-sms",
        headers=auth(admin_user),
        json={"phone": "+998901234567", "message": "SYNTHETIC", "priority": "high"},
    )
    assert response.status_code == 200
    assert service.send_sms_enhanced.await_args.kwargs["priority"] == "high"


@pytest.mark.asyncio
async def test_bulk_email_missing_address_fails_only_that_recipient():
    sender = EmailSMSEnhancedService()
    sender.send_email_enhanced = AsyncMock(return_value=(True, "OK"))

    result = await sender.send_bulk_email(
        recipients=[{}, {"email": "synthetic@example.com"}],
        subject="SYNTHETIC",
    )

    assert result["sent"] == 1
    assert result["failed"] == 1
    assert result["errors"]
    sender.send_email_enhanced.assert_awaited_once()


@pytest.mark.asyncio
async def test_bulk_sms_missing_phone_fails_only_that_recipient():
    sender = EmailSMSEnhancedService()
    sender.send_sms_enhanced = AsyncMock(return_value=(True, "OK"))

    result = await sender.send_bulk_sms(
        recipients=[{"email": "synthetic@example.com"}, {"phone": "+998901234567"}],
        message="SYNTHETIC",
    )

    assert result["sent"] == 1
    assert result["failed"] == 1
    sender.send_sms_enhanced.assert_awaited_once()


@pytest.mark.asyncio
async def test_bulk_email_clamps_invalid_batch_size():
    sender = EmailSMSEnhancedService()
    sender.send_email_enhanced = AsyncMock(return_value=(True, "OK"))

    result = await sender.send_bulk_email(
        recipients=[{"email": f"{i}@example.com"} for i in range(3)],
        subject="SYNTHETIC",
        batch_size=0,
        delay_between_batches=-5,
    )

    assert result["sent"] == 3
    assert result["failed"] == 0


@pytest.mark.asyncio
async def test_send_email_fails_when_attachment_cannot_be_attached():
    sender = EmailSMSEnhancedService()
    sender.smtp_username = "synthetic@example.com"
    sender.smtp_password = "synthetic"
    sent = []
    sender._smtp_send_message = lambda message: sent.append(message)

    ok, message = await sender.send_email_enhanced(
        to_email="synthetic@example.com",
        subject="SYNTHETIC",
        html_content="SYNTHETIC",
        attachments=[
            {
                "type": "image",
                "filename": "image.png",
                "path": "definitely-missing-file.png",
            }
        ],
    )

    assert ok is False
    assert message != "Email отправлен успешно"
    assert sent == []


@pytest.mark.asyncio
async def test_send_email_fails_when_attachment_type_is_unsupported():
    sender = EmailSMSEnhancedService()
    sender.smtp_username = "synthetic@example.com"
    sender.smtp_password = "synthetic"
    sent = []
    sender._smtp_send_message = lambda message: sent.append(message)

    ok, _ = await sender.send_email_enhanced(
        to_email="synthetic@example.com",
        subject="SYNTHETIC",
        html_content="SYNTHETIC",
        attachments=[
            {"type": "document", "filename": "doc.pdf", "path": "doc.pdf"}
        ],
    )

    assert ok is False
    assert sent == []


@pytest.mark.asyncio
async def test_sms_client_is_closed_after_each_request(monkeypatch):
    events = []

    class FakeClient:
        def __init__(self, **kwargs):
            events.append(("init", kwargs))

        async def __aenter__(self):
            events.append(("enter", None))
            return self

        async def __aexit__(self, *args):
            events.append(("exit", None))
            return False

        async def post(self, url, **kwargs):
            return SimpleNamespace(
                raise_for_status=lambda: None, json=lambda: {"success": True}
            )

    monkeypatch.setattr(
        "app.services.email_sms_enhanced.httpx.AsyncClient", FakeClient
    )
    sender = EmailSMSEnhancedService()
    sender.sms_api_key = "synthetic-key"
    sender.sms_api_url = "https://example.invalid"

    ok, message = await sender.send_sms_enhanced(
        phone="+998901234567", message="SYNTHETIC"
    )

    assert ok is True and message == "SMS отправлено успешно"
    assert events[0][0] == "init"
    assert events[1][0] == "enter"
    assert events[-1][0] == "exit"
