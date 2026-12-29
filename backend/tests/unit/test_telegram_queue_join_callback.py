"""NOTIFYTGBOTJOIN-BE-001: the legacy patient bot must answer queue buttons
honestly instead of calling a nonexistent queue enrollment method.

QueueBusinessService exposes join_queue_with_token (QR-token flow), not
join_queue. The old handler therefore raised AttributeError on every queue_*
button. These tests pin that pressing a queue button produces an unavailable
reply and never invokes enrollment.
"""

from __future__ import annotations

import asyncio

import pytest

from app.core.config import settings
from app.services.telegram.bot import ClinicTelegramBot


class FakeMessage:
    def __init__(self) -> None:
        self.answers: list[str] = []

    async def answer(self, text: str, **kwargs) -> None:
        self.answers.append(text)


class FakeUser:
    id = 777
    username = "synthetic_patient"
    first_name = "SYNTHETIC"


class FakeCallback:
    def __init__(self) -> None:
        self.message = FakeMessage()
        self.from_user = FakeUser()
        self.answers: list[str] = []

    async def answer(self, text: str = "", **kwargs) -> None:
        self.answers.append(text)


def _bot_without_token(monkeypatch) -> ClinicTelegramBot:
    monkeypatch.setattr(settings, "TELEGRAM_BOT_TOKEN", "")
    return ClinicTelegramBot()


@pytest.mark.unit
class TestTelegramQueueJoinCallback:
    @pytest.mark.parametrize(
        "callback_data",
        [
            "queue_therapist",
            "queue_cardiologist",
            "queue_dermatologist",
            "queue_dentist",
            "queue_lab",
        ],
    )
    def test_queue_callback_answers_unavailable(self, monkeypatch, callback_data):
        bot = _bot_without_token(monkeypatch)
        callback = FakeCallback()

        asyncio.run(bot._handle_queue_callback(callback, callback_data))

        assert callback.message.answers, "the patient must always get a reply"
        reply = callback.message.answers[-1]
        assert "недоступ" in reply.casefold()
        assert "QR" in reply
        assert not callback.answers, "the dispatcher, not the handler, answers"

    def test_queue_callback_never_calls_nonexistent_join_queue(self, monkeypatch):
        bot = _bot_without_token(monkeypatch)
        calls: list[dict] = []

        class Sentinel:
            async def join_queue(self, **kwargs):
                calls.append(kwargs)
                return {"success": True}

        bot.queue_service = Sentinel()
        callback = FakeCallback()

        asyncio.run(bot._handle_queue_callback(callback, "queue_lab"))

        assert calls == [], "disabled enrollment must not touch the service"
        assert callback.message.answers

    def test_unknown_queue_callback_is_rejected(self, monkeypatch):
        bot = _bot_without_token(monkeypatch)
        callback = FakeCallback()

        asyncio.run(bot._handle_queue_callback(callback, "queue_unknown"))

        reply = callback.message.answers[-1]
        assert "неизвестн" in reply.casefold()
