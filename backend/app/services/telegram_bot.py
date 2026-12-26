"""
Telegram Bot сервис для клиники
Полнофункциональный бот с обработкой команд и webhook
"""

import asyncio
import json
import logging
import re
from collections.abc import Awaitable, Callable, Mapping
from datetime import UTC, datetime
from html import escape
from time import monotonic
from typing import Any

import httpx
import requests  # noqa: F401
from sqlalchemy.orm import Session

from app.core.logging_config import protect_telegram_preview_logs
from app.crud import (
    appointment as crud_appointment,
)
from app.crud import (
    telegram_config as crud_telegram,
)
from app.crud import (
    user as crud_user,
)
from app.models.telegram_config import TelegramUser
from app.services.telegram_token_store import resolve_patient_bot_token
from app.services.telegram_webhook_dedup import ledger_bot_identity

logger = logging.getLogger(__name__)
MAX_TELEGRAM_DOCUMENT_BYTES = 20 * 1024 * 1024
TELEGRAM_CORRUPTED_TEXT_MARKERS: tuple[tuple[str, str], ...] = (
    ("replacement_character", "\ufffd"),
    ("cyrillic_mojibake_prefix", "\u0420\u045f"),
    ("cyrillic_mojibake_a", "\u0420\u0452"),
    ("cyrillic_mojibake_o", "\u0420\u045b"),
    ("cyrillic_mojibake_s", "\u0421\u0453"),
    ("quote_mojibake", "\u0432\u0402"),
    ("emoji_mojibake", "\u0440\u045f"),
    ("emoji_variation_mojibake", "\u043f\u0451"),
)
PATIENT_BOT_COMMANDS_RU = [
    {"command": "start", "description": "Начать"},
    {"command": "menu", "description": "Главное меню"},
    {"command": "book", "description": "Записаться на приём"},
    {"command": "queue", "description": "Моя очередь"},
    {"command": "visits", "description": "Мои визиты"},
    {"command": "payments", "description": "Оплаты и долг"},
    {"command": "results", "description": "Результаты"},
    {"command": "services", "description": "Онлайн-сервисы"},
    {"command": "forms", "description": "Анкеты пациента"},
    {"command": "documents", "description": "Результаты в кабинете"},
    {"command": "doctors", "description": "Варианты записи к врачу"},
    {"command": "cabinet", "description": "Кабинет пациента"},
    {"command": "profile", "description": "Мой статус"},
    {"command": "settings", "description": "Язык и уведомления"},
    {"command": "support", "description": "Связаться с клиникой"},
    {"command": "help", "description": "Помощь"},
]
PATIENT_BOT_COMMANDS_UZ = [
    {"command": "start", "description": "Boshlash"},
    {"command": "menu", "description": "Asosiy menyu"},
    {"command": "book", "description": "Qabulga yozilish"},
    {"command": "queue", "description": "Mening navbatim"},
    {"command": "visits", "description": "Mening tashriflarim"},
    {"command": "payments", "description": "To'lovlar va qarz"},
    {"command": "results", "description": "Natijalar"},
    {"command": "services", "description": "Onlayn xizmatlar"},
    {"command": "forms", "description": "Bemor anketalari"},
    {"command": "documents", "description": "Kabinetdagi natijalar"},
    {"command": "doctors", "description": "Qabulga yozilish imkoniyatlari"},
    {"command": "cabinet", "description": "Bemor kabineti"},
    {"command": "profile", "description": "Mening holatim"},
    {"command": "settings", "description": "Til va xabarnomalar"},
    {"command": "support", "description": "Klinika bilan aloqa"},
    {"command": "help", "description": "Yordam"},
]
PATIENT_BOT_MENU_BUTTON = {"type": "commands"}
PATIENT_BOT_PROFILE_TEXTS = [
    {"method": "setMyName", "payload": {"name": "KosMed Clinic"}},
    {
        "method": "setMyDescription",
        "payload": {
            "description": (
                "KosMed Clinic: запись, очередь, оплаты, уведомления и готовые "
                "результаты для пациентов. В меню также видны будущие безопасные "
                "разделы: анкеты, документы, врачи и кабинет. Для привязки "
                "используйте QR с чека или кнопку телефона."
            )
        },
    },
    {
        "method": "setMyShortDescription",
        "payload": {
            "short_description": "Очередь, визиты, оплаты, результаты и сервисы KosMed Clinic."
        },
    },
    {
        "method": "setMyName",
        "payload": {"name": "KosMed Clinic", "language_code": "uz"},
    },
    {
        "method": "setMyDescription",
        "payload": {
            "description": (
                "KosMed Clinic: qabul, navbat, to'lovlar, xabarnomalar va tayyor "
                "natijalar. Menyuda kelajakdagi xavfsiz bo'limlar ham ko'rinadi: "
                "anketalar, hujjatlar, shifokorlar va kabinet. Bog'lash uchun "
                "chekdagi QR kod yoki telefon tugmasidan foydalaning."
            ),
            "language_code": "uz",
        },
    },
    {
        "method": "setMyShortDescription",
        "payload": {
            "short_description": (
                "KosMed Clinic navbat, tashriflar, to'lovlar, natijalar va servislar."
            ),
            "language_code": "uz",
        },
    },
]
STAFF_BOT_COMMANDS_DEFAULT = [
    {"command": "staff", "description": "Staff status"},
    {"command": "queue", "description": "Role queue"},
    {"command": "schedule", "description": "Schedule"},
    {"command": "payments", "description": "Payment statuses"},
    {"command": "reports", "description": "Report readiness"},
    {"command": "summary", "description": "Operational summary"},
    {"command": "help", "description": "Staff help"},
]


def telegram_text_corruption_reason(text: Any) -> str | None:
    """Return a safe reason when outgoing Telegram text is visibly corrupted."""
    value = str(text or "")
    if "????" in value:
        return "question_mark_run"

    for reason, marker in TELEGRAM_CORRUPTED_TEXT_MARKERS:
        if marker in value:
            return reason

    return None


def _normalized_bot_username(raw_username: Any) -> str:
    username = (
        raw_username.strip().removeprefix("@") if isinstance(raw_username, str) else ""
    )
    if (
        username.isascii()
        and 5 <= len(username) <= 32
        and username.replace("_", "").isalnum()
    ):
        return username
    return ""


_GROUP_BOT_TOKEN = re.compile(r"[0-9]+:[A-Za-z0-9_-]{20,}")
_GROUP_USERNAME_TTL = 60.0
_GROUP_USERNAME_RETRY = 5.0


async def _fetch_group_bot_username(token: str) -> str:
    """Verify this public name with the current Telegram credential."""
    try:
        # The existing dedup module installs credential redaction in HTTP logs.
        async with httpx.AsyncClient(timeout=2.0, follow_redirects=False) as client:
            response = await client.get(f"https://api.telegram.org/bot{token}/getMe")
        if response.status_code != 200:
            return ""
        payload = response.json()
        result = payload.get("result")
        if (
            payload.get("ok") is True
            and isinstance(result, dict)
            and result.get("is_bot") is True
            and type(result.get("id")) is int
            and str(result["id"]) == token.partition(":")[0]
        ):
            return _normalized_bot_username(result.get("username"))
    except (httpx.RequestError, ValueError, AttributeError):
        # Never log a request URL or exception, which may contain the token.
        return ""
    return ""


async def _resolve_group_bot_username(bot_service: Any, token: Any) -> str:
    if not isinstance(token, str) or not _GROUP_BOT_TOKEN.fullmatch(token):
        return ""
    identity = ledger_bot_identity(token)
    assert identity is not None
    lock = getattr(bot_service, "_group_bot_username_lock", None)
    if lock is None:
        return ""
    async with lock:
        cached = bot_service._group_bot_username_cache
        if cached is not None and cached[0] == identity and cached[1] > monotonic():
            return cached[2]
        username = await _fetch_group_bot_username(token)
        ttl = _GROUP_USERNAME_TTL if username else _GROUP_USERNAME_RETRY
        bot_service._group_bot_username_cache = (identity, monotonic() + ttl, username)
        return username


async def _send_group_start_hint(bot_service: Any, message: dict[str, Any]) -> None:
    chat = message["chat"]
    sender = message.get("from")
    raw_text = message.get("text")
    message_id = message.get("message_id")
    if (
        chat.get("type") not in ("group", "supergroup")
        or chat["id"] >= 0
        or message.get("sender_chat") is not None
        or not isinstance(sender, dict)
        or sender.get("is_bot", False) is not False
        or type(sender.get("id")) is not int
        or sender["id"] <= 0
        or type(message_id) is not int
        or message_id <= 0
        or not isinstance(raw_text, str)
    ):
        return

    # Never fall back to a different topic when the topic envelope is invalid.
    is_topic = message.get("is_topic_message", False)
    topic_id = message.get("message_thread_id")
    if type(is_topic) is not bool:
        return
    if is_topic:
        if chat["type"] != "supergroup" or type(topic_id) is not int or topic_id <= 0:
            return
    elif chat.get("is_forum") and topic_id is not None:
        return

    command, separator, target = raw_text.strip().lower().partition("@")
    if command != "/start" or (separator and not _normalized_bot_username(target)):
        return

    token = getattr(bot_service, "bot_token", None)
    username = await _resolve_group_bot_username(bot_service, token)
    if token != getattr(bot_service, "bot_token", None):
        return
    if separator and (not username or target != username.lower()):
        return

    hint = (
        "Чтобы выбрать язык, откройте личный чат с ботом.\n"
        "Tilni tanlash uchun botni shaxsiy chatda oching."
    )
    if username:
        hint += f"\nhttps://t.me/{username}"
    reply_kwargs = {"reply_to_message_id": message_id}
    if is_topic:
        reply_kwargs["topic_id"] = topic_id
    # Telegram selects the sender, but some clients hide their keyboard across
    # topics. General can have is_forum without a message_thread_id.
    markup = None
    if not is_topic and not chat.get("is_forum"):
        markup = {"remove_keyboard": True, "selective": True}
    sent = await bot_service._send_message(
        chat["id"],
        hint,
        markup,
        **reply_kwargs,
    )
    if not sent:
        logger.warning("Telegram group start hint was not sent")


async def dispatch_patient_bot_update(
    bot_service: Any,
    update: dict[str, Any],
    db: Session,
    *,
    staff_start_handler: Callable[..., Awaitable[bool]],
    ticket_start_handler: Callable[..., Awaitable[bool]],
    contact_handler: Callable[..., Awaitable[bool]],
    start_handler: Callable[[int, dict[str, Any]], Awaitable[None]],
    command_handlers: Mapping[str, Callable[[int], Awaitable[None]]],
    text_handlers: Mapping[str, Callable[[int], Awaitable[None]]],
    staff_menu_handler: Callable[..., Awaitable[bool]] | None = None,
) -> bool:
    """Route clinic updates before the transport falls back to legacy handling."""
    from app.api.v1.endpoints.telegram_webhook._helpers import (
        _normalize_patient_button_text,
    )
    from app.services.telegram_private_chat import is_private_patient_message

    message = update.get("message")
    if "message" in update:
        if not isinstance(message, dict):
            return True
        chat = message.get("chat")
        if not isinstance(chat, dict) or type(chat.get("id")) is not int:
            return True
        sender = message.get("from")
        if isinstance(sender, dict) and sender.get("is_bot") is True:
            return True

    if await staff_start_handler(update, db, bot_service):
        return True
    # Staff handlers keep their own contract; patient routes are private-chat only.
    if staff_menu_handler and await staff_menu_handler(update, db, bot_service):
        return True

    if message is None:
        return False

    if not is_private_patient_message(message):
        await _send_group_start_hint(bot_service, message)
        return True
    chat_id = message["chat"]["id"]
    if await ticket_start_handler(update, db, bot_service):
        return True
    if await contact_handler(message, db, bot_service):
        return True

    raw_text = message.get("text")
    if not isinstance(raw_text, str) or not raw_text.strip():
        return True
    text = raw_text.strip()

    command = text.split(maxsplit=1)[0].split("@", 1)[0].lower()
    if command == "/start":
        await start_handler(chat_id, message)
        return True

    handler = command_handlers.get(command) or text_handlers.get(
        _normalize_patient_button_text(text)
    )
    if handler is None:
        if not text.startswith("/"):
            # The transport's private-text fallback refreshes the profile.
            return False
        handler = command_handlers.get("/help")
    if handler is not None:
        await handler(chat_id)
    return True


"""P1-18: This is the STAFF bot (httpx-based, DB-stored token).
Use services/telegram/bot.py:ClinicTelegramBot for the PATIENT bot
(aiogram-based, env-var token). Do not confuse the two.
"""


class TelegramBotService:
    def __init__(self):
        self.bot_token = None
        self.bot_username = None
        self._group_bot_username_cache: tuple[str, float, str] | None = None
        self._group_bot_username_lock = asyncio.Lock()
        self.webhook_url = None
        self.active = False

    async def initialize(self, db: Session):
        """Инициализация бота"""
        try:
            config = crud_telegram.get_telegram_config(db)
            # PR-2: presence + assignment both via decrypted (fail-closed)
            token_value = config.decrypted_bot_token if config else None
            if not token_value:
                # PR-2 (round 5): the polling worker can legitimately run on
                # the env/.env fallback (empty or undecryptable
                # telegram_configs row) - the handler must resolve through
                # the same SSOT chain, otherwise updates are consumed
                # without replies.
                token_value = resolve_patient_bot_token(db)
            if token_value:
                self.bot_token = token_value
                self.bot_username = config.bot_username if config else None
                self.webhook_url = config.webhook_url if config else None
                self.active = config.active if config else True
                return True
            # PR-2 (round 3): never keep a previously resolved credential
            # across a failed re-initialization - callers such as the
            # polling worker read bot_service.bot_token directly.
            self.bot_token = None
            self.active = False
            return False
        except Exception as e:
            # PR-2 (round 4): the exception path bypasses the in-try reset —
            # a transient failure must not leave the previously resolved
            # credential cached for callers that read bot_token directly.
            self.bot_token = None
            self.active = False
            logger.error(f"Ошибка инициализации бота: {e}")
            return False

    async def process_webhook_update(self, update: dict[str, Any], db: Session):
        """Обработка webhook обновлений от Telegram"""
        try:
            if "message" in update:
                await self._handle_message(update["message"], db)
            elif "callback_query" in update:
                await self._handle_callback_query(update["callback_query"], db)
            elif "inline_query" in update:
                await self._handle_inline_query(update["inline_query"], db)
        except Exception as e:
            logger.error(f"Ошибка обработки webhook: {e}")

    async def process_patient_bot_update(
        self,
        update: dict[str, Any],
        db: Session,
        *,
        staff_start_handler: Callable[..., Awaitable[bool]],
        ticket_start_handler: Callable[..., Awaitable[bool]],
        contact_handler: Callable[..., Awaitable[bool]],
        start_handler: Callable[[int, dict[str, Any]], Awaitable[None]],
        command_handlers: Mapping[str, Callable[[int], Awaitable[None]]],
        text_handlers: Mapping[str, Callable[[int], Awaitable[None]]],
        staff_menu_handler: Callable[..., Awaitable[bool]] | None = None,
    ) -> bool:
        """Dispatch clinic patient bot updates above webhook/polling transports."""
        return await dispatch_patient_bot_update(
            self,
            update,
            db,
            staff_start_handler=staff_start_handler,
            ticket_start_handler=ticket_start_handler,
            contact_handler=contact_handler,
            start_handler=start_handler,
            command_handlers=command_handlers,
            text_handlers=text_handlers,
            staff_menu_handler=staff_menu_handler,
        )

    async def _handle_message(self, message: dict[str, Any], db: Session):
        """Обработка текстовых сообщений"""
        try:
            chat = message.get("chat") or {}
            sender = message.get("from") or {}
            chat_id = chat.get("id")
            sender_id = sender.get("id")
            if (
                chat.get("type") != "private"
                or type(chat_id) is not int
                or type(sender_id) is not int
                or chat_id <= 0
                or sender_id != chat_id
                or sender.get("is_bot") is True
            ):
                return

            text = message.get("text")
            if not isinstance(text, str) or not text.strip():
                return

            telegram_user = await self._register_telegram_user(
                db,
                chat_id,
                sender.get("username", ""),
                sender.get("first_name", ""),
                sender.get("last_name", ""),
                sender.get("language_code", "ru"),
            )
            if telegram_user is None:
                return

            if text.startswith("/"):
                await self._handle_command(text, chat_id, telegram_user, db)
            else:
                from app.api.v1.endpoints.telegram_webhook._helpers import (
                    _localized_text,
                )

                await self.send_plain_message(
                    chat_id,
                    _localized_text("private_start_hint", telegram_user.language_code),
                )

        except Exception as e:
            logger.error(
                "Telegram legacy message failed error_type=%s", type(e).__name__
            )

    async def _handle_callback_query(self, callback_query: dict[str, Any], db: Session):
        """Обработка callback запросов (кнопки)"""
        try:
            chat_id = callback_query["message"]["chat"]["id"]
            data = callback_query["data"]
            user_id = callback_query["from"]["id"]

            # This handler is reached only after webhook-secret validation or
            # polling Telegram's getUpdates, never from the public visit API.
            # A shared/group message or another sender is not a patient actor.
            if data.startswith(
                ("view_visit:", "confirm_visit:", "cancel_visit:", "ar:")
            ):
                chat = callback_query["message"]["chat"]
                if (
                    chat.get("type") != "private"
                    or isinstance(user_id, bool)
                    or not isinstance(user_id, int)
                    or user_id <= 0
                    or chat_id != user_id
                ):
                    await self._answer_callback_query(
                        callback_query["id"], "Действие доступно только в личном чате"
                    )
                    return

                from starlette.concurrency import run_in_threadpool

                if data.startswith("ar:"):
                    from app.services.appointment_rsvp import (
                        apply_appointment_decision,
                        preview_appointment_decision,
                    )

                    if data.startswith("ar:v:"):
                        try:
                            preview = await run_in_threadpool(
                                lambda: preview_appointment_decision(
                                    db, callback_data=data, chat_id=user_id
                                )
                            )
                            if not preview:
                                raise ValueError("Preview unavailable")
                            rows = [
                                [
                                    {
                                        "text": "✅ Подтвердить",
                                        "callback_data": preview["confirm_data"],
                                    }
                                ]
                            ]
                            if preview.get("cancel_data"):
                                rows.append(
                                    [
                                        {
                                            "text": "❌ Отменить",
                                            "callback_data": preview["cancel_data"],
                                        }
                                    ]
                                )
                            response = await self._httpx_post(
                                f"https://api.telegram.org/bot{self.bot_token}/sendMessage",
                                json={
                                    "chat_id": chat_id,
                                    "text": preview["text"],
                                    "reply_markup": {"inline_keyboard": rows},
                                },
                                timeout=5,
                            )
                            sent = response.status_code == 200 and response.json().get(
                                "ok", False
                            )
                        except Exception:
                            sent = False
                        await self._answer_callback_query(
                            callback_query["id"],
                            "" if sent else "Запись недоступна. Обратитесь в клинику.",
                        )
                        return

                    try:
                        result = await run_in_threadpool(
                            lambda: apply_appointment_decision(
                                db, callback_data=data, chat_id=user_id
                            )
                        )
                    except Exception:
                        result = "unavailable"
                    message = {
                        "confirmed": "Запись подтверждена.",
                        "already_confirmed": "Запись уже подтверждена.",
                        "cancelled": "Запись отменена.",
                    }.get(result, "Запись недоступна. Обратитесь в клинику.")
                    await self._answer_callback_query(callback_query["id"], message)
                    return

                from app.services.visit_confirmation_service import (
                    VisitConfirmationService,
                )

                token = data.split(":", 1)[1]
                if data.startswith("view_visit:"):

                    def _preview_visit():
                        try:
                            return VisitConfirmationService(db).preview_by_telegram(
                                token=token, telegram_user_id=str(user_id)
                            )
                        finally:
                            db.rollback()

                    try:
                        preview = await run_in_threadpool(_preview_visit)
                        keyboard = {
                            "inline_keyboard": [
                                [
                                    {
                                        "text": "Открыть визит",
                                        "url": preview["view_url"],
                                    }
                                ],
                                [
                                    {
                                        "text": "✅ Подтвердить",
                                        "callback_data": f"confirm_visit:{preview['action_token']}",
                                    }
                                ],
                                [
                                    {
                                        "text": "❌ Отменить",
                                        "callback_data": f"cancel_visit:{preview['action_token']}",
                                    }
                                ],
                            ]
                        }
                        # Revocation can race after the final DB check and
                        # before provider delivery; no lock is held over I/O.
                        with protect_telegram_preview_logs():
                            response = await self._httpx_post(
                                f"https://api.telegram.org/bot{self.bot_token}/sendMessage",
                                json={
                                    "chat_id": chat_id,
                                    "text": preview["text"],
                                    "reply_markup": keyboard,
                                },
                                timeout=5,
                            )
                        sent = response.status_code == 200 and response.json().get(
                            "ok", False
                        )
                    except Exception:
                        sent = False
                    await self._answer_callback_query(
                        callback_query["id"],
                        "" if sent else "Визит недоступен. Обратитесь в клинику.",
                    )
                    return
                confirm = data.startswith("confirm_visit:")

                def _apply_visit_action() -> dict[str, Any]:
                    service = VisitConfirmationService(db)
                    operation = (
                        service.confirm_by_telegram
                        if confirm
                        else service.cancel_by_telegram
                    )
                    return operation(
                        token=token,
                        telegram_user_id=str(user_id),
                        source_ip=None,
                        user_agent="telegram",
                    )

                try:
                    result = await run_in_threadpool(_apply_visit_action)
                except Exception:
                    await self._answer_callback_query(
                        callback_query["id"],
                        "Не удалось обработать визит. Обратитесь в клинику.",
                    )
                    return
                message = (
                    (
                        "Визит подтверждён. Номера очереди уточните в приложении."
                        if confirm
                        else "Визит отменён."
                    )
                    if result.get("success")
                    else "Не удалось обработать визит. Обратитесь в клинику."
                )
                await self._answer_callback_query(callback_query["id"], message)
                return

            # Обрабатываем callback данные
            if data.startswith(("confirm_", "cancel_")):
                # Legacy unsigned appointment buttons do not bind a patient,
                # chat, occurrence, or link revocation generation.
                await self._answer_callback_query(
                    callback_query["id"], "Кнопка устарела. Обратитесь в клинику."
                )
                return
            elif data.startswith("reschedule_"):
                appointment_id = data.replace("reschedule_", "")
                await self._handle_appointment_reschedule(chat_id, appointment_id, db)
            elif data.startswith("book_"):
                doctor_id = data.replace("book_", "")
                await self._handle_booking_request(chat_id, doctor_id, db)

            # Отвечаем на callback
            await self._answer_callback_query(callback_query["id"])

        except Exception as e:
            logger.error("Telegram callback failed error_type=%s", type(e).__name__)

    async def _handle_inline_query(self, inline_query: dict[str, Any], db: Session):
        """Обработка inline запросов"""
        try:
            query_id = inline_query["id"]
            query_text = inline_query.get("query", "")
            user_id = inline_query["from"]["id"]

            # Поиск врачей или услуг
            if "врач" in query_text.lower() or "doctor" in query_text.lower():
                results = await self._search_doctors(query_text, db)
            elif "запись" in query_text.lower() or "appointment" in query_text.lower():
                results = await self._search_appointments(query_text, user_id, db)
            else:
                results = []

            await self._answer_inline_query(query_id, results)

        except Exception as e:
            logger.error(f"Ошибка обработки inline запроса: {e}")

    async def _handle_command(
        self, command: str, chat_id: int, telegram_user, db: Session
    ):
        """Обработка команд бота"""
        try:
            if command == "/start":
                await self._send_welcome_message(chat_id, telegram_user)
            elif command == "/help":
                await self._send_help_message(chat_id)
            elif command == "/appointments":
                await self._send_appointments_list(chat_id, telegram_user, db)
            elif command == "/book":
                await self._send_booking_menu(chat_id, db)
            elif command == "/profile":
                await self._send_profile_info(chat_id, telegram_user, db)
            elif command == "/settings":
                await self._send_settings_menu(chat_id, telegram_user)
            elif command == "/support":
                await self._send_support_info(chat_id)
            else:
                await self._send_unknown_command_message(chat_id)

        except Exception as e:
            logger.error(f"Ошибка обработки команды {command}: {e}")

    async def _register_telegram_user(
        self,
        db: Session,
        chat_id: int,
        username: str,
        first_name: str,
        last_name: str,
        language_code: str,
    ) -> TelegramUser | None:
        """Refresh a verified private chat's metadata without granting any link."""
        try:
            telegram_user = crud_telegram.get_telegram_user_by_chat_id(db, chat_id)
            profile = {
                "username": username,
                "first_name": first_name,
                "last_name": last_name,
                "last_activity": datetime.now(UTC),
            }
            if telegram_user is None:
                return crud_telegram.create_telegram_user(
                    db,
                    {
                        **profile,
                        "chat_id": chat_id,
                        "language_code": language_code or "ru",
                        "notifications_enabled": False,
                    },
                )
            if not telegram_user.active or telegram_user.blocked:
                return None
            # update_telegram_user accepts the TelegramUser row ID, not a
            # Telegram sender ID or a clinic User ID.
            return crud_telegram.update_telegram_user(db, telegram_user.id, profile)
        except Exception as e:
            logger.error(
                "Telegram private profile refresh failed error_type=%s",
                type(e).__name__,
            )
            return None

    async def _send_welcome_message(self, chat_id: int, telegram_user):
        """Отправка приветственного сообщения"""
        message = f"""
🏥 <b>Добро пожаловать в Programma Clinic!</b>

Привет, {escape(telegram_user.first_name or "")}! 👋

Я ваш персональный помощник в клинике. Я могу помочь вам:

📅 <b>Записаться на прием</b> - выберите врача и время
📋 <b>Посмотреть записи</b> - ваши текущие записи
👤 <b>Профиль</b> - информация о вас
⚙️ <b>Настройки</b> - управление уведомлениями
❓ <b>Помощь</b> - список команд

Используйте кнопки ниже или команды для навигации.
        """

        keyboard = {
            "inline_keyboard": [
                [
                    {"text": "📅 Записаться на прием", "callback_data": "book_menu"},
                    {"text": "📋 Мои записи", "callback_data": "my_appointments"},
                ],
                [
                    {"text": "👤 Профиль", "callback_data": "profile"},
                    {"text": "⚙️ Настройки", "callback_data": "settings"},
                ],
                [
                    {"text": "❓ Помощь", "callback_data": "help"},
                    {"text": "📞 Поддержка", "callback_data": "support"},
                ],
            ]
        }

        await self._send_message(chat_id, message, keyboard)

    async def _send_help_message(self, chat_id: int):
        """Отправка справочной информации"""
        message = """
❓ <b>Справка по командам</b>

<b>Основные команды:</b>
/start - Главное меню
/help - Эта справка
/appointments - Мои записи
/book - Записаться на прием
/profile - Мой профиль
/settings - Настройки
/support - Поддержка

<b>Как записаться на прием:</b>
1. Нажмите "📅 Записаться на прием"
2. Выберите специалиста
3. Выберите дату и время
4. Подтвердите запись

<b>Уведомления:</b>
Я буду напоминать вам о записях, результатах анализов и важных событиях.

<b>Поддержка:</b>
Если у вас есть вопросы, обратитесь к администратору или используйте команду /support
        """

        await self._send_message(chat_id, message)

    async def _send_appointments_list(self, chat_id: int, telegram_user, db: Session):
        """Отправка списка записей пациента"""
        try:
            if not telegram_user.patient_id:
                await self._send_message(
                    chat_id,
                    "❌ Ваш профиль не привязан к пациенту. Обратитесь к администратору.",
                )
                return

            appointments = crud_appointment.get_patient_appointments(
                db, telegram_user.patient_id, upcoming_only=True
            )

            if not appointments:
                message = (
                    "📅 У вас нет предстоящих записей.\n\nХотите записаться на прием?"
                )
                keyboard = {
                    "inline_keyboard": [
                        [{"text": "📅 Записаться", "callback_data": "book_menu"}]
                    ]
                }
                await self._send_message(chat_id, message, keyboard)
                return

            message = "📅 <b>Ваши записи:</b>\n\n"
            for i, appointment in enumerate(appointments, 1):
                message += f"{i}. <b>{appointment.doctor_name}</b>\n"
                message += f"   📅 {appointment.date} в {appointment.time}\n"
                message += f"   🏥 {appointment.specialty}\n\n"

            keyboard = {
                "inline_keyboard": [
                    [{"text": "📅 Новая запись", "callback_data": "book_menu"}],
                    [{"text": "🔄 Обновить", "callback_data": "my_appointments"}],
                ]
            }

            await self._send_message(chat_id, message, keyboard)

        except Exception as e:
            logger.error(f"Ошибка получения записей: {e}")
            await self._send_message(
                chat_id, "❌ Ошибка получения записей. Попробуйте позже."
            )

    async def _send_booking_menu(self, chat_id: int, db: Session):
        """Отправка меню записи на прием"""
        try:
            # Получаем список врачей
            doctors = crud_user.get_doctors(db, active_only=True)

            message = "👨‍⚕️ <b>Выберите специалиста:</b>\n\n"

            keyboard_buttons = []
            for doctor in doctors[:10]:  # Ограничиваем до 10 врачей
                button_text = f"👨‍⚕️ {doctor.full_name} ({doctor.specialty})"
                callback_data = f"book_{doctor.id}"
                keyboard_buttons.append(
                    [{"text": button_text, "callback_data": callback_data}]
                )

            keyboard = {"inline_keyboard": keyboard_buttons}

            await self._send_message(chat_id, message, keyboard)

        except Exception as e:
            logger.error(f"Ошибка получения врачей: {e}")
            await self._send_message(chat_id, "❌ Ошибка получения списка врачей.")

    async def _httpx_post(self, url: str, **kwargs) -> dict:
        """HTTPX-AUDIT: async POST replacing sync requests.post."""
        async with httpx.AsyncClient() as client:
            response = await client.post(url, **kwargs)
            return response

    async def _httpx_get(self, url: str, **kwargs) -> dict:
        """HTTPX-AUDIT: async GET replacing sync requests.get."""
        async with httpx.AsyncClient() as client:
            response = await client.get(url, **kwargs)
            return response

    async def _send_message(
        self,
        chat_id: int,
        text: str,
        reply_markup: dict | None = None,
        *,
        reply_to_message_id: int | None = None,
        topic_id: int | None = None,
    ):
        """Отправка сообщения в Telegram"""
        try:
            corruption_reason = telegram_text_corruption_reason(text)
            if corruption_reason:
                logger.warning(
                    "Blocked Telegram sendMessage with corrupted text reason=%s text_length=%s",
                    corruption_reason,
                    len(str(text or "")),
                )
                return False

            if not self.bot_token:
                logger.error("Bot token не настроен")
                return False

            url = f"https://api.telegram.org/bot{self.bot_token}/sendMessage"

            data = {"chat_id": chat_id, "text": text, "parse_mode": "HTML"}
            if reply_to_message_id is not None:
                data["reply_parameters"] = {
                    "message_id": reply_to_message_id,
                    "allow_sending_without_reply": False,
                }
            if topic_id is not None:
                data["message_thread_id"] = topic_id

            if reply_markup:
                data["reply_markup"] = json.dumps(reply_markup)

            # Используем ``requests.post`` (синхронный), чтобы тесты могли
            # monkeypatch-ить ``telegram_bot.requests.post`` и подменять
            # исходящий HTTP-запрос к Telegram API.
            group_reply = chat_id < 0 and reply_to_message_id is not None
            if group_reply:
                # Only the HTTP call leaves the event loop; session work stays here.
                response = await asyncio.to_thread(
                    requests.post, url, json=data, timeout=10
                )
            else:
                response = requests.post(url, json=data, timeout=10)

            if response.status_code == 200:
                result = response.json()
                return result.get("ok", False)
            else:
                logger.error(f"Ошибка отправки сообщения: {response.status_code}")
            # A group permission failure says nothing about private preferences.
            if group_reply:
                return False
            # P1-8: detect bot blocked by user (HTTP 403)
            if response.status_code == 403 and hasattr(self, "db") and self.db:
                try:
                    chat_id = data.get("chat_id") if isinstance(data, dict) else None
                    if chat_id:
                        user = (
                            self.db.query(TelegramUser)
                            .filter(TelegramUser.chat_id == str(chat_id))
                            .first()
                        )
                        if user:
                            user.notifications_enabled = False
                            self.db.commit()
                            logger.info(
                                "Telegram user blocked bot: chat_id=%s", chat_id
                            )
                except Exception:
                    pass
                return False

        except Exception as e:
            logger.error("Ошибка отправки сообщения (%s)", type(e).__name__)
            return False

    async def send_plain_message(self, chat_id: int, text: str) -> bool:
        """Public wrapper around the raw sendMessage path.

        Mobile-contract self-test endpoint (POST /api/v1/telegram-integration/
        send-notification): sends a fixed server-side text to the caller's own
        linked chat and reports honest success/failure. Returns False on any
        send failure (corrupted text, missing token, non-200 Telegram reply).

        The underlying request path is a synchronous requests.post (up to the
        10s timeout); run it in a worker thread so an authenticated caller
        can never block the application event loop.
        """

        def _blocking_send() -> bool:
            return asyncio.run(self._send_message(chat_id, text))

        return await asyncio.to_thread(_blocking_send)

    async def _send_document(
        self,
        chat_id: int,
        filename: str,
        document_bytes: bytes,
        caption: str = "",
    ) -> tuple[bool, int | None, str | None]:
        """Send a PDF/document to Telegram without logging document contents."""
        if not self.bot_token:
            logger.error("Bot token is not configured for Telegram document send")
            return False, None, "bot_token_not_configured"

        if len(document_bytes) > MAX_TELEGRAM_DOCUMENT_BYTES:
            return False, None, "document_too_large"

        url = f"https://api.telegram.org/bot{self.bot_token}/sendDocument"
        data = {"chat_id": chat_id, "caption": caption, "parse_mode": "HTML"}
        files = {"document": (filename, document_bytes, "application/pdf")}
        try:
            # Используем ``requests.post`` (синхронный), чтобы тесты могли
            # monkeypatch-ить ``telegram_bot.requests.post`` и подменять
            # исходящий HTTP-запрос к Telegram API.
            response = requests.post(url, data=data, files=files, timeout=20)
        except requests.RequestException as exc:
            logger.warning(
                "Telegram document send request failed error_type=%s",
                type(exc).__name__,
            )
            return False, None, type(exc).__name__

        if response.status_code != 200:
            logger.warning(
                "Telegram document send failed status_code=%s",
                response.status_code,
            )
            return False, None, f"telegram_http_{response.status_code}"

        try:
            payload = response.json()
        except ValueError:
            logger.warning("Telegram document send returned invalid json")
            return False, None, "telegram_invalid_json"

        if not payload.get("ok"):
            logger.warning("Telegram document send returned not ok")
            return False, None, "telegram_api_error"

        message_id = (payload.get("result") or {}).get("message_id")
        return True, int(message_id) if message_id is not None else None, None

    async def _set_bot_commands(
        self, bot_token: str | None, payloads: list[dict[str, Any]]
    ) -> tuple[bool, str | None]:
        if not bot_token:
            logger.error(
                "Bot token is not configured for Telegram command registration"
            )
            return False, "bot_token_not_configured"

        url = f"https://api.telegram.org/bot{bot_token}/setMyCommands"
        for payload in payloads:
            try:
                # Используем ``requests.post`` (синхронный), чтобы тесты могли
                # monkeypatch-ить ``telegram_bot.requests.post`` и подменять
                # исходящий HTTP-запрос к Telegram API.
                response = requests.post(url, json=payload, timeout=10)
            except requests.RequestException as exc:
                logger.warning(
                    "Telegram command registration request failed error_type=%s",
                    type(exc).__name__,
                )
                return False, type(exc).__name__

            if response.status_code != 200:
                logger.warning(
                    "Telegram command registration failed status_code=%s",
                    response.status_code,
                )
                return False, f"telegram_http_{response.status_code}"

            try:
                result = response.json()
            except ValueError:
                logger.warning("Telegram command registration returned invalid json")
                return False, "telegram_invalid_json"

            if not result.get("ok"):
                logger.warning("Telegram command registration returned not ok")
                return False, "telegram_api_error"

        return True, None

    async def _set_chat_menu_button(
        self, bot_token: str | None, menu_button: dict[str, Any]
    ) -> tuple[bool, str | None]:
        if not bot_token:
            logger.error("Bot token is not configured for Telegram menu button setup")
            return False, "bot_token_not_configured"

        url = f"https://api.telegram.org/bot{bot_token}/setChatMenuButton"
        try:
            # Используем ``requests.post`` (синхронный), чтобы тесты могли
            # monkeypatch-ить ``telegram_bot.requests.post`` и подменять
            # исходящий HTTP-запрос к Telegram API.
            response = requests.post(url, json={"menu_button": menu_button}, timeout=10)
        except requests.RequestException as exc:
            logger.warning(
                "Telegram menu button setup request failed error_type=%s",
                type(exc).__name__,
            )
            return False, type(exc).__name__

        if response.status_code != 200:
            logger.warning(
                "Telegram menu button setup failed status_code=%s",
                response.status_code,
            )
            return False, f"telegram_http_{response.status_code}"

        try:
            result = response.json()
        except ValueError:
            logger.warning("Telegram menu button setup returned invalid json")
            return False, "telegram_invalid_json"

        if not result.get("ok"):
            logger.warning("Telegram menu button setup returned not ok")
            return False, "telegram_api_error"

        return True, None

    async def _set_bot_profile_texts(
        self, bot_token: str | None, profile_texts: list[dict[str, Any]]
    ) -> tuple[bool, str | None]:
        if not bot_token:
            logger.error("Bot token is not configured for Telegram profile setup")
            return False, "bot_token_not_configured"

        for item in profile_texts:
            method = str(item.get("method") or "").strip()
            payload = item.get("payload") or {}
            if not method or not isinstance(payload, dict):
                return False, "telegram_profile_payload_invalid"

            url = f"https://api.telegram.org/bot{bot_token}/{method}"
            try:
                # Используем ``requests.post`` (синхронный), чтобы тесты могли
                # monkeypatch-ить ``telegram_bot.requests.post`` и подменять
                # исходящий HTTP-запрос к Telegram API.
                response = requests.post(url, json=payload, timeout=10)
            except requests.RequestException as exc:
                logger.warning(
                    "Telegram profile setup request failed method=%s error_type=%s",
                    method,
                    type(exc).__name__,
                )
                return False, type(exc).__name__

            if response.status_code != 200:
                logger.warning(
                    "Telegram profile setup failed method=%s status_code=%s",
                    method,
                    response.status_code,
                )
                return False, f"telegram_http_{response.status_code}"

            try:
                result = response.json()
            except ValueError:
                logger.warning(
                    "Telegram profile setup returned invalid json method=%s", method
                )
                return False, "telegram_invalid_json"

            if not result.get("ok"):
                logger.warning(
                    "Telegram profile setup returned not ok method=%s", method
                )
                return False, "telegram_api_error"

        return True, None

    async def set_patient_bot_commands(self) -> tuple[bool, str | None]:
        """Register patient bot command menu in Telegram."""
        ok, error = await self._set_bot_commands(
            self.bot_token,
            [
                {"commands": PATIENT_BOT_COMMANDS_RU},
                # Telegram Bot API rejects "uz-Latn" here; keep app storage canonical
                # as "uz-Latn", but register the command menu with Telegram's "uz".
                {"commands": PATIENT_BOT_COMMANDS_UZ, "language_code": "uz"},
            ],
        )
        if not ok:
            return ok, error
        ok, error = await self._set_chat_menu_button(
            self.bot_token, PATIENT_BOT_MENU_BUTTON
        )
        if not ok:
            return ok, error
        return await self._set_bot_profile_texts(
            self.bot_token, PATIENT_BOT_PROFILE_TEXTS
        )

    async def set_staff_bot_commands(
        self,
        staff_bot_token: str | None,
        commands: list[dict[str, str]] | None = None,
    ) -> tuple[bool, str | None]:
        """Register read-only staff bot commands with the dedicated staff bot."""
        return await self._set_bot_commands(
            staff_bot_token,
            [{"commands": commands or STAFF_BOT_COMMANDS_DEFAULT}],
        )

    async def _answer_callback_query(self, callback_query_id: str, text: str = ""):
        """Ответ на callback запрос"""
        try:
            if not self.bot_token:
                return False

            url = f"https://api.telegram.org/bot{self.bot_token}/answerCallbackQuery"

            data = {"callback_query_id": callback_query_id, "text": text}

            response = await self._httpx_post(url, json=data, timeout=10)
            return response.status_code == 200

        except Exception as e:
            logger.error(f"Ошибка ответа на callback: {e}")
            return False

    async def _answer_inline_query(self, query_id: str, results: list[dict]):
        """Ответ на inline запрос"""
        try:
            if not self.bot_token:
                return False

            url = f"https://api.telegram.org/bot{self.bot_token}/answerInlineQuery"

            data = {"inline_query_id": query_id, "results": json.dumps(results)}

            response = await self._httpx_post(url, json=data, timeout=10)
            return response.status_code == 200

        except Exception as e:
            logger.error(f"Ошибка ответа на inline запрос: {e}")
            return False


# Глобальный экземпляр сервиса
telegram_bot_service = TelegramBotService()


async def get_telegram_bot_service() -> TelegramBotService:
    """Получить экземпляр Telegram Bot сервиса"""
    return telegram_bot_service
