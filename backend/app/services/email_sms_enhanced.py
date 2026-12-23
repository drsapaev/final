"""
Расширенный сервис для Email и SMS уведомлений
Поддержка HTML шаблонов, массовых рассылок и аналитики
"""

import asyncio
import logging
import smtplib
import ssl
from collections.abc import Callable
from datetime import datetime
from email.mime.image import MIMEImage
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from pathlib import Path
from typing import Any

import httpx
from jinja2 import FileSystemLoader
from jinja2.sandbox import SandboxedEnvironment
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.notification import NotificationTemplate
from app.services.notification_template_catalog import (
    render_email_source,
    render_sms_source,
)

logger = logging.getLogger(__name__)


def build_from_header(sender: str | None, username: str | None = None) -> str:
    """Канонический заголовок From для всех email-отправителей.

    SMTP_FROM может быть голым mailbox (no-reply@…) либо полным
    заголовком «Name <mailbox>» (формат из docs/DEPLOYMENT_GUIDE.md).
    Вторую обёртку добавлять нельзя: «Name <Name <mailbox>>» парсится
    с пустым envelope-sender, и провайдер отклоняет письмо.
    """
    value = (sender or username or "").strip()
    if "<" in value and ">" in value:
        return value
    return f"Programma Clinic <{value}>"


def _escape_html(text: str | None) -> str:
    """NOTIF-REAUDIT-28 P1-4: escape user-supplied text before interpolating
    into HTML email body (was raw f-string → XSS via <script>, <img onerror>,
    phishing <a> tags)."""
    from html import escape

    return escape(str(text or ""))


def _authorized_for_delivery(guard: Callable[[str], bool] | None, channel: str) -> bool:
    """Recheck a resource-bound recipient immediately before each provider call."""
    if guard is None:
        return True
    try:
        return guard(channel) is True
    except Exception as exc:
        logger.error(
            "Notification authorization recheck failed error_type=%s",
            type(exc).__name__,
        )
        return False


def _protected_frontend_url(path: str) -> str:
    """NOTIF-REAUDIT-28 P1-2: build a real frontend URL (was clinic.example.com).

    PR #1932 fixed this in telegram_notifications.py but NOT here — patients
    receiving email lab results got a broken link to clinic.example.com.
    """
    from app.core.config import settings as _settings

    base_url = str(
        getattr(_settings, "FRONTEND_URL", None) or "http://localhost:5173"
    ).strip()
    normalized_base = base_url.rstrip("/") or "http://localhost:5173"
    normalized_path = f"/{str(path or '').strip().lstrip('/')}"
    return f"{normalized_base}{normalized_path}"


def _protected_frontend_url(path: str) -> str:
    """NOTIF-REAUDIT-28 P1-2: build a real frontend URL (was clinic.example.com).

    PR #1932 fixed this in telegram_notifications.py but NOT here — patients
    receiving email lab results got a broken link to clinic.example.com.
    """
    from app.core.config import settings as _settings

    base_url = str(
        getattr(_settings, "FRONTEND_URL", None) or "http://localhost:5173"
    ).strip()
    normalized_base = base_url.rstrip("/") or "http://localhost:5173"
    normalized_path = f"/{str(path or '').strip().lstrip('/')}"
    return f"{normalized_base}{normalized_path}"


class EmailSMSEnhancedService:
    """Расширенный сервис для Email и SMS уведомлений"""

    def __init__(self):
        # Email настройки
        self.smtp_server = getattr(settings, "SMTP_SERVER", "smtp.gmail.com")
        self.smtp_port = getattr(settings, "SMTP_PORT", 587)
        self.smtp_username = getattr(settings, "SMTP_USERNAME", None)
        self.smtp_password = getattr(settings, "SMTP_PASSWORD", None)
        self.smtp_use_tls = getattr(settings, "SMTP_USE_TLS", True)
        self.smtp_from = getattr(settings, "SMTP_FROM", None)
        self.smtp_timeout = int(getattr(settings, "SMTP_TIMEOUT", 30) or 30)

        # SMS настройки
        self.sms_api_key = getattr(settings, "SMS_API_KEY", None)
        self.sms_api_url = getattr(settings, "SMS_API_URL", None)
        self.sms_sender = getattr(settings, "SMS_SENDER", "Clinic")

        # Шаблоны
        templates_dir = Path(__file__).resolve().parents[2] / 'templates'
        self.template_env = SandboxedEnvironment(
            loader=FileSystemLoader(str(templates_dir / 'email')), autoescape=True
        )
        # Plain-text email and SMS are not HTML: escaping would corrupt text.
        self.text_template_env = SandboxedEnvironment(  # nosec B701
            loader=FileSystemLoader(str(templates_dir / 'email')), autoescape=False
        )
        self.sms_template_env = SandboxedEnvironment(  # nosec B701
            loader=FileSystemLoader(str(templates_dir / 'sms')), autoescape=False
        )

        # Статистика
        self.stats = {
            'emails_sent': 0,
            'emails_failed': 0,
            'sms_sent': 0,
            'sms_failed': 0,
            'last_reset': datetime.now(),
        }

    async def send_email_enhanced(
        self,
        to_email: str,
        subject: str,
        template_name: str = None,
        template_data: dict[str, Any] = None,
        html_content: str = None,
        text_content: str = None,
        attachments: list[dict[str, Any]] = None,
        priority: str = "normal",
        db: Session | None = None,
    ) -> tuple[bool, str]:
        """Расширенная отправка email с поддержкой шаблонов"""
        try:
            if not all([self.smtp_username, self.smtp_password]):
                logger.warning("SMTP credentials не настроены")
                return False, "SMTP credentials не настроены"

            # Создаем сообщение
            msg = MIMEMultipart("alternative")
            msg["From"] = build_from_header(self.smtp_from, self.smtp_username)
            msg["To"] = to_email
            msg["Subject"] = subject
            msg["X-Priority"] = "1" if priority == "high" else "3"

            # Генерируем контент
            if template_name:
                rendered = await self._render_email_template(
                    template_name, template_data or {}, db=db
                )
                if rendered is None:
                    return False, "Не удалось подготовить email"
                html_content, text_content = rendered
            elif not html_content and not text_content:
                return False, "Не указан контент или шаблон"

            # Добавляем текстовую версию
            if text_content:
                text_part = MIMEText(text_content, "plain", "utf-8")
                msg.attach(text_part)

            # Добавляем HTML версию
            if html_content:
                html_part = MIMEText(html_content, "html", "utf-8")
                msg.attach(html_part)

            # Добавляем вложения.
            # A dropped attachment must fail the send: provider success must
            # never be reported for a partial message.
            if attachments:
                for attachment in attachments:
                    if not await self._add_attachment(msg, attachment):
                        self.stats["emails_failed"] += 1
                        return False, "Не удалось добавить вложение"

            # Отправляем письмо. smtplib синхронный — уводим в поток,
            # чтобы медленный/недоступный SMTP не блокировал event
            # loop; длительность операции ограничена таймаутом.
            await asyncio.to_thread(self._smtp_send_message, msg)

            self.stats['emails_sent'] += 1
            # NOTIF-REAUDIT-28 P1: PII-safe logging
            logger.info("Email sent", extra={"has_recipient": bool(to_email)})
            return True, "Email отправлен успешно"

        except Exception as e:
            self.stats['emails_failed'] += 1
            # SMTP exceptions can contain the complete message, including
            # one-time links; neither masking addresses nor echoing provider
            # text is sufficient to protect credentials.
            logger.error("Email delivery failed error_type=%s", type(e).__name__)
            return False, "Не удалось отправить email"

    def _smtp_send_message(self, msg) -> None:
        """Синхронная SMTP-отправка; вызывается через asyncio.to_thread."""
        context = ssl.create_default_context()
        with smtplib.SMTP(
            self.smtp_server, self.smtp_port, timeout=self.smtp_timeout
        ) as server:
            if self.smtp_use_tls:
                server.starttls(context=context)
            server.login(self.smtp_username, self.smtp_password)
            server.send_message(msg)

    async def send_sms_enhanced(
        self,
        phone: str,
        message: str,
        template_name: str = None,
        template_data: dict[str, Any] = None,
        sender: str = None,
        priority: str = "normal",
        db: Session | None = None,
    ) -> tuple[bool, str]:
        """Расширенная отправка SMS с поддержкой шаблонов"""
        try:
            if not all([self.sms_api_key, self.sms_api_url]):
                logger.warning("SMS API credentials не настроены")
                return False, "SMS API credentials не настроены"

            # Генерируем сообщение
            if template_name:
                rendered = await self._render_sms_template(
                    template_name, template_data or {}, db=db
                )
                if rendered is None:
                    return False, "Не удалось подготовить SMS"
                message = rendered
            elif not message:
                return False, "Не указано сообщение или шаблон"

            # Подготавливаем данные для отправки
            data = {
                "api_key": self.sms_api_key,
                "phone": self._format_phone(phone),
                "message": message,
                "sender": sender or self.sms_sender,
                "priority": priority,
            }

            # Отправляем SMS.
            # One client per request leaked pooled connections during bulk
            # sends; close it deterministically on every path.
            async with httpx.AsyncClient(timeout=30) as client:
                response = await client.post(
                    self.sms_api_url,
                    json=data,
                    headers={'Content-Type': 'application/json'},
                )
                response.raise_for_status()

            result = response.json()
            if result.get('success', False):
                self.stats['sms_sent'] += 1
                # NOTIF-REAUDIT-28 P1: PII-safe logging
                logger.info("SMS sent", extra={"has_recipient": bool(phone)})
                return True, "SMS отправлено успешно"
            else:
                self.stats['sms_failed'] += 1
                # Provider errors may echo the complete clinical message.
                logger.error("SMS delivery failed")
                return False, "Не удалось отправить SMS"

        except Exception as e:
            self.stats['sms_failed'] += 1
            logger.error("SMS delivery failed error_type=%s", type(e).__name__)
            return False, "Не удалось отправить SMS"

    async def send_bulk_email(
        self,
        recipients: list[dict[str, Any]],
        subject: str,
        template_name: str = None,
        template_data: dict[str, Any] = None,
        html_content: str = None,
        text_content: str = None,
        batch_size: int = 50,
        delay_between_batches: float = 1.0,
        db: Session | None = None,
    ) -> dict[str, Any]:
        """Массовая отправка email"""
        results = {'total': len(recipients), 'sent': 0, 'failed': 0, 'errors': []}
        # Defense in depth: invalid bounds must never turn into ValueError
        # (batch_size=0) or silently skip every recipient (negative).
        batch_size = max(1, int(batch_size))
        delay_between_batches = max(0.0, float(delay_between_batches))

        # Разбиваем на батчи
        for i in range(0, len(recipients), batch_size):
            batch = recipients[i : i + batch_size]

            # Отправляем батч
            tasks = []
            for recipient in batch:
                to_email = recipient.get('email')
                if not to_email:
                    tasks.append(self._reject_recipient('Email не указан'))
                    continue
                task = self.send_email_enhanced(
                    to_email=to_email,
                    subject=subject,
                    template_name=template_name,
                    template_data=(
                        {**template_data, **recipient} if template_data else recipient
                    ),
                    html_content=html_content,
                    text_content=text_content,
                    db=db,
                )
                tasks.append(task)

            # Ждем завершения батча
            batch_results = await asyncio.gather(*tasks, return_exceptions=True)

            # Обрабатываем результаты
            for j, result in enumerate(batch_results):
                label = batch[j].get('email') or 'получатель без email'
                if isinstance(result, Exception):
                    results['failed'] += 1
                    results['errors'].append(f'Ошибка для {label}: {str(result)}')
                elif result[0]:  # success
                    results['sent'] += 1
                else:
                    results['failed'] += 1
                    results['errors'].append(f'Ошибка для {label}: {result[1]}')

            # Задержка между батчами
            if i + batch_size < len(recipients):
                await asyncio.sleep(delay_between_batches)

        return results

    async def send_bulk_sms(
        self,
        recipients: list[dict[str, Any]],
        message: str = None,
        template_name: str = None,
        template_data: dict[str, Any] = None,
        batch_size: int = 100,
        delay_between_batches: float = 0.5,
        db: Session | None = None,
    ) -> dict[str, Any]:
        """Массовая отправка SMS"""
        results = {'total': len(recipients), 'sent': 0, 'failed': 0, 'errors': []}
        batch_size = max(1, int(batch_size))
        delay_between_batches = max(0.0, float(delay_between_batches))

        # Разбиваем на батчи
        for i in range(0, len(recipients), batch_size):
            batch = recipients[i : i + batch_size]

            # Отправляем батч
            tasks = []
            for recipient in batch:
                phone = recipient.get('phone')
                if not phone:
                    tasks.append(self._reject_recipient('Телефон не указан'))
                    continue
                task = self.send_sms_enhanced(
                    phone=phone,
                    message=message,
                    template_name=template_name,
                    template_data=(
                        {**template_data, **recipient} if template_data else recipient
                    ),
                    db=db,
                )
                tasks.append(task)

            # Ждем завершения батча
            batch_results = await asyncio.gather(*tasks, return_exceptions=True)

            # Обрабатываем результаты
            for j, result in enumerate(batch_results):
                label = batch[j].get('phone') or 'получатель без телефона'
                if isinstance(result, Exception):
                    results['failed'] += 1
                    results['errors'].append(f'Ошибка для {label}: {str(result)}')
                elif result[0]:  # success
                    results['sent'] += 1
                else:
                    results['failed'] += 1
                    results['errors'].append(f'Ошибка для {label}: {result[1]}')

            # Задержка между батчами
            if i + batch_size < len(recipients):
                await asyncio.sleep(delay_between_batches)

        return results

    @staticmethod
    async def _reject_recipient(message: str) -> tuple[bool, str]:
        """Per-recipient failure without a provider call (missing contact)."""
        return False, message

    async def send_appointment_reminder_enhanced(
        self,
        patient_data: dict[str, Any],
        appointment_data: dict[str, Any],
        channels: list[str] = None,
        template_data: dict[str, Any] = None,
        delivery_guard: Callable[[str], bool] | None = None,
        db: Session | None = None,
    ) -> dict[str, Any]:
        """Расширенное напоминание о записи"""
        if channels is None:
            channels = ['email', 'sms']

        results = {
            'patient_id': patient_data.get('id'),
            'appointment_id': appointment_data.get('id'),
            'channels': {},
            'success': True,
        }

        # Подготавливаем данные для шаблона
        # Resource notifications use DB-owned data only. Arbitrary caller
        # variables must not replace any part of a patient-facing message.
        template_data = {}
        template_data.update(
            {
                'patient_name': patient_data.get('full_name', 'Пациент'),
                'patient_phone': patient_data.get('phone', ''),
                'patient_email': patient_data.get('email', ''),
                'doctor_name': appointment_data.get('doctor_name', 'Врач'),
                'specialty': appointment_data.get('specialty', 'Специалист'),
                'appointment_date': appointment_data.get('date', ''),
                'appointment_time': appointment_data.get('time', ''),
                'cabinet': appointment_data.get('cabinet', 'Уточните в регистратуре'),
                'clinic_name': 'Programma Clinic',
                'clinic_address': 'г. Ташкент, ул. Медицинская, 15',
                'clinic_phone': '+998 71 123-45-67',
            }
        )

        # Отправляем по каналам
        for channel in dict.fromkeys(channels):
            if channel in {'email', 'sms'} and patient_data.get(
                'email' if channel == 'email' else 'phone'
            ):
                if not _authorized_for_delivery(delivery_guard, channel):
                    results['channels'][channel] = {
                        'success': False,
                        'message': 'Данные изменились',
                        'attempted': False,
                    }
                    continue
            if channel == 'email' and patient_data.get('email'):
                success, message = await self.send_email_enhanced(
                    to_email=patient_data['email'],
                    subject=f"Напоминание о записи - {template_data['appointment_date']}",
                    template_name='appointment_reminder',
                    template_data=template_data,
                    db=db,
                )
                results['channels']['email'] = {
                    'success': success,
                    'message': message,
                    'attempted': True,
                }

            elif channel == 'sms' and patient_data.get('phone'):
                success, message = await self.send_sms_enhanced(
                    phone=patient_data['phone'],
                    message='',
                    template_name='appointment_reminder_sms',
                    template_data=template_data,
                    db=db,
                )
                results['channels']['sms'] = {
                    'success': success,
                    'message': message,
                    'attempted': True,
                }

            else:
                results['channels'][channel] = {
                    'success': False,
                    'message': 'Канал недоступен',
                    'attempted': False,
                }

        # Определяем общий успех
        results['success'] = bool(results['channels']) and all(
            result.get('success', False) for result in results['channels'].values()
        )

        return results

    async def send_lab_results_enhanced(
        self,
        patient_data: dict[str, Any],
        lab_data: dict[str, Any],
        channels: list[str] = None,
        template_data: dict[str, Any] = None,
        delivery_guard: Callable[[str], bool] | None = None,
        db: Session | None = None,
    ) -> dict[str, Any]:
        """Расширенная отправка результатов анализов"""
        if channels is None:
            channels = ['email', 'sms']

        results = {
            'patient_id': patient_data.get('id'),
            'lab_results_id': lab_data.get('id'),
            'channels': {},
            'success': True,
        }

        # Подготавливаем данные для шаблона
        template_data = {}
        template_data.update(
            {
                'patient_name': patient_data.get('full_name', 'Пациент'),
                'patient_phone': patient_data.get('phone', ''),
                'patient_email': patient_data.get('email', ''),
                'test_type': lab_data.get('test_type', 'Лабораторное исследование'),
                'collection_date': lab_data.get('collection_date', ''),
                'ready_date': datetime.now().strftime('%d.%m.%Y'),
                'has_abnormalities': lab_data.get('has_abnormalities', False),
                # NOTIF-REAUDIT-28 P1-2: real URL (was clinic.example.com)
                'download_link': _protected_frontend_url('/patient/lab-results'),
                'clinic_name': 'Programma Clinic',
                'clinic_phone': '+998 71 123-45-67',
            }
        )

        # Отправляем по каналам
        for channel in dict.fromkeys(channels):
            if channel in {'email', 'sms'} and patient_data.get(
                'email' if channel == 'email' else 'phone'
            ):
                if not _authorized_for_delivery(delivery_guard, channel):
                    results['channels'][channel] = {
                        'success': False,
                        'message': 'Данные изменились',
                        'attempted': False,
                    }
                    continue
            if channel == 'email' and patient_data.get('email'):
                success, message = await self.send_email_enhanced(
                    to_email=patient_data['email'],
                    subject=f"Результаты анализов готовы - {template_data['ready_date']}",
                    template_name='lab_results_ready',
                    template_data=template_data,
                    db=db,
                )
                results['channels']['email'] = {
                    'success': success,
                    'message': message,
                    'attempted': True,
                }

            elif channel == 'sms' and patient_data.get('phone'):
                success, message = await self.send_sms_enhanced(
                    phone=patient_data['phone'],
                    message='',
                    template_name='lab_results_ready_sms',
                    template_data=template_data,
                    db=db,
                )
                results['channels']['sms'] = {
                    'success': success,
                    'message': message,
                    'attempted': True,
                }

            else:
                results['channels'][channel] = {
                    'success': False,
                    'message': 'Канал недоступен',
                    'attempted': False,
                }

        # Определяем общий успех
        results['success'] = bool(results['channels']) and all(
            result.get('success', False) for result in results['channels'].values()
        )

        return results

    async def send_payment_confirmation_enhanced(
        self,
        patient_data: dict[str, Any],
        payment_data: dict[str, Any],
        channels: list[str] = None,
        template_data: dict[str, Any] = None,
        delivery_guard: Callable[[str], bool] | None = None,
        db: Session | None = None,
    ) -> dict[str, Any]:
        """Расширенное подтверждение платежа"""
        if channels is None:
            channels = ['email', 'sms']

        results = {
            'patient_id': patient_data.get('id'),
            'payment_id': payment_data.get('id'),
            'channels': {},
            'success': True,
        }

        # Подготавливаем данные для шаблона
        template_data = {}
        template_data.update(
            {
                'patient_name': patient_data.get('full_name', 'Пациент'),
                'patient_phone': patient_data.get('phone', ''),
                'patient_email': patient_data.get('email', ''),
                'amount': payment_data.get('amount', 0),
                'currency': payment_data.get('currency', 'UZS'),
                'formatted_amount': f"{payment_data.get('amount', 0):,.2f} {payment_data.get('currency', 'UZS')}",
                'payment_method': payment_data.get('payment_method', 'Карта'),
                'payment_date': payment_data.get('payment_date') or 'Дата не указана',
                'transaction_id': payment_data.get('transaction_id', ''),
                'receipt_link': _protected_frontend_url('/patient/payments'),
                'clinic_name': 'Programma Clinic',
                'clinic_phone': '+998 71 123-45-67',
            }
        )

        # Отправляем по каналам
        for channel in dict.fromkeys(channels):
            if channel in {'email', 'sms'} and patient_data.get(
                'email' if channel == 'email' else 'phone'
            ):
                if not _authorized_for_delivery(delivery_guard, channel):
                    results['channels'][channel] = {
                        'success': False,
                        'message': 'Данные изменились',
                        'attempted': False,
                    }
                    continue
            if channel == 'email' and patient_data.get('email'):
                success, message = await self.send_email_enhanced(
                    to_email=patient_data['email'],
                    subject=f"Подтверждение платежа - {template_data['formatted_amount']}",
                    template_name='payment_confirmation',
                    template_data=template_data,
                    db=db,
                )
                results['channels']['email'] = {
                    'success': success,
                    'message': message,
                    'attempted': True,
                }

            elif channel == 'sms' and patient_data.get('phone'):
                success, message = await self.send_sms_enhanced(
                    phone=patient_data['phone'],
                    message='',
                    template_name='payment_confirmation_sms',
                    template_data=template_data,
                    db=db,
                )
                results['channels']['sms'] = {
                    'success': success,
                    'message': message,
                    'attempted': True,
                }

            else:
                results['channels'][channel] = {
                    'success': False,
                    'message': 'Канал недоступен',
                    'attempted': False,
                }

        # Определяем общий успех
        results['success'] = bool(results['channels']) and all(
            result.get('success', False) for result in results['channels'].values()
        )

        return results

    @staticmethod
    def _active_db_template(
        db: Session, template_name: str, channel: str
    ) -> NotificationTemplate | None:
        return (
            db.query(NotificationTemplate)
            .filter(
                NotificationTemplate.name == template_name,
                NotificationTemplate.channel == channel,
                NotificationTemplate.is_active.is_(True),
            )
            .order_by(
                NotificationTemplate.updated_at.desc(),
                NotificationTemplate.id.desc(),
            )
            .first()
        )

    async def _render_email_template(
        self,
        template_name: str,
        template_data: dict[str, Any],
        *,
        db: Session | None = None,
    ) -> tuple[str | None, str] | None:
        """Render an email template from the DB catalogue or the file loader."""
        if db is not None:
            try:
                db_template = self._active_db_template(db, template_name, "email")
            except Exception as exc:
                # A DB outage must not block the built-in resource templates;
                # the file loader remains the availability fallback.
                logger.warning(
                    "Email template DB lookup failed error_type=%s",
                    type(exc).__name__,
                )
            else:
                if db_template is not None:
                    try:
                        return render_email_source(db_template.template, template_data)
                    except Exception as exc:
                        # A stored template exists and is authoritative: do not
                        # silently send different file content instead.
                        logger.error(
                            "Email DB template rendering failed error_type=%s",
                            type(exc).__name__,
                        )
                        return None
        try:
            # HTML шаблон
            html_template = self.template_env.get_template(f"{template_name}.html")
            html_content = html_template.render(**template_data)

            # Текстовый шаблон
            text_template = self.text_template_env.get_template(f"{template_name}.txt")
            text_content = text_template.render(**template_data)

            return html_content, text_content
        except Exception as e:
            logger.error(
                "Email template rendering failed error_type=%s", type(e).__name__
            )
            return None

    async def _render_sms_template(
        self,
        template_name: str,
        template_data: dict[str, Any],
        *,
        db: Session | None = None,
    ) -> str | None:
        """Render an SMS template from the DB catalogue or the file loader."""
        if db is not None:
            try:
                db_template = self._active_db_template(db, template_name, "sms")
            except Exception as exc:
                logger.warning(
                    "SMS template DB lookup failed error_type=%s",
                    type(exc).__name__,
                )
            else:
                if db_template is not None:
                    try:
                        return render_sms_source(db_template.template, template_data)
                    except Exception as exc:
                        logger.error(
                            "SMS DB template rendering failed error_type=%s",
                            type(exc).__name__,
                        )
                        return None
        try:
            template = self.sms_template_env.get_template(f"{template_name}.txt")
            return template.render(**template_data)
        except Exception as e:
            logger.error(
                "SMS template rendering failed error_type=%s", type(e).__name__
            )
            return None

    def _format_phone(self, phone: str) -> str:
        """Форматирование номера телефона"""
        # Убираем все нецифровые символы
        phone = ''.join(filter(str.isdigit, phone))

        # Добавляем код страны если нужно
        if phone.startswith('998'):
            return f"+{phone}"
        elif phone.startswith('9') and len(phone) == 9:
            return f"+998{phone}"
        elif not phone.startswith('+'):
            return f"+{phone}"

        return phone

    async def _add_attachment(
        self, msg: MIMEMultipart, attachment: dict[str, Any]
    ) -> bool:
        """Attach one image; return False when the send must not proceed."""
        try:
            if attachment.get('type') != 'image':
                logger.warning('Email attachment type is not supported')
                return False
            # SECURITY (CodeQL py/path-injection #448): accept only a bare
            # filename, then resolve it and require it to stay directly in the
            # working directory. This is the documented realpath + prefix
            # guard; combined with the schema validator
            # (SendCustomEmailRequest._validate_attachments), it blocks path
            # traversal via attachment['path'].
            import os

            raw_path = attachment.get('path')
            if not isinstance(raw_path, str) or not raw_path:
                logger.warning('Email image attachment has no usable path')
                return False
            safe_name = os.path.basename(raw_path)
            if not safe_name or safe_name != raw_path:
                logger.warning('Email attachment path rejected (traversal attempt)')
                return False
            base_dir = os.path.realpath(os.getcwd())
            safe_path = os.path.realpath(os.path.join(base_dir, safe_name))
            if not safe_path.startswith(base_dir + os.sep):
                logger.warning('Email attachment path rejected (outside workdir)')
                return False
            with open(safe_path, 'rb') as f:
                img_data = f.read()
            image = MIMEImage(img_data)
            image.add_header(
                'Content-Disposition',
                f'attachment; filename={attachment["filename"]}',
            )
            msg.attach(image)
            return True
        except Exception as e:
            logger.error('Email attachment failed error_type=%s', type(e).__name__)
            return False

    def _get_basic_email_template(self, data: dict[str, Any]) -> tuple[str, str]:
        """Базовый HTML шаблон email"""
        html = f"""
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="utf-8">
            <title>Programma Clinic</title>
        </head>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333;">
            <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
                <h2 style="color: #2c5aa0;">Programma Clinic</h2>
                <p>Здравствуйте, {data.get('patient_name', 'Пациент')}!</p>
                <p>{data.get('message', 'Уведомление от клиники')}</p>
                <hr style="margin: 20px 0;">
                <p style="font-size: 12px; color: #666;">
                    Programma Clinic<br>
                    г. Ташкент, ул. Медицинская, 15<br>
                    Телефон: +998 71 123-45-67
                </p>
            </div>
        </body>
        </html>
        """

        text = f"""
        Programma Clinic

        Здравствуйте, {data.get('patient_name', 'Пациент')}!

        {data.get('message', 'Уведомление от клиники')}

        ---
        Programma Clinic
        г. Ташкент, ул. Медицинская, 15
        Телефон: +998 71 123-45-67
        """

        return html, text

    def _get_basic_sms_template(self, data: dict[str, Any]) -> str:
        """Базовый SMS шаблон"""
        return f"Programma Clinic: {data.get('message', 'Уведомление от клиники')}"

    def get_statistics(self) -> dict[str, Any]:
        """Получение статистики отправки"""
        return {
            **self.stats,
            'email_success_rate': (
                self.stats['emails_sent']
                / (self.stats['emails_sent'] + self.stats['emails_failed'])
                * 100
                if (self.stats['emails_sent'] + self.stats['emails_failed']) > 0
                else 0
            ),
            'sms_success_rate': (
                self.stats['sms_sent']
                / (self.stats['sms_sent'] + self.stats['sms_failed'])
                * 100
                if (self.stats['sms_sent'] + self.stats['sms_failed']) > 0
                else 0
            ),
        }

    def reset_statistics(self):
        """Сброс статистики"""
        self.stats = {
            'emails_sent': 0,
            'emails_failed': 0,
            'sms_sent': 0,
            'sms_failed': 0,
            'last_reset': datetime.now(),
        }


# Глобальный экземпляр сервиса
email_sms_enhanced_service = EmailSMSEnhancedService()


def get_email_sms_enhanced_service() -> EmailSMSEnhancedService:
    """Получить экземпляр расширенного Email/SMS сервиса"""
    return email_sms_enhanced_service
