"""Legacy aiogram patient bot: canonical links, honest queue, token SSOT."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

from app.services.telegram import bot as bot_module
from app.services.telegram.bot import ClinicTelegramBot

FRONTEND = "https://clinic.example"


class FakeMessage:
    def __init__(self) -> None:
        self.from_user = SimpleNamespace(first_name="Test")
        self.answers: list[tuple[str, object]] = []

    async def answer(self, text, reply_markup=None, parse_mode=None):
        self.answers.append((text, reply_markup))


class FakeCallbackMessage(FakeMessage):
    pass


class FakeCallback:
    def __init__(self, data: str) -> None:
        self.data = data
        self.message = FakeCallbackMessage()
        self.answers: list[tuple[str | None, bool]] = []

    async def answer(self, text=None, show_alert=False):
        self.answers.append((text, show_alert))


class FakeSession:
    def __init__(self) -> None:
        self.closed = False

    async def close(self) -> None:
        self.closed = True


class FakeBot:
    def __init__(self, token: str) -> None:
        self.token = token
        self.session = FakeSession()

    async def send_message(self, **kwargs):
        return SimpleNamespace(message_id=7)


def _web_app_urls(markup) -> list[str]:
    if markup is None:
        return []
    return [
        button.web_app.url
        for row in markup.inline_keyboard
        for button in row
        if getattr(button, "web_app", None) is not None
    ]


def test_start_menu_uses_only_canonical_patient_mini_app_urls(monkeypatch):
    monkeypatch.setattr(bot_module.settings, "FRONTEND_URL", FRONTEND)
    bot = ClinicTelegramBot()
    message = FakeMessage()

    asyncio.run(bot.handle_start(message))

    _, markup = message.answers[-1]
    urls = _web_app_urls(markup)
    assert urls
    assert all(url.startswith(f"{FRONTEND}/telegram/mini-app/patient") for url in urls)
    assert f"{FRONTEND}/telegram/mini-app/patient?section=queue" in urls
    assert f"{FRONTEND}/telegram/mini-app/patient?section=appointments" in urls
    assert f"{FRONTEND}/mobile" not in urls
    assert f"{FRONTEND}/appointments" not in urls


def test_appointment_command_uses_canonical_booking_section(monkeypatch):
    monkeypatch.setattr(bot_module.settings, "FRONTEND_URL", FRONTEND)
    bot = ClinicTelegramBot()
    message = FakeMessage()

    asyncio.run(bot.handle_appointment(message))

    _, markup = message.answers[-1]
    assert _web_app_urls(markup) == [
        f"{FRONTEND}/telegram/mini-app/patient?section=appointments"
    ]


def test_queue_command_is_honest_and_not_host_time_gated(monkeypatch):
    monkeypatch.setattr(bot_module.settings, "FRONTEND_URL", FRONTEND)
    bot = ClinicTelegramBot()
    message = FakeMessage()

    asyncio.run(bot.handle_queue(message))

    text, markup = message.answers[-1]
    assert "мини-приложение" in text
    assert "QR" in text
    assert "07:00" not in text
    assert "08:00" not in text
    assert _web_app_urls(markup) == [
        f"{FRONTEND}/telegram/mini-app/patient?section=queue"
    ]


def test_my_appointments_does_not_fake_loading_or_use_staff_alias(monkeypatch):
    monkeypatch.setattr(bot_module.settings, "FRONTEND_URL", FRONTEND)
    bot = ClinicTelegramBot()
    callback = FakeCallback("my_appointments")

    asyncio.run(bot.handle_callback(callback))

    text, markup = callback.message.answers[-1]
    assert "Загрузка данных" not in text
    assert _web_app_urls(markup) == [
        f"{FRONTEND}/telegram/mini-app/patient?section=appointments"
    ]
    assert callback.answers


def test_refresh_adopts_canonical_store_token(db_session, monkeypatch):
    monkeypatch.setattr(bot_module, "Bot", FakeBot)
    monkeypatch.setattr(
        "app.services.telegram_token_store.resolve_patient_bot_token",
        lambda _db: "123456:canonical",
    )
    bot = ClinicTelegramBot()
    assert bot.bot is None

    asyncio.run(bot.refresh_from_canonical_store(db_session))

    assert bot.token == "123456:canonical"
    assert bot.bot.token == "123456:canonical"
    assert bot.dp is not None


def test_confirmation_send_refreshes_token_from_the_passed_session(
    db_session, monkeypatch
):
    monkeypatch.setattr(bot_module, "Bot", FakeBot)
    monkeypatch.setattr(
        "app.services.telegram_token_store.resolve_patient_bot_token",
        lambda _db: "123456:canonical",
    )
    bot = ClinicTelegramBot()

    result = asyncio.run(
        bot.send_confirmation_invitation(99, "hello", [], db=db_session)
    )

    assert result == {"success": True, "message_id": 7, "chat_id": 99}
    assert bot.token == "123456:canonical"


def test_refresh_keeps_runtime_bot_when_store_has_no_credential(
    db_session, monkeypatch
):
    monkeypatch.setattr(bot_module, "Bot", FakeBot)
    monkeypatch.setattr(
        "app.services.telegram_token_store.resolve_patient_bot_token",
        lambda _db: None,
    )
    bot = ClinicTelegramBot()
    bot.token = "startup-token"
    bot.bot = FakeBot("startup-token")

    asyncio.run(bot.refresh_from_canonical_store(db_session))

    assert bot.bot.token == "startup-token"
    assert not bot.bot.session.closed
