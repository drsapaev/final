from __future__ import annotations

import importlib.util
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

_ROOT = Path(__file__).resolve().parents[3]
_HELPER = _ROOT / "ops" / "scripts" / "staging_miniapp_queue_clear.py"
_SPEC = importlib.util.spec_from_file_location("staging_miniapp_queue_clear", _HELPER)
assert _SPEC and _SPEC.loader
queue_clear = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(queue_clear)


def bot() -> SimpleNamespace:
    return SimpleNamespace(is_bot=True, username="KosMed_Staging_Bot")


def chat(chat_id: int = 12345, chat_type: str = "private") -> SimpleNamespace:
    return SimpleNamespace(id=chat_id, type=chat_type)


def webhook(pending: int = 1, url: str = "") -> SimpleNamespace:
    return SimpleNamespace(url=url, pending_update_count=pending)


class FakeTelegramBot:
    def __init__(self, *responses: Any) -> None:
        self.responses = list(responses)
        self.calls: list[tuple[str, tuple[Any, ...], dict[str, Any]]] = []

    async def _response(self, method: str, *args: Any, **kwargs: Any) -> Any:
        self.calls.append((method, args, kwargs))
        response = self.responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return response

    async def get_me(self) -> Any:
        return await self._response("get_me")

    async def get_chat(self, chat_id: int) -> Any:
        return await self._response("get_chat", chat_id)

    async def get_webhook_info(self) -> Any:
        return await self._response("get_webhook_info")

    async def delete_webhook(self, *, drop_pending_updates: bool) -> Any:
        return await self._response(
            "delete_webhook", drop_pending_updates=drop_pending_updates
        )


@pytest.mark.asyncio
async def test_clears_pending_updates_once_without_polling_or_reading_them() -> None:
    bot_api = FakeTelegramBot(bot(), chat(), webhook(2), webhook(2), True, webhook(0))

    assert await queue_clear.clear_pending_updates(bot_api, 12345) is True

    assert bot_api.calls == [
        ("get_me", (), {}),
        ("get_chat", (12345,), {}),
        ("get_webhook_info", (), {}),
        ("get_webhook_info", (), {}),
        ("delete_webhook", (), {"drop_pending_updates": True}),
        ("get_webhook_info", (), {}),
    ]
    assert all(method != "get_updates" for method, _, _ in bot_api.calls)


@pytest.mark.asyncio
async def test_stops_if_a_webhook_appears_before_the_destructive_call() -> None:
    bot_api = FakeTelegramBot(
        bot(),
        chat(),
        webhook(1),
        webhook(1, "https://unexpected.invalid/webhook"),
    )

    with pytest.raises(queue_clear.QueueClearError) as exc_info:
        await queue_clear.clear_pending_updates(bot_api, 12345)

    assert exc_info.value.reason == "active_webhook"
    assert all(method != "delete_webhook" for method, _, _ in bot_api.calls)


@pytest.mark.asyncio
async def test_empty_queue_does_not_call_destructive_method() -> None:
    bot_api = FakeTelegramBot(bot(), chat(), webhook(0))

    assert await queue_clear.clear_pending_updates(bot_api, 12345) is False

    assert [method for method, _, _ in bot_api.calls] == [
        "get_me",
        "get_chat",
        "get_webhook_info",
    ]


@pytest.mark.parametrize(
    ("chat_response", "webhook_response", "reason"),
    [
        (chat(chat_type="group"), webhook(), "approved_private_chat_mismatch"),
        (chat(99999), webhook(), "approved_private_chat_mismatch"),
        (chat(), webhook(1, "https://unexpected.invalid/webhook"), "active_webhook"),
    ],
)
@pytest.mark.asyncio
async def test_refuses_chat_or_webhook_mismatch(
    chat_response: SimpleNamespace,
    webhook_response: SimpleNamespace,
    reason: str,
) -> None:
    bot_api = FakeTelegramBot(bot(), chat_response, webhook_response)

    with pytest.raises(queue_clear.QueueClearError) as exc_info:
        await queue_clear.clear_pending_updates(bot_api, 12345)

    assert exc_info.value.reason == reason
    assert all(method != "delete_webhook" for method, _, _ in bot_api.calls)


@pytest.mark.asyncio
async def test_refuses_wrong_bot_before_reading_chat_or_queue() -> None:
    bot_api = FakeTelegramBot(SimpleNamespace(is_bot=True, username="other_bot"))

    with pytest.raises(queue_clear.QueueClearError) as exc_info:
        await queue_clear.clear_pending_updates(bot_api, 12345)

    assert exc_info.value.reason == "staging_bot_mismatch"
    assert [method for method, _, _ in bot_api.calls] == ["get_me"]


@pytest.mark.asyncio
async def test_does_not_retry_when_clear_confirmation_is_ambiguous() -> None:
    bot_api = FakeTelegramBot(
        bot(),
        chat(),
        webhook(1),
        webhook(1),
        RuntimeError("sensitive API response"),
    )

    with pytest.raises(queue_clear.QueueClearError) as exc_info:
        await queue_clear.clear_pending_updates(bot_api, 12345)

    assert exc_info.value.reason == "queue_clear_outcome_unknown"
    assert "sensitive" not in str(exc_info.value)
    assert [method for method, _, _ in bot_api.calls].count("delete_webhook") == 1


@pytest.mark.asyncio
async def test_does_not_retry_when_queue_is_not_empty_after_clear() -> None:
    bot_api = FakeTelegramBot(bot(), chat(), webhook(1), webhook(1), True, webhook(1))

    with pytest.raises(queue_clear.QueueClearError) as exc_info:
        await queue_clear.clear_pending_updates(bot_api, 12345)

    assert exc_info.value.reason == "queue_not_empty_after_clear"
    assert [method for method, _, _ in bot_api.calls].count("delete_webhook") == 1


@pytest.mark.parametrize("chat_id", ["", "0", "-123", "١٢٣", "9" * 16])
def test_rejects_invalid_private_chat_input(chat_id: str) -> None:
    with pytest.raises(queue_clear.QueueClearError) as exc_info:
        queue_clear._chat_id(chat_id)

    assert exc_info.value.reason == "invalid_approved_private_chat"
