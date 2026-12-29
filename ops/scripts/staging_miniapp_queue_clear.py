"""Clear pending updates for the approved staging Mini App bot in its backend."""

from __future__ import annotations

import asyncio
import re
import sys
from collections.abc import Awaitable, Callable
from typing import Any

_BOT_USERNAME = "kosmed_staging_bot"
_MAX_CHAT_ID = 2**52
_CHAT_ID_PATTERN = re.compile(r"[1-9][0-9]{0,15}\Z")


class QueueClearError(Exception):
    """An allowlisted, non-sensitive queue-clear failure category."""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


async def _read(
    method: Callable[..., Awaitable[Any]], reason: str, *args: Any, **kwargs: Any
) -> Any:
    try:
        return await method(*args, **kwargs)
    except Exception:  # noqa: BLE001 - provider text and response bodies must stay private.
        raise QueueClearError(reason) from None


def _chat_id(value: str) -> int:
    if not isinstance(value, str) or not _CHAT_ID_PATTERN.fullmatch(value):
        raise QueueClearError("invalid_approved_private_chat")
    parsed = int(value)
    if not 0 < parsed < _MAX_CHAT_ID:
        raise QueueClearError("invalid_approved_private_chat")
    return parsed


def _webhook_state(info: Any) -> tuple[str, int]:
    url = getattr(info, "url", None)
    pending = getattr(info, "pending_update_count", None)
    if not isinstance(url, str) or type(pending) is not int or pending < 0:
        raise QueueClearError("invalid_webhook_state")
    return url, pending


async def _get_webhook_state(bot: Any) -> tuple[str, int]:
    info = await _read(bot.get_webhook_info, "get_webhook_info_failed")
    return _webhook_state(info)


async def clear_pending_updates(bot: Any, chat_id: int) -> bool:
    """Verify staging bot, private chat and no webhook, then clear once.

    Returns True if pending updates were dropped and False if the queue was
    already empty. It never polls or reads update contents and never retries
    the destructive Bot API operation.
    """
    me = await _read(bot.get_me, "get_me_failed")
    username = getattr(me, "username", None)
    if (
        getattr(me, "is_bot", False) is not True
        or not isinstance(username, str)
        or username.lower() != _BOT_USERNAME
    ):
        raise QueueClearError("staging_bot_mismatch")

    chat = await _read(bot.get_chat, "get_chat_failed", chat_id)
    chat_type = getattr(getattr(chat, "type", None), "value", getattr(chat, "type", None))
    if type(getattr(chat, "id", None)) is not int or chat.id != chat_id or chat_type != "private":
        raise QueueClearError("approved_private_chat_mismatch")

    webhook_url, pending = await _get_webhook_state(bot)
    if webhook_url:
        raise QueueClearError("active_webhook")
    if pending == 0:
        return False

    # Re-read immediately before the destructive call. Do not use this path to
    # remove a webhook or to retry a queue-drop request with uncertain outcome.
    webhook_url, pending = await _get_webhook_state(bot)
    if webhook_url:
        raise QueueClearError("active_webhook")
    if pending == 0:
        return False

    try:
        dropped = await bot.delete_webhook(drop_pending_updates=True)
    except Exception:  # noqa: BLE001 - destructive-call outcome must be reported safely.
        raise QueueClearError("queue_clear_outcome_unknown") from None
    if dropped is not True:
        raise QueueClearError("queue_clear_not_confirmed")

    webhook_url, pending = await _get_webhook_state(bot)
    if webhook_url:
        raise QueueClearError("webhook_changed_during_clear")
    if pending != 0:
        raise QueueClearError("queue_not_empty_after_clear")
    return True


async def _run_in_backend() -> bool:
    try:
        from app.services.telegram.bot import telegram_bot

        bot = telegram_bot.bot
    except Exception:  # noqa: BLE001 - do not disclose backend configuration details.
        raise QueueClearError("backend_bot_unavailable") from None
    if bot is None:
        raise QueueClearError("backend_bot_unavailable")
    try:
        return await clear_pending_updates(bot, _chat_id(sys.stdin.readline().strip()))
    finally:
        try:
            await bot.session.close()
        except Exception:  # noqa: BLE001, S110 - cleanup errors must not expose provider details.
            pass


def main() -> int:
    try:
        cleared = asyncio.run(_run_in_backend())
    except QueueClearError as exc:
        print(f"Lab staging Telegram queue clear failed: {exc.reason}.", file=sys.stderr)
        return 1
    except Exception:  # noqa: BLE001 - never emit a traceback from the credentialed backend.
        print("Lab staging Telegram queue clear failed: backend_execution_error.", file=sys.stderr)
        return 1
    if cleared:
        print("Pending staging Telegram updates were cleared; webhook remains unset and queue is verified empty.")
    else:
        print("The staging Telegram queue was already empty; no updates were changed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
