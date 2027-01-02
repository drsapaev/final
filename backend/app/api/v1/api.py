# app/api/v1/api.py
from __future__ import annotations

import logging

from fastapi import APIRouter

from app.api.v1.endpoints import (
    activation as activation_ep,
)
from app.api.v1.endpoints import (
    admin_ai,
    admin_appointments,
    admin_clinic,
    admin_departments,
    admin_display,
    admin_doctors,
    admin_finance,
    admin_providers,
    admin_public_booking_calendar,
    admin_public_booking_settings,
    admin_public_site_media,
    admin_stats,
    admin_telegram,
    advanced_analytics,
    ai,
    ai_analytics,
    ai_chat,
    ai_cost_analytics,
    ai_gateway,
    ai_integration,
    ai_tracking,
    analytics,
    analytics_export,
    analytics_kpi,
    analytics_predictive,
    analytics_visualization,
    api_documentation,
    appointment_flow,
    appointments,
    audit,
    auth,
    authentication,
    billing,
    cardio,
    cashier,
    clinic_management,
    clinic_wizard,
    cloud_printing,
    dental,
    departments,
    derma,
    diagnostic_study,
    discount_benefits,
    display_websocket,
    docs,
    doctor_info,
    doctor_integration,
    doctor_templates,
    dynamic_pricing,
    email_sms_enhanced,
    emr_ai,
    emr_ai_enhanced,
    emr_export,
    emr_lab_integration,
    emr_templates,
    emr_v2,
    emr_versioning_enhanced,
    emr_workspace,
    fcm_notifications,
    feature_flags,
    file_system,
    file_test,
    file_upload_json,
    file_upload_simple,
    force_majeure,
    global_search,
    group_permissions,
    lab_clinical_configurations,
    lab_critical_communication,
    lab_equipment_integrations,
    lab_imports,
    lab_reporting,
    lab_specimens,
    lab_worklist,
    medical_equipment,
    messages,
    mobile_api,
    mobile_api_extended,
    notification_websocket,
    notifications,
    nurse_serving,
    nurse_workplace,
    observability,
    online_queue_new,
    password_reset,
    patient_access,
    patient_activation_admin,
    patient_portal,
    patients,
    payment_reconciliation,
    payment_settings,
    # payment_webhook,  # DEPRECATED — legacy webhook router
    payments,
    phone_verification,
    phrase_suggest,
    print_api,
    print_templates,
    public_booking_requests,
    public_site,
    public_site_analytics,
    push_devices,
    qr_queue,
    queue_auto_close,
    queue_cabinet_management,
    queue_limits,
    queue_position,
    queue_reorder,
    queues,
    registrar_batch,
    registrar_integration,
    registrar_notifications,
    registrar_wizard,
    reports,
    roles,
    schedule,
    services,
    setup,
    sms_providers,
    specialized_panels,
    system_management,
    telegram_bot,
    telegram_bot_management,
    telegram_integration,
    telegram_notifications,
    telegram_webhook,
    telegram_webhook_enhanced,
    telemetry,
    two_factor_auth,
    two_factor_devices,
    two_factor_sms_email,
    user_data_transfer,
    user_management,
    utils,
    visits,
    wait_time_analytics,
    webhooks,
    websocket_auth,
)
from app.api.v1.endpoints import (
    board as board_ep,
)
from app.api.v1.endpoints import (
    health as health_ep,
)
from app.api.v1.endpoints import (
    settings as settings_ep,
)
from app.api.v1.endpoints.admin_security import (
    router as admin_security_router,  # M5.6/M5.8/M5.9/M5.10
)
from app.api.v1.endpoints.migration_management import (
    router as migration_management_router,
)
from app.api.v1.endpoints.morning_assignment import router as morning_assignment_router
from app.api.v1.endpoints.payment_webhooks import router as payment_webhooks_router
from app.api.v1.endpoints.queue import router as queue_router
from app.api.v1.endpoints.section_templates import router as section_templates_router
from app.api.v1.endpoints.security_management import (
    router as security_management_router,
)
from app.api.v1.endpoints.visit_confirmation import router as visit_confirmation_router
from app.api.v1.endpoints.webauthn import router as webauthn_router  # M4-P1-4
from app.ws import cashier_ws

try:
    from app.api.v1.endpoints import mcp
except ImportError:
    mcp = None

logger = logging.getLogger(__name__)

# AUTH-REAUDIT-28/PAY-REAUDIT-28: mount visit_payments router (was missing)
from app.api.v1.endpoints import visit_payments as visit_payments_ep

api_router = APIRouter()

# Keep these disjoint, high-traffic paths ahead of the large clinical
# routers. FastAPI walks included routers in registration order.
api_router.include_router(health_ep.router, tags=["health"])
api_router.include_router(cashier.router, prefix="/cashier", tags=["cashier"])
api_router.include_router(activation_ep.router, tags=["activation"])

# Auth (/login, /me и т.д.)
api_router.include_router(auth.router, prefix="/auth", tags=["auth"])

# Legacy simple/minimal auth routers were deleted in PR #1942; the
# ENABLE_FALLBACK_AUTH flag now only gates the legacy /auth/login and
# /auth/json-login endpoints inside auth.py itself.
# Phase 1 PR-C1: JWT patient portal self-service (cabinet summary, booking,
# read-only forms). Reuses the Mini App service layer; identity = JWT patient.
# Included BEFORE patients.router: static paths (/patients/forms,
# /patients/booking) must win over GET /patients/{patient_id}.
api_router.include_router(patient_portal.router, prefix="/patients", tags=["patients"])
api_router.include_router(patients.router, prefix="/patients", tags=["patients"])
api_router.include_router(visits.router, prefix="/visits", tags=["visits"])
api_router.include_router(services.router, prefix="/services")
api_router.include_router(
    public_site.router, prefix="/public-site", tags=["public-site"]
)
api_router.include_router(public_site_analytics.router, tags=["public-site-analytics"])
api_router.include_router(
    public_booking_requests.router,
    prefix="/admin/public-booking-requests",
    tags=["public-booking-requests"],
)
api_router.include_router(
    departments.router, prefix="/departments", tags=["departments"]
)
api_router.include_router(payments.router, prefix="/payments", tags=["payments"])
api_router.include_router(
    payment_webhooks_router, prefix="/payments/webhook", tags=["payment-webhooks"]
)
# PAY-REAUDIT-28 P0-2: mount visit_payments router (was unreachable)
api_router.include_router(visit_payments_ep.router, tags=["visit-payments"])

# Эндпоинты подтверждения визитов (публичные, без авторизации)
api_router.include_router(visit_confirmation_router, tags=["visit-confirmation"])

# Mobile-contract alias (Android client): GET /api/v1/visits/{visit_id}.
# MUST stay AFTER visit_confirmation_router: the static /visits/info/{token}
# route has to keep winning over this parametric alias by registration order.
api_router.include_router(visits.alias_router, tags=["visits-mobile-alias"])

# M4-P1-4: WebAuthn/Passkey endpoints (alternative patient auth)
api_router.include_router(webauthn_router, tags=["webauthn"])

# M5.6/M5.8/M5.9/M5.10: Admin security endpoints (dashboard, compliance, secrets, backup)
api_router.include_router(admin_security_router, tags=["admin-security"])

# Эндпоинты утренней сборки (админ/регистратор)
api_router.include_router(morning_assignment_router, tags=["morning-assignment"])

# Эндпоинты управления безопасностью (только админ)
api_router.include_router(security_management_router, tags=["security-management"])

# Эндпоинты управления миграциями (только админ)
api_router.include_router(migration_management_router, tags=["migration-management"])
# Эндпоинты управления фича-флагами
api_router.include_router(feature_flags.router, tags=["feature-flags"])
# NURSE-V2 N2-2 (owner design-GO 2026-09-19): nurse workplace
# assignment admin contract (create/read/deactivate).
api_router.include_router(nurse_workplace.router, tags=["nurse-workplace-assignments"])
# NURSE-V2 N2-3 (owner GO 2026-09-20): the assignment-scoped nurse
# serving plane (workplaces / station board / call-next / start /
# service executions / no-show / incomplete).
api_router.include_router(nurse_serving.router, tags=["nurse-serving"])
# Эндпоинты QR очередей (основной роутер для queue)
api_router.include_router(qr_queue.router, prefix="/queue", tags=["qr-queue"])
# Эндпоинты лимитов очередей
api_router.include_router(queue_limits.router, prefix="/admin", tags=["queue-limits"])
# Эндпоинты управления кабинетами в очередях
api_router.include_router(
    queue_cabinet_management.router, prefix="/admin", tags=["queue-cabinet-management"]
)
# Эндпоинты передачи данных пользователей
api_router.include_router(
    user_data_transfer.router, prefix="/admin/user-data", tags=["user-data-transfer"]
)
# Эндпоинты разрешений групп пользователей
api_router.include_router(
    group_permissions.router, prefix="/admin/permissions", tags=["group-permissions"]
)
# Эндпоинты уведомлений регистратуры
api_router.include_router(
    registrar_notifications.router,
    prefix="/registrar/notifications",
    tags=["registrar-notifications"],
)
# Эндпоинты универсальных секционных шаблонов врача (Мой опыт)
api_router.include_router(
    section_templates_router,
    tags=["section-templates"],
)
# Эндпоинты информации о врачах и отделениях
api_router.include_router(
    doctor_info.router, prefix="/doctor-info", tags=["doctor-info"]
)
# Эндпоинты аналитики времени ожидания
api_router.include_router(
    wait_time_analytics.router,
    prefix="/analytics/wait-time",
    tags=["wait-time-analytics"],
)
# Эндпоинты расширенной аналитики AI
api_router.include_router(
    ai_analytics.router, prefix="/analytics/ai", tags=["ai-analytics"]
)
# Эндпоинты системы отчетов
api_router.include_router(reports.router, prefix="/reports", tags=["reports"])
# Эндпоинты системы бэкапов и мониторинга
api_router.include_router(
    system_management.router, prefix="/system", tags=["system-management"]
)
# Эндпоинты системы webhook'ов
# DEPRECATED: legacy webhook router — use /payments/webhook/* instead.
# api_router.include_router(payment_webhook.router, tags=["webhooks"])
api_router.include_router(webhooks.router, prefix="/webhooks", tags=["webhooks"])
api_router.include_router(queues.router, prefix="/queues", tags=["queues"])
api_router.include_router(appointments.router, tags=["appointments"])
api_router.include_router(audit.router, tags=["audit"])
# api_router.include_router(online_queue.router, tags=["online-queue"])  # Временно отключено
api_router.include_router(online_queue_new.router, tags=["online-queue-new"])
api_router.include_router(registrar_integration.router, tags=["registrar"])
api_router.include_router(registrar_wizard.router, tags=["registrar-wizard"])
api_router.include_router(doctor_integration.router, tags=["doctor-integration"])
api_router.include_router(
    print_templates.router, prefix="/print/templates", tags=["print-templates"]
)
api_router.include_router(print_api.router, prefix="/print", tags=["print-api"])
api_router.include_router(ai_integration.router, prefix="/ai", tags=["ai-integration"])
api_router.include_router(ai.router, prefix="/ai", tags=["ai"])  # Новые AI endpoints

api_router.include_router(ai_gateway.router, prefix="/ai/v2", tags=["ai-gateway"])

api_router.include_router(ai_chat.router, prefix="/ai/chat", tags=["ai-chat"])

api_router.include_router(
    ai_cost_analytics.router, prefix="/ai/analytics", tags=["ai-cost-analytics"]
)
api_router.include_router(
    ai_tracking.router, prefix="/ai/tracking", tags=["ai-tracking"]
)

api_router.include_router(admin_finance.router, tags=["admin-finance"])


# MCP (Model Context Protocol) endpoints
if mcp:
    api_router.include_router(mcp.router, prefix="/mcp", tags=["mcp"])
else:
    logger.info("MCP module not available - skipping MCP routes")
api_router.include_router(
    telegram_bot.router, prefix="/telegram/bot", tags=["telegram-bot"]
)  # Telegram Bot
api_router.include_router(
    telegram_integration.router, prefix="/telegram", tags=["telegram-integration"]
)
# Mobile-contract surface (Android client): POST /api/v1/telegram-integration/
# send-notification (patient-scoped self-test; chat pinned server-side).
api_router.include_router(
    telegram_integration.mobile_router,
    prefix="/telegram-integration",
    tags=["telegram-integration-mobile"],
)
api_router.include_router(
    display_websocket.router, prefix="/display", tags=["display-websocket"]
)
api_router.include_router(board_ep.router, tags=["board"])
api_router.include_router(
    payment_reconciliation.router, prefix="/payments", tags=["payment-reconciliation"]
)
api_router.include_router(admin_ai.router, prefix="/admin", tags=["admin"])
api_router.include_router(admin_appointments.router, tags=["admin-appointments"])
api_router.include_router(admin_clinic.router, prefix="/admin", tags=["admin"])
api_router.include_router(diagnostic_study.router, prefix="/diagnostics", tags=["diagnostics"])
api_router.include_router(clinic_wizard.router, prefix="/admin", tags=["clinic-wizard"])
api_router.include_router(
    admin_public_booking_calendar.router,
    prefix="/admin",
    tags=["admin-booking-calendar"],
)
api_router.include_router(
    admin_public_booking_settings.router,
    prefix="/admin",
    tags=["admin-booking-settings"],
)
api_router.include_router(
    clinic_management.router, prefix="/clinic", tags=["clinic-management"]
)
api_router.include_router(payment_settings.router, tags=["payment-settings"])
api_router.include_router(
    admin_departments.router, prefix="/admin/departments", tags=["admin-departments"]
)
api_router.include_router(admin_display.router, prefix="/admin", tags=["admin"])
api_router.include_router(admin_doctors.router, prefix="/admin", tags=["admin"])
api_router.include_router(
    admin_public_site_media.router,
    prefix="/admin",
    tags=["admin-public-site-media"],
)
api_router.include_router(admin_providers.router, tags=["admin"])
api_router.include_router(admin_telegram.router, prefix="/admin", tags=["admin"])
api_router.include_router(admin_stats.router, prefix="/admin", tags=["admin"])
api_router.include_router(mobile_api.router, prefix="/mobile", tags=["mobile"])
api_router.include_router(
    mobile_api_extended.router, prefix="/mobile", tags=["mobile-extended"]
)
api_router.include_router(emr_templates.router, prefix="/emr", tags=["emr-templates"])
# Doctor Treatment Templates - персональная клиническая память
api_router.include_router(
    doctor_templates.router, prefix="/emr", tags=["doctor-templates"]
)
api_router.include_router(emr_ai.router, prefix="/emr/ai", tags=["emr-ai"])
api_router.include_router(
    emr_ai_enhanced.router, prefix="/emr/ai-enhanced", tags=["emr-ai-enhanced"]
)
api_router.include_router(
    emr_versioning_enhanced.router, prefix="/emr/versions", tags=["emr-versioning"]
)
api_router.include_router(
    emr_lab_integration.router, prefix="/emr/lab", tags=["emr-lab"]
)
api_router.include_router(emr_export.router, prefix="/emr/export", tags=["emr-export"])
api_router.include_router(
    advanced_analytics.router, prefix="/analytics/advanced", tags=["advanced-analytics"]
)
api_router.include_router(
    analytics_export.router, prefix="/analytics/export", tags=["analytics-export"]
)
api_router.include_router(
    analytics_visualization.router,
    prefix="/analytics/visualization",
    tags=["analytics-visualization"],
)
api_router.include_router(
    two_factor_auth.router, prefix="/2fa", tags=["two-factor-auth"]
)
api_router.include_router(
    two_factor_sms_email.router, prefix="/2fa", tags=["two-factor-sms-email"]
)
api_router.include_router(
    two_factor_devices.router, prefix="/2fa", tags=["two-factor-devices"]
)
api_router.include_router(sms_providers.router, prefix="/sms", tags=["sms-providers"])
api_router.include_router(
    telegram_webhook.router, prefix="/telegram", tags=["telegram-webhook"]
)
api_router.include_router(
    telegram_webhook_enhanced.router,
    prefix="/telegram",
    tags=["telegram-webhook-enhanced"],
)
api_router.include_router(
    telegram_notifications.router, prefix="/telegram", tags=["telegram-notifications"]
)
api_router.include_router(
    telegram_bot_management.router,
    prefix="/telegram-bot",
    tags=["telegram-bot-management"],
)
api_router.include_router(
    fcm_notifications.router, prefix="/fcm", tags=["fcm-notifications"]
)
# PR-6: canonical multi-device push registry (write-maintained only —
# no push sending is activated by this surface).
api_router.include_router(
    push_devices.router, prefix="/push/devices", tags=["push-devices"]
)
api_router.include_router(
    phone_verification.router, prefix="/phone-verification", tags=["phone-verification"]
)
api_router.include_router(
    password_reset.router, prefix="/password-reset", tags=["password-reset"]
)
# Phase 0 PR-A1: patient portal OTP foundation (public, anti-enum, Redis-backed).
# No patient linking here — PR-A2 binds activation tokens to exact Patient.id.
api_router.include_router(
    patient_access.router, prefix="/patient-access", tags=["patient-access"]
)
# Phase 0 PR-A2: registrar-issued activation tokens (Admin|Registrar).
# Separate file to keep merge pressure off patients.py (parallel RQ track).
api_router.include_router(
    patient_activation_admin.router, prefix="/patients", tags=["patients"]
)
# Эндпоинты переупорядочения очереди (специализированный функционал)
api_router.include_router(
    queue_reorder.router, prefix="/queue/reorder", tags=["queue-reorder"]
)
# Mobile-contract alias (Android client): PUT /api/v1/queue/move-entry.
api_router.include_router(
    queue_reorder.alias_router, tags=["queue-reorder-mobile-alias"]
)
api_router.include_router(
    websocket_auth.router, prefix="/ws-auth", tags=["websocket-auth"]
)
api_router.include_router(
    email_sms_enhanced.router, prefix="/email-sms", tags=["email-sms-enhanced"]
)
api_router.include_router(file_test.router, prefix="/files", tags=["file-test"])
api_router.include_router(file_system.router, prefix="/files", tags=["file-system"])
api_router.include_router(
    file_upload_simple.router, prefix="/files", tags=["file-upload-simple"]
)
api_router.include_router(
    file_upload_json.router, prefix="/files", tags=["file-upload-json"]
)
api_router.include_router(schedule.router, tags=["schedule"])
# Legacy queue router (для обратной совместимости)
# ⚠️ DEPRECATED: Используйте /queue/qr-tokens/* или /queue/join/* из qr_queue.py
api_router.include_router(queue_router, prefix="/queue/legacy", tags=["queue-legacy"])
# NOTE: cardio/derma/dental routers each define their own prefix at
# APIRouter() declaration (cardio.py:24 `prefix="/cardio"`, derma.py:27
# `prefix="/derma"`, dental.py:16 `prefix="/dental"`), so they mount at
# /api/v1/cardio/*, /api/v1/derma/*, /api/v1/dental/* respectively.
# The ENDPOINT-VALIDATION-AUDIT report flagged these as P0-1 shadowing
# conflicts — that was a FALSE POSITIVE because the audit script did not
# detect the APIRouter(prefix=...) constructor argument (it only saw
# `@router.post("/examinations")` literals). See audit methodology
# limitations in /home/z/my-project/download/ENDPOINT_VALIDATION_AUDIT_REPORT.md.
api_router.include_router(cardio.router, tags=["cardio"])
api_router.include_router(derma.router, tags=["derma"])
api_router.include_router(dental.router, tags=["dental"])
api_router.include_router(lab_reporting.router, tags=["lab-reporting"])
api_router.include_router(lab_specimens.router)
api_router.include_router(lab_worklist.router)
api_router.include_router(lab_critical_communication.router)
api_router.include_router(lab_imports.router)
api_router.include_router(
    lab_clinical_configurations.router,
    prefix="/clinic",
    tags=["clinic-management", "lab-clinical-configuration"],
)
api_router.include_router(
    lab_equipment_integrations.router,
    prefix="/clinic",
    tags=["clinic-management", "lab-equipment-integrations"],
)
# Legacy /lab CRUD and placeholder routers are intentionally not published.
# The supported lab contract lives in these lab reporting workflow routers.
api_router.include_router(
    appointment_flow.router, prefix="/appointments", tags=["appointment_flow"]
)
api_router.include_router(analytics.router, prefix="/analytics", tags=["analytics"])
api_router.include_router(
    analytics_kpi.router, prefix="/analytics", tags=["analytics-kpi"]
)
api_router.include_router(
    analytics_predictive.router, prefix="/analytics", tags=["analytics-predictive"]
)
api_router.include_router(
    notifications.router, prefix="/notifications", tags=["notifications"]
)
api_router.include_router(
    notification_websocket.router, tags=["notification-websocket"]
)
api_router.include_router(docs.router, prefix="/docs", tags=["documentation"])
api_router.include_router(
    api_documentation.router, prefix="/documentation", tags=["api-docs"]
)
api_router.include_router(
    specialized_panels.router, prefix="/specialized", tags=["specialized-panels"]
)
api_router.include_router(observability.router, tags=["observability"])
api_router.include_router(setup.router, tags=["setup"])
api_router.include_router(settings_ep.router, tags=["settings"])
api_router.include_router(
    authentication.router, prefix="/authentication", tags=["authentication"]
)
api_router.include_router(
    user_management.router, prefix="/users", tags=["user-management"]
)

# Роли и разрешения
api_router.include_router(roles.router, prefix="/roles", tags=["roles"])

# Legacy API удалён - используйте /api/v1/queue/* endpoints

# Автозакрытие очередей
api_router.include_router(
    queue_auto_close.router, prefix="/admin/queue-auto-close", tags=["queue-auto-close"]
)

# Облачная печать
api_router.include_router(
    cloud_printing.router, prefix="/cloud-printing", tags=["cloud-printing"]
)

# Медицинское оборудование
api_router.include_router(
    medical_equipment.router, prefix="/medical-equipment", tags=["medical-equipment"]
)

# Динамическое ценообразование
api_router.include_router(
    dynamic_pricing.router, prefix="/dynamic-pricing", tags=["dynamic-pricing"]
)

# Автоматическое выставление счетов
api_router.include_router(billing.router, prefix="/billing", tags=["billing"])

# Система скидок и льгот
api_router.include_router(
    discount_benefits.router, prefix="/discount-benefits", tags=["discount-benefits"]
)

# WebSocket для кассира (real-time updates)
api_router.include_router(cashier_ws.router, prefix="/ws", tags=["cashier-ws"])

# Форс-мажор (массовый перенос/отмена очереди с возвратами)
api_router.include_router(
    force_majeure.router, prefix="/force-majeure", tags=["force-majeure"]
)

# Push-уведомления о позиции в очереди
api_router.include_router(
    queue_position.router, prefix="/queue/position", tags=["queue-position"]
)

# Batch операции с записями пациентов (UI Row ↔ API Entry)
api_router.include_router(
    registrar_batch.router, prefix="/registrar", tags=["registrar-batch"]
)

# EMR Phrase Suggest - автоподсказки из истории врача
api_router.include_router(
    phrase_suggest.router, prefix="/emr", tags=["emr-phrase-suggest"]
)

# EMR v2 - Production EMR with versioning and audit
api_router.include_router(emr_v2.router, prefix="/v2", tags=["emr-v2"])
api_router.include_router(emr_workspace.router, prefix="/v2", tags=["emr-v2"])

# Mobile-contract alias (Android client): GET/POST /api/v1/emr/{visit_id} via
# a NARROW alias router. Kept AFTER every static /emr/* router so those
# literal paths keep winning over the parametric /{visit_id} route. Full
# sub-route surface (history/version/diff/patient) stays /v2-only.
api_router.include_router(emr_v2.alias_router, tags=["emr-v2-mobile-alias"])

# Global Search - агрегированный поиск по всем доменам
api_router.include_router(global_search.router, tags=["global-search"])

# Telemetry - Product metrics (NO PHI, events only)
api_router.include_router(telemetry.router, tags=["telemetry"])

# User-to-user messaging system
api_router.include_router(messages.router, prefix="/messages", tags=["messages"])

# Utils (Link preview, etc.)
api_router.include_router(utils.router, prefix="/utils", tags=["utils"])
