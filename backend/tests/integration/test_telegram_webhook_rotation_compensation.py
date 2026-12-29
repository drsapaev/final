"""Webhook secret rotation must not leave Telegram and the DB disagreeing."""

from __future__ import annotations

from unittest.mock import AsyncMock

from app.api.v1.endpoints import telegram_bot as telegram_bot_endpoint
from app.api.v1.endpoints.admin_telegram import _settings as admin_telegram_settings
from app.models.telegram_config import TelegramConfig

OLD_URL = "https://old.example/hook"
NEW_URL = "https://new.example/hook"
OLD_SECRET = "old-secret"


class FakeResponse:
    def __init__(self, payload=None, status_code: int = 200) -> None:
        self.status_code = status_code
        self._payload = payload if payload is not None else {"ok": True}
        self.text = ""

    def json(self):
        return self._payload


def _seed_config(db_session) -> None:
    db_session.add(
        TelegramConfig(
            bot_token="bot-token",
            webhook_url=OLD_URL,
            webhook_secret=OLD_SECRET,
            active=True,
        )
    )
    db_session.commit()


def _record_posts(monkeypatch, calls, *, fail: bool = False):
    def fake_post(url, json=None, timeout=None):
        calls.append({"url": url, "json": json})
        return FakeResponse()

    monkeypatch.setattr(admin_telegram_settings.httpx, "post", fake_post)
    if fail:
        monkeypatch.setattr(
            admin_telegram_settings.crud_telegram,
            "update_telegram_config",
            lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError("db down")),
        )


def test_admin_webhook_rotation_restores_previous_secret_when_db_write_fails(
    client, db_session, admin_auth_headers, monkeypatch
):
    _seed_config(db_session)
    calls = []
    _record_posts(monkeypatch, calls, fail=True)

    response = client.post(
        "/api/v1/admin/telegram/set-webhook",
        headers=admin_auth_headers,
        json={"webhook_url": NEW_URL},
    )

    assert response.status_code == 500
    assert len(calls) == 2
    assert calls[0]["json"]["url"] == NEW_URL
    assert calls[0]["json"]["secret_token"] != OLD_SECRET
    assert calls[1]["json"] == {"url": OLD_URL, "secret_token": OLD_SECRET}


def test_admin_webhook_rotation_persists_new_secret_without_compensation(
    client, db_session, admin_auth_headers, monkeypatch
):
    _seed_config(db_session)
    calls = []
    _record_posts(monkeypatch, calls, fail=False)

    response = client.post(
        "/api/v1/admin/telegram/set-webhook",
        headers=admin_auth_headers,
        json={"webhook_url": NEW_URL},
    )

    assert response.status_code == 200
    assert len(calls) == 1
    secret = calls[0]["json"]["secret_token"]
    assert calls[0]["json"]["url"] == NEW_URL
    config = db_session.query(TelegramConfig).first()
    db_session.refresh(config)
    assert config.webhook_url == NEW_URL
    assert config.webhook_secret == secret


def test_legacy_webhook_rotation_restores_previous_remote_when_db_write_fails(
    client, db_session, admin_auth_headers, monkeypatch
):
    _seed_config(db_session)
    setup = AsyncMock(return_value=True)
    remove = AsyncMock(return_value=True)
    monkeypatch.setattr(
        telegram_bot_endpoint.telegram_bot,
        "refresh_from_canonical_store",
        AsyncMock(),
    )
    monkeypatch.setattr(telegram_bot_endpoint.telegram_bot, "bot", object())
    monkeypatch.setattr(telegram_bot_endpoint.telegram_bot, "setup_webhook", setup)
    monkeypatch.setattr(telegram_bot_endpoint.telegram_bot, "remove_webhook", remove)
    monkeypatch.setattr(
        telegram_bot_endpoint.crud_telegram,
        "update_telegram_config",
        lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError("db down")),
    )

    response = client.post(
        "/api/v1/telegram/bot/set-webhook",
        headers=admin_auth_headers,
        json={"webhook_url": NEW_URL},
    )

    assert response.status_code == 500
    assert setup.await_count == 2
    first, second = setup.await_args_list
    assert first.args[0] == NEW_URL
    assert first.kwargs["secret_token"] != OLD_SECRET
    assert second.args[0] == OLD_URL
    assert second.kwargs["secret_token"] == OLD_SECRET
    remove.assert_not_awaited()
