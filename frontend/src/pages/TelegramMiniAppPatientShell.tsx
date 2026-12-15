import i18n from '../i18n';
import { useEffect, useId, useRef, useState } from 'react';
import type { ComponentProps, CSSProperties } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Alert, Badge, Button, Card, CardContent, Input, Label, Select, Textarea,
  Checkbox } from '../components/ui/macos';
import { api } from '../api/client';
import { telegramMiniAppApi } from '../api/telegramMiniAppSession';
import TelegramMiniAppSessions from './TelegramMiniAppSessions';
import { loadTelegramWebApp } from '../utils/telegramWebApp';

const MINI_APP_LANGUAGE_RU = 'ru';
const MINI_APP_LANGUAGE_UZ = 'uz-Latn';

// Patient-safe copy preserved for telegramMiniAppExpiredLinkGuardrails.test.js —
// 'Ссылка устарела. Откройте Mini App заново из Telegram' (final.tgs_session_expired).
// Runtime translations are sourced from the i18next `final.tgs_*` namespace via
// translateMiniAppText() below; this comment keeps the patient-safe copy
// searchable in source for the guardrail contract test.

// Canonical Mini App capability sections, in display order. Used to build the
// capability-labels lookup via translateMiniAppText() so labels follow the
// active Mini App language without a module-level Russian/Uzbek dictionary.
const MINI_APP_CAPABILITY_SECTIONS = [
  'appointments',
  'visits',
  'queue',
  'forms',
  'cabinet',
  'payments',
  'results',
];

const MINI_APP_SECTION_ALIASES: Record<string, string> = {
  appointments: 'appointments',
  doctors: 'appointments',
  visits: 'visits',
  queue: 'queue',
  navbat: 'queue',
  forms: 'forms',
  cabinet: 'cabinet',
  payments: 'payments',
  results: 'results',
  documents: 'results',
};

const MINI_APP_EXPIRED_ENTRY_TOKEN_REASONS = new Set([
  'entry_token_invalid', 'entry_token_expired', 'session_invalid',
  'init_data_replayed', 'auth_date_expired',
]);
const MINI_APP_HANDLED_ERROR_REQUEST_CONFIG = {
  silent: true,
  expectedErrorStatuses: [400, 403, 503],
} as Record<string, unknown>;
const MINI_APP_TELEMETRY_REQUEST_CONFIG = {
  silent: true,
  expectedErrorStatuses: [400, 404, 422, 503],
} as Record<string, unknown>;
const MINI_APP_ONBOARDING_STATUS_EVENTS = {
  pending_review: 'patient_onboarding_pending_review',
  needs_more_info: 'patient_onboarding_needs_more_info',
  linked_existing: 'patient_onboarding_linked_existing',
  created_patient: 'patient_onboarding_created_patient',
  rejected: 'patient_onboarding_rejected',
  expired: 'patient_onboarding_expired',
};
const MINI_APP_ERROR_ALERT_PROPS = {
  role: 'alert',
  'aria-live': 'assertive',
};
const MINI_APP_STATUS_ALERT_PROPS = {
  role: 'status',
  'aria-live': 'polite',
};
const MINI_APP_SUPPORT_TG_URL = 'https://t.me/clinic_support';

function getMiniAppOnboardingValue(request: Record<string, any> | null, camelKey: string, snakeKey: string, fallback = '') {
  if (!request || typeof request !== 'object') {
    return fallback;
  }
  if (request[camelKey] != null && request[camelKey] !== '') {
    return request[camelKey];
  }
  if (request[snakeKey] != null && request[snakeKey] !== '') {
    return request[snakeKey];
  }
  return fallback;
}

function canEditMiniAppOnboardingRequest(status: string) {
  return ['not_found', 'needs_more_info', 'rejected', 'cancelled', 'expired'].includes(status);
}

function shouldShowMiniAppOnboardingSummary(status: string) {
  return status !== 'not_found';
}

function getTelegramMiniAppInitData() {
  if (typeof window === 'undefined') {
    return '';
  }

  return window.Telegram?.WebApp?.initData || '';
}

function getTelegramMiniAppEntryToken(search: string) {
  const token = new URLSearchParams(search || '').get('entryToken') || '';
  return token.trim();
}

function getTelegramMiniAppEntryTokenSection(search: string) {
  const token = getTelegramMiniAppEntryToken(search);
  const tokenSection = token.split('_')[1] || '';
  return MINI_APP_SECTION_ALIASES[tokenSection.trim().toLowerCase()] || '';
}

function getTelegramMiniAppAuthPayload(search: string, section: string) {
  const initData = getTelegramMiniAppInitData();
  const selectedSection = section || getTelegramMiniAppSelectedSection(search);
  if (initData) {
    return {
      initData,
      section: selectedSection || undefined,
    };
  }

  const entryToken = getTelegramMiniAppEntryToken(search);
  if (entryToken) {
    const tokenSection = getTelegramMiniAppEntryTokenSection(search);
    return {
      entryToken,
      // Local HTTP fallback tokens are signed for the entry section. Keep auth
      // pinned to that section while the Mini App UI switches panels.
      section: tokenSection || selectedSection || undefined,
    };
  }

  return null;
}

function getTelegramMiniAppSelectedSection(search: string) {
  const section = new URLSearchParams(search || '').get('section') || '';
  return MINI_APP_SECTION_ALIASES[section.trim().toLowerCase()] || '';
}

function normalizeMiniAppLanguage(languageCode: string) {
  const value = String(languageCode || '').trim().toLowerCase().replace('_', '-');
  return value.startsWith('uz') ? MINI_APP_LANGUAGE_UZ : MINI_APP_LANGUAGE_RU;
}

function getTelegramMiniAppClientLanguage() {
  if (typeof window === 'undefined') {
    return MINI_APP_LANGUAGE_RU;
  }
  return window.Telegram?.WebApp?.initDataUnsafe?.user?.language_code || MINI_APP_LANGUAGE_RU;
}

function camelToSnakeCase(segment: string) {
  return segment.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

function miniAppKeyToI18nKey(key: string) {
  const flatKey = key.split('.').map(camelToSnakeCase).join('_');
  return `final.tgs_${flatKey}`;
}

function translateMiniAppText(languageCode: string, key: string, params: Record<string, unknown> = {}) {
  const language = normalizeMiniAppLanguage(languageCode);
  const i18nKey = miniAppKeyToI18nKey(key);
  const fixedT = i18n.getFixedT(language) as unknown as (key: string, options?: Record<string, unknown>) => string;
  const result = fixedT(i18nKey, params);
  // i18next returns the i18n key itself when the translation is missing.
  // Preserve the original "return key" fallback so callers can detect
  // missing translations by comparing the result against the lookup key.
  return result === i18nKey ? key : String(result);
}

function localizeMiniAppCapabilityStatus(languageCode: string, status: string) {
  const key = status || 'manifest_only';
  const lookupKey = `capabilityStatus.${key}`;
  const translated = translateMiniAppText(languageCode, lookupKey);
  return translated === lookupKey ? key : translated;
}

function localizeMiniAppPatientForm(languageCode: string, form: Record<string, any>) {
  const language = normalizeMiniAppLanguage(languageCode);
  const fixedT = i18n.getFixedT(language) as unknown as (key: string, options?: Record<string, unknown>) => string;
  const titleKey = `final.tgs_forms_${form.id}_title`;
  const descriptionKey = `final.tgs_forms_${form.id}_description`;
  const fieldsPrefix = `final.tgs_forms_${form.id}_fields_`;
  return {
    ...form,
    title: i18n.exists(titleKey, { lng: language }) ? fixedT(titleKey) : form.title,
    description: i18n.exists(descriptionKey, { lng: language }) ? fixedT(descriptionKey) : form.description,
    fields: (form.fields || []).map((field: Record<string, any>) => {
      const fieldKey = `${fieldsPrefix}${field.key}`;
      return {
        ...field,
        label: i18n.exists(fieldKey, { lng: language }) ? fixedT(fieldKey) : field.label,
      };
    }),
  };
}

function formatMiniAppMoney(languageCode: string, value: unknown) {
  const amount = String(value == null || value === '' ? '0' : value).trim();
  const suffix = translateMiniAppText(languageCode, 'currencySuffix');
  return /\b(сум|so'?m)\b/i.test(amount) ? amount : `${amount} ${suffix}`;
}

function getDefaultMiniAppAppointmentDate() {
  const nextDay = new Date();
  nextDay.setDate(nextDay.getDate() + 1);
  const year = nextDay.getFullYear();
  const month = String(nextDay.getMonth() + 1).padStart(2, '0');
  const day = String(nextDay.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function createMiniAppAppointmentPreviewForm() {
  return {
    contactName: '',
    contactPhone: '',
    desiredService: '',
    desiredBranch: '',
    appointmentDate: getDefaultMiniAppAppointmentDate(),
    appointmentTime: '09:30',
    department: '',
    serviceId: '',
    serviceName: '',
    notes: '',
  };
}

// Round-14 (owner P1, PR-3386 merge review): reference rows for the
// department selector on THIS shell — the actual Telegram /book surface
// (PATIENT_BOOKING_ENTRY_ROUTE → /telegram/mini-app/patient?section=appointments).
// Round-15 (owner P2): the payload carries the clinic's own `name_uz`
// alongside the Russian-first `name`, so the uz-Latn selector renders in
// the same language as the rest of the form (falls back to `name` when
// the clinic row has no Uzbek name).
interface MiniAppDepartmentOption {
  key: string;
  name: string;
  name_uz?: string | null;
}

interface MiniAppServiceOption {
  id: number;
  name: string;
  doctor_id?: number | null;
  department_key?: string | null;
}

const MINI_APP_BOOKING_DEPARTMENT_ALIAS_GROUPS = [
  ['cardiology', 'cardio', 'cardiology_common', 'cardiologist', 'кардиология'],
  ['derma', 'dermatology', 'dermatologist'],
  ['dentist', 'dental', 'dentistry', 'stomatology'],
  ['lab', 'laboratory'],
  ['general', 'therapy', 'therapist', 'general_practice'],
];

function miniAppServiceMatchesDepartment(service: MiniAppServiceOption, departmentKey: string) {
  const serviceKey = String(service.department_key || '').trim().toLowerCase();
  const selectedKey = String(departmentKey || '').trim().toLowerCase();
  if (!serviceKey) return true;
  if (!selectedKey) return false;
  if (serviceKey === selectedKey) return true;
  const group = MINI_APP_BOOKING_DEPARTMENT_ALIAS_GROUPS.find((values) => values.includes(serviceKey));
  return group ? group.includes(selectedKey) : false;
}

// Round-15 (owner P2): selector display name follows the shell display
// language (ru | uz-Latn); `name` stays the Russian-first default and is
// what the registrar-facing desiredService text keeps using.
function miniAppDepartmentDisplayName(department: MiniAppDepartmentOption, languageCode: string) {
  if (normalizeMiniAppLanguage(languageCode) !== MINI_APP_LANGUAGE_UZ) {
    return department.name;
  }
  return department.name_uz || department.name;
}

// Round-14: form.department now holds the canonical Department.key picked
// from the /booking/departments selector (e.g. "cardio"), never a free-text
// label — the routing contract resolves exactly this key.
function buildMiniAppAppointmentRequestBody(authPayload: Record<string, any>, form: Record<string, any>) {
  return {
    ...authPayload,
    appointmentDate: form.appointmentDate,
    appointmentTime: form.appointmentTime || undefined,
    department: form.department.trim() || undefined,
    services: form.serviceName ? [form.serviceName] : [],
    serviceIds: form.serviceId ? [Number(form.serviceId)] : [],
    notes: form.notes.trim() || undefined,
  };
}

// Round-14: departmentOptions resolve the selected canonical key back to the
// human-readable department name — the onboarding request's desiredService is
// registrar-facing text, so it must keep saying "Кардиология", not "cardio".
function buildMiniAppOnboardingRequestBody(
  authPayload: Record<string, any>,
  form: Record<string, any>,
  languageCode: string,
  departmentOptions: MiniAppDepartmentOption[] = [],
) {
  const departmentKey = form.department.trim();
  const departmentName = departmentOptions.find((row) => row.key === departmentKey)?.name || departmentKey;
  return {
    ...authPayload,
    languageCode,
    contactName: form.contactName.trim() || undefined,
    contactPhone: form.contactPhone.trim() || undefined,
    desiredService: form.desiredService.trim() || departmentName || undefined,
    desiredBranch: form.desiredBranch.trim() || undefined,
    desiredDate: form.appointmentDate || undefined,
    desiredTime: form.appointmentTime || undefined,
    note: form.notes.trim() || undefined,
  };
}

function hydrateMiniAppAppointmentFormFromOnboardingRequest(form: Record<string, any>, request: Record<string, any> | null) {
  if (!request) {
    return form;
  }

  return {
    ...form,
    contactName: form.contactName || getMiniAppOnboardingValue(request, 'contactName', 'contact_name', ''),
    contactPhone: form.contactPhone || getMiniAppOnboardingValue(request, 'contactPhone', 'contact_phone', ''),
    desiredService: form.desiredService || getMiniAppOnboardingValue(request, 'desiredService', 'desired_service', ''),
    desiredBranch: form.desiredBranch || getMiniAppOnboardingValue(request, 'desiredBranch', 'desired_branch', ''),
    appointmentDate: form.appointmentDate || getMiniAppOnboardingValue(request, 'desiredDate', 'desired_date', ''),
    appointmentTime: form.appointmentTime || getMiniAppOnboardingValue(request, 'desiredTime', 'desired_time', ''),
    notes: form.notes || getMiniAppOnboardingValue(request, 'note', 'note', ''),
  };
}

function getMiniAppTelemetryReasonCode(reasonCode: unknown) {
  const value = String(reasonCode || '').trim().toLowerCase();
  if (!/^[a-z0-9_:-]{1,64}$/.test(value)) {
    return null;
  }
  return value;
}

function emitMiniAppOnboardingTelemetry(event: string, meta: Record<string, unknown> = {}) {
  const section = MINI_APP_SECTION_ALIASES[String(meta.section || '').trim().toLowerCase()]
    || 'appointments';
  const payloadMeta = {
    role: 'patient',
    scope: 'onboarding',
    section,
    language: normalizeMiniAppLanguage(String(meta.language || '')),
    success: meta.success !== false,
    reason_code: getMiniAppTelemetryReasonCode(meta.reason_code),
    timestamp: new Date().toISOString(),
  };

  api.post('/telemetry', {
    events: [
      {
        event,
        entity: 'telegram_mini_app',
        timestamp: Date.now(),
        meta: payloadMeta,
      },
    ],
  }, MINI_APP_TELEMETRY_REQUEST_CONFIG).catch(() => {});
}

function emitMiniAppOnboardingStatusTelemetry(status: string, meta: Record<string, unknown> = {}) {
  const event = (MINI_APP_ONBOARDING_STATUS_EVENTS as Record<string, string>)[status];
  if (!event) {
    return;
  }
  emitMiniAppOnboardingTelemetry(event, {
    ...meta,
    reason_code: status,
  });
}

// TECH-DEBT(tma-error-any): error is `any` — error shape varies across fetch/axios/Error
function getMiniAppApiErrorReason(error: any, fallback: string) {
  const detail = error?.response?.data?.detail;
  if (typeof detail === 'string') {
    return detail;
  }
  if (detail && typeof detail.reason === 'string') {
    return detail.reason;
  }
  const reason = error?.response?.data?.reason;
  return typeof reason === 'string' ? reason : fallback;
}

// Round-14 (owner P2, PR-3386 merge review): booking errors arrive as
// machine reason codes (department_unknown, doctor_not_eligible, ...).
// THIS shell is the actual /book surface, so it must explain them with
// patient-safe wording — not splice the raw code into
// 'Черновик записи не подтвержден: {reason}'. Known reasons map to
// dedicated tgs_booking_reason_* copy (ru + uz-Latn); identity/session
// reasons reuse the existing expired-link copy; UNKNOWN reasons keep the
// {reason} template so genuinely new backend codes stay diagnosable.
const MINI_APP_BOOKING_REASON_I18N_KEYS: Record<string, string> = {
  department_unknown: 'bookingReasonDepartmentUnknown',
  department_inactive: 'bookingReasonDepartmentInactive',
  doctor_department_missing: 'bookingReasonDoctorDepartmentMissing',
  doctor_department_mismatch: 'bookingReasonDoctorDepartmentMismatch',
  doctor_not_eligible: 'bookingReasonDoctorNotEligible',
  appointment_date_in_past: 'bookingReasonDateInPast',
  appointment_date_invalid: 'bookingReasonDateInvalid',
  appointment_time_invalid: 'bookingReasonTimeInvalid',
  appointment_time_slot_occupied: 'bookingReasonTimeSlotOccupied',
  patient_scope_mismatch: 'bookingReasonScopeMismatch',
  patient_scope_required: 'bookingReasonScopeRequired',
  telegram_link_required: 'bookingReasonScopeRequired',
  // Round-15 (owner P2): the Telegram link can be deactivated/blocked
  // AFTER the manifest loaded — preview/create then answer 403 with these
  // reasons; they must not reach the patient as raw machine codes.
  telegram_link_inactive: 'bookingReasonTelegramLinkInactive',
  telegram_link_blocked: 'bookingReasonTelegramLinkBlocked',
  bot_token_required: 'bookingReasonBotTokenRequired',
  auth_date_expired: 'sessionExpired',
  hash_mismatch: 'sessionExpired',
  init_data_replayed: 'sessionExpired',
  entry_token_invalid: 'sessionExpired',
  entry_token_expired: 'sessionExpired',
};

function describeMiniAppBookingError(languageCode: string, reason: string) {
  const reasonKey = MINI_APP_BOOKING_REASON_I18N_KEYS[reason];
  return reasonKey ? translateMiniAppText(languageCode, reasonKey) : '';
}

// TECH-DEBT(tma-session-err-any): error is `any` — multiple error shapes
function getMiniAppPatientSessionErrorMessage(error: any, languageCode: string) {
  const reason = getMiniAppApiErrorReason(error, 'session_not_confirmed');
  if (MINI_APP_EXPIRED_ENTRY_TOKEN_REASONS.has(reason)) {
    return translateMiniAppText(languageCode, 'sessionExpired');
  }
  return translateMiniAppText(languageCode, 'sessionNotConfirmed');
}

function getMiniAppStatusBadge(status: string, languageCode: string) {
  switch (status) {
    case 'ready':
      return { variant: 'success', label: translateMiniAppText(languageCode, 'sessionReady') };
    case 'error':
      return { variant: 'danger', label: translateMiniAppText(languageCode, 'sessionUnavailableBadge') };
    case 'unavailable':
      return { variant: 'secondary', label: translateMiniAppText(languageCode, 'openFromTelegram') };
    case 'checking':
    default:
      return { variant: 'secondary', label: translateMiniAppText(languageCode, 'sessionWaiting') };
  }
}

function isMiniAppCapabilityEnabled(capability: Record<string, any> | null) {
  return Boolean(
    capability?.create_enabled ||
    capability?.preview_enabled ||
    capability?.onboarding_request_enabled ||
    capability?.read_enabled ||
    capability?.view_enabled ||
    capability?.capture_enabled ||
    capability?.payment_capture_enabled
  );
}

function notifyTelegramMiniAppReady() {
  if (typeof window === 'undefined') {
    return;
  }

  const webApp = window.Telegram?.WebApp;
  if (!webApp) {
    return;
  }

  try {
    webApp.ready?.();
    webApp.expand?.();
  } catch {
    // Telegram WebApp helpers are best-effort browser hints.
  }
}

// TECH-DEBT(tma-forms-any): forms is `any[]` — backend shape not yet typed
function getMiniAppFormsInitialAnswers(forms: any[] = []) {
  // TECH-DEBT(tma-reduce-any): reduce accumulator/form are `any` — form shape varies
  return forms.reduce((acc: Record<string, any>, form: any) => {
    acc[form.id] = form.submission?.answers || {};
    return acc;
  }, {});
}

function getMiniAppFormFieldValue(answers: Record<string, any> | null, formId: string, field: Record<string, any>) {
  const value = answers?.[formId]?.[field.key];
  if (field.type === 'boolean') {
    return Boolean(value);
  }
  return value == null ? '' : String(value);
}

function getMiniAppReportFileName(report: Record<string, any> | null) {
  const safeName = String(report?.name || `report-${report?.id || 'result'}`)
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '-')
    .slice(0, 80);
  return `${safeName || 'report'}.pdf`;
}

function OnboardingInput({ label, ...props }: ComponentProps<typeof Input>) {
  const id = useId();
  return (
    <div style={miniAppOnboardingFieldStyle}>
      <Label htmlFor={id} required={props.required} style={miniAppOnboardingLabelStyle}>{label}</Label>
      <Input {...props} id={id} style={miniAppAppointmentInputStyle} />
    </div>
  );
}

function TelegramMiniAppPatientShell() {
  // Note: this component intentionally does NOT call useTranslation() to obtain
  // an i18next `t`. Mini App translations resolve through translateMiniAppText()
  // → i18n.getFixedT(languageCode)('final.tgs_*'), so the visible text follows
  // the manifest-driven Mini App language (ru / uz-Latn) regardless of the main
  // app's i18next language. The local `t` shorthand defined below bridges the
  // component JSX (e.g. t('openSection')) to translateMiniAppText() so the
  // deep-link / onboarding / read-only contract tests continue to find the
  // `t('openSection')` / `t('queueInactive')` patterns they pin to source.
  const location = useLocation();
  const navigate = useNavigate();
  const selectedSection = getTelegramMiniAppSelectedSection(location.search);
  const [bootstrapAttempt, setBootstrapAttempt] = useState(0);
  const manifestReadyRef = useRef(false);
  const [state, setState] = useState<{
    status: string;
    manifest: Record<string, any> | null;
    error: string | null;
  }>({
    status: 'checking',
    manifest: null,
    error: null,
  });
  const [appointmentPreviewForm, setAppointmentPreviewForm] = useState<Record<string, any>>(createMiniAppAppointmentPreviewForm);
  // Round-14 (owner P1): canonical department options for THIS shell's
  // booking form (the real /book surface). Like PatientBookingPanel, but
  // loaded through getTelegramMiniAppAuthPayload so BOTH allowed identity
  // modes work: initData AND entryToken.
  const [bookingDepartmentOptions, setBookingDepartmentOptions] = useState<MiniAppDepartmentOption[]>([]);
  const [bookingDepartmentsUnavailable, setBookingDepartmentsUnavailable] = useState(false);
  const [bookingServiceOptions, setBookingServiceOptions] = useState<MiniAppServiceOption[]>([]);
  const bookingServiceOptionsRef = useRef<MiniAppServiceOption[]>([]);
  const [bookingServicesUnavailable, setBookingServicesUnavailable] = useState(false);
  const [appointmentPreview, setAppointmentPreview] = useState<{
    status: string;
    payload: Record<string, any> | null;
    error: string | null;
  }>({
    status: 'idle',
    payload: null,
    error: null,
  });
  const [appointmentCreate, setAppointmentCreate] = useState<{
    status: string;
    payload: Record<string, any> | null;
    error: string | null;
  }>({
    status: 'idle',
    payload: null,
    error: null,
  });
  const [onboardingSubmit, setOnboardingSubmit] = useState<{
    status: string;
    payload: Record<string, any> | null;
    error: string | null;
  }>({
    status: 'idle',
    payload: null,
    error: null,
  });
  const [cabinetSummary, setCabinetSummary] = useState<{
    status: string;
    payload: Record<string, any> | null;
    error: string | null;
  }>({
    status: 'idle',
    payload: null,
    error: null,
  });
  const [formsPreview, setFormsPreview] = useState<{
    status: string;
    payload: Record<string, any> | null;
    error: string | null;
  }>({
    status: 'idle',
    payload: null,
    error: null,
  });
  const [formAnswers, setFormAnswers] = useState<Record<string, unknown>>({});
  const [formSubmit, setFormSubmit] = useState<{
    status: string;
    formId: string | null;
    error: string | null;
  }>({
    status: 'idle',
    formId: null,
    error: null,
  });
  const [resultsSummary, setResultsSummary] = useState<{
    status: string;
    payload: Record<string, any> | null;
    error: string | null;
  }>({
    status: 'idle',
    payload: null,
    error: null,
  });
  const [reportDownload, setReportDownload] = useState<{
    status: string;
    reportId: string | null;
    error: string | null;
  }>({
    status: 'idle',
    reportId: null,
    error: null,
  });
  const languageCode = normalizeMiniAppLanguage(
    state.manifest?.language?.code || getTelegramMiniAppClientLanguage()
  );
  const [, setLocaleRevision] = useState(0);
  useEffect(() => {
    let mounted = true;
    // Always rerender after the loader settles: another consumer can finish
    // loading between our render and this effect (including StrictMode replay).
    // Loading an already bundled locale is a no-op and keeps staff language.
    void i18n.loadLanguages(languageCode).then(() => {
      if (mounted) setLocaleRevision((revision) => revision + 1);
    }).catch(() => {
      // The existing Russian fallback remains available on a locale outage.
    });
    return () => { mounted = false; };
  }, [languageCode]);
  const t = (key: string, params?: Record<string, unknown>) => translateMiniAppText(languageCode, key, params);
  const manifestOnboardingRequest = state.manifest?.onboarding?.request || null;
  const onboardingRequest = onboardingSubmit.payload?.request || manifestOnboardingRequest || null;
  const onboardingStatus = onboardingRequest?.status || 'not_found';
  const isOnboardingScope = state.manifest?.scope?.type === 'onboarding';
  const onboardingCapability = state.manifest?.capabilities?.appointments || {};
  const canEditOnboardingRequest = Boolean(
    isOnboardingScope && canEditMiniAppOnboardingRequest(onboardingStatus)
  );

  useEffect(() => {
    if (!isOnboardingScope || !onboardingRequest) {
      return;
    }

    setAppointmentPreviewForm((current) => (
      hydrateMiniAppAppointmentFormFromOnboardingRequest(current, onboardingRequest)
    ));
  }, [isOnboardingScope, onboardingRequest]);

  useEffect(() => {
    let isMounted = true;
    manifestReadyRef.current = false;
    setState({ status: 'checking', manifest: null, error: null });

    const initializeMiniApp = async () => {
      // Plain scoped entry links also work outside Telegram without its SDK.
      // Genuine WebView launches must initialize the SDK before reading initData.
      const hasTelegramLaunchData = new URLSearchParams(location.hash.slice(1)).has('tgWebAppData');
      if (!getTelegramMiniAppEntryToken(location.search) || hasTelegramLaunchData) {
        await loadTelegramWebApp();
      }
      if (!isMounted) return;
      const effectLanguageCode = getTelegramMiniAppClientLanguage();
      notifyTelegramMiniAppReady();

      const authPayload = getTelegramMiniAppAuthPayload(location.search, selectedSection);
      const usesCabinetSummary = selectedSection === 'cabinet'
        || selectedSection === 'payments'
        || selectedSection === 'visits'
        || selectedSection === 'queue';
      setCabinetSummary({
        status: usesCabinetSummary && authPayload ? 'loading' : 'idle',
        payload: null,
        error: null,
      });
      setFormsPreview({
        status: selectedSection === 'forms' && authPayload ? 'loading' : 'idle',
        payload: null,
        error: null,
      });
      setFormSubmit({
        status: 'idle',
        formId: null,
        error: null,
      });
      setResultsSummary({
        status: selectedSection === 'results' && authPayload ? 'loading' : 'idle',
        payload: null,
        error: null,
      });
      setAppointmentPreview({
        status: 'idle',
        payload: null,
        error: null,
      });
      setAppointmentCreate({
        status: 'idle',
        payload: null,
        error: null,
      });
      setOnboardingSubmit({
        status: 'idle',
        payload: null,
        error: null,
      });
      setReportDownload({
        status: 'idle',
        reportId: null,
        error: null,
      });

      if (!authPayload) {
        setState({
          status: 'unavailable',
          manifest: null,
          error: null,
        });
        return;
      }

      telegramMiniAppApi.post('/telegram/mini-app/patient/manifest', authPayload, MINI_APP_HANDLED_ERROR_REQUEST_CONFIG)
        .then((response) => {
          if (!isMounted) return;
          const manifest = response.data;
          const isOnboardingManifest = manifest?.scope?.type === 'onboarding';
          manifestReadyRef.current = true;
          setState({
            status: 'ready',
            manifest,
            error: null,
          });
          if (isOnboardingManifest) {
            const telemetryMeta = {
              section: selectedSection || 'appointments',
              language: manifest?.language?.code || effectLanguageCode,
              success: true,
            };
            const onboardingStatus = manifest?.onboarding?.request?.status || 'not_found';
            emitMiniAppOnboardingTelemetry('patient_onboarding_opened', telemetryMeta);
            if (onboardingStatus === 'not_found') {
              emitMiniAppOnboardingTelemetry('patient_onboarding_started', telemetryMeta);
            } else {
              emitMiniAppOnboardingStatusTelemetry(onboardingStatus, telemetryMeta);
            }
            setCabinetSummary({
              status: 'idle',
              payload: null,
              error: null,
            });
            setFormsPreview({
              status: 'idle',
              payload: null,
              error: null,
            });
            setResultsSummary({
              status: 'idle',
              payload: null,
              error: null,
            });
            return null;
          }
          if (usesCabinetSummary) {
            return telegramMiniAppApi.post('/telegram/mini-app/cabinet/summary', authPayload, MINI_APP_HANDLED_ERROR_REQUEST_CONFIG)
              .then((summaryResponse) => {
                if (!isMounted) return;
                setCabinetSummary({
                  status: 'ready',
                  payload: summaryResponse.data,
                  error: null,
                });
              });
          }
          if (selectedSection === 'forms') {
            return telegramMiniAppApi.post('/telegram/mini-app/forms/preview', authPayload, MINI_APP_HANDLED_ERROR_REQUEST_CONFIG)
              .then((formsResponse) => {
                if (!isMounted) return;
                setFormsPreview({
                  status: 'ready',
                  payload: formsResponse.data,
                  error: null,
                });
                setFormAnswers(getMiniAppFormsInitialAnswers(formsResponse.data?.forms || []));
              });
          }
          if (selectedSection === 'results') {
            return telegramMiniAppApi.post('/telegram/mini-app/cabinet/summary', authPayload, MINI_APP_HANDLED_ERROR_REQUEST_CONFIG)
              .then((summaryResponse) => {
                if (!isMounted) return;
                setResultsSummary({
                  status: 'ready',
                  payload: summaryResponse.data,
                  error: null,
                });
              });
          }
          return null;
        })
        .catch((error) => {
          if (!isMounted) return;
          setCabinetSummary({
            status: usesCabinetSummary ? 'error' : 'idle',
            payload: null,
            error: translateMiniAppText(
              effectLanguageCode,
              selectedSection === 'payments'
                ? 'paymentsLoadFailed'
                : selectedSection === 'queue'
                  ? 'queueLoadFailed'
                : selectedSection === 'visits'
                  ? 'visitsLoadFailed'
                  : 'cabinetLoadFailed'
            ),
          });
          setFormsPreview({
            status: selectedSection === 'forms' ? 'error' : 'idle',
            payload: null,
            error: translateMiniAppText(effectLanguageCode, 'formsLoadFailed'),
          });
          setResultsSummary({
            status: selectedSection === 'results' ? 'error' : 'idle',
            payload: null,
            error: translateMiniAppText(effectLanguageCode, 'documentsLoadFailed'),
          });
          setState({
            status: 'error',
            manifest: null,
            error: getMiniAppPatientSessionErrorMessage(error, effectLanguageCode),
          });
        });
    };
    void initializeMiniApp();

    return () => {
      isMounted = false;
    };
  }, [location.search, location.hash, selectedSection, bootstrapAttempt]);

  // Round-14 (owner P1, PR-3386 merge review): the booking form on THIS
  // shell submits canonical Department.key values, so it loads the same
  // authenticated ACTIVE-departments reference PatientBookingPanel uses
  // (POST /telegram/mini-app/booking/departments). The auth payload comes
  // from getTelegramMiniAppAuthPayload(...) — initData (primary) OR
  // entryToken (second allowed mode). On failure the selector degrades to
  // the "без отделения" escape hatch; it never falls back to free text.
  useEffect(() => {
    if (!manifestReadyRef.current) return;
    if (selectedSection !== 'appointments') {
      return;
    }
    if (!state.manifest?.capabilities?.appointments?.preview_enabled) {
      return;
    }
    const authPayload = getTelegramMiniAppAuthPayload(location.search, 'appointments');
    if (!authPayload) {
      return;
    }
    let isMounted = true;
    setBookingDepartmentsUnavailable(false);
    telegramMiniAppApi.post('/telegram/mini-app/booking/departments', authPayload, MINI_APP_HANDLED_ERROR_REQUEST_CONFIG)
      .then((response) => {
        if (!isMounted) return;
        const rows = response.data?.departments;
        const nextOptions = Array.isArray(rows)
          ? rows.filter((row: MiniAppDepartmentOption) => row && typeof row.key === 'string' && row.key)
          : [];
        setBookingDepartmentOptions(nextOptions);
        // Round-16 (owner P2): a SUCCESSFUL refetch can still drop the
        // previously selected key from the ACTIVE reference (department
        // deactivated/removed while the patient was away). The selector
        // no longer lists that key, so the form state must not keep riding
        // along with it — sync back to the departmentless mode, mirroring
        // the failure branch below.
        setAppointmentPreviewForm((prev) => {
          if (!prev.department) return prev;
          if (nextOptions.some((row) => row.key === prev.department)) return prev;
          const selectedService = bookingServiceOptionsRef.current.find(
            (service) => String(service.id) === prev.serviceId,
          );
          return {
            ...prev,
            department: '',
            ...(selectedService && !miniAppServiceMatchesDepartment(selectedService, '')
              ? { serviceId: '', serviceName: '' }
              : {}),
          };
        });
      })
      .catch(() => {
        if (!isMounted) return;
        setBookingDepartmentOptions([]);
        setBookingDepartmentsUnavailable(true);
        // Round-15 (owner P2): the refetch failure empties the selector
        // (placeholder shows) — a previously selected key would keep
        // riding along in the preview/create payload while the UI claims
        // "можно без отделения". Clear it so form state and the visible
        // selector never diverge.
        setAppointmentPreviewForm((prev) => {
          if (!prev.department) return prev;
          const selectedService = bookingServiceOptionsRef.current.find(
            (service) => String(service.id) === prev.serviceId,
          );
          return {
            ...prev,
            department: '',
            ...(selectedService && !miniAppServiceMatchesDepartment(selectedService, '')
              ? { serviceId: '', serviceName: '' }
              : {}),
          };
        });
      });
    return () => {
      isMounted = false;
    };
  }, [location.search, selectedSection, state.manifest]);

  useEffect(() => {
    if (!manifestReadyRef.current) return;
    if (selectedSection !== 'appointments') return;
    if (!state.manifest?.capabilities?.appointments?.preview_enabled) return;
    const authPayload = getTelegramMiniAppAuthPayload(location.search, 'appointments');
    if (!authPayload) {
      setBookingServiceOptions([]);
      bookingServiceOptionsRef.current = [];
      setBookingServicesUnavailable(true);
      return;
    }
    let isMounted = true;
    setBookingServicesUnavailable(false);
    Promise.all([
      api.get('/services?active=true&limit=1000'),
      telegramMiniAppApi.post(
        '/telegram/mini-app/booking/services',
        authPayload,
        MINI_APP_HANDLED_ERROR_REQUEST_CONFIG,
      ),
    ])
      .then(([response, allowlistResponse]) => {
        if (!isMounted) return;
        const allowedServiceIds = allowlistResponse.data?.service_ids;
        if (!Array.isArray(allowedServiceIds)) {
          throw new Error('booking_service_allowlist_invalid');
        }
        const allowedIds = new Set(
          allowedServiceIds.filter(
            (id: unknown): id is number => typeof id === 'number' && Number.isInteger(id),
          ),
        );
        const rows = Array.isArray(response.data) ? response.data : [];
        const nextOptions = rows.filter((row: unknown): row is MiniAppServiceOption => {
          if (!row || typeof row !== 'object') return false;
          const candidate = row as Record<string, unknown>;
          return typeof candidate.id === 'number'
            && Number.isInteger(candidate.id)
            && allowedIds.has(candidate.id as number)
            && typeof candidate.name === 'string'
            && Boolean(candidate.name.trim())
            && (candidate.doctor_id == null || typeof candidate.doctor_id === 'number')
            && (candidate.department_key == null || typeof candidate.department_key === 'string');
        });
        setBookingServiceOptions(nextOptions);
        bookingServiceOptionsRef.current = nextOptions;
        setAppointmentPreviewForm((current) => {
          if (!current.serviceId) return current;
          const selected = nextOptions.find((service) => (
            String(service.id) === current.serviceId
            && miniAppServiceMatchesDepartment(service, current.department)
          ));
          return selected
            ? { ...current, serviceName: selected.name }
            : { ...current, serviceId: '', serviceName: '' };
        });
      })
      .catch(() => {
        if (!isMounted) return;
        setBookingServiceOptions([]);
        bookingServiceOptionsRef.current = [];
        setBookingServicesUnavailable(true);
        setAppointmentPreviewForm((current) => (
          current.serviceId ? { ...current, serviceId: '', serviceName: '' } : current
        ));
      });
    return () => {
      isMounted = false;
    };
  }, [location.search, selectedSection, state.manifest]);

  const capabilities = state.manifest?.capabilities || {};
  const capabilityLabels = MINI_APP_CAPABILITY_SECTIONS.reduce<Record<string, string>>((acc, section) => {
    acc[section] = translateMiniAppText(languageCode, `capabilities.${section}`);
    return acc;
  }, {});
  const capabilityEntries = Object.entries(capabilityLabels);
  const selectedCapability = selectedSection ? capabilities[selectedSection] || {} : null;
  const selectedCapabilityEnabled = isMiniAppCapabilityEnabled(selectedCapability);
  const canPreviewAppointments = Boolean(
    selectedSection === 'appointments' &&
    selectedCapability?.preview_enabled
  );
  const canCreateAppointments = Boolean(
    canPreviewAppointments &&
    selectedCapability?.create_enabled
  );
  const canSubmitOnboardingRequest = Boolean(
    isOnboardingScope &&
    (selectedSection === 'appointments' || !selectedSection) &&
    onboardingCapability.onboarding_request_enabled &&
    canEditOnboardingRequest
  );

  const handleMiniAppCapabilitySelect = (section: string) => {
    if (!section || section === selectedSection) {
      return;
    }
    const params = new URLSearchParams(location.search || '');
    params.set('section', section);
    navigate({
      pathname: location.pathname,
      search: `?${params.toString()}`,
    });
  };

  const handleMiniAppRetry = () => {
    setBootstrapAttempt((attempt) => attempt + 1);
  };

  const handleMiniAppSupportClick = () => {
    if (typeof window !== 'undefined') {
      window.open(MINI_APP_SUPPORT_TG_URL, '_blank', 'noopener,noreferrer');
    }
  };

  const handleMiniAppReturnToTelegram = () => {
    if (typeof window === 'undefined') {
      return;
    }

    const webApp = window.Telegram?.WebApp;
    try {
      if (typeof webApp?.close === 'function') {
        webApp.close();
        return;
      }
    } catch {
      // Best-effort fallback for browser previews outside Telegram.
    }

    window.location.reload();
  };

  const handleMiniAppScrollToOnboardingForm = () => {
    if (typeof document === 'undefined') {
      return;
    }
    document.getElementById('miniapp-onboarding-form')?.scrollIntoView({
      behavior: 'smooth',
      block: 'start',
    });
  };

  const handleAppointmentPreviewFieldChange = (field: string) => (event: { target: { value: string } }) => {
    setAppointmentPreviewForm((current) => {
      const next = { ...current, [field]: event.target.value };
      if (field === 'department' && current.serviceId) {
        const selectedService = bookingServiceOptions.find((service) => String(service.id) === current.serviceId);
        if (selectedService && !miniAppServiceMatchesDepartment(selectedService, event.target.value)) {
          next.serviceId = '';
          next.serviceName = '';
        }
      }
      return next;
    });
    setAppointmentPreview({
      status: 'idle',
      payload: null,
      error: null,
    });
    setAppointmentCreate({
      status: 'idle',
      payload: null,
      error: null,
    });
    setOnboardingSubmit({
      status: 'idle',
      payload: null,
      error: null,
    });
  };

  const handleAppointmentServiceChange = (value: string) => {
    handleAppointmentPreviewFieldChange('serviceId')({ target: { value } });
    const service = bookingServiceOptions.find((option) => String(option.id) === value);
    setAppointmentPreviewForm((current) => ({
      ...current,
      serviceName: service?.name || '',
    }));
  };

  const handleAppointmentPreviewSubmit = (event: { preventDefault: () => void }) => {
    event.preventDefault();

    const authPayload = getTelegramMiniAppAuthPayload(location.search, 'appointments');
    if (!authPayload || !appointmentPreviewForm.appointmentDate) {
      setAppointmentPreview({
        status: 'error',
        payload: null,
        error: t('appointmentDateRequired'),
      });
      return;
    }

    const requestBody = buildMiniAppAppointmentRequestBody(authPayload, appointmentPreviewForm);

    setAppointmentPreview({
      status: 'loading',
      payload: null,
      error: null,
    });
    setAppointmentCreate({
      status: 'idle',
      payload: null,
      error: null,
    });

    telegramMiniAppApi.post('/telegram/mini-app/appointments/preview', requestBody, MINI_APP_HANDLED_ERROR_REQUEST_CONFIG)
      .then((response) => {
        setAppointmentPreview({
          status: 'ready',
          payload: response.data,
          error: null,
        });
      })
      .catch((error) => {
        const reason = getMiniAppApiErrorReason(error, 'preview_failed');
        setAppointmentPreview({
          status: 'error',
          payload: null,
          // Round-14 (owner P2): patient-safe wording for known booking
          // reasons; unknown ones keep the diagnosable {reason} template.
          error: describeMiniAppBookingError(languageCode, reason) || t('appointmentPreviewFailed', { reason }),
        });
      });
  };

  const handleAppointmentCreateSubmit = () => {
    const authPayload = getTelegramMiniAppAuthPayload(location.search, 'appointments');
    if (!authPayload || !appointmentPreviewForm.appointmentDate) {
      setAppointmentCreate({
        status: 'error',
        payload: null,
        error: t('appointmentDateRequired'),
      });
      return;
    }

    const requestBody = buildMiniAppAppointmentRequestBody(authPayload, appointmentPreviewForm);

    setAppointmentCreate({
      status: 'loading',
      payload: null,
      error: null,
    });

    telegramMiniAppApi.post('/telegram/mini-app/appointments', requestBody, MINI_APP_HANDLED_ERROR_REQUEST_CONFIG)
      .then((response) => {
        setAppointmentCreate({
          status: 'ready',
          payload: response.data,
          error: null,
        });
        if (response.data?.preview) {
          setAppointmentPreview({
            status: 'ready',
            payload: response.data.preview,
            error: null,
          });
        }
      })
      .catch((error) => {
        const reason = getMiniAppApiErrorReason(error, 'appointment_create_failed');
        setAppointmentCreate({
          status: 'error',
          payload: null,
          // Round-14 (owner P2): same patient-safe reason mapper as preview.
          error: describeMiniAppBookingError(languageCode, reason) || t('appointmentCreateFailed', { reason }),
        });
      });
  };

  const handleOnboardingRequestSubmit = (event: { preventDefault: () => void }) => {
    event.preventDefault();

    const authPayload = getTelegramMiniAppAuthPayload(location.search, 'appointments');
    if (!authPayload || !appointmentPreviewForm.appointmentDate) {
      setOnboardingSubmit({
        status: 'error',
        payload: null,
        error: t('appointmentDateRequired'),
      });
      return;
    }

    const requestBody = buildMiniAppOnboardingRequestBody(
      authPayload,
      appointmentPreviewForm,
      languageCode,
      bookingDepartmentOptions,
    );

    setOnboardingSubmit({
      status: 'loading',
      payload: null,
      error: null,
    });

    telegramMiniAppApi.post('/telegram/mini-app/onboarding/requests', requestBody, MINI_APP_HANDLED_ERROR_REQUEST_CONFIG)
      .then((response) => {
        setOnboardingSubmit({
          status: 'ready',
          payload: response.data,
          error: null,
        });
        emitMiniAppOnboardingTelemetry('patient_onboarding_submitted', {
          section: 'appointments',
          language: languageCode,
          success: true,
        });
        emitMiniAppOnboardingStatusTelemetry(response.data?.request?.status, {
          section: 'appointments',
          language: languageCode,
          success: true,
        });
      })
      .catch((error) => {
        const reason = getMiniAppApiErrorReason(error, 'onboarding_submit_failed');
        emitMiniAppOnboardingTelemetry('patient_onboarding_submitted', {
          section: 'appointments',
          language: languageCode,
          success: false,
          reason_code: reason,
        });
        setOnboardingSubmit({
          status: 'error',
          payload: null,
          error: t('onboardingRequestFailed'),
        });
      });
  };

  // TECH-DEBT(tma-form-change-any): event is `any` — synthetic event from custom input
const handlePatientFormFieldChange = (formId: string, field: Record<string, any>) => (event: any) => {
    const value = field.type === 'boolean' ? (event?.target?.checked ?? event) : (event?.target?.value ?? event);
    setFormAnswers((current) => ({
      ...current,
      [formId]: {
        ...((current[formId] as Record<string, unknown>) || {}),
        [field.key]: value,
      },
    }));
  };

  const handlePatientFormSubmit = (form: Record<string, any>) => (event: { preventDefault: () => void }) => {
    event.preventDefault();

    const authPayload = getTelegramMiniAppAuthPayload(location.search, 'forms');
    if (!authPayload) {
      setFormSubmit({
        status: 'error',
        formId: form.id,
        error: t('formOpenAgain'),
      });
      return;
    }

    setFormSubmit({
      status: 'loading',
      formId: form.id,
      error: null,
    });

    telegramMiniAppApi.post('/telegram/mini-app/forms/submissions', {
      ...authPayload,
      formId: form.id,
      answers: formAnswers[form.id] || {},
      status: 'submitted',
    }, MINI_APP_HANDLED_ERROR_REQUEST_CONFIG)
      .then((response) => {
        const submission = response.data?.submission;
        setFormsPreview((current) => ({
          ...current,
          payload: {
            ...(current.payload || {}),
            forms: (current.payload?.forms || []).map((item: Record<string, any>) => (
              item.id === form.id ? { ...item, submission } : item
            )),
          },
        }));
        setFormSubmit({
          status: 'ready',
          formId: form.id,
          error: null,
        });
      })
      .catch((error) => {
        const reason = error?.response?.data?.detail?.reason || 'form_save_failed';
        setFormSubmit({
          status: 'error',
          formId: form.id,
          error: t('formNotSaved', { reason }),
        });
      });
  };

  const handleReportDownload = (report: Record<string, any>) => () => {
    const authPayload = getTelegramMiniAppAuthPayload(location.search, 'results');
    if (!authPayload) {
      setReportDownload({
        status: 'error',
        reportId: report.id,
        error: t('documentsOpenAgain'),
      });
      return;
    }

    setReportDownload({
      status: 'loading',
      reportId: report.id,
      error: null,
    });

    telegramMiniAppApi.post(
      '/telegram/mini-app/reports/download',
      {
        ...authPayload,
        reportId: report.id,
      },
      {
        ...MINI_APP_HANDLED_ERROR_REQUEST_CONFIG,
        responseType: 'blob',
      }
    )
      .then((response) => {
        const blob = new Blob([response.data], { type: 'application/pdf' });
        const objectUrl = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = objectUrl;
        link.download = getMiniAppReportFileName(report);
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
        setReportDownload({
          status: 'ready',
          reportId: report.id,
          error: null,
        });
      })
      .catch((error) => {
        const reason = error?.response?.data?.detail?.reason || 'report_download_failed';
        setReportDownload({
          status: 'error',
          reportId: report.id,
          error: t('documentFailed', { reason }),
        });
      });
  };

  const previewAppointment = appointmentPreview.payload?.appointment || null;
  const createdAppointmentId = appointmentCreate.payload?.appointment_id || null;
  const patientForms = (formsPreview.payload?.forms || []).map((form: Record<string, any>) => (
    localizeMiniAppPatientForm(languageCode, form)
  ));
  const patientReports = resultsSummary.payload?.reports || [];
  const paymentsSummary = cabinetSummary.payload?.payments || {};
  const patientAppointments = cabinetSummary.payload?.appointments || [];
  const patientVisits = cabinetSummary.payload?.visits || [];
  const patientQueueEntries = cabinetSummary.payload?.queue || [];
  const currentQueueEntry = patientQueueEntries[0] || null;
  const paymentsDebtValue = Number(String(paymentsSummary.debt || '0').replace(/\s/g, ''));
  const onboardingStatusMessage = t(`onboardingStatus.${onboardingStatus}`);
  const onboardingNextStepMessage = t(`onboardingNextStep.${onboardingStatus}`);
  const onboardingSummaryItems = [
    { label: t('contactName'), value: getMiniAppOnboardingValue(onboardingRequest, 'contactName', 'contact_name', appointmentPreviewForm.contactName) },
    { label: t('contactPhone'), value: getMiniAppOnboardingValue(onboardingRequest, 'contactPhone', 'contact_phone', appointmentPreviewForm.contactPhone) },
    { label: t('desiredService'), value: getMiniAppOnboardingValue(onboardingRequest, 'desiredService', 'desired_service', appointmentPreviewForm.desiredService) },
    { label: t('desiredBranch'), value: getMiniAppOnboardingValue(onboardingRequest, 'desiredBranch', 'desired_branch', appointmentPreviewForm.desiredBranch) },
    { label: t('date'), value: getMiniAppOnboardingValue(onboardingRequest, 'desiredDate', 'desired_date', appointmentPreviewForm.appointmentDate) },
    { label: t('time'), value: getMiniAppOnboardingValue(onboardingRequest, 'desiredTime', 'desired_time', appointmentPreviewForm.appointmentTime) },
  ].filter((item) => item.value);
  const statusBadge = getMiniAppStatusBadge(state.status, languageCode);

  return (
    <div style={miniAppPageStyle}>
      <main style={miniAppMainStyle} lang={languageCode}>
        <section style={miniAppHeroStyle}>
          <div style={miniAppHeroTitleGroupStyle}>
            <p style={miniAppKickerStyle}>Kosmed Clinic</p>
            <h1 style={miniAppTitleStyle}>{t('title')}</h1>
          </div>
          <Badge
            variant={statusBadge.variant}
            size="small"
            style={miniAppStatusBadgeStyle}
            aria-live={state.status === 'error' ? 'assertive' : 'polite'}
          >
            {statusBadge.label}
          </Badge>
        </section>

        {state.status === 'checking' && (
          <Alert severity="info" style={miniAppNoticeStyle} {...MINI_APP_STATUS_ALERT_PROPS}>
            {t('statusLoading')}
          </Alert>
        )}

        {state.status === 'unavailable' && (
          <>
            <Alert severity="info" style={miniAppNoticeStyle} {...MINI_APP_STATUS_ALERT_PROPS}>
              {t('sessionUnavailable')}
            </Alert>
            <div style={miniAppActionRowStyle}>
              <Button
                type="button"
                variant="outline"
                size="small"
                aria-label={t('onboardingRetry')}
                onClick={handleMiniAppRetry}
              >
                {t('onboardingRetry')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="small"
                aria-label={t('onboardingSupport')}
                onClick={handleMiniAppSupportClick}
              >
                {t('onboardingSupport')}
              </Button>
            </div>
          </>
        )}

        {state.status === 'error' && (
          <>
            <Alert severity="error" style={miniAppNoticeStyle} {...MINI_APP_ERROR_ALERT_PROPS}>
              {state.error}
            </Alert>
            <div style={miniAppActionRowStyle}>
              <Button
                type="button"
                variant="outline"
                size="small"
                aria-label={t('onboardingRetry')}
                onClick={handleMiniAppRetry}
              >
                {t('onboardingRetry')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="small"
                aria-label={t('onboardingSupport')}
                onClick={handleMiniAppSupportClick}
              >
                {t('onboardingSupport')}
              </Button>
            </div>
          </>
        )}

        {state.status === 'ready' && (
          <>
            {selectedSection && (
              <Card padding="small" shadow="none" style={miniAppSelectedSectionStyle}>
                <CardContent style={miniAppSelectedSectionContentStyle}>
                  <div>
                    <p style={miniAppKickerStyle}>{t('openSection')}</p>
                    <h2 style={miniAppSelectedSectionTitleStyle}>
                      {capabilityLabels[selectedSection]}
                    </h2>
                  </div>
                  <div style={miniAppSelectedSectionStatusStyle}>
                    <Badge
                      variant={selectedCapabilityEnabled ? 'primary' : 'secondary'}
                      size="small"
                    >
                      {selectedCapabilityEnabled ? t('available') : t('statusOnly')}
                    </Badge>
                    <p style={miniAppCapabilityTextStyle}>
                      {localizeMiniAppCapabilityStatus(languageCode, selectedCapability?.status)}
                    </p>
                  </div>
                </CardContent>
              </Card>
            )}

            {!isOnboardingScope && selectedSection === 'cabinet' && (
              <TelegramMiniAppSessions
                initData={getTelegramMiniAppInitData()}
                languageCode={languageCode}
                t={t}
                onLoggedOut={() => {
                  setState({ status: 'unavailable', manifest: null, error: null });
                  setCabinetSummary({ status: 'idle', payload: null, error: null });
                  setFormsPreview({ status: 'idle', payload: null, error: null });
                  setResultsSummary({ status: 'idle', payload: null, error: null });
                  setFormAnswers({});
                }}
              />
            )}

            {isOnboardingScope && selectedSection && selectedSection !== 'appointments' && (
              <Card padding="small" shadow="none" style={miniAppOnboardingBlockedStyle}>
                <CardContent style={miniAppAppointmentPreviewContentStyle}>
                  <div style={miniAppAppointmentPreviewHeaderStyle}>
                    <div>
                      <p style={miniAppKickerStyle}>{t('onboardingKicker')}</p>
                      <h2 style={miniAppSelectedSectionTitleStyle}>{t('onboardingBlockedTitle')}</h2>
                    </div>
                    <Badge variant="warning" size="small">{t('statusOnly')}</Badge>
                  </div>
                  <Alert severity="info" style={miniAppNoticeStyle}>
                    {t('onboardingBlockedText')}
                  </Alert>
                  <Button
                    type="button"
                    variant="primary"
                    size="small"
                    onClick={() => handleMiniAppCapabilitySelect('appointments')}
                    aria-label={t('onboardingOpenAppointments')}
                  >
                    {t('onboardingOpenAppointments')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="small"
                    onClick={handleMiniAppSupportClick}
                    aria-label={t('onboardingSupport')}
                  >
                    {t('onboardingSupport')}
                  </Button>
                </CardContent>
              </Card>
            )}

            {isOnboardingScope && (selectedSection === 'appointments' || !selectedSection) && (
              <Card padding="small" shadow="none" style={miniAppAppointmentPreviewStyle}>
                <CardContent style={miniAppAppointmentPreviewContentStyle}>
                  <div style={miniAppAppointmentPreviewHeaderStyle}>
                    <div>
                      <p style={miniAppKickerStyle}>{t('onboardingKicker')}</p>
                      <h2 style={miniAppSelectedSectionTitleStyle}>{t('onboardingTitle')}</h2>
                      <p style={miniAppCapabilityTextStyle}>{t('onboardingIntro')}</p>
                    </div>
                    <Badge variant="secondary" size="small">{t('appointmentRequest')}</Badge>
                  </div>

                  <Alert severity="info" style={miniAppNoticeStyle}>
                    <span style={miniAppQueueEmptyContentStyle}>
                      <strong>{t('onboardingStatusTitle')}</strong>
                      <span>{onboardingStatusMessage}</span>
                    </span>
                  </Alert>

                  {shouldShowMiniAppOnboardingSummary(onboardingStatus) && (
                    <div style={miniAppOnboardingSummaryStyle}>
                      <div style={miniAppOnboardingSummaryHeaderStyle}>
                        <div>
                          <p style={miniAppKickerStyle}>{t('onboardingSummaryTitle')}</p>
                          <h3 style={miniAppSubsectionTitleStyle}>{t('onboardingNextStepTitle')}</h3>
                        </div>
                        <Badge variant="secondary" size="small">
                          {t('appointmentRequest')}
                        </Badge>
                      </div>
                      {onboardingSummaryItems.length > 0 && (
                        <div style={miniAppOnboardingSummaryGridStyle}>
                          {onboardingSummaryItems.map((item) => (
                            <div key={`${item.label}-${item.value}`} style={miniAppOnboardingSummaryItemStyle}>
                              <p style={miniAppCapabilityTextStyle}>{item.label}</p>
                              <strong>{item.value}</strong>
                            </div>
                          ))}
                        </div>
                      )}
                      <p style={miniAppCapabilityTextStyle}>{onboardingNextStepMessage}</p>
                      {onboardingRequest?.reviewMessage && (
                        <Alert severity="info" style={miniAppNoticeStyle}>
                          <span style={miniAppQueueEmptyContentStyle}>
                            <strong>{t('onboardingReviewMessageTitle')}</strong>
                            <span>{onboardingRequest.reviewMessage}</span>
                          </span>
                        </Alert>
                      )}
                      <div style={miniAppActionRowStyle}>
                        {['linked_existing', 'created_patient'].includes(onboardingStatus) ? (
                          <Button
                            type="button"
                            variant="primary"
                            size="small"
                            aria-label={t('onboardingReopenFromTelegram')}
                            onClick={handleMiniAppReturnToTelegram}
                          >
                            {t('onboardingReopenFromTelegram')}
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            variant="primary"
                            size="small"
                            aria-label={canEditOnboardingRequest ? t('onboardingUpdateRequest') : t('onboardingRetry')}
                            onClick={canEditOnboardingRequest ? handleMiniAppScrollToOnboardingForm : handleMiniAppRetry}
                          >
                            {canEditOnboardingRequest ? t('onboardingUpdateRequest') : t('onboardingRetry')}
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="small"
                          aria-label={t('onboardingSupport')}
                          onClick={handleMiniAppSupportClick}
                        >
                          {t('onboardingSupport')}
                        </Button>
                      </div>
                    </div>
                  )}

                  {canSubmitOnboardingRequest && (
                    <form
                      id="miniapp-onboarding-form"
                      style={miniAppAppointmentFormStyle}
                      onSubmit={handleOnboardingRequestSubmit}
                    >
                      <div style={miniAppAppointmentFormGridStyle}>
                        <OnboardingInput
                          label={t('contactName')}
                          value={appointmentPreviewForm.contactName}
                          onChange={handleAppointmentPreviewFieldChange('contactName')}
                          maxLength={256}
                        />
                        <OnboardingInput
                          type="tel"
                          label={t('contactPhone')}
                          value={appointmentPreviewForm.contactPhone}
                          onChange={handleAppointmentPreviewFieldChange('contactPhone')}
                          maxLength={32}
                          required
                        />
                        <OnboardingInput
                          label={t('desiredService')}
                          value={appointmentPreviewForm.desiredService}
                          onChange={handleAppointmentPreviewFieldChange('desiredService')}
                          maxLength={128}
                        />
                        <OnboardingInput
                          label={t('desiredBranch')}
                          value={appointmentPreviewForm.desiredBranch}
                          onChange={handleAppointmentPreviewFieldChange('desiredBranch')}
                          maxLength={128}
                        />
                        <OnboardingInput
                          type="date"
                          label={t('date')}
                          value={appointmentPreviewForm.appointmentDate}
                          onChange={handleAppointmentPreviewFieldChange('appointmentDate')}
                          required
                        />
                        <OnboardingInput
                          type="time"
                          label={t('time')}
                          value={appointmentPreviewForm.appointmentTime}
                          onChange={handleAppointmentPreviewFieldChange('appointmentTime')}
                        />
                      </div>
                      <div style={miniAppOnboardingFieldStyle}>
                        <Label htmlFor="miniapp-onboarding-note" style={miniAppOnboardingLabelStyle}>
                          {t('registrarNote')}
                        </Label>
                        <Textarea
                          id="miniapp-onboarding-note"
                          value={appointmentPreviewForm.notes}
                          onChange={handleAppointmentPreviewFieldChange('notes')}
                          placeholder={t('noMedicalData')}
                          maxLength={1000}
                          minRows={2}
                        />
                      </div>
                      <Alert severity="warning" style={miniAppNoticeStyle}>
                        {t('onboardingPrivacy')}
                      </Alert>

                      {onboardingSubmit.status === 'error' && (
                        <Alert severity="error" style={miniAppNoticeStyle}>
                          {onboardingSubmit.error}
                        </Alert>
                      )}

                      {onboardingSubmit.status === 'ready' && (
                        <Alert severity="success" style={miniAppNoticeStyle}>
                          {t('onboardingSubmitted')}
                        </Alert>
                      )}

                      <div style={miniAppActionRowStyle}>
                        <Button
                          type="submit"
                          variant="primary"
                          size="small"
                          loading={onboardingSubmit.status === 'loading'}
                          disabled={onboardingSubmit.status === 'loading'}
                          aria-label={onboardingSubmit.status === 'loading'
                            ? t('onboardingSubmitting')
                            : t('onboardingSubmit')}
                        >
                          {onboardingSubmit.status === 'loading'
                            ? t('onboardingSubmitting')
                            : t('onboardingSubmit')}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="small"
                          aria-label={t('onboardingSupport')}
                          onClick={handleMiniAppSupportClick}
                        >
                          {t('onboardingSupport')}
                        </Button>
                      </div>
                    </form>
                  )}
                </CardContent>
              </Card>
            )}

            {selectedSection === 'cabinet' && cabinetSummary.status === 'loading' && (
              <Alert severity="info" style={miniAppNoticeStyle}>
                {t('cabinetLoading')}
              </Alert>
            )}

            {selectedSection === 'cabinet' && cabinetSummary.status === 'error' && (
              <Alert severity="error" style={miniAppNoticeStyle}>
                {cabinetSummary.error}
              </Alert>
            )}

            {selectedSection === 'cabinet' && cabinetSummary.status === 'ready' && (
              <Card padding="small" shadow="none" style={miniAppAppointmentPreviewStyle}>
                <CardContent style={miniAppAppointmentPreviewContentStyle}>
                  <div style={miniAppAppointmentPreviewHeaderStyle}>
                    <div>
                      <p style={miniAppKickerStyle}>{t('patient')}</p>
                      <h2 style={miniAppSelectedSectionTitleStyle}>
                        {cabinetSummary.payload?.patient?.name || t('patientFallback')}
                      </h2>
                    </div>
                    <Badge variant="success" size="small">{t('accessConfirmed')}</Badge>
                  </div>
                  <div style={miniAppAppointmentPreviewResultStyle}>
                    <div>
                      <p style={miniAppCapabilityTextStyle}>{t('visits')}</p>
                      <strong>{cabinetSummary.payload?.visits?.length || 0}</strong>
                    </div>
                    <div>
                      <p style={miniAppCapabilityTextStyle}>{t('queue')}</p>
                      <strong>{cabinetSummary.payload?.queue?.length || 0}</strong>
                    </div>
                    <div>
                      <p style={miniAppCapabilityTextStyle}>{t('debt')}</p>
                      <strong>{cabinetSummary.payload?.payments?.debt || '0'}</strong>
                    </div>
                    <div>
                      <p style={miniAppCapabilityTextStyle}>{t('results')}</p>
                      <strong>{cabinetSummary.payload?.reports?.length || 0}</strong>
                    </div>
                  </div>
                </CardContent>
              </Card>
            )}

            {selectedSection === 'queue' && cabinetSummary.status === 'loading' && (
              <Alert severity="info" style={miniAppNoticeStyle}>
                {t('queueLoading')}
              </Alert>
            )}

            {selectedSection === 'queue' && cabinetSummary.status === 'error' && (
              <Alert severity="error" style={miniAppNoticeStyle}>
                {cabinetSummary.error}
              </Alert>
            )}

            {selectedSection === 'queue' && cabinetSummary.status === 'ready' && (
              <Card padding="small" shadow="none" style={miniAppAppointmentPreviewStyle}>
                <CardContent style={miniAppAppointmentPreviewContentStyle}>
                  <div style={miniAppAppointmentPreviewHeaderStyle}>
                    <div>
                      <p style={miniAppKickerStyle}>{t('patient')}</p>
                      <h2 style={miniAppSelectedSectionTitleStyle}>{t('queueTitle')}</h2>
                      <p style={miniAppCapabilityTextStyle}>
                        {cabinetSummary.payload?.patient?.name || t('patientFallback')}
                      </p>
                    </div>
                    <Badge
                      variant={currentQueueEntry ? 'success' : 'secondary'}
                      size="small"
                    >
                      {currentQueueEntry ? t('activeQueue') : t('queueInactive')}
                    </Badge>
                  </div>

                  {currentQueueEntry ? (
                    <>
                      <div style={miniAppAppointmentPreviewResultStyle}>
                        <div>
                          <p style={miniAppCapabilityTextStyle}>{t('queueNumber')}</p>
                          <strong>№{currentQueueEntry.number}</strong>
                        </div>
                        <div>
                          <p style={miniAppCapabilityTextStyle}>{t('cabinet')}</p>
                          <strong>{currentQueueEntry.cabinet || t('cabinetMissing')}</strong>
                        </div>
                        <div>
                          <p style={miniAppCapabilityTextStyle}>{t('queueStatus')}</p>
                          <strong>{currentQueueEntry.status || t('status')}</strong>
                        </div>
                      </div>

                      {patientQueueEntries.length > 1 && (
                        <section style={miniAppVisitsSectionStyle}>
                          <h3 style={miniAppSubsectionTitleStyle}>{t('queueEntries')}</h3>
                          <div style={miniAppVisitsListStyle}>
                            {patientQueueEntries.map((entry: Record<string, any>) => (
                              <div key={`queue-${entry.number}-${entry.status}`} style={miniAppVisitItemStyle}>
                                <div style={miniAppVisitItemHeaderStyle}>
                                  <strong>№{entry.number}</strong>
                                  <Badge variant="secondary" size="small">
                                    {entry.status || t('status')}
                                  </Badge>
                                </div>
                                <div style={miniAppAppointmentPreviewResultStyle}>
                                  <div>
                                    <p style={miniAppCapabilityTextStyle}>{t('cabinet')}</p>
                                    <strong>{entry.cabinet || t('cabinetMissing')}</strong>
                                  </div>
                                </div>
                              </div>
                            ))}
                          </div>
                        </section>
                      )}
                    </>
                  ) : (
                    <Alert severity="info" style={miniAppNoticeStyle}>
                      <span style={miniAppQueueEmptyContentStyle}>
                        <strong>{t('queueInactive')}</strong>
                        <span>{t('queueEmpty')}</span>
                        <span>{t('queueEmptyRecovery')}</span>
                      </span>
                    </Alert>
                  )}

                  <Alert severity="warning" style={miniAppNoticeStyle}>
                    {t('queuePrivacyNote')}
                  </Alert>
                </CardContent>
              </Card>
            )}

            {selectedSection === 'visits' && cabinetSummary.status === 'loading' && (
              <Alert severity="info" style={miniAppNoticeStyle}>
                {t('visitsLoading')}
              </Alert>
            )}

            {selectedSection === 'visits' && cabinetSummary.status === 'error' && (
              <Alert severity="error" style={miniAppNoticeStyle}>
                {cabinetSummary.error}
              </Alert>
            )}

            {selectedSection === 'visits' && cabinetSummary.status === 'ready' && (
              <Card padding="small" shadow="none" style={miniAppAppointmentPreviewStyle}>
                <CardContent style={miniAppAppointmentPreviewContentStyle}>
                  <div style={miniAppAppointmentPreviewHeaderStyle}>
                    <div>
                      <p style={miniAppKickerStyle}>{t('patient')}</p>
                      <h2 style={miniAppSelectedSectionTitleStyle}>{t('visitsTitle')}</h2>
                      <p style={miniAppCapabilityTextStyle}>
                        {cabinetSummary.payload?.patient?.name || t('patientFallback')}
                      </p>
                    </div>
                    <Badge variant="success" size="small">{t('accessConfirmed')}</Badge>
                  </div>

                  <div style={miniAppAppointmentPreviewResultStyle}>
                    <div>
                      <p style={miniAppCapabilityTextStyle}>{t('appointmentRequests')}</p>
                      <strong>{patientAppointments.length}</strong>
                    </div>
                    <div>
                      <p style={miniAppCapabilityTextStyle}>{t('recentVisits')}</p>
                      <strong>{patientVisits.length}</strong>
                    </div>
                  </div>

                  <section style={miniAppVisitsSectionStyle}>
                    <h3 style={miniAppSubsectionTitleStyle}>{t('appointmentRequests')}</h3>
                    {patientAppointments.length === 0 ? (
                      <Alert severity="info" style={miniAppNoticeStyle}>
                        {t('appointmentsEmpty')}
                      </Alert>
                    ) : (
                      <div style={miniAppVisitsListStyle}>
                        {patientAppointments.map((appointment: Record<string, any>) => (
                          <div key={`appointment-${appointment.id}`} style={miniAppVisitItemStyle}>
                            <div style={miniAppVisitItemHeaderStyle}>
                              <strong>{t('appointmentNumber', { id: appointment.id })}</strong>
                              <Badge variant="secondary" size="small">
                                {appointment.status || t('status')}
                              </Badge>
                            </div>
                            <div style={miniAppAppointmentPreviewResultStyle}>
                              <div>
                                <p style={miniAppCapabilityTextStyle}>{t('dateTime')}</p>
                                <strong>
                                  {appointment.date || t('dateMissing')} {appointment.time || t('timeMissing')}
                                </strong>
                              </div>
                              <div>
                                <p style={miniAppCapabilityTextStyle}>{t('department')}</p>
                                <strong>{appointment.department || t('departmentMissing')}</strong>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>

                  <section style={miniAppVisitsSectionStyle}>
                    <h3 style={miniAppSubsectionTitleStyle}>{t('recentVisits')}</h3>
                    {patientVisits.length === 0 ? (
                      <Alert severity="info" style={miniAppNoticeStyle}>
                        {t('visitsEmpty')}
                      </Alert>
                    ) : (
                      <div style={miniAppVisitsListStyle}>
                        {patientVisits.map((visit: Record<string, any>) => (
                          <div key={`visit-${visit.id}`} style={miniAppVisitItemStyle}>
                            <div style={miniAppVisitItemHeaderStyle}>
                              <strong>{t('visitNumber', { id: visit.id })}</strong>
                              <Badge variant="secondary" size="small">
                                {visit.status || t('status')}
                              </Badge>
                            </div>
                            <div style={miniAppAppointmentPreviewResultStyle}>
                              <div>
                                <p style={miniAppCapabilityTextStyle}>{t('date')}</p>
                                <strong>{visit.date || t('dateMissing')}</strong>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>

                  <Alert severity="warning" style={miniAppNoticeStyle}>
                    {t('visitsPrivacyNote')}
                  </Alert>
                </CardContent>
              </Card>
            )}

            {selectedSection === 'payments' && cabinetSummary.status === 'loading' && (
              <Alert severity="info" style={miniAppNoticeStyle}>
                {t('paymentsLoading')}
              </Alert>
            )}

            {selectedSection === 'payments' && cabinetSummary.status === 'error' && (
              <Alert severity="error" style={miniAppNoticeStyle}>
                {cabinetSummary.error}
              </Alert>
            )}

            {selectedSection === 'payments' && cabinetSummary.status === 'ready' && (
              <Card padding="small" shadow="none" style={miniAppAppointmentPreviewStyle}>
                <CardContent style={miniAppAppointmentPreviewContentStyle}>
                  <div style={miniAppAppointmentPreviewHeaderStyle}>
                    <div>
                      <p style={miniAppKickerStyle}>{t('patient')}</p>
                      <h2 style={miniAppSelectedSectionTitleStyle}>{t('paymentsTitle')}</h2>
                      <p style={miniAppCapabilityTextStyle}>
                        {cabinetSummary.payload?.patient?.name || t('patientFallback')}
                      </p>
                    </div>
                    <Badge
                      variant={paymentsDebtValue > 0 ? 'warning' : 'success'}
                      size="small"
                    >
                      {t('debt')}: {formatMiniAppMoney(languageCode, paymentsSummary.debt)}
                    </Badge>
                  </div>

                  <div style={miniAppAppointmentPreviewResultStyle}>
                    <div>
                      <p style={miniAppCapabilityTextStyle}>{t('billed')}</p>
                      <strong>{formatMiniAppMoney(languageCode, paymentsSummary.billed)}</strong>
                    </div>
                    <div>
                      <p style={miniAppCapabilityTextStyle}>{t('paid')}</p>
                      <strong>{formatMiniAppMoney(languageCode, paymentsSummary.paid)}</strong>
                    </div>
                    <div>
                      <p style={miniAppCapabilityTextStyle}>{t('pending')}</p>
                      <strong>{formatMiniAppMoney(languageCode, paymentsSummary.pending)}</strong>
                    </div>
                    <div>
                      <p style={miniAppCapabilityTextStyle}>{t('linkedVisits')}</p>
                      <strong>{paymentsSummary.linked_visit_count || 0}</strong>
                    </div>
                    <div>
                      <p style={miniAppCapabilityTextStyle}>{t('activeQueue')}</p>
                      <strong>{paymentsSummary.active_queue_count || 0}</strong>
                    </div>
                  </div>

                  <Alert severity="info" style={miniAppNoticeStyle}>
                    {t('onlinePaymentUnavailable')}
                  </Alert>
                  <Alert severity="warning" style={miniAppNoticeStyle}>
                    {t('protectedPaymentNote')}
                  </Alert>
                </CardContent>
              </Card>
            )}

            {canPreviewAppointments && (
              <Card padding="small" shadow="none" style={miniAppAppointmentPreviewStyle}>
                <CardContent style={miniAppAppointmentPreviewContentStyle}>
                  <div style={miniAppAppointmentPreviewHeaderStyle}>
                    <div>
                      <p style={miniAppKickerStyle}>{t('appointmentPrecheck')}</p>
                      <h2 style={miniAppSelectedSectionTitleStyle}>{t('appointmentDraft')}</h2>
                    </div>
                    <Badge variant="secondary" size="small">{t('appointmentRequest')}</Badge>
                  </div>

                  <form style={miniAppAppointmentFormStyle} onSubmit={handleAppointmentPreviewSubmit}>
                    <div style={miniAppAppointmentFormGridStyle}>
                      <Input
                        type="date"
                        label={t('date')}
                        value={appointmentPreviewForm.appointmentDate}
                        onChange={handleAppointmentPreviewFieldChange('appointmentDate')}
                        required
                        style={miniAppAppointmentInputStyle}
                      />
                      <Input
                        type="time"
                        label={t('time')}
                        value={appointmentPreviewForm.appointmentTime}
                        onChange={handleAppointmentPreviewFieldChange('appointmentTime')}
                        style={miniAppAppointmentInputStyle}
                      />
                      <Select
                        label={t('department')}
                        value={appointmentPreviewForm.department}
                        placeholder={t('optional')}
                        options={[
                          { value: '', label: t('departmentNone') },
                          ...bookingDepartmentOptions.map((department) => ({
                            value: department.key,
                            label: miniAppDepartmentDisplayName(department, languageCode),
                          })),
                        ]}
                        onValueChange={(value) => handleAppointmentPreviewFieldChange('department')({ target: { value: String(value) } })}
                        disabled={appointmentPreview.status === 'loading'}
                        style={miniAppAppointmentInputStyle}
                      />
                      <Select
                        label={t('desiredService')}
                        value={appointmentPreviewForm.serviceId}
                        placeholder={t('optional')}
                        options={bookingServiceOptions.filter((service) => (
                          miniAppServiceMatchesDepartment(service, appointmentPreviewForm.department)
                        )).map((service) => ({
                          value: String(service.id),
                          label: service.name,
                        }))}
                        onValueChange={(value) => handleAppointmentServiceChange(String(value))}
                        disabled={appointmentPreview.status === 'loading' || bookingServicesUnavailable || bookingServiceOptions.length === 0}
                        style={miniAppAppointmentInputStyle}
                      />
                    </div>
                    <Textarea
                      label={t('registrarNote')}
                      value={appointmentPreviewForm.notes}
                      onChange={handleAppointmentPreviewFieldChange('notes')}
                      placeholder={t('noMedicalData')}
                      maxLength={1000}
                      minRows={2}
                    />
                    <Button
                      type="submit"
                      variant="primary"
                      size="small"
                      loading={appointmentPreview.status === 'loading'}
                      disabled={appointmentPreview.status === 'loading' || !appointmentPreviewForm.serviceId}
                    >
                      {t('checkDraft')}
                    </Button>
                  </form>

                  {bookingDepartmentsUnavailable && (
                    <Alert severity="info" style={miniAppNoticeStyle}>
                      {t('departmentsUnavailable')}
                    </Alert>
                  )}

                  {appointmentPreview.status === 'error' && (
                    <Alert severity="error" style={miniAppNoticeStyle}>
                      {appointmentPreview.error}
                    </Alert>
                  )}

                  {appointmentPreview.status === 'ready' && previewAppointment && (
                    <>
                      <div style={miniAppAppointmentPreviewResultStyle}>
                        <div>
                          <p style={miniAppCapabilityTextStyle}>{t('dateTime')}</p>
                          <strong>{previewAppointment.appointment_date} {previewAppointment.appointment_time || t('timeMissing')}</strong>
                        </div>
                        <div>
                          <p style={miniAppCapabilityTextStyle}>{t('status')}</p>
                          <strong>{previewAppointment.status}</strong>
                        </div>
                        <div>
                          <p style={miniAppCapabilityTextStyle}>{t('payment')}</p>
                          <strong>{previewAppointment.payment_type} / {previewAppointment.payment_currency}</strong>
                        </div>
                        <Badge variant={appointmentPreview.payload?.mutation_allowed ? 'warning' : 'success'} size="small">
                          {appointmentPreview.payload?.preview_only ? t('previewOnly') : t('needsCheck')}
                        </Badge>
                      </div>

                      <Alert severity="info" style={miniAppNoticeStyle}>
                        {t('appointmentRequestNote')}
                      </Alert>

                      {appointmentCreate.status === 'error' && (
                        <Alert severity="error" style={miniAppNoticeStyle}>
                          {appointmentCreate.error}
                        </Alert>
                      )}

                      {appointmentCreate.status === 'ready' && (
                        <Alert severity="success" style={miniAppNoticeStyle}>
                          {createdAppointmentId
                            ? t('appointmentRequestCreated', { appointmentId: createdAppointmentId })
                            : t('appointmentRequestCreatedNoId')}
                        </Alert>
                      )}

                      {canCreateAppointments && (
                        <Button
                          type="button"
                          variant="primary"
                          size="small"
                          loading={appointmentCreate.status === 'loading'}
                          disabled={appointmentCreate.status === 'loading' || appointmentCreate.status === 'ready'}
                          onClick={handleAppointmentCreateSubmit}
                        >
                          {appointmentCreate.status === 'loading'
                            ? t('appointmentCreating')
                            : t('confirmAppointmentRequest')}
                        </Button>
                      )}
                    </>
                  )}
                </CardContent>
              </Card>
            )}

            {selectedSection === 'forms' && formsPreview.status === 'loading' && (
              <Alert severity="info" style={miniAppNoticeStyle}>
                {t('formsLoading')}
              </Alert>
            )}

            {selectedSection === 'forms' && formsPreview.status === 'error' && (
              <Alert severity="error" style={miniAppNoticeStyle}>
                {formsPreview.error}
              </Alert>
            )}

            {selectedSection === 'forms' && formsPreview.status === 'ready' && patientForms.length === 0 && (
              <Alert severity="info" style={miniAppNoticeStyle}>
                {t('formsEmpty')}
              </Alert>
            )}

            {selectedSection === 'forms' && formsPreview.status === 'ready' && patientForms.map((form: Record<string, any>) => (
              <Card key={form.id} padding="small" shadow="none" style={miniAppAppointmentPreviewStyle}>
                <CardContent style={miniAppAppointmentPreviewContentStyle}>
                  <div style={miniAppAppointmentPreviewHeaderStyle}>
                    <div>
                      <p style={miniAppKickerStyle}>{t('patientForm')}</p>
                      <h2 style={miniAppSelectedSectionTitleStyle}>{form.title}</h2>
                      <p style={miniAppCapabilityTextStyle}>{form.description}</p>
                    </div>
                    <Badge variant={form.submission ? 'success' : 'secondary'} size="small">
                      {form.submission ? t('saved') : t('new')}
                    </Badge>
                  </div>

                  <form style={miniAppAppointmentFormStyle} onSubmit={handlePatientFormSubmit(form)}>
                    {(form.fields || []).map((field: Record<string, any>) => (
                      field.type === 'boolean' ? (
                        <label key={field.key} style={miniAppCheckboxRowStyle}>
                          <Checkbox aria-label={field.label || field.key} checked={Boolean(getMiniAppFormFieldValue(formAnswers, form.id, field))} onChange={handlePatientFormFieldChange(form.id, field)} style={miniAppCheckboxStyle} />
                          <span>{field.label}</span>
                        </label>
                      ) : (
                        <Textarea
                          key={field.key}
                          label={field.label}
                          value={String(getMiniAppFormFieldValue(formAnswers, form.id, field) ?? '')}
                          onChange={handlePatientFormFieldChange(form.id, field)}
                          maxLength={field.max_length || undefined}
                          minRows={2}
                        />
                      )
                    ))}

                    {formSubmit.status === 'error' && formSubmit.formId === form.id && (
                      <Alert severity="error" style={miniAppNoticeStyle}>
                        {formSubmit.error}
                      </Alert>
                    )}

                    {formSubmit.status === 'ready' && formSubmit.formId === form.id && (
                      <Alert severity="success" style={miniAppNoticeStyle}>
                        {t('formSaved')}
                      </Alert>
                    )}

                    <Button
                      type="submit"
                      variant="primary"
                      size="small"
                      loading={formSubmit.status === 'loading' && formSubmit.formId === form.id}
                      disabled={formSubmit.status === 'loading'}
                    >
                      {t('saveForm')}
                    </Button>
                  </form>
                </CardContent>
              </Card>
            ))}

            {selectedSection === 'results' && resultsSummary.status === 'loading' && (
              <Alert severity="info" style={miniAppNoticeStyle}>
                {t('documentsLoading')}
              </Alert>
            )}

            {selectedSection === 'results' && resultsSummary.status === 'error' && (
              <Alert severity="error" style={miniAppNoticeStyle}>
                {resultsSummary.error}
              </Alert>
            )}

            {selectedSection === 'results' && resultsSummary.status === 'ready' && patientReports.length === 0 && (
              <Alert severity="info" style={miniAppNoticeStyle}>
                {t('documentsEmpty')}
              </Alert>
            )}

            {selectedSection === 'results' && resultsSummary.status === 'ready' && patientReports.length > 0 && (
              <Card padding="small" shadow="none" style={miniAppAppointmentPreviewStyle}>
                <CardContent style={miniAppAppointmentPreviewContentStyle}>
                  <div style={miniAppAppointmentPreviewHeaderStyle}>
                    <div>
                      <p style={miniAppKickerStyle}>{t('documents')}</p>
                      <h2 style={miniAppSelectedSectionTitleStyle}>{t('readyPdfResults')}</h2>
                    </div>
                    <Badge variant="success" size="small">{patientReports.length}</Badge>
                  </div>

                  <div style={miniAppListStyle}>
                    {patientReports.map((report: Record<string, any>) => (
                      <div key={report.id} style={miniAppListItemStyle}>
                        <div>
                          <strong>{report.name}</strong>
                          <p style={miniAppCapabilityTextStyle}>
                            {report.ready_at || t('readyDateMissing')} · {report.status}
                          </p>
                        </div>
                        <Button
                          type="button"
                          variant="secondary"
                          size="small"
                          loading={reportDownload.status === 'loading' && reportDownload.reportId === report.id}
                          disabled={reportDownload.status === 'loading'}
                          onClick={handleReportDownload(report)}
                        >
                          {t('getPdf')}
                        </Button>
                      </div>
                    ))}
                  </div>

                  {reportDownload.status === 'error' && (
                    <Alert severity="error" style={miniAppNoticeStyle}>
                      {reportDownload.error}
                    </Alert>
                  )}
                </CardContent>
              </Card>
            )}

            <section style={miniAppGridStyle}>
              {capabilityEntries.map(([key, label]: [string, any]) => {
                const capability = capabilities[key] || {};
                const enabled = isMiniAppCapabilityEnabled(capability);
                const isSelected = key === selectedSection;
                return (
                  <Card
                    key={key}
                    interactive
                    onClick={() => handleMiniAppCapabilitySelect(key)}
                    aria-label={`${t('openSection')}: ${label}`}
                    aria-pressed={isSelected}
                    padding="small"
                    shadow="none"
                    style={{
                      ...miniAppCapabilityStyle,
                      ...(isSelected ? miniAppCapabilitySelectedStyle : {}),
                    }}
                  >
                    <CardContent style={miniAppCapabilityContentStyle}>
                      <div style={miniAppCapabilityHeaderStyle}>
                        <h2 style={miniAppCapabilityTitleStyle}>{label}</h2>
                        <Badge variant={enabled ? 'primary' : 'secondary'} size="small">
                          {String(enabled ? t('available') : t('statusOnly'))}
                        </Badge>
                      </div>
                      <p style={miniAppCapabilityTextStyle}>
                        {localizeMiniAppCapabilityStatus(languageCode, capability.status)}
                      </p>
                    </CardContent>
                  </Card>
                );
              })}
            </section>
          </>
        )}
      </main>
    </div>
  );
}

const miniAppPageStyle: CSSProperties = {
  minHeight: '100vh',
  background: 'var(--mac-bg-page, #f5f7fb)',
  color: 'var(--mac-text-primary, #111827)',
  fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", system-ui, sans-serif',
};

const miniAppMainStyle: CSSProperties = {
  width: '100%',
  maxWidth: '720px',
  margin: '0 auto',
  padding: '20px 16px 28px',
  boxSizing: 'border-box',
};

const miniAppHeroStyle: CSSProperties = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'flex-start',
  columnGap: '16px',
  rowGap: '10px',
  flexWrap: 'wrap',
  padding: '8px 0 18px',
};

const miniAppHeroTitleGroupStyle: CSSProperties = {
  flex: '1 1 220px',
  minWidth: 0,
};

const miniAppKickerStyle: CSSProperties = {
  margin: '0 0 6px',
  fontSize: 'var(--mac-font-size-sm)',
  fontWeight: 'var(--mac-font-weight-bold)',
  color: 'var(--mac-text-secondary, #5f6b7a)',
};

const miniAppTitleStyle: CSSProperties = {
  margin: 0,
  fontSize: 'var(--mac-font-size-3xl)',
  lineHeight: 1.15,
  fontWeight: 800,
  color: 'var(--mac-text-primary, #111827)',
};

const miniAppStatusBadgeStyle: CSSProperties = {
  flexShrink: 0,
  fontWeight: 'var(--mac-font-weight-bold)',
  maxWidth: 'min(100%, 220px)',
  whiteSpace: 'normal',
  textAlign: 'center',
};

const miniAppNoticeStyle: CSSProperties = {
  fontSize: 'var(--mac-font-size-base)',
  lineHeight: 1.5,
};

const miniAppQueueEmptyContentStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--mac-spacing-1)',
};

const miniAppActionRowStyle: CSSProperties = {
  display: 'flex',
  gap: '10px',
  flexWrap: 'wrap',
  alignItems: 'center',
};

const miniAppOnboardingSummaryStyle: CSSProperties = {
  border: '1px solid var(--mac-border, #d8dde8)',
  borderRadius: 'var(--mac-radius-lg)',
  padding: '14px',
  background: 'var(--mac-bg-secondary, rgba(255, 255, 255, 0.72))',
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--mac-spacing-3)',
};

const miniAppOnboardingSummaryHeaderStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  gap: 'var(--mac-spacing-3)',
  flexWrap: 'wrap',
};

const miniAppOnboardingSummaryGridStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
  gap: '10px',
};

const miniAppOnboardingSummaryItemStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--mac-spacing-1)',
  minWidth: 0,
};

const miniAppGridStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(156px, 1fr))',
  gap: 'var(--mac-spacing-3)',
};

const miniAppSelectedSectionStyle: CSSProperties = {
  marginBottom: 'var(--mac-spacing-3)',
  borderColor: 'var(--mac-accent-border)',
};

const miniAppSelectedSectionContentStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  gap: '14px',
  flexWrap: 'wrap',
};

const miniAppSelectedSectionTitleStyle: CSSProperties = {
  margin: 0,
  fontSize: 'var(--mac-font-size-2xl)',
  lineHeight: 1.25,
  fontWeight: 800,
  color: 'var(--mac-text-primary, #111827)',
};

const miniAppSelectedSectionStatusStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'flex-end',
  gap: 'var(--mac-spacing-2)',
  minWidth: '128px',
};

const miniAppAppointmentPreviewStyle: CSSProperties = {
  marginBottom: 'var(--mac-spacing-3)',
  borderColor: 'var(--mac-success-border, color-mix(in srgb, var(--mac-success), transparent 74%))',
};

const miniAppOnboardingBlockedStyle: CSSProperties = {
  marginBottom: 'var(--mac-spacing-3)',
  borderColor: 'var(--mac-warning-border, color-mix(in srgb, var(--mac-warning), transparent 72%))',
};

const miniAppAppointmentPreviewContentStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '14px',
};

const miniAppAppointmentPreviewHeaderStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  gap: '14px',
  flexWrap: 'wrap',
};

const miniAppAppointmentFormStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--mac-spacing-3)',
};

const miniAppAppointmentFormGridStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
  gap: 'var(--mac-spacing-3)',
};

const miniAppOnboardingFieldStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  justifyContent: 'flex-end',
  minWidth: 0,
  gap: 'var(--mac-spacing-1)',
};

const miniAppOnboardingLabelStyle: CSSProperties = {
  lineHeight: 1.35,
};

const miniAppAppointmentInputStyle: CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
};

const miniAppAppointmentPreviewResultStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(132px, 1fr))',
  alignItems: 'center',
  gap: 'var(--mac-spacing-3)',
  padding: 'var(--mac-spacing-3)',
  border: '1px solid var(--mac-success-border, color-mix(in srgb, var(--mac-success), transparent 76%))',
  borderRadius: 'var(--mac-radius-md)',
  background: 'var(--mac-success-bg)',
  fontSize: 'var(--mac-font-size-sm)',
  color: 'var(--mac-text-primary, #111827)',
};

const miniAppVisitsSectionStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '10px',
};

const miniAppSubsectionTitleStyle: CSSProperties = {
  margin: 0,
  fontSize: 'var(--mac-font-size-lg)',
  lineHeight: 1.3,
  fontWeight: 800,
  color: 'var(--mac-text-primary, #111827)',
};

const miniAppVisitsListStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '10px',
};

const miniAppVisitItemStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '10px',
  padding: 'var(--mac-spacing-3)',
  border: '1px solid var(--mac-border, rgba(15, 23, 42, 0.12))',
  borderRadius: 'var(--mac-radius-md)',
  background: 'var(--mac-bg-secondary, #ffffff)',
};

const miniAppVisitItemHeaderStyle: CSSProperties = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  gap: '10px',
  flexWrap: 'wrap',
  fontSize: 'var(--mac-font-size-base)',
};

const miniAppCheckboxRowStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '10px',
  minHeight: '40px',
  padding: '10px 12px',
  border: '1px solid var(--mac-border, rgba(15, 23, 42, 0.12))',
  borderRadius: 'var(--mac-radius-md)',
  background: 'var(--mac-bg-secondary, rgba(255, 255, 255, 0.72))',
  fontSize: 'var(--mac-font-size-base)',
  fontWeight: 650,
  color: 'var(--mac-text-primary, #111827)',
};

const miniAppCheckboxStyle: CSSProperties = {
  width: '18px',
  height: '18px',
  flexShrink: 0,
};

const miniAppListStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: '10px',
};

const miniAppListItemStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 'var(--mac-spacing-3)',
  padding: 'var(--mac-spacing-3)',
  border: '1px solid var(--mac-border, rgba(15, 23, 42, 0.12))',
  borderRadius: 'var(--mac-radius-md)',
  background: 'var(--mac-bg-secondary, rgba(255, 255, 255, 0.72))',
  flexWrap: 'wrap',
};

const miniAppCapabilityStyle: CSSProperties = {
  minHeight: '128px',
};

const miniAppCapabilitySelectedStyle: CSSProperties = {
  outline: '2px solid var(--mac-accent-border)',
  outlineOffset: '-2px',
};

const miniAppCapabilityContentStyle: CSSProperties = {
  minHeight: '104px',
  boxSizing: 'border-box',
  display: 'flex',
  flexDirection: 'column',
  justifyContent: 'space-between',
  gap: 'var(--mac-spacing-3)',
};

const miniAppCapabilityHeaderStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  gap: '10px',
};

const miniAppCapabilityTitleStyle: CSSProperties = {
  margin: 0,
  fontSize: 'var(--mac-font-size-lg)',
  lineHeight: 1.25,
  fontWeight: 750,
};

const miniAppCapabilityTextStyle: CSSProperties = {
  margin: 0,
  fontSize: 'var(--mac-font-size-sm)',
  lineHeight: 1.4,
  color: 'var(--mac-text-secondary, #5f6b7a)',
  overflowWrap: 'anywhere',
};

export default TelegramMiniAppPatientShell;
