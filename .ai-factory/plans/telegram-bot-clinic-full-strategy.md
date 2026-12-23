# Telegram Bot Clinic Full Strategy

> Strategic implementation plan for Telegram in the clinic platform.
> This is a planning artifact for later backend/frontend execution slices; it does not contain secrets, bot tokens, or patient data.

## Summary

Telegram should be an operational layer for the clinic, not a full EMR. It should handle short notifications, simple confirmations, queue status, payment entry points, secure links, and human approval for AI-assisted workflows. Complex medical and administrative work stays in the protected web system or a future Telegram Mini App.

Patient bot v1 supports two patient-facing languages:

- `ru`: Russian
- `uz-Latn`: Uzbek Latin

Default language is Russian when no preference is saved. The staff/admin bot remains Russian-first in the initial strategy unless a later rollout explicitly adds staff localization.

## Implementation Status Legend

Use checkbox state as the implementation contract:

- [x] Implemented and backed by a current runtime path or testable contract.
- [ ] Not implemented yet, or only present as design text, placeholder, legacy helper, or disconnected UI.
- [ ] Partially closed items stay unchecked at the parent level until every required child item is complete; completed child items are checked below them.
- [ ] Needs verification means the behavior may exist, but it has not yet been confirmed against the canonical runtime path and targeted validation.

Status updates must name the canonical runtime file or test that justifies a checked item. Do not mark a Telegram feature complete from overview docs, stale reports, or legacy helper files alone.

## Current Implementation Snapshot

Current evidence to re-check before changing runtime behavior:

- patient bot runtime: `backend/app/api/v1/endpoints/telegram_webhook.py`
- staff/admin Telegram contracts and management: `backend/app/api/v1/endpoints/admin_telegram.py`
- ticket QR/start token generation and consumption: `backend/app/services/visit_confirmation_service.py`
- Telegram notification endpoints: `backend/app/api/v1/endpoints/telegram_notifications.py`
- bot adapter and command registration: `backend/app/services/telegram_bot.py`
- current focused tests: `backend/tests/unit/test_telegram_webhook_security.py`, `backend/tests/unit/test_visit_confirmation_service.py`, `backend/tests/unit/test_queue_position_notifications_telegram.py`, `backend/tests/unit/test_queue_time_window.py`, `backend/tests/unit/test_telegram_staff_read_only_menu_runtime.py`, `backend/tests/unit/test_telegram_staff_bot_token_runtime_config.py`, `backend/tests/unit/test_telegram_bot_management_api_service.py`, `backend/tests/unit/test_telegram_notifications_privacy.py`, `frontend/src/routing/__tests__/routeContract.test.js`
- patient Mini App session lifecycle: `backend/app/services/telegram_mini_app_jwt.py`, `backend/app/models/telegram_mini_app_session.py`, `backend/app/repositories/telegram_mini_app_session_repository.py`, `frontend/src/api/telegramMiniAppSession.ts`, and `frontend/src/pages/TelegramMiniAppSessions.tsx`
- focused patient-session tests: `backend/tests/unit/test_telegram_mini_app_jwt.py`, `backend/tests/unit/test_telegram_mini_app_sessions_api.py`, `backend/tests/integration/test_telegram_mini_app_sessions_pg.py`, `frontend/src/api/__tests__/telegramMiniAppSession.test.ts`, and `frontend/src/pages/__tests__/TelegramMiniAppSessions.test.tsx`; release and rollback contract: `docs/runbooks/TELEGRAM_MINI_APP_SESSIONS.md`

Partially closed areas as of the latest static audit:

- Patient bot MVP is closed for the Phase 1 backend slice: notification consent is shown after successful contact or QR/start patient linking, the full start -> language -> link -> consent path has targeted test coverage, the canonical notification sender has a tested safe patient Telegram event mapping helper, and appointment reminders now use the linked-patient Telegram event path when `db` and `patient_id` are provided.
- QR queue Phase 2 is closed for the current backend/security slice: linking, status reads, sensitive QR/start token TTL, event-driven next/called Telegram notifications, queue ordering/`queue_time` refresh validation, and expired/malformed/replayed/consumed token rollout checks are present.
- Payments can show status/debt summaries, send confirmation-style notifications, emit a safe patient Telegram unpaid bill notification from payment invoice creation, link the patient `/payments` bot reply to the protected Mini App payment section, send safe patient Telegram `payment_paid` updates after successful provider webhook visit/appointment integration, and expose read-only staff reconciliation alerts for the supported Click/PayMe/Kaspi provider inventory. Public provider callbacks and internal demo routes must not be used as Telegram entry buttons.
- Staff bot has role-based read-only menus, authorization, token separation, hash-only confirmation request storage, hash-only idempotency binding for confirmation requests, confirmation-request audit, and denied-action audit, but confirmed state-changing action execution remains disabled by design until domain adapters and explicit action enablement are added.
- Telegram Mini App patient runtime and AI approval flows are implemented for the current protected-surface scope; medical document publishing through Telegram remains deferred to protected medical approval.
- Patient Mini App authentication now includes PostgreSQL-backed revocable sessions, rotating refresh tokens, device/session controls, and rejection of delayed responses after logout or account-context changes; source, focused tests, and CI evidence are present on PR #4118. The operator reports that staging `@kosmed_staging_bot` now answers `/start` and switches Russian → Uzbek → Russian. That confirms menu delivery/localization only; native refresh-after-15-minutes and session-revocation acceptance remain open.

## Product Model

Use two separate Telegram bots.

Patient bot:

- appointment and visit notifications
- queue status and QR queue deep links
- payment notifications and payment links
- ready-result notifications with secure delivery policy
- support and clinic contact actions
- Mini App entry points for appointment booking, forms, payments, patient cabinet, queue, visits, and protected results

Staff/admin bot:

- registrar queue actions
- doctor schedule and next-patient notifications
- cashier payment alerts and reconciliation hints
- lab result readiness alerts
- owner/admin daily summaries, operational warnings, and integration errors
- AI approval interface for suggestions that need human confirmation

Telegram must not expose internal identifiers or medical implementation details to patients. Patient-facing text must avoid terms such as `EMR`, `visit_id`, `invoice_id`, `branch_id`, and raw database identifiers.

## Patient Bot Flow

`/start` onboarding:

- show language choice: `Русский` and `O'zbekcha`
- save selected language on the Telegram account or active Telegram session
- request Telegram phone contact
- accept the contact only when `contact.user_id` matches the sender
- link Telegram to an existing patient profile by trusted phone or one-time signed start token
- show notification consent
- open the localized main menu

Localized main menu:

- `Моя очередь` / queue status
- `Мои визиты` / current and upcoming visits
- `Оплата` / current debt and payment entry points
- `Результаты` / ready results and protected access
- `Помощь` / clinic support
- `Настройки` / language and notification preferences

QR queue flow:

- receipt or in-clinic QR opens `https://t.me/<patient_bot>?start=<one_time_signed_token>`
- token resolves server-side to queue/visit context
- token is short-lived and one-time-use
- bot shows queue number, cabinet, status, position if safely calculable, and refresh/support actions
- queue fairness and `queue_time` are never changed by status reads

Payments:

- Telegram shows short payment notifications and links into the approved payment flow
- payment providers remain PayMe, Click, Kaspi, or the existing application payment layer
- Telegram can show amount, status, and generic service label, but detailed invoices remain in the protected app
- paid/completed payments trigger short confirmation and receipt availability notice

Results:

- Telegram should not send diagnoses, full medical details, or raw EMR content in plain chat
- preferred long-term behavior is a secure link or Mini App protected view
- if PDF delivery is enabled for a specific slice, it must be restricted to linked patients, ready/finalized reports only, with delivery logged and no PDF content stored in logs

## Staff/Admin Bot Flow

Role-based menus:

- registrar: queue, next patient, find patient, redirect, payment status
- doctor: schedule, next patient, open EMR, call patient, incomplete EMR reminders
- cashier: unpaid invoices, paid invoices, refunds, payment reconciliation
- lab: ready reports, pending reports, result notification status
- owner/admin: daily report, revenue, doctor load, average wait, integration errors

Staff actions that change operational state require explicit confirmation:

- call or skip patient
- cancel or move visit
- change payment state
- issue refund
- close EMR or publish medical document
- change doctor schedule

Every staff action through Telegram must be checked against the application role system and recorded in audit logs.

## Architecture

Recommended backend flow:

```text
Telegram update
-> webhook or polling transport
-> Telegram bot service/router
-> patient/staff linking and authorization
-> domain services
-> notification service
-> Telegram adapter
-> TelegramMessage / notification log / audit log
```

Transport rules:

- polling remains valid before a public domain/server is ready
- webhook can be added later without changing bot business logic
- webhook and polling must call the same patient/staff bot handler
- transport code should not contain queue, payment, EMR, or report business logic

Notification architecture:

- business modules emit events such as `VisitCreated`, `QueueTicketIssued`, `QueueStatusChanged`, `PatientCalled`, `PaymentCreated`, `PaymentPaid`, `LabResultReady`, `EMRCompleted`, and `ReportGenerated`
- notification service maps events to channels and templates
- Telegram adapter sends localized messages from stable template keys
- SMS, email, WhatsApp, and push can be added later without rewriting domain modules

Localization architecture:

- patient-facing templates use stable keys and per-language text
- supported patient languages in v1 are exactly `ru` and `uz-Latn`
- language preference belongs to Telegram account/session and can later sync to patient profile preferences
- if language is missing, invalid, or unsupported, use Russian

Mini App architecture:

- Mini App handles rich flows: appointment booking, patient forms, payment details, patient cabinet, queue, visits, and protected reports
- server validates Telegram Mini App `initData` before trusting identity
- Mini App links must be scoped to the linked patient or authenticated staff user

## Security Rules

Identity and linking:

- never trust Telegram `user_id` alone as a patient or staff identity
- link through one-time signed token, verified contact phone, admin confirmation, or protected cabinet link
- reject forwarded or spoofed contacts when Telegram `contact.user_id` does not match the sender

Deep links:

- contain only short opaque signed tokens
- expire quickly, typically 5 to 15 minutes for QR/start flows
- are one-time-use where they grant linking or sensitive access
- never expose `patient_id`, phone, diagnosis, `doctor_id`, `invoice_id`, or other internal identifiers in open text

Medical data:

- plain Telegram messages must not contain full diagnoses, complaints, prescriptions, medical histories, or complete lab values
- safe text format is: `Результаты готовы. Откройте защищенный кабинет.`
- unsafe text format is sending clinical findings directly into chat

Staff operations:

- every staff action checks role permissions server-side
- every state-changing staff action is logged with actor, action, target, timestamp, and result
- critical actions require confirmation buttons and must be idempotent

Secrets and logging:

- bot tokens stay in environment/config storage, never in code, tests, logs, or docs
- Telegram logs store message metadata and template keys, not medical document content
- failures log error type/status, not raw payloads with personal or medical data

## AI Through Telegram

Telegram can be used as an approval and notification surface for AI workflows, not as an autonomous medical decision-maker.

Doctor examples:

- AI prepared a draft conclusion
- doctor opens protected EMR, edits, accepts, or rejects
- acceptance/rejection is captured as feedback for future workflow quality

Admin examples:

- AI notices queue overload, payment anomalies, or integration failures
- bot sends concise alert and links to the protected dashboard
- admin confirms actions such as notifying registrar or opening the queue view

Owner examples:

- daily AI summary with revenue, average wait, overloaded services, unpaid visits, and integration health
- details remain in the dashboard, not in Telegram chat

AI workflow engines such as LangGraph orchestrate steps; they do not train the model by themselves. Adaptation requires feedback loops, RAG, historical decisions, and explicit accepted/rejected outcomes.

## Checkbox Rollout Roadmap

### Phase 1: Patient bot MVP with language choice

- [x] Status: Phase 1 patient bot MVP backend slice is complete. Additional notification types continue in later phase-specific slices.
- [x] `/start` entrypoint exists for the patient bot.
- [x] Patient-facing language set is exactly `ru` and `uz-Latn`, with Russian fallback.
- [x] Language selection can be saved for the Telegram account/session.
- [x] Telegram contact linking rejects spoofed contacts when `contact.user_id` does not match the sender.
- [x] Linked patient profile status can be shown without medical details.
- [x] Current queue status can be shown without changing queue fairness or `queue_time`.
- [x] Current visit summary can be shown without exposing internal identifiers.
- [x] Current payment/debt summary can be shown.
- [x] Show notification consent as part of onboarding after contact or QR/start patient linking, not only later from settings/menu.
- [x] Map basic patient business event names to safe Telegram messages through the canonical notification sender path.
- [x] Wire the first real notification call-site to the patient Telegram event helper: appointment reminders with `db` and `patient_id`.
- [x] Add a patient `/menu` refresh command that redraws the localized main menu without being intercepted by the staff menu guard: `backend/app/api/v1/endpoints/telegram_webhook.py` handles `/menu` and `backend/tests/unit/test_telegram_webhook_security.py::TestTelegramWebhookSecurity::test_menu_command_refreshes_patient_main_menu_without_staff_intercept` covers the patient path.
- [x] Expose the visible patient service aliases in Telegram's native command menu: `backend/app/services/telegram_bot.py` now registers `/services`, `/forms`, `/documents`, `/doctors`, and `/cabinet` in both Russian and Uzbek `setMyCommands` payloads, while `backend/tests/unit/test_telegram_webhook_security.py::TestTelegramWebhookSecurity::test_telegram_bot_service_registers_patient_commands` keeps the exact command registry covered. These aliases still route to safe placeholder/protected-entry guidance until the protected Mini App flows below are complete.
- [x] Add or confirm targeted tests for the completed onboarding path: start -> language -> contact/token link -> consent -> localized main menu.
- [x] Keep full appointment booking out of plain chat unless routed to the future protected Mini App or protected web app.

### Phase 2: QR queue

- [x] Status: Phase 2 QR queue backend/security slice is complete for the current rollout checklist.
- [x] One-time signed QR/start token exists.
- [x] QR/start token resolves server-side to queue/visit/patient context.
- [x] Token does not expose raw patient, visit, queue, doctor, or branch identifiers in open text.
- [x] Token consumption is one-time-use for sensitive linking.
- [x] Bot can show queue number, cabinet, and status when safely available.
- [x] Bot can show position/status refresh without mutating queue state.
- [x] Align sensitive QR/start token expiry with the security target of 5 to 15 minutes: `QueueBusinessService.assign_queue_token()` now caps legacy `expires_hours` input to a 5-15 minute runtime TTL and exposes `ttl_minutes` metadata.
- [x] Wire `QueueStatusChanged` and `PatientCalled` style events to Telegram next/called notifications: `QueuePositionNotificationService` maps `queue_position` to `QueueStatusChanged` and `queue_call` to `PatientCalled`, with focused coverage in `backend/tests/unit/test_queue_position_notifications_telegram.py`.
- [x] Add targeted validation that status refresh never changes queue ordering, fairness, or `queue_time`: `backend/tests/unit/test_telegram_webhook_security.py::TestTelegramWebhookSecurity::test_queue_status_refresh_preserves_ordering_and_queue_time`.
- [x] Add a rollout check for expired, replayed, malformed, and already-consumed QR tokens: `backend/tests/unit/test_visit_confirmation_service.py` covers expired/malformed parser rejection, expired stored token rejection, and consume-once replay blocking; `backend/tests/unit/test_telegram_webhook_security.py::TestTelegramWebhookSecurity::test_ticket_qr_link_new_user_prompts_notification_consent` keeps the live webhook link path covered.

### Phase 3: Payments

- [x] Status: complete for the current payment provider inventory. Read-only summaries, confirmation-style notifications, unpaid bill Telegram notification from payment invoice creation, protected app payment entry, safe protected receipt/payment URL replacement, direct webhook button regression coverage, safe provider webhook `payment_paid` patient Telegram updates, and read-only staff reconciliation alerts for Click/PayMe/Kaspi are verified.
- [x] Telegram can show current amount/debt/payment summary for a linked patient.
- [x] Telegram notification templates/endpoints can express payment confirmation and receipt availability.
- [x] Emit unpaid bill notifications from the canonical billing/payment event path: `PaymentInvoiceService.create_invoice()` emits a safe patient Telegram `payment_created` event for linked patient invoices, with focused coverage in `backend/tests/unit/test_payment_invoice_service.py`.
- [x] Add a payment entry button that links only to the approved payment flow or protected app.
  - [x] Audit current candidate routes before adding the button: `frontend/src/routing/routeRegistry.js` exposes `/payment/success` and `/payment/cancel` as public provider callbacks, `/internal-demo/payment-test` as an internal demo, and `/patient` is not a clearly approved patient payment entry contract for Telegram.
  - [x] Define the protected patient payment entry route contract: `frontend/src/routing/routeRegistry.js` registers role-scoped `/patient/payments`, `frontend/src/routing/routeSelectors.js` exposes `getProtectedPatientPaymentEntryPath()`, and `backend/app/api/v1/endpoints/admin_telegram.py` publishes `patient_payments_protected_entry`.
  - [x] Add the Telegram button after the protected route contract exists: `backend/app/api/v1/endpoints/telegram_webhook.py` sends an inline URL button built from `FRONTEND_URL + /patient/payments` and does not add invoice/payment/patient identifiers to the URL.
  - [x] Remove raw visit identifiers from the Telegram payment summary by showing only the count of linked visits in `backend/app/api/v1/endpoints/telegram_webhook.py`.
  - [x] Add a direct regression test that the webhook `/payments` reply markup uses `/patient/payments` and does not include invoice, payment, patient, or visit identifiers: `backend/tests/unit/test_telegram_webhook_security.py::TestTelegramWebhookSecurity::test_payments_command_sends_protected_entry_button_without_internal_ids`.
- [x] Replace placeholder receipt/payment URLs with real protected routes or provider-approved links: `backend/app/api/v1/endpoints/telegram_notifications.py` now builds receipt links from `settings.FRONTEND_URL + PATIENT_PAYMENT_ENTRY_ROUTE`, with focused privacy coverage in `backend/tests/unit/test_telegram_notifications_privacy.py`.
- [x] Wire payment status updates from payment reconciliation or transaction events to Telegram notifications: `backend/app/services/visit_payment_integration.py` now emits best-effort patient Telegram `payment_paid` events after successful provider webhook visit/appointment payment integration, with metadata limited to safe `amount`, `currency`, `status`, and `provider` values.
- [x] Add PayMe reconciliation alerts for staff if PayMe remains a supported provider in this clinic rollout: `PaymentReconciliationService.SUPPORTED_RECONCILIATION_PROVIDERS` includes `payme`, `PaymentReconciliationApiService.get_reconciliation_alerts()` feeds the staff Telegram `reconciliation_alerts` read-only menu, and `backend/tests/unit/test_telegram_staff_read_only_menu_runtime.py::TestTelegramStaffReadOnlyMenuRuntime::test_staff_reconciliation_alerts_menu_item_returns_safe_aggregate` verifies the safe staff summary.
- [x] Add Click reconciliation alerts for staff if Click remains a supported provider in this clinic rollout: `PaymentReconciliationService.SUPPORTED_RECONCILIATION_PROVIDERS` includes `click`, reconciliation alerts preserve provider names without raw transaction details, and `backend/tests/unit/test_payment_reconciliation_service.py::TestPaymentReconciliationService::test_alerts_include_supported_provider_names_for_staff_summary` covers the provider alert path.
- [x] Explicitly remove Apelsin from the supported reconciliation provider list because the application payment layer exposes Click, PayMe, and Kaspi settings/runtime paths, not Apelsin; `backend/tests/unit/test_payment_reconciliation_service.py::TestPaymentReconciliationService::test_supported_reconciliation_providers_match_runtime_inventory` guards the inventory.
- [x] Keep Kaspi covered as the supported non-Apelsin third provider: `PaymentReconciliationService.SUPPORTED_RECONCILIATION_PROVIDERS` includes `kaspi`, and the staff Telegram reconciliation aggregate lists supported providers without internal transaction identifiers.
- [x] Add tests proving Telegram messages expose only safe amount/status/service labels and no raw invoice/internal IDs: `backend/tests/unit/test_visit_payment_integration_service.py::TestVisitPaymentIntegrationService::test_process_payment_for_existing_visit_sends_safe_patient_telegram_status` checks emitted Telegram metadata, and `backend/tests/unit/test_notifications_push_logging.py::PatientTelegramEventMessagesTest::test_patient_telegram_payment_messages_redact_internal_identifiers` keeps rendered payment messages redacted.

### Phase 4: Staff bot

- [x] Status: complete for non-medical staff bot state-changing actions. Staff bot read-only operations, pre-mutation confirmation requests, hash-only idempotency binding for replay protection, confirmed/completed/failed audit writers, queue/visit/payment/schedule protected domain adapters, queue adapter readiness metadata, queue `/call` + `/skip` domain adapter methods, `/cancel_visit` + `/move_visit` visit-record + queue-link adapter coverage, and protected target-bound execution for queue/visit/payment/schedule actions are implemented. Telegram callback/message execution remains disabled; `/publish_document` stays deferred to a medical-document approval slice.
- [x] Role-based read-only menus exist for registrar, doctor, cashier, lab, admin, and owner/admin style users.
- [x] Staff bot token is configured separately from the patient bot token.
- [x] Staff linking is protected by server-side token validation.
- [x] Staff commands check role/authorization server-side.
- [x] Audit exists for staff link creation, rejected link tokens, received staff commands, and denied staff actions.
- [x] Runtime guard blocks Telegram execution of state-changing staff commands until domain adapters and explicit action enablement are implemented.
- [x] Add confirmation request flow for each state-changing action before mutation: `backend/app/api/v1/endpoints/telegram_webhook.py` now creates a hash-only `TelegramStaffConfirmationToken`, hash-only idempotency binding, and `staff_action_confirmation_requested` audit event for allowed state-changing staff commands, while keeping Telegram execution and domain mutation disabled; focused coverage is in `backend/tests/unit/test_telegram_staff_read_only_menu_runtime.py::TestTelegramStaffReadOnlyMenuRuntime::test_staff_state_change_command_requests_confirmation_without_mutation`.
- [x] Add idempotency keys or equivalent replay protection for confirmed staff actions: confirmation requests now persist `staff_action_idempotency:*` hash-only bindings, expose `idempotency_request_hash_runtime_enabled` in the staff bot contract, keep raw idempotency material out of Telegram/audit output, and rely on `TelegramStaffConfirmationTokenService.consume_for_confirmation(...)` single-use checks for future confirmed-action replay protection.
- [x] Add domain service adapters for confirmed queue actions: call patient, skip patient, cancel/move visit.
  - [x] `/call` and `/skip` queue-domain adapter methods are available in `backend/app/services/queue_service.py` as `QueueBusinessService.staff_call_next_patient(...)` and `QueueBusinessService.staff_skip_queue_entry(...)`; focused coverage in `backend/tests/unit/test_queue_time_window.py` verifies server-side selection/status updates preserve `queue_time`.
  - [x] Staff bot contract now marks the `/call` + `/skip` queue adapter runtime as available while keeping `explicit_action_enablement` blocked in `backend/app/api/v1/endpoints/admin_telegram.py`.
  - [x] `/cancel_visit` and `/move_visit` queue-link adapter methods are available in `backend/app/services/queue_service.py` as `QueueBusinessService.staff_cancel_visit_queue_link(...)` and `QueueBusinessService.staff_move_visit_queue_link(...)`; focused coverage verifies queue entry status changes preserve `queue_time`.
  - [x] Full protected visit-record mutation adapter exists: `backend/app/services/telegram_staff_action_adapter_service.py::TelegramStaffActionAdapterService.staff_cancel_visit(...)` and `staff_move_visit(...)` mutate the `Visit` record and the queue-link status together while preserving `queue_time`; focused coverage is in `backend/tests/unit/test_telegram_staff_action_adapter_service.py`.
- [x] Add domain service adapters for confirmed payment actions: status change, refund where policy allows it. `TelegramStaffActionAdapterService.staff_change_payment_status(...)` delegates status transitions to `BillingService.update_payment_status(...)`; `staff_refund_payment(...)` enforces refundable status and available balance before mutating refund fields, with targeted coverage in `backend/tests/unit/test_telegram_staff_action_adapter_service.py`.
- [x] Add domain service adapters for confirmed schedule actions. `TelegramStaffActionAdapterService.staff_change_doctor_schedule(...)` updates protected schedule fields with time-range validation and targeted coverage in `backend/tests/unit/test_telegram_staff_action_adapter_service.py`.
- [x] Add remaining audit events for confirmed, failed, and completed state-changing actions; `TelegramStaffActionAdapterService` now writes `staff_action_confirmed`, `staff_action_completed`, and `staff_action_failed`, `backend/app/api/v1/endpoints/admin_telegram.py` publishes those events as runtime-ready, and `backend/tests/unit/test_telegram_staff_action_adapter_service.py` verifies the audit writers while keeping Telegram execution disabled.
- [x] Enable state-changing actions one by one behind explicit configuration and tests.
  - [x] `/call` is enabled behind the explicit protected-app confirmation contract, not Telegram callback execution: `POST /api/v1/admin/telegram/staff-actions/{confirmation_id}/confirm` consumes the hash-only confirmation once, rechecks the staff role, and executes `TelegramStaffActionAdapterService.staff_call_next_patient(...)`; targeted coverage is in `backend/tests/unit/test_telegram_staff_read_only_menu_runtime.py::TestTelegramStaffReadOnlyMenuRuntime::test_staff_call_confirmation_executes_once_in_protected_app`.
  - [x] `/skip` is enabled only with protected `entry_id` target binding; missing target is rejected before token consumption in `backend/tests/unit/test_telegram_staff_read_only_menu_runtime.py::TestTelegramStaffReadOnlyMenuRuntime::test_staff_skip_confirmation_requires_target_binding`, and successful execution is covered in `backend/tests/unit/test_telegram_staff_action_confirm_endpoint.py::test_confirm_skip_executes_only_with_bound_queue_entry`.
  - [x] `/cancel_visit` and `/move_visit` are enabled only with protected visit target payloads; `backend/tests/unit/test_telegram_staff_action_confirm_endpoint.py::test_confirm_cancel_and_move_visit_use_bound_visit_payloads` covers visit id/new date binding.
  - [x] Payment and schedule actions are enabled only with protected target payloads; `backend/tests/unit/test_telegram_staff_action_confirm_endpoint.py::test_confirm_payment_status_and_refund_use_bound_payment_payloads` and `backend/tests/unit/test_telegram_staff_action_confirm_endpoint.py::test_confirm_schedule_change_uses_bound_schedule_payload` cover payment/refund/schedule fields.
- [x] Add negative tests for unauthorized staff, stale confirmations, repeated confirmations, and cross-role action attempts.
  - [x] Unauthorized/cross-role state-changing command denial is covered by `backend/tests/unit/test_telegram_staff_read_only_menu_runtime.py::TestTelegramStaffReadOnlyMenuRuntime::test_staff_state_change_command_denies_unauthorized_role`.
  - [x] Storage/service-level stale and repeated confirmation protection is covered by `backend/tests/unit/test_telegram_bot_management_api_service.py::TestTelegramBotManagementApiService::test_staff_confirmation_token_service_rejects_expired_record_without_consuming` and `backend/tests/unit/test_telegram_bot_management_api_service.py::TestTelegramBotManagementApiService::test_staff_confirmation_token_service_consumes_record_once`.
  - [x] Runtime confirmation callbacks remain inert while state-changing execution is disabled: `backend/tests/unit/test_telegram_staff_read_only_menu_runtime.py::TestTelegramStaffReadOnlyMenuRuntime::test_staff_queue_confirmation_callback_is_ignored_until_execution_enabled` proves no queue mutation, token consumption, or confirmed/completed/failed audit event is produced.
  - [x] Protected runtime stale/repeated confirmation execution is covered for the shared execution path: `test_staff_call_confirmation_executes_once_in_protected_app` verifies single-use mutation/audit and repeat rejection; `test_staff_call_confirmation_rejects_expired_token_without_mutation` verifies expired confirmations do not mutate queue state; `test_staff_skip_confirmation_requires_target_binding` verifies missing target payload is not consumed or executed; `backend/tests/unit/test_telegram_staff_action_confirm_endpoint.py` covers the enabled target-bound queue/visit/payment/schedule commands through the same consume-before-adapter endpoint.

### Phase 5: Telegram Mini App

- [x] Status: the protected Mini App v1 session, cabinet, forms, payment summary, report flows, and registrar-reviewed appointment request flow are implemented. Native session acceptance is recorded below; full pre-release staging remains a separate release gate.
- [x] Implement revocable patient Mini App sessions with signed, rotating credentials and server-side revocation checks: `backend/app/services/telegram_mini_app_jwt.py` and `backend/app/models/telegram_mini_app_session.py` store session families and enforce expiry/revocation/link generation; focused tests are in `backend/tests/unit/test_telegram_mini_app_jwt.py` and `backend/tests/unit/test_telegram_mini_app_sessions_api.py`.
- [x] Add patient device/session controls and isolate their credentials from staff authentication: `frontend/src/api/telegramMiniAppSession.ts` and `frontend/src/pages/TelegramMiniAppSessions.tsx`; backend and frontend coverage includes `backend/tests/integration/test_telegram_mini_app_sessions_pg.py`, `frontend/src/api/__tests__/telegramMiniAppSession.test.ts`, and `frontend/src/pages/__tests__/TelegramMiniAppSessions.test.tsx`.
- [x] Staging bot `/start` and Russian → Uzbek → Russian language-menu smoke confirmed by the owner on 2026-12-12. This verifies bot delivery/menu behavior only.
- [x] Complete native Telegram session acceptance for the exact merged PR #4118 commit `19d60e9bd0d30e6559a76f6bf076c96549846281`: [successful native acceptance workflow](https://github.com/drsapaev/final/actions/runs/49008355321).
  The operator confirmed A/B current-device markers, refreshed A after 15 minutes, revoked B and saw denial, reopened B as C, revoked others from A while A stayed active and C was denied, then logged out A and opened D. After the workflow changed the synthetic link epoch, reloading D was denied with no patient data.
  The workflow verified a synthetic Admin password login, mandatory TOTP enrollment/login, and continued Admin access through patient-session actions; same-SHA CI covers staff-token storage isolation. Cleanup removed the exact synthetic stack and temporary HTTPS ingress. Production and real patient data were not used.
- [x] Validate Telegram Mini App `initData` server-side before trusting identity: `backend/app/services/telegram_mini_app_init_data.py` validates the Telegram Mini App HMAC data-check string, rejects forged hashes and stale/future `auth_date` values, and is covered by `backend/tests/unit/test_telegram_mini_app_init_data.py`.
- [x] Scope Mini App sessions to the linked patient or authenticated staff user: `backend/app/services/telegram_mini_app_init_data.py` resolves validated `initData` only through existing active `telegram_users` links, returns explicit patient/staff scopes, rejects direct URL or unlinked identity, blocks inactive staff links, and `backend/tests/unit/test_telegram_mini_app_init_data.py` covers wrong-patient scope rejection.
- [x] Complete appointment booking inside the protected Mini App as a non-reserving, registrar-reviewed request. Requests do not reserve the displayed slot or create an Appointment before staff confirmation.
  - [x] First backend-only booking policy slice: `backend/app/services/telegram_mini_app_init_data.py` builds a non-mutating safe appointment draft only from linked patient Mini App scope, forces scheduled/cash/UZS defaults, rejects staff scope, wrong patient scope, past dates, and invalid times, with focused coverage in `backend/tests/unit/test_telegram_mini_app_init_data.py`.
  - [x] Backend preview response contract: `backend/app/services/telegram_mini_app_init_data.py` now wraps the patient-scoped booking draft in a preview-only Mini App payload with mutation disabled, no appointment id, and no payment provider/transaction/webhook values, with focused coverage in `backend/tests/unit/test_telegram_mini_app_init_data.py`.
  - [x] Backend preview API slice: `POST /api/v1/telegram/mini-app/appointments/preview` in `backend/app/api/v1/endpoints/telegram_webhook.py` validates Mini App `initData`, resolves linked patient scope, returns the preview-only payload, rejects forged/staff access, handles missing bot-token and invalid booking-field errors, and is covered by `backend/tests/unit/test_telegram_webhook_security.py`.
  - [x] The previous direct-write endpoint is disabled: `POST /api/v1/telegram/mini-app/appointments` in `backend/app/api/v1/endpoints/telegram_webhook/_routes.py` returns `410 Gone`; a Mini App request cannot create an Appointment before Registrar confirmation.
  - [x] Patient `/book` command is now wired to return a protected booking entry button when a patient is linked and `FRONTEND_URL` is configured, with runtime implemented in `backend/app/api/v1/endpoints/telegram_webhook.py` and verification in `backend/tests/unit/test_telegram_webhook_security.py::TestTelegramWebhookSecurity::test_book_command_returns_localized_safe_booking_entrypoint`.
  - [x] Connect `/book` entry to a dedicated protected booking UI route instead of `/patient/payments`; implemented via `PATIENT_BOOKING_ENTRY_ROUTE = "/patient/bookings"` in `backend/app/api/v1/endpoints/admin_telegram.py`, with route registered in `frontend/src/routing/routeRegistry.js` as `patient-booking-entry` and used in `routeSelectors`/entrypoint contract.
  - [x] `/book` opens the protected shell at `/telegram/mini-app/patient?section=appointments`; linked-patient requests require an active patient-session Bearer token and never trust a client-supplied patient id.
  - [x] Create/list API uses `PublicBookingRequestService` from `backend/app/api/v1/endpoints/telegram_webhook/_routes.py`, requires an idempotency key, audits patient access, returns a private-safe DTO with `Cache-Control: no-store`, and scopes listing to the authenticated patient.
  - [x] `frontend/src/components/patient/PatientBookingPanel.tsx` loads public services/doctors/availability, labels submission as a non-reserving request for Registrar review, displays the patient's request status, and sends mutations only through the revocable Mini App session client. Request context changes discard stale UI results.
  - [x] `backend/tests/integration/test_patient_public_booking_requests.py::test_telegram_mini_app_booking_request_is_patient_scoped_and_registrar_reviewed` verifies replay idempotency, no Appointment before confirmation, Registrar visibility/confirmation, patient status visibility, and patient isolation. Security and OpenAPI coverage is in `backend/tests/integration/test_patient_public_booking_requests.py`, `backend/tests/unit/test_telegram_webhook_security.py`, and `backend/tests/test_openapi_contract.py`.
  - [x] Frontend Mini App shell handles expired `entryToken` failures with patient-safe copy, suppresses handled raw API toasts, exposes error alerts as assertive live regions, and keeps the session badge responsive in `frontend/src/App.jsx`.
- [x] Add protected patient section entry buttons for `/forms`, `/documents`, `/doctors`, and `/cabinet` to return `https://<frontend>/patient?tab=<section>` for linked patients.
  - [x] Add safe fallback for those commands when `FRONTEND_URL` is not configured: response reverts to service menu with unchanged placeholder template IDs and coverage in `backend/tests/unit/test_telegram_webhook_security.py`.
  - [x] Implement patient forms inside the protected Mini App flow.
  - [x] Add backend protected forms preview/schema endpoint: `POST /api/v1/telegram/mini-app/forms/preview` validates Telegram Mini App `initData`, resolves linked patient scope, rejects forged/staff/wrong-patient access, and returns patient intake form metadata; focused coverage is in `backend/tests/unit/test_telegram_webhook_security.py`.
  - [x] Route `/patient?tab=forms` to a dedicated patient section view (`frontend/src/pages/PatientPanel.jsx`) so the Telegram button lands on a separate functional screen instead of the generic patient home.
  - [x] Connect the patient forms tab to the protected Mini App preview/schema endpoint: `frontend/src/pages/PatientPanel.jsx` reads `window.Telegram.WebApp.initData`, calls `/telegram/mini-app/forms/preview`, renders returned intake fields from the safe schema, and refuses to collect medical text outside trusted Mini App identity or before storage is enabled.
  - [x] Add patient forms capture/edit flow in Mini App runtime with linked-patient validation.
    - [x] Backend storage-backed capture/edit endpoint exists: migration `backend/alembic/versions/0028_telegram_patient_form_submissions.py` creates `telegram_patient_form_submissions`, `TelegramPatientFormSubmission` maps it, and `POST /api/v1/telegram/mini-app/forms/submissions` validates Mini App `initData`, linked patient scope, known form/field keys, field types, and max lengths before create/update.
    - [x] Frontend forms tab now provides editable textarea/text/checkbox controls from the safe preview schema, supports draft save and final submit, and posts only from trusted Mini App `initData` to `/api/v1/telegram/mini-app/forms/submissions`.
    - [x] Persisted edit reload is closed: `/api/v1/telegram/mini-app/forms/preview` hydrates existing saved submission answers/status into the safe form payload, and `PatientPanel.jsx` seeds the editable UI from that protected payload after reopening the Mini App.
- [x] Implement patient cabinet inside the protected Mini App flow.
  - [x] Backend protected cabinet summary endpoint exists: `POST /api/v1/telegram/mini-app/cabinet/summary` validates Telegram Mini App `initData`, resolves linked patient scope, rejects wrong-patient scope, and returns safe profile, appointment, visit, queue, payment-total, and ready-report metadata without Telegram chat/user ids or PDF payloads.
  - [x] Frontend `PatientPanel.jsx` cabinet tab renders the protected summary from `/api/v1/telegram/mini-app/cabinet/summary` with profile, payment totals, appointments, visits, queue, and ready-report metadata while keeping PDF and medical details out of plain chat.
- [x] Implement payment details inside the protected Mini App flow.
  - [x] Frontend `/patient/payments` now resolves to a protected payment summary in `frontend/src/pages/PatientPanel.jsx`, requires Telegram Mini App `initData`, reads safe totals from `/api/v1/telegram/mini-app/cabinet/summary`, and keeps online payment/refund actions disabled in Telegram.
- [x] Implement protected result/report viewing inside the Mini App flow.
  - [x] Backend protected PDF download endpoint exists: `POST /api/v1/telegram/mini-app/reports/download` validates Telegram Mini App `initData`, linked patient scope, report ownership, and ready status before returning a PDF response without Telegram chat/user ids.
  - [x] Frontend `PatientPanel.jsx` documents/results tab lists ready report metadata from the protected cabinet summary and opens PDFs through `/api/v1/telegram/mini-app/reports/download` with Telegram Mini App `initData`.
- [x] Add an aggregate backend-only patient Mini App manifest slice: `POST /api/v1/telegram/mini-app/patient/manifest` in `backend/app/api/v1/endpoints/telegram_webhook.py` validates Mini App `initData`, resolves linked patient scope, and returns appointment/forms/cabinet/payments/results capability status without exposing forms, cabinet records, payment records, provider payloads, report IDs, file URLs, PDFs, diagnoses, or medical results, with forged/staff/unlinked/missing-token coverage in `backend/tests/unit/test_telegram_webhook_security.py`.
- [x] Surface aggregate Mini App manifest readiness to admins: `backend/app/api/v1/endpoints/admin_telegram.py` publishes a `patient_mini_app_manifest` integration-status feature contract for `POST /api/v1/telegram/mini-app/patient/manifest`, and `frontend/src/components/TelegramManager.jsx` shows the safe endpoint readiness without enabling runtime bot actions or exposing records.
- [x] Route linked patient section entry buttons to the protected Mini App shell: `backend/app/api/v1/endpoints/telegram_webhook.py` now returns Telegram `web_app` inline buttons to `/telegram/mini-app/patient?section=<capability>` for forms, documents/results, doctors/appointments, and cabinet, keeps unlinked or missing-frontend fallbacks on the safe services menu, and `backend/tests/unit/test_telegram_webhook_security.py` verifies no patient/internal IDs or legacy `/patient?tab=` links are exposed.
- [x] Honor Mini App section deep links in the frontend shell: `frontend/src/App.jsx` whitelists `?section=` values, highlights the selected manifest capability, ignores unknown section values, and keeps direct no-`initData` access on the non-sensitive unavailable state.
- [x] Queue Mini App empty state distinguishes service availability from active queue presence and guides patients to registration or a fresh Telegram link when no active queue exists.
- [x] Mini App capability cards are navigable status cards rather than static tiles: `frontend/src/App.jsx` preserves the protected Mini App URL, updates only the canonical `section` query parameter, and `frontend/src/__tests__/telegramMiniAppDeepLinkGuardrails.test.js` guards against legacy `/patient?tab=` URLs or raw patient identifiers.
- [x] Mini App mobile header keeps the title and session badge from competing on narrow screens: `frontend/src/App.jsx` gives the title group a wrapping flex basis and caps the badge width, while `frontend/src/__tests__/telegramMiniAppExpiredLinkGuardrails.test.js` preserves the responsive header contract.
- [x] Add tests for forged `initData`, expired auth, wrong patient scope, and direct URL access without Telegram identity: `backend/tests/unit/test_telegram_mini_app_init_data.py` covers `hash_mismatch`, `auth_date_expired`, `patient_scope_mismatch`, and missing Telegram `user` identity rejection.

### Phase 6: AI assistant approval flows

- [x] Status: complete for the first protected Telegram AI approval runtime. `backend/app/api/v1/endpoints/admin_telegram.py` now publishes a Phase 6 AI approval contract, sends safe staff Telegram approval alerts that link only to protected app routes, captures accepted/rejected outcomes in hash-only audit payloads, and keeps Telegram AI flows non-mutating; covered by `backend/tests/unit/test_telegram_ai_approval_flows.py`.
- [x] Add doctor draft review notification that links to protected EMR, not plain-chat medical content: `POST /api/v1/admin/telegram/ai-approval-alerts` supports `doctor_draft_review`, sends a safe Telegram alert to the linked doctor chat, and links to the protected doctor AI/EMR surface without diagnosis, EMR text, patient name, documents, or raw target identifiers; covered by `backend/tests/unit/test_telegram_ai_approval_flows.py`.
- [x] Capture doctor accepted/rejected outcome for AI draft feedback: `POST /api/v1/admin/telegram/ai-approval-outcomes` records `accepted`/`rejected` doctor feedback as `telegram_ai_approval_outcome_recorded` audit data with only safe workflow metadata and target-reference hashes; covered by `backend/tests/unit/test_telegram_ai_approval_flows.py`.
- [x] Add queue overload suggestion alerts for admin/registrar with protected dashboard links: the `queue_overload_alert` workflow allows only queue aggregate metrics and links to the protected registrar queue dashboard; covered by `backend/tests/unit/test_telegram_ai_approval_flows.py`.
- [x] Add payment anomaly alerts for cashier/admin with protected dashboard links: the `payment_anomaly_alert` workflow allows only payment aggregate/reconciliation metrics and links to the protected cashier payment dashboard; covered by `backend/tests/unit/test_telegram_ai_approval_flows.py`.
- [x] Add owner daily AI summary with safe high-level operational metrics only: the `owner_daily_summary` workflow allows only high-level operational counters/totals and links to protected admin analytics; covered by `backend/tests/unit/test_telegram_ai_approval_flows.py`.
- [x] Capture accepted/rejected admin outcomes for future workflow quality: the shared outcome endpoint accepts admin/registrar/cashier/owner outcomes for non-medical workflows and stores sanitized reason codes without free-text leakage; covered by `backend/tests/unit/test_telegram_ai_approval_flows.py`.
- [x] Ensure AI workflow orchestration cannot autonomously mutate medical, queue, payment, or schedule state without human confirmation: the contract sets `autonomous_mutation_allowed=false`, the alert endpoint only sends Telegram messages, and the outcome endpoint only writes audit records; covered by `backend/tests/unit/test_telegram_ai_approval_flows.py`.
- [x] Add tests for no diagnosis/full EMR leakage in AI Telegram messages: `backend/tests/unit/test_telegram_ai_approval_flows.py` covers safe message building, protected alert sending, hash-only audit storage, accepted/rejected outcome capture, and the no-autonomous-mutation contract.

## Continuous Plan Improvement Automation

Use this loop after every Telegram implementation slice:

- [ ] Before editing runtime code, read this plan plus the canonical runtime/test files named in Current Implementation Snapshot.
- [ ] For each implementation slice, copy the relevant unchecked roadmap item into the task brief as the explicit target.
- [ ] After implementation, update the checkbox state in this file in the same patch or PR.
- [ ] A checked item must cite or be traceable to a runtime file, migration if applicable, and targeted validation.
- [ ] If a feature is discovered in legacy or disconnected code, add a note under the matching phase instead of marking it complete.
- [ ] If validation exposes a narrower missing piece, replace the broad unchecked item with smaller checkboxes.
- [ ] Keep provider names, token TTL, identity rules, and supported language list synchronized with runtime configuration.
- [ ] When Telegram files change without this plan changing, treat that as a plan-drift warning during review.

Future automation backlog:

- [x] Add a lightweight repository check that warns when Telegram runtime files change without a corresponding update to this plan: `scripts/check_telegram_plan_drift.py` inspects changed Telegram runtime files, warns when this plan is absent, and supports `--fail-on-warning` for a later CI gate.
- [x] Add a script or CI job that prints all unchecked Telegram product roadmap items for release review: `scripts/report_unchecked_telegram_plan_items.py` skips process-only checklist sections and prints each product unchecked checkbox with section path and line number via `python scripts/report_unchecked_telegram_plan_items.py`.
- [x] Add a plan drift check that flags stale provider names, unsupported language codes, and hardcoded placeholder URLs: `scripts/check_telegram_plan_content.py` warns on stale provider names, unsupported patient language codes, and placeholder/local URLs in this strategy plan, with `--fail-on-warning` available for a later CI gate.
- [x] Add a test inventory check that maps each checked roadmap item to at least one targeted test or smoke command: `scripts/report_telegram_plan_test_inventory.py` reports checked items with detected test/smoke evidence and can use `--fail-on-missing` once historical roadmap evidence is fully backfilled.
- [x] Add release-note generation from newly checked items so rollout evidence stays aligned with the plan: `scripts/report_telegram_plan_release_notes.py` compares checked roadmap items across refs or supplied plan files and prints release-note bullets for newly checked items.

## Acceptance Criteria

Plan artifact acceptance:

- [x] Plan exists at `.ai-factory/plans/telegram-bot-clinic-full-strategy.md`.
- [x] Patient bot v1 explicitly supports only Russian and Uzbek Latin.
- [x] The document names and integrates EMR, registrar, queue, QR queue, payments, notifications, reports, and AI.
- [x] Telegram is defined as an operational layer, not a medical record store.
- [x] Security section blocks sensitive medical data in plain Telegram messages.
- [x] QR/start links use one-time signed tokens and do not expose internal identifiers.
- [x] Roadmap is now sliced into backend, frontend, test, and rollout tasks with checkbox state.
- [x] Partially closed phases include completed subitems and open subitems.
- [x] Continuous plan improvement rules are documented.

Runtime acceptance still open:

- [x] Phase 1 is complete after the first real event-backed patient Telegram notification call-site is wired and verified.
- [x] Phase 2 is complete after expired/replayed/malformed/consumed token rollout checks are verified.
- [x] Phase 3 is complete after real payment entry and provider reconciliation alerts are verified.
- [x] Phase 4 is complete after confirmed non-medical staff state-changing actions are enabled action by action with idempotency and audit; medical document publishing remains deferred to the protected medical approval workflow.
- [x] Phase 5 protected-flow implementation is complete after Mini App `initData` validation, patient-scope flows, native session acceptance, and registrar-reviewed booking requests are verified. Focused request integration verifies the Registrar lifecycle; this does not replace the full pre-release staging checklist.
- [x] Phase 6 is complete after AI approval flows capture accepted/rejected outcomes without exposing medical details in plain chat; covered by `backend/tests/unit/test_telegram_ai_approval_flows.py`.
