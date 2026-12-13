"""
Telegram Bot API endpoints

P0-6 FIX (ENDPOINT-VALIDATION-AUDIT):
Previously these endpoints accepted `notification_data: dict[str, Any]`,
`reminder_data: dict[str, Any]`, `lab_data: dict[str, Any]`, and
`webhook_data: dict[str, str]` with no validation. Replaced with typed
Pydantic request models from app.schemas.notifications.
"""

import hmac
import json
import logging
import secrets
from json import JSONDecodeError
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session

from ....api.deps import get_db, require_roles
from ....core.roles import DOCTOR_FAMILY_GATE_ROLES
from ....crud import telegram_config as crud_telegram
from ....models.telegram_config import TelegramConfig
from ....models.user import User
from ....schemas.notifications import (
    SendAppointmentReminderRequest,
    SendLabNotificationRequest,
    SendTelegramNotificationRequest,
    SetWebhookRequest,
)
from ....services.telegram.bot import telegram_bot
from ....services.telegram_delivery_authorization import (
    TelegramDeliveryError,
    appointment_payload,
    authorize_appointment,
    authorize_generic_chat,
    authorize_lab_result,
    lab_payload,
)

logger = logging.getLogger(__name__)

router = APIRouter()
WEBHOOK_SECRET_HEADER = "x-telegram-bot-api-secret-token"
INTERNAL_ERROR_DETAIL = "Internal server error"
MAX_TELEGRAM_WEBHOOK_BODY_BYTES = 256 * 1024
_PATIENT_DELIVERY_RESPONSES = {
    400: {
        "model": TelegramDeliveryError,
        "description": "Missing or ambiguous resource identifier",
    },
    403: {
        "model": TelegramDeliveryError,
        "description": "Staff role is not authorized",
    },
    404: {
        "model": TelegramDeliveryError,
        "description": "Recipient or authorized resource is unavailable",
    },
    409: {
        "model": TelegramDeliveryError,
        "description": "The clinical resource is not ready",
    },
    502: {
        "model": TelegramDeliveryError,
        "description": "Telegram did not confirm delivery",
    },
    503: {"model": TelegramDeliveryError, "description": "Telegram is unavailable"},
}


async def _require_enabled_patient_bot(db: Session) -> None:
    await telegram_bot.refresh_from_canonical_store(db)
    if not telegram_bot.bot:
        raise HTTPException(status_code=503, detail="Telegram bot not configured")
    config = db.query(TelegramConfig).populate_existing().first()
    if config is not None and not config.active:
        raise HTTPException(status_code=503, detail="Telegram bot is disabled")


async def _read_telegram_webhook_json(request: Request) -> dict[str, Any]:
    chunks: list[bytes] = []
    total_size = 0

    async for chunk in request.stream():
        total_size += len(chunk)
        if total_size > MAX_TELEGRAM_WEBHOOK_BODY_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail="Telegram webhook payload is too large",
            )
        chunks.append(chunk)

    try:
        update_data = json.loads(b"".join(chunks).decode("utf-8") or "{}")
    except (JSONDecodeError, UnicodeDecodeError) as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid Telegram webhook JSON",
        ) from exc

    if not isinstance(update_data, dict):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Telegram webhook JSON must be an object",
        )

    return update_data


def _validate_webhook_secret(request: Request, db: Session) -> None:
    config = crud_telegram.get_telegram_config(db)
    expected_secret = getattr(config, "webhook_secret", None)
    if not expected_secret:
        logger.error(
            "Telegram bot webhook rejected because webhook secret is not configured"
        )
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Telegram webhook secret is not configured",
        )

    received_secret = request.headers.get(WEBHOOK_SECRET_HEADER)
    if not hmac.compare_digest(received_secret or "", expected_secret or ""):
        logger.warning("Telegram webhook rejected due to invalid secret token")
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Invalid Telegram webhook secret",
        )


@router.post("/webhook", response_model=dict[str, Any])
async def telegram_webhook(request: Request, db: Session = Depends(get_db)):
    """Webhook для получения обновлений от Telegram"""
    try:
        await telegram_bot.refresh_from_canonical_store(db)
        if not telegram_bot.bot:
            raise HTTPException(status_code=503, detail="Telegram bot not configured")

        _validate_webhook_secret(request, db)

        # Получаем JSON данные
        update_data = await _read_telegram_webhook_json(request)

        # Обрабатываем обновление через aiogram
        from aiogram.types import Update

        update = Update.model_validate(update_data)

        # Передаем обновление диспетчеру
        await telegram_bot.dp.feed_update(telegram_bot.bot, update)

        return JSONResponse({"status": "ok"})

    except HTTPException:
        raise
    except Exception as e:
        logger.exception(
            "Telegram webhook error",
            extra={"error_class": e.__class__.__name__},
        )
        return JSONResponse(
            {"status": "error", "message": INTERNAL_ERROR_DETAIL},
            status_code=500,
        )


async def _restore_previous_webhook(
    webhook_url: str | None, secret_token: str | None
) -> None:
    """Best-effort compensation after a failed DB persistence.

    The remote registration already holds the new secret; restoring the
    previous URL/secret keeps Telegram and the DB consistent when the DB
    write fails afterwards.
    """
    try:
        if webhook_url:
            restored = await telegram_bot.setup_webhook(
                webhook_url, secret_token=secret_token
            )
        else:
            restored = await telegram_bot.remove_webhook()
    except Exception as exc:
        logger.critical(
            "Telegram webhook compensation failed error_type=%s; manual reconciliation required",
            type(exc).__name__,
        )
        return
    if not restored:
        logger.critical(
            "Telegram webhook compensation was rejected; manual reconciliation required"
        )


@router.post("/set-webhook", response_model=dict[str, Any])
async def set_telegram_webhook(
    webhook_data: SetWebhookRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Установка webhook URL для Telegram бота"""
    try:
        await telegram_bot.refresh_from_canonical_store(db)
        if not telegram_bot.bot:
            raise HTTPException(status_code=503, detail="Telegram bot not configured")

        webhook_url = webhook_data.webhook_url
        # Validation (URL format) already done by Pydantic

        config = crud_telegram.get_telegram_config(db)
        previous_webhook_url = config.webhook_url if config else None
        previous_webhook_secret = config.webhook_secret if config else None

        secret_token = secrets.token_urlsafe(32)
        success = await telegram_bot.setup_webhook(
            webhook_url, secret_token=secret_token
        )

        if success:
            try:
                if config:
                    crud_telegram.update_telegram_config(
                        db,
                        {
                            "webhook_url": webhook_url,
                            "webhook_secret": secret_token,
                        },
                    )
                else:
                    crud_telegram.create_telegram_config(
                        db,
                        {
                            "webhook_url": webhook_url,
                            "webhook_secret": secret_token,
                        },
                    )
            except Exception:
                # NOTIFYTGWEBHOOKROT-BE-001: the remote webhook already
                # expects the new secret; a failed DB write must not leave
                # Telegram and the DB permanently disagreeing.
                db.rollback()
                await _restore_previous_webhook(
                    previous_webhook_url, previous_webhook_secret
                )
                raise
            return {"status": "success", "message": "Webhook установлен"}
        else:
            raise HTTPException(status_code=500, detail="Не удалось установить webhook")

    except HTTPException:
        raise
    except Exception as e:
        logger.exception(
            "Set Telegram webhook error",
            extra={"error_class": e.__class__.__name__},
        )
        raise HTTPException(status_code=500, detail=INTERNAL_ERROR_DETAIL)


@router.delete("/webhook", response_model=dict[str, Any])
async def remove_telegram_webhook(
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Удаление webhook для Telegram бота"""
    try:
        if not telegram_bot.bot:
            raise HTTPException(status_code=503, detail="Telegram bot not configured")

        success = await telegram_bot.remove_webhook()

        if success:
            config = crud_telegram.get_telegram_config(db)
            if config:
                crud_telegram.update_telegram_config(
                    db,
                    {
                        "webhook_url": None,
                        "webhook_secret": None,
                    },
                )
            return {"status": "success", "message": "Webhook удален"}
        else:
            raise HTTPException(status_code=500, detail="Не удалось удалить webhook")

    except HTTPException:
        raise
    except Exception as e:
        logger.exception(
            "Remove Telegram webhook error",
            extra={"error_class": e.__class__.__name__},
        )
        raise HTTPException(status_code=500, detail=INTERNAL_ERROR_DETAIL)


@router.get("/info", response_model=dict[str, Any])
async def get_bot_info(current_user: User = Depends(require_roles("Admin"))):
    """Получение информации о боте"""
    try:
        if not telegram_bot.bot:
            return {
                "status": "disabled",
                "message": "Telegram bot not configured. Set TELEGRAM_BOT_TOKEN.",
            }

        # Получаем информацию о боте
        bot_info = await telegram_bot.bot.get_me()
        webhook_info = await telegram_bot.bot.get_webhook_info()

        return {
            "status": "active",
            "bot": {
                "id": bot_info.id,
                "username": bot_info.username,
                "first_name": bot_info.first_name,
                "can_join_groups": bot_info.can_join_groups,
                "can_read_all_group_messages": bot_info.can_read_all_group_messages,
                "supports_inline_queries": bot_info.supports_inline_queries,
            },
            "webhook": {
                "url": webhook_info.url,
                "has_custom_certificate": webhook_info.has_custom_certificate,
                "pending_update_count": webhook_info.pending_update_count,
                "last_error_date": webhook_info.last_error_date,
                "last_error_message": webhook_info.last_error_message,
                "max_connections": webhook_info.max_connections,
                "allowed_updates": webhook_info.allowed_updates,
            },
        }

    except HTTPException:
        raise
    except Exception as e:
        logger.exception(
            "Get Telegram bot info error",
            extra={"error_class": e.__class__.__name__},
        )
        raise HTTPException(status_code=500, detail=INTERNAL_ERROR_DETAIL)


@router.post(
    "/send-notification",
    response_model=dict[str, Any],
    responses=_PATIENT_DELIVERY_RESPONSES,
)
async def send_telegram_notification(
    notification_data: SendTelegramNotificationRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Отправка уведомления через Telegram бота"""
    try:
        await _require_enabled_patient_bot(db)

        user_id = notification_data.user_id
        message = notification_data.message
        # Arbitrary text cannot be classified as appointment, lab, or other
        # content. Require both category opt-ins as well as global consent.
        authorize_generic_chat(
            db, current_user, user_id, "unclassified_telegram_message"
        )
        # Validation already done by Pydantic

        success = await telegram_bot.send_notification(user_id, message)

        if success:
            return {"status": "success", "message": "Уведомление отправлено"}
        else:
            raise HTTPException(
                status_code=500, detail="Не удалось отправить уведомление"
            )

    except HTTPException:
        raise
    except Exception as e:
        logger.error("Send Telegram notification error error_type=%s", type(e).__name__)
        raise HTTPException(status_code=500, detail=INTERNAL_ERROR_DETAIL)


@router.post(
    "/send-appointment-reminder",
    response_model=dict[str, Any],
    responses=_PATIENT_DELIVERY_RESPONSES,
)
async def send_appointment_reminder(
    reminder_data: SendAppointmentReminderRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(
        require_roles("Admin", "Registrar", *DOCTOR_FAMILY_GATE_ROLES)
    ),
):
    """Отправка напоминания о визите"""
    try:
        await _require_enabled_patient_bot(db)

        appointment, _, link = authorize_appointment(
            db,
            current_user,
            reminder_data.appointment.model_dump(exclude_none=True),
            chat_id=reminder_data.user_id,
        )
        payload = appointment_payload(db, appointment)
        payload.update(
            telegram_link_id=link.id, patient_link_epoch=link.patient_link_epoch
        )
        # Revocation after authorization can race the external Telegram send;
        # the signed callback independently rechecks the live link and consent.
        sent = await telegram_bot.send_appointment_reminder(link.chat_id, payload)
        if not sent:
            raise HTTPException(status_code=502, detail="Telegram delivery failed")

        return {"status": "success", "message": "Напоминание отправлено"}

    except HTTPException:
        raise
    except Exception as e:
        logger.error("Send Telegram reminder error error_type=%s", type(e).__name__)
        raise HTTPException(status_code=500, detail=INTERNAL_ERROR_DETAIL)


@router.post(
    "/send-lab-notification",
    response_model=dict[str, Any],
    responses=_PATIENT_DELIVERY_RESPONSES,
)
async def send_lab_results_notification(
    lab_data: SendLabNotificationRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(
        require_roles("Admin", "Lab", *DOCTOR_FAMILY_GATE_ROLES)
    ),
):
    """Уведомление о готовности результатов анализов"""
    try:
        await _require_enabled_patient_bot(db)

        result, _, _, link = authorize_lab_result(
            db,
            current_user,
            lab_data.results.model_dump(exclude_none=True),
            chat_id=lab_data.user_id,
        )
        # As with appointment delivery, authorization and the external send
        # cannot be atomic: revocation may commit while Telegram is in flight.
        sent = await telegram_bot.send_lab_results_ready(
            link.chat_id, lab_payload(result)
        )
        if not sent:
            raise HTTPException(status_code=502, detail="Telegram delivery failed")

        return {"status": "success", "message": "Уведомление о результатах отправлено"}

    except HTTPException:
        raise
    except Exception as e:
        logger.error(
            "Send Telegram lab notification error error_type=%s", type(e).__name__
        )
        raise HTTPException(status_code=500, detail=INTERNAL_ERROR_DETAIL)


@router.get("/stats", response_model=dict[str, Any])
async def get_telegram_stats(current_user: User = Depends(require_roles("Admin"))):
    """Статистика Telegram бота"""
    try:
        if not telegram_bot.bot:
            return {"status": "disabled", "stats": None}

        # В реальном приложении здесь будет запрос к БД
        # для получения статистики использования бота
        stats = {
            "total_users": 0,  # Общее количество пользователей бота
            "active_users_today": 0,  # Активные пользователи сегодня
            "messages_sent_today": 0,  # Отправлено сообщений сегодня
            "notifications_sent": 0,  # Отправлено уведомлений
            "queue_registrations": 0,  # Записи в очередь через бота
            "last_activity": None,  # Последняя активность
        }

        return {"status": "active", "stats": stats}

    except HTTPException:
        raise
    except Exception as e:
        logger.exception(
            "Get Telegram stats error",
            extra={"error_class": e.__class__.__name__},
        )
        raise HTTPException(status_code=500, detail=INTERNAL_ERROR_DETAIL)
