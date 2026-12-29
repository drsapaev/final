from __future__ import annotations

from typing import Any

import requests  # noqa: F401

from app.api.v1.endpoints.admin_telegram._helpers import *  # noqa
from app.api.v1.endpoints.admin_telegram._helpers import (
    _build_staff_bot_status,
    _build_telegram_ai_approval_status,
)  # noqa: F401
from app.api.v1.endpoints.admin_telegram._staff_actions import (  # noqa: F401  # noqa: F401
    TelegramWebhookRequest,
    _fetch_telegram_webhook_info,
    _get_configured_bot_token,
    _get_configured_bot_username,
    _get_configured_staff_bot_token,
    _get_staff_bot_token_runtime_status,
    _sanitize_telegram_webhook_info,
    _staff_bot_read_only_command_payload,
    raise_admin_telegram_error,
    webhook_info_error_response,
)
from app.schemas.clinic import ClinicSettingsUpdate
from app.schemas.notifications import UpdateTelegramSettingsRequest
from app.services.telegram_token_store import (
    TokenStoreError,
    clear_patient_bot_token,
    resolve_patient_bot_token,
    store_patient_bot_token,
)


@router.get("/telegram/settings", response_model=dict[str, Any])
def get_telegram_settings(
    db: Session = Depends(get_db), current_user: User = Depends(require_roles("Admin"))
):
    """Получить настройки Telegram"""
    try:
        telegram_settings = crud_clinic.get_settings_by_category(db, "telegram")

        result = {
            "bot_token": "",
            "webhook_url": "",
            "admin_chat_ids": [],
            "notifications_enabled": True,
            "appointment_reminders": True,
            "lab_results_notifications": True,
            "payment_notifications": True,
            "default_language": "ru",
            "supported_languages": ["ru", "uz-Latn"],
        }

        # Применяем сохраненные настройки
        for setting in telegram_settings:
            if setting.key in result:
                result[setting.key] = setting.value

        # PR-2: the canonical token store is telegram_configs (encrypted at
        # write); legacy clinic-settings rows still surface via the loop above.
        if not result["bot_token"] and resolve_patient_bot_token(db):
            result["bot_token"] = "***скрыт***"

        # Скрываем токен бота в ответе
        if result["bot_token"]:
            result["bot_token_masked"] = "***скрыт***"
            result["bot_token"] = "***скрыт***"

        return result
    except Exception as e:
        raise_admin_telegram_error(
            "settings-read",
            "Ошибка получения настроек Telegram",
            e,
        )


@router.put("/telegram/settings", response_model=dict[str, Any])
def update_telegram_settings(
    settings: UpdateTelegramSettingsRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Обновить настройки Telegram"""
    try:
        # P0-6 FIX: Pydantic model validates + types all fields.
        # TG-AUDIT-28 P0-5: фильтруем masked bot_token placeholder.
        # GET /telegram/settings возвращает bot_token как "***скрыт***";
        # фронтенд отправляет его обратно при Save; без фильтра backend
        # записал бы masked значение в DB → бот ломается.
        settings_dict = settings.model_dump(exclude_none=True)
        bt = settings_dict.get("bot_token")
        if bt and isinstance(bt, str) and "***" in bt:
            settings_dict = {k: v for k, v in settings_dict.items() if k != "bot_token"}

        # PR-2: bot_token never lands in clinic_settings plaintext — it is
        # routed through the SSOT store into telegram_configs (encrypted at
        # write). Masked placeholders are filtered out above.
        bot_token_stored = False
        bot_token_cleared = False
        if "bot_token" in settings_dict:
            token_value = settings_dict.pop("bot_token")
            if isinstance(token_value, str) and token_value.strip():
                # commit=False: update_settings_batch below commits the
                # token, its audit event and the remaining settings in ONE
                # transaction (codex round 2).
                try:
                    store_patient_bot_token(
                        db,
                        token_value,
                        actor_user_id=current_user.id,
                        commit=False,
                    )
                except TokenStoreError as exc:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=str(exc),
                    ) from exc
                bot_token_stored = True
            elif isinstance(token_value, str):
                # PR-2 round 4: an explicitly emptied field revokes the
                # stored credential (masked placeholders are filtered out
                # above and never reach this branch).
                clear_patient_bot_token(db, actor_user_id=current_user.id, commit=False)
                bot_token_cleared = True

        # Обновляем настройки в категории "telegram"
        updated_settings = crud_clinic.update_settings_batch(
            db, "telegram", settings_dict, current_user.id
        )

        # PR-2 (round 5): with TELEGRAM_BOT_TOKEN still configured in the
        # environment, a cleared database credential does NOT stop the bot —
        # the resolver keeps serving the environment token. Report that
        # honestly instead of claiming a full revocation.
        environment_fallback_active = False
        if bot_token_cleared:
            environment_fallback_active = resolve_patient_bot_token(db) is not None

        return {
            "success": True,
            "message": "Настройки Telegram обновлены",
            "updated_count": len(updated_settings),
            "bot_token_stored": bot_token_stored,
            "bot_token_cleared": bot_token_cleared,
            "environment_fallback_active": environment_fallback_active,
        }
    except HTTPException:
        raise
    except Exception as e:
        raise_admin_telegram_error(
            "settings-update",
            "Ошибка обновления настроек Telegram",
            e,
        )


@router.post("/telegram/test-bot", response_model=dict[str, Any])
def test_telegram_bot(
    db: Session = Depends(get_db), current_user: User = Depends(require_roles("Admin"))
):
    """Тестировать подключение к Telegram боту"""
    try:
        # Получаем токен бота
        bot_token = _get_configured_bot_token(db)
        if not bot_token:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST, detail="Токен бота не настроен"
            )

        # Тестируем подключение к API Telegram
        response = httpx.get(
            f"https://api.telegram.org/bot{bot_token}/getMe", timeout=10
        )

        if response.status_code == 200:
            bot_info = response.json()
            if bot_info.get("ok"):
                bot_data = bot_info["result"]

                # Сохраняем информацию о боте
                crud_clinic.update_settings_batch(
                    db,
                    "telegram",
                    {
                        "bot_username": bot_data.get("username"),
                        "bot_name": bot_data.get("first_name"),
                    },
                    current_user.id,
                )
                # PR-2: bot_token goes through the SSOT store (encrypted at
                # write); non-secret fields stay on the regular crud path.
                # commit=False: update_telegram_config below commits the
                # pending token write together with its own fields.
                store_patient_bot_token(
                    db, bot_token, actor_user_id=current_user.id, commit=False
                )
                crud_telegram.update_telegram_config(
                    db,
                    {
                        "bot_username": bot_data.get("username"),
                        "bot_name": bot_data.get("first_name"),
                        "active": True,
                    },
                )

                return {
                    "success": True,
                    "message": "Подключение к боту успешно",
                    "bot_info": {
                        "id": bot_data.get("id"),
                        "username": bot_data.get("username"),
                        "first_name": bot_data.get("first_name"),
                        "can_join_groups": bot_data.get("can_join_groups"),
                        "can_read_all_group_messages": bot_data.get(
                            "can_read_all_group_messages"
                        ),
                    },
                }
            else:
                raise Exception(f"Ошибка API Telegram: {bot_info.get('description')}")
        else:
            raise Exception(f"HTTP {response.status_code}: {response.text}")

    except requests.RequestException as e:
        raise_admin_telegram_error(
            "test-bot-request",
            "Ошибка подключения к Telegram API",
            e,
            status.HTTP_400_BAD_REQUEST,
        )
    except HTTPException:
        raise
    except Exception as e:
        raise_admin_telegram_error(
            "test-bot",
            "Ошибка тестирования бота",
            e,
        )


@router.post("/telegram/register-patient-commands", response_model=dict[str, Any])
async def register_patient_bot_commands(
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Register patient bot commands in Telegram via the configured bot token."""
    try:
        bot_token = _get_configured_bot_token(db)
        if not bot_token:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Bot token is not configured",
            )

        bot_service = await get_telegram_bot_service()
        bot_service.bot_token = bot_token
        ok, error = await bot_service.set_patient_bot_commands()
        if not ok:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail={
                    "message": "Telegram patient bot commands were not registered",
                    "error": error,
                },
            )

        return {
            "success": True,
            "message": (
                "Telegram patient bot commands, menu button, and profile texts "
                "registered"
            ),
            "registered_languages": ["ru", "uz"],
            "menu_button": PATIENT_BOT_MENU_BUTTON,
            "profile_texts": PATIENT_BOT_PROFILE_TEXTS,
            "commands": {
                "ru": PATIENT_BOT_COMMANDS_RU,
                "uz": PATIENT_BOT_COMMANDS_UZ,
            },
        }
    except HTTPException:
        raise
    except Exception as e:
        raise_admin_telegram_error(
            "register-patient-commands",
            "Telegram patient bot command registration failed",
            e,
        )


@router.post("/telegram/register-staff-commands", response_model=dict[str, Any])
async def register_staff_bot_commands(
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Register read-only staff bot commands with a dedicated staff bot token."""
    try:
        patient_bot_token = _get_configured_bot_token(db)
        token_status = _get_staff_bot_token_runtime_status(
            db, patient_bot_token=patient_bot_token
        )
        staff_bot_token = _get_configured_staff_bot_token(
            db, patient_bot_token=patient_bot_token
        )
        if not staff_bot_token or not token_status.get("ready"):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={
                    "message": "Dedicated staff bot token is not configured",
                    "source": token_status.get("source"),
                    "source_key": token_status.get("source_key"),
                    "patient_bot_token_reused": bool(
                        token_status.get("patient_bot_token_reused")
                    ),
                },
            )

        commands = _staff_bot_read_only_command_payload()
        # Resolve via package namespace so monkeypatch takes effect.
        from app.api.v1.endpoints.admin_telegram import (
            get_telegram_bot_service as _get_telegram_bot_service,
        )

        bot_service = await _get_telegram_bot_service()
        ok, error = await bot_service.set_staff_bot_commands(
            staff_bot_token, commands=commands
        )
        if not ok:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail={
                    "message": "Telegram staff bot commands were not registered",
                    "error": error,
                },
            )

        return {
            "success": True,
            "message": "Telegram staff bot read-only commands registered",
            "registered_commands": [item["command"] for item in commands],
            "state_changing_commands_registered": False,
            "token_returned_to_frontend": False,
        }
    except HTTPException:
        raise
    except Exception as e:
        raise_admin_telegram_error(
            "register-staff-commands",
            "Telegram staff bot command registration failed",
            e,
        )


def _restore_previous_remote_webhook(
    bot_token: str,
    webhook_url: str | None,
    secret_token: str | None,
) -> None:
    """Best-effort compensation after a failed DB persistence.

    The remote registration already holds the new secret; restoring the
    previous URL/secret keeps Telegram and the DB consistent when the DB
    write fails afterwards.
    """
    try:
        if webhook_url:
            payload: dict[str, str] = {"url": webhook_url}
            if secret_token:
                payload["secret_token"] = secret_token
            response = httpx.post(
                f"https://api.telegram.org/bot{bot_token}/setWebhook",
                json=payload,
                timeout=10,
            )
            if response.status_code != 200 or not response.json().get("ok"):
                raise RuntimeError("Telegram rejected the compensating setWebhook")
        else:
            response = httpx.post(
                f"https://api.telegram.org/bot{bot_token}/deleteWebhook",
                timeout=10,
            )
            if response.status_code != 200 or not response.json().get("ok"):
                raise RuntimeError("Telegram rejected the compensating deleteWebhook")
    except Exception as exc:
        logger.critical(
            "Telegram webhook compensation failed error_type=%s; manual reconciliation required",
            type(exc).__name__,
        )


@router.post("/telegram/set-webhook", response_model=dict[str, Any])
def set_telegram_webhook(
    payload: TelegramWebhookRequest | None = Body(default=None),
    webhook_url: str | None = Query(default=None),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_roles("Admin")),
):
    """Установить webhook для Telegram бота"""
    try:
        selected_webhook_url = (payload.webhook_url if payload else None) or webhook_url
        if not selected_webhook_url:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="webhook_url is required",
            )

        # Получаем токен бота
        bot_token = _get_configured_bot_token(db)
        if not bot_token:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST, detail="Токен бота не настроен"
            )

        previous_config = crud_telegram.get_telegram_config(db)
        previous_webhook_url = previous_config.webhook_url if previous_config else None
        previous_webhook_secret = (
            previous_config.webhook_secret if previous_config else None
        )

        secret_token = secrets.token_urlsafe(32)

        # Устанавливаем webhook
        response = httpx.post(
            f"https://api.telegram.org/bot{bot_token}/setWebhook",
            json={"url": selected_webhook_url, "secret_token": secret_token},
            timeout=10,
        )

        if response.status_code == 200:
            result = response.json()
            if result.get("ok"):
                try:
                    # Сохраняем URL webhook
                    crud_clinic.update_setting(
                        db,
                        "webhook_url",
                        ClinicSettingsUpdate(value=selected_webhook_url),
                        current_user.id,
                    )
                    # PR-2: bot_token via the SSOT store (encrypted at write);
                    # webhook fields stay on the regular crud path.
                    # commit=False: the config update/create below commits the
                    # pending token write together with webhook fields.
                    store_patient_bot_token(
                        db, bot_token, actor_user_id=current_user.id, commit=False
                    )
                    config_payload = {
                        "bot_username": _get_configured_bot_username(db),
                        "webhook_url": selected_webhook_url,
                        "webhook_secret": secret_token,
                        "active": True,
                    }
                    if crud_telegram.get_telegram_config(db):
                        crud_telegram.update_telegram_config(db, config_payload)
                    else:
                        crud_telegram.create_telegram_config(db, config_payload)
                except Exception:
                    # NOTIFYTGWEBHOOKROT-BE-001: the remote webhook already
                    # expects the new secret; a failed DB write must not leave
                    # Telegram and the DB permanently disagreeing.
                    db.rollback()
                    _restore_previous_remote_webhook(
                        bot_token,
                        previous_webhook_url,
                        previous_webhook_secret,
                    )
                    raise

                return {
                    "success": True,
                    "message": "Webhook установлен успешно",
                    "webhook_url": selected_webhook_url,
                    "webhook_secret_configured": True,
                }
            else:
                raise Exception(
                    f"Ошибка установки webhook: {result.get('description')}"
                )
        else:
            raise Exception(f"HTTP {response.status_code}: {response.text}")

    except requests.RequestException as e:
        raise_admin_telegram_error(
            "set-webhook-request",
            "Ошибка установки webhook",
            e,
            status.HTTP_400_BAD_REQUEST,
        )
    except HTTPException:
        raise
    except Exception as e:
        raise_admin_telegram_error(
            "set-webhook",
            "Ошибка установки webhook",
            e,
        )


@router.get("/telegram/webhook-info", response_model=dict[str, Any])
def get_telegram_webhook_info(
    db: Session = Depends(get_db), current_user: User = Depends(require_roles("Admin"))
):
    """Получить информацию о webhook"""
    try:
        # Получаем токен бота
        bot_token = _get_configured_bot_token(db)
        if not bot_token:
            return {"webhook_set": False, "message": "Токен бота не настроен"}

        # Получаем информацию о webhook.
        # Используем ``requests.get`` (а не ``httpx.get``), чтобы позволить
        # тестам monkeypatch-ить ``admin_telegram.requests.get`` и подменять
        # исходящий HTTP-запрос к Telegram API.
        response = requests.get(
            f"https://api.telegram.org/bot{bot_token}/getWebhookInfo", timeout=10
        )

        if response.status_code == 200:
            result = response.json()
            if result.get("ok"):
                webhook_info = result["result"]
                return {
                    "webhook_set": bool(webhook_info.get("url")),
                    "webhook_info": _sanitize_telegram_webhook_info(webhook_info),
                }
            else:
                raise Exception(f"Ошибка API: {result.get('description')}")
        else:
            raise Exception(f"HTTP {response.status_code}")

    except requests.RequestException as e:
        return webhook_info_error_response(
            "webhook-info-request",
            "Ошибка подключения",
            e,
        )
    except Exception as e:
        return webhook_info_error_response(
            "webhook-info",
            "Ошибка получения информации о webhook",
            e,
        )


# ===================== ШАБЛОНЫ СООБЩЕНИЙ =====================


@router.get("/telegram/integration-status", response_model=dict[str, Any])
def get_telegram_integration_status(
    db: Session = Depends(get_db), current_user: User = Depends(require_roles("Admin"))
):
    """Return app-facing Telegram integration status without exposing secrets."""
    try:
        config = crud_telegram.get_telegram_config(db)
        bot_token = _get_configured_bot_token(db)
        bot_username = _get_configured_bot_username(db)
        staff_bot_token_status = _get_staff_bot_token_runtime_status(
            db, patient_bot_token=bot_token
        )
        telegram_users = crud_telegram.get_telegram_users(
            db, active_only=False, limit=100000
        )
        linked_users = [user for user in telegram_users if user.patient_id]

        webhook_info = None
        webhook_error = None
        if bot_token:
            try:
                webhook_info = _fetch_telegram_webhook_info(bot_token)
            except requests.RequestException as exc:
                webhook_error = "Telegram API unavailable"
                logger.warning(
                    "Admin Telegram integration status request failed error_type=%s",
                    type(exc).__name__,
                )
            except Exception as exc:
                webhook_error = "Telegram webhook status unavailable"
                logger.warning(
                    "Admin Telegram integration status failed error_type=%s",
                    type(exc).__name__,
                )

        webhook_set = bool(webhook_info and webhook_info.get("url"))
        from app.api.v1.endpoints.telegram_webhook._helpers import (
            _telegram_patient_frontend_url,
        )

        patient_mini_app_ready = bool(bot_token and _telegram_patient_frontend_url())
        webhook_url = (
            webhook_info.get("url")
            if webhook_info
            else getattr(config, "webhook_url", None)
        )

        return {
            "configured": bool(bot_token),
            "active": bool(getattr(config, "active", False) or bot_token),
            "bot_username": bot_username,
            "mode": "webhook" if webhook_set else "polling",
            "polling_ready": bool(bot_token and not webhook_set),
            "polling_command": "python -m app.scripts.telegram_polling_worker",
            "polling_task_name": "KosmedTelegramPollingWorker",
            "webhook_set": webhook_set,
            "webhook_url": webhook_url,
            "webhook_error": webhook_error,
            "pending_update_count": (
                webhook_info.get("pending_update_count") if webhook_info else None
            ),
            "qr_linking_enabled": bool(bot_username),
            "contact_linking_enabled": bool(bot_token),
            "linked_users": len(linked_users),
            "total_users": len(telegram_users),
            "supported_functions": [
                "ticket_qr_link",
                "contact_phone_link",
                "patient_queue",
                "patient_payments_debt",
                "patient_payments_mini_app_entry",
                "patient_status",
                "patient_language_notification_settings",
                "patient_results_mini_app_entry",
                "staff_link_start_token_handler",
                "telegram_ai_approval_notifications",
                "telegram_ai_approval_outcome_capture",
            ],
            "planned_functions": [
                "dedicated_staff_bot_token_readiness_contract",
                "staff_read_only_menu_contract",
                "staff_role_menu_enablement_status",
                "staff_role_linking_contract",
                "staff_role_linking_runtime",
                "staff_link_token_validation_contract",
                "staff_link_token_validation_runtime_helper",
                "staff_link_token_storage_migration_contract",
                "staff_server_side_authorization_contract",
                "staff_command_registration_contract",
                "staff_state_change_confirmation_contract",
                "staff_audit_logging_contract",
                "staff_role_menus",
                "staff_action_confirmations",
                "staff_audit_logging",
                "admin_notifications",
            ],
            "ai_approval": _build_telegram_ai_approval_status(),
            "patient_bot": {
                "version": "v1",
                "transport": "polling" if not webhook_set else "webhook",
                "supported_languages": [
                    {"code": "ru", "label": "Русский"},
                    {"code": "uz-Latn", "label": "O'zbekcha"},
                ],
                "default_language": "ru",
                "onboarding": "language_choice_then_contact_link",
                "commands": [
                    {
                        "command": f"/{command['command']}",
                        "label": command["description"],
                    }
                    for command in PATIENT_BOT_COMMANDS_RU
                ],
                "features": [
                    {
                        "key": "ticket_qr_link",
                        "label": "Привязка через QR чека",
                        "enabled": bool(bot_username),
                    },
                    {
                        "key": "contact_phone_link",
                        "label": "Привязка через номер телефона",
                        "enabled": bool(bot_token),
                    },
                    {
                        "key": "patient_booking_entrypoint",
                        "label": "Параметры записи в защищённом Mini App",
                        "enabled": patient_mini_app_ready,
                        "contract": PATIENT_BOOKING_ENTRY_CONTRACT,
                    },
                    {
                        "key": "patient_services_menu",
                        "label": "Видимая карта функций бота",
                        "enabled": bool(bot_token),
                    },
                    {
                        "key": "patient_queue",
                        "label": "Очередь пациента на сегодня",
                        "enabled": bool(bot_token),
                    },
                    {
                        "key": "patient_visits",
                        "label": "Мои визиты без медицинских деталей",
                        "enabled": bool(bot_token),
                    },
                    {
                        "key": "patient_payments_debt",
                        "label": "Оплаты и долг по визиту",
                        "enabled": bool(bot_token),
                    },
                    {
                        "key": "patient_payments_mini_app_entry",
                        "label": "Защищенный раздел оплат пациента",
                        "enabled": patient_mini_app_ready,
                        "contract": PATIENT_PAYMENT_ENTRY_CONTRACT,
                    },
                    {
                        "key": "patient_mini_app_manifest",
                        "label": "Mini App manifest пациента",
                        "enabled": bool(bot_token),
                        "contract": PATIENT_MINI_APP_MANIFEST_CONTRACT,
                    },
                    {
                        "key": "lab_results_pdf",
                        "label": "PDF-результаты в чате",
                        "enabled": False,
                    },
                    {
                        "key": "patient_results_mini_app_entry",
                        "label": "Результаты в защищённом Mini App",
                        "enabled": patient_mini_app_ready,
                    },
                    {
                        "key": "patient_forms_entrypoint",
                        "label": "Анкеты пациента в защищенном Mini App",
                        "enabled": patient_mini_app_ready,
                        "contract": PATIENT_FORMS_ENTRY_CONTRACT,
                    },
                    {
                        "key": "patient_documents_placeholder",
                        "label": "Полный архив документов и чеков пока не подключен",
                        "enabled": False,
                    },
                    {
                        "key": "doctor_schedule_entrypoint",
                        "label": "Параметры записи к врачу",
                        "enabled": patient_mini_app_ready,
                        "contract": PATIENT_BOOKING_ENTRY_CONTRACT,
                    },
                    {
                        "key": "patient_cabinet_entrypoint",
                        "label": "Защищенная сводка кабинета пациента",
                        "enabled": patient_mini_app_ready,
                        "contract": {
                            "contract_version": "patient-cabinet-entrypoint-v1",
                            "route": f"{PATIENT_MINI_APP_ENTRY_ROUTE}?section=cabinet",
                            "auth": "telegram_init_data_or_short_lived_entry_token",
                            "scope": "linked_patient",
                            "contains_medical_documents": False,
                        },
                    },
                    {
                        "key": "patient_language_notification_settings",
                        "label": "Настройки языка и уведомлений",
                        "enabled": bool(bot_token),
                    },
                    {
                        "key": "patient_support_contact",
                        "label": "Безопасная связь с клиникой",
                        "enabled": bool(bot_token),
                    },
                    {
                        "key": "staff_entrypoint",
                        "label": "Вход сотрудника по персональной ссылке",
                        "enabled": bool(staff_bot_token_status.get("ready")),
                    },
                ],
                "results_delivery": "protected_mini_app",
                "max_pdf_reports_per_request": 0,
            },
            "staff_bot": _build_staff_bot_status(webhook_set, staff_bot_token_status),
            "transition_path": (
                "Set webhook when a public HTTPS backend URL is available; "
                "stop polling before webhook is enabled."
            ),
        }
    except Exception as e:
        raise_admin_telegram_error(
            "integration-status",
            "Ошибка получения статуса Telegram интеграции",
            e,
        )
