"""Channels mixin for NotificationSenderService.

Split from notifications.py.
"""
from __future__ import annotations

import ssl
from dataclasses import dataclass

from app.core.pii_masker import mask_pii_text
from app.core.prometheus import record_notification_outcome
from app.crud import user as crud_user
from app.services.email_sms_enhanced import build_from_header
from app.services.fcm_service import is_unregistered_token_response
from app.services.notifications_pkg._base import (
    UTC,
    Any,
    MIMEMultipart,
    MIMEText,
    NotificationHistoryCreate,
    NotificationSenderMixinBase,
    Session,
    User,
    crud_notification_history,
    datetime,
    get_notification_ws_manager,
    httpx,
    logger,
    smtplib,
)
from app.services.notifications_pkg._helpers import (
    _normalize_notification_event_type,  # noqa: F401
)


@dataclass
class PushOutcome:
    """Per-call diagnostics. An inbox write and an FCM receipt are independent."""

    inbox_saved: bool = False
    fcm_status: str = "skipped"


class ChannelsMixin(NotificationSenderMixinBase):
    """Channels methods for NotificationSenderService."""

    @property
    def email_configured(self) -> bool:
        return bool(self.smtp_username and self.smtp_password)

    async def send_email(
        self, to_email: str, subject: str, body: str, html_body: str | None = None
    ) -> bool:
        """Отправка email уведомления"""
        if not self.email_configured:
            record_notification_outcome("email", "skipped")
            logger.warning("SMTP credentials не настроены")
            return False

        import asyncio
        loop = asyncio.get_event_loop()
        record_notification_outcome("email", "attempted")
        sent = await loop.run_in_executor(
            None, self._send_email_sync, to_email, subject, body, html_body
        )
        record_notification_outcome("email", "accepted" if sent else "unknown")
        return sent


    def _send_email_sync(
        self, to_email: str, subject: str, body: str, html_body: str | None = None
    ) -> bool:
        """Синхронная отправка email (для запуска в executor)"""
        try:
            msg = MIMEMultipart("alternative")
            msg["From"] = build_from_header(self.smtp_from, self.smtp_username)
            msg["To"] = to_email
            msg["Subject"] = subject

            # Добавляем текстовую версию
            text_part = MIMEText(body, "plain", "utf-8")
            msg.attach(text_part)

            # Добавляем HTML версию, если есть
            if html_body:
                html_part = MIMEText(html_body, "html", "utf-8")
                msg.attach(html_part)

            server = smtplib.SMTP(self.smtp_server, self.smtp_port)
            server.starttls(context=ssl.create_default_context())
            server.login(self.smtp_username, self.smtp_password)

            # Отправляем письмо
            server.send_message(msg)
            server.quit()

            # NOTIF-REAUDIT-28 P1: PII-safe logging
            logger.info("Email sent", extra={"has_recipient": bool(to_email)})
            return True

        except Exception as e:
            # PII: исключения SMTP цитируют адрес получателя (#2803)
            logger.error(
                "Ошибка отправки email: %s",
                mask_pii_text(str(e)),
            )
            return False


    async def send_telegram(self, message: str, chat_id: str | None = None) -> bool:
        """Отправка уведомления в Telegram"""
        if not self.telegram_bot_token:
            logger.warning("Telegram bot token не настроен")
            return False

        if not chat_id:
            logger.info("Telegram notification skipped: linked recipient chat required")
            return False

        try:
            url = f"https://api.telegram.org/bot{self.telegram_bot_token}/sendMessage"
            data = {"chat_id": chat_id, "text": message, "parse_mode": "HTML"}

            record_notification_outcome("telegram", "attempted")
            async with httpx.AsyncClient() as client:
                response = await client.post(url, data=data, timeout=10)
                response.raise_for_status()

            # NOTIF-REAUDIT-28 P1: PII-safe logging
            logger.info("Telegram notification sent", extra={"has_chat_id": bool(chat_id)})
            record_notification_outcome("telegram", "accepted")
            return True

        except httpx.HTTPStatusError as exc:
            record_notification_outcome("telegram", "failed")
            logger.warning(
                "Telegram delivery failed",
                extra={"status_code": exc.response.status_code},
            )
            return False
        except httpx.RequestError as exc:
            record_notification_outcome("telegram", "unknown")
            logger.warning(
                "Telegram request failed",
                extra={"error_type": type(exc).__name__},
            )
            return False
        except Exception as exc:
            record_notification_outcome("telegram", "unknown")
            logger.error(
                "Telegram delivery failed",
                extra={"error_type": type(exc).__name__},
            )
            return False


    async def send_sms(self, phone: str, message: str) -> bool:
        """Отправка SMS уведомления"""
        try:
            from app.services.sms_providers import get_sms_manager


            sms_manager = get_sms_manager()
            record_notification_outcome("sms", "attempted")
            response = await sms_manager.send_sms(phone, message)
            record_notification_outcome("sms", "accepted" if response.success else "unknown")

            if response.success:
                # NOTIF-REAUDIT-28 P1: PII-safe logging
                logger.info("SMS sent", extra={"provider": getattr(response, "provider", "unknown")})
                return True
            else:
                # Provider errors may echo the phone or complete SMS body,
                # including a PWA capability. Never log provider-supplied text.
                logger.warning("SMS delivery failed")
                return False

        except Exception as exc:
            record_notification_outcome("sms", "unknown")
            logger.warning("SMS dispatch failed (%s)", type(exc).__name__)
            return False


    @staticmethod
    def _private_android(user: User) -> bool:
        device_info = getattr(user, "device_info", None)
        return (
            getattr(user, "device_type", None) == "android"
            and isinstance(device_info, dict)
            and device_info.get("notification_mode") == "data_only_v1"
        )

    async def _send_mobile_delivery(
        self, *, db: Session, user: User, delivery_id: str, notification_type: str,
        title: str, message: str, data: dict[str, Any] | None = None,
        preference_event_type: str | None = None, outcome: PushOutcome | None = None,
        subject_schema_pin=None, subject_before_send=None,
    ) -> None:
        """Try FCM once for an existing inbox row without creating another delivery."""
        device_token = user.device_token
        if not (
            device_token and user.push_notifications_enabled and self.fcm_service.active
            and self._channel_opted_in(
                db=db, user_id=user.id, channel="push",
                event_type=preference_event_type or notification_type,
            )
        ):
            record_notification_outcome("fcm", "skipped")
            return
        private = self._private_android(user)
        user_id = user.id
        recipient_type = "patient" if (user.role or "").lower() == "patient" else "user"
        if subject_before_send is not None and not subject_before_send():
            return
        if outcome is not None:
            outcome.fcm_status = "unknown"
        record_notification_outcome("fcm", "attempted")
        # The Android app rechecks visibility in the authenticated inbox.
        # Never give the OS clinical text to show on a locked device.
        try:
            result = await self.fcm_service.send_notification(
                device_token=device_token, title="" if private else title,
                body="" if private else message,
                data={"type": "notification", "delivery_id": delivery_id} if private else data or {},
                **({"data_only": True} if private else {}),
            )
        except Exception as exc:
            logger.warning("FCM response unavailable (%s)", type(exc).__name__)
            result = None
        accepted = bool(result and result.success)
        unregistered = result is not None and is_unregistered_token_response(result)
        status = "unknown"
        if accepted:
            status = "accepted"
        elif unregistered or (subject_schema_pin is None and getattr(result, "error_code", None)):
            status = "failed"
        record_notification_outcome("fcm", status)
        if outcome is not None:
            outcome.fcm_status = status
        # Restore trusted visibility after each provider call or DB commit.
        if subject_schema_pin is not None and not subject_schema_pin():
            return
        if unregistered:
            crud_user.clear_device_token_if_unchanged(
                db, user_id=user_id, expected_token=device_token
            )
            if subject_schema_pin is not None and not subject_schema_pin():
                return
        try:
            crud_notification_history.create(db, obj_in=NotificationHistoryCreate(
                recipient_type=recipient_type, recipient_id=user_id,
                recipient_contact="mobile_app", notification_type=notification_type,
                notification_metadata={"delivery_id": delivery_id}, channel="mobile",
                subject=None if private else title, content="notification" if private else message,
                status="sent" if accepted else status,
            ))
        except Exception as exc:
            logger.error("Failed to save notification history", extra={"error_type": type(exc).__name__})

    async def send_push(
        self,
        user_id: int,
        title: str,
        message: str,
        data: dict[str, Any] | None = None,
        db: Session | None = None,
        subject_after_commit=None,
        subject_schema_pin=None,
        subject_before_send=None,
        subject_preference_event_type: str | None = None,
        intent_id: str | None = None,
        outcome: PushOutcome | None = None,
    ) -> bool:
        """Отправка Push-уведомления (Mobile + WebSocket)"""
        try:
            notification_type = _normalize_notification_event_type(
                data.get("type") if data else None,
                fallback="notification",
            )
            platform_payload = {
                "type": notification_type,
                "title": title,
                "message": message,
                "data": data or {},
                "timestamp": datetime.now(UTC).isoformat(),
            }

            if db:
                if subject_after_commit is not None and not subject_after_commit():
                    return False
                user = db.query(User).filter(User.id == user_id).first()
                if not user:
                    logger.warning("Push target user not found")
                    return False

                platform_service = self._platform_service(db)
                delivery_options = {}
                created_ids: set[str] = set()
                if intent_id is not None:
                    delivery_options["correlation_id"] = intent_id
                    delivery_options["created_ids"] = created_ids
                if subject_after_commit is not None:
                    delivery_options["subject_after_commit"] = subject_after_commit
                if subject_before_send is not None:
                    delivery_options["subject_before_send"] = subject_before_send
                delivery = await platform_service.record_delivery_for_user(
                    user=user,
                    event_type=notification_type,
                    title=title,
                    message=message,
                    source_module="notifications",
                    recipient_type="patient" if (user.role or "").lower() == "patient" else "user",
                    payload_snapshot={
                        "title": title,
                        "message": message,
                        "metadata": data or {},
                    },
                    transport_type=notification_type,
                    **delivery_options,
                )
                if delivery is None:
                    return False
                if outcome is not None:
                    outcome.inbox_saved = True
                if intent_id is not None and not created_ids:
                    return True
                await self._send_mobile_delivery(
                    db=db, user=user, delivery_id=delivery.delivery_id,
                    notification_type=notification_type, title=title, message=message, data=data,
                    outcome=outcome, preference_event_type=subject_preference_event_type,
                    subject_schema_pin=subject_schema_pin, subject_before_send=subject_before_send,
                )
            else:
                try:
                    ws_manager = get_notification_ws_manager()
                    await ws_manager.send_json(platform_payload, user_id)
                except Exception as ws_e:
                    logger.warning(
                        "Failed to send WebSocket notification without DB",
                        extra={
                            "error_type": type(ws_e).__name__,
                        },
                    )

            return True
        except Exception as e:
            logger.error(
                "Push notification delivery failed",
                extra={
                    "error_type": type(e).__name__,
                },
            )
            return False


