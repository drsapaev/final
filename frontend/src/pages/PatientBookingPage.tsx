import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { getAuthSessionGeneration } from '../api/client';
import {
  createPatientPublicBookingAttemptRecovery,
  createPublicBookingIdempotencyKey,
  getPatientPublicBookingAttemptRecovery,
  resolvePatientPublicBookingAttemptRecovery,
  getPublicBookingAvailability,
  getPublicBookingErrorCode,
  getPublicBookingOptions,
  getPublicBookingPath,
  hasPublicBookingResubmitHandoff,
  getPublicBookingResubmitHandoffLocale,
  isPublicBookingRateLimited,
  isUnknownPublicBookingOutcome,
  listPatientPublicBookingRequests,
  PUBLIC_BOOKING_SELECTION_TTL_MS,
  savePublicBookingSelection,
  submitPatientPublicBookingAttemptRecovery,
  takePendingPublicBookingResume,
  type PublicBookingAvailability,
  type PublicBookingAttemptRecovery,
  type PublicBookingAttemptRecoveryOperation,
  type PublicBookingLocale,
  type PublicBookingOptions,
  type PublicBookingResubmitSelection,
  type PublicBookingRequestBody,
  type PublicBookingRequestResubmitBody,
} from '../api/publicBooking';
import { useDocumentLanguage } from '../hooks/useDocumentLanguage';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { getVitePublicSiteAnalyticsEndpoint, PublicSiteAnalytics } from '../publicSiteAnalytics';
import { getState } from '../stores/auth';

type Copy = {
  title: string;
  intro: string;
  confirmedIntro: string;
  service: string;
  doctor: string;
  date: string;
  time: string;
  timezone: string;
  choose: string;
  loading: string;
  loadingSlots: string;
  retry: string;
  unavailable: string;
  modeClosed: string;
  resubmitModeClosed: string;
  choosePair: string;
  noSlots: string;
  slotsError: string;
  optionsError: string;
  loginRequired: string;
  activate: string;
  login: string;
  submit: string;
  resubmit: string;
  submitting: string;
  requestSent: string;
  requestResubmitted: string;
  appointmentSubmit: string;
  appointmentNotice: string;
  appointmentCreated: string;
  appointmentCreatedNotice: string;
  appointmentUnknown: string;
  requestNotice: string;
  nonReserving: string;
  responseTime: string;
  expired: string;
  policyChanged: string;
  policyConfirm: string;
  policyAck: string;
  refresh: string;
  slotExpired: string;
  duplicate: string;
  rateLimited: string;
  activeAppointmentLimit: string;
  profileRequired: string;
  requestUnknown: string;
  recoverySessionChanged: string;
  recoveryExpired: string;
  recoveryCheckFailed: string;
  checkRecovery: string;
  requestFailed: string;
  reconcileResubmit: string;
  checkRequest: string;
  retrySame: string;
  resubmitContextExpired: string;
  contact: string;
  home: string;
  switchLanguage: string;
};

const COPY: Record<PublicBookingLocale, Copy> = {
  ru: {
    title: 'Онлайн-запись',
    intro: 'Выберите услугу, врача, дату и доступное время. Заявка не занимает время в расписании.',
    confirmedIntro: 'Выберите услугу, врача, дату и время. После проверки расписания приём будет создан и время занято.',
    service: 'Услуга',
    doctor: 'Врач',
    date: 'Дата',
    time: 'Доступное время',
    timezone: 'Все часы указаны по времени Ташкента.',
    choose: 'Выберите',
    loading: 'Загружаем доступные варианты…',
    loadingSlots: 'Проверяем расписание…',
    retry: 'Повторить загрузку',
    unavailable: 'Онлайн-запись сейчас недоступна. Пожалуйста, свяжитесь с клиникой.',
    modeClosed: 'Этот способ записи пока не подключён. Пожалуйста, свяжитесь с клиникой.',
    resubmitModeClosed: 'Этот вариант нельзя использовать для изменения прежней заявки. Откройте заявку в личном кабинете или свяжитесь с регистратором.',
    choosePair: 'Для этой услуги выберите одного из доступных врачей.',
    noSlots: 'На эту дату свободного времени нет. Выберите другой день.',
    slotsError: 'Не удалось проверить расписание. Повторите попытку.',
    optionsError: 'Не удалось загрузить варианты записи. Повторите попытку.',
    loginRequired: 'Чтобы продолжить онлайн-запись, войдите в свою карточку пациента. Если клиника уже завела для вас карточку, её можно активировать.',
    activate: 'Активировать карточку',
    login: 'Войти как пациент',
    submit: 'Отправить заявку',
    resubmit: 'Отправить новое время',
    submitting: 'Проверяем и отправляем…',
    requestSent: 'Заявка отправлена регистратору. Это ещё не подтверждённая запись.',
    requestResubmitted: 'Новое время отправлено регистратору в рамках вашей прежней заявки.',
    appointmentSubmit: 'Подтвердить запись',
    appointmentNotice: 'После заключительной проверки свободного времени приём будет создан автоматически.',
    appointmentCreated: 'Запись подтверждена.',
    appointmentCreatedNotice: 'Вы записаны на выбранное время. Информация о приёме появится в личном кабинете.',
    appointmentUnknown: 'Не удалось подтвердить результат. Чтобы избежать двойной записи, повторите только ту же операцию.',
    requestNotice: 'Регистратор повторно проверит выбранное время. До подтверждения время может занять другой пациент.',
    nonReserving: 'Отправка заявки не резервирует время.',
    responseTime: 'Точный срок ответа пока не обещан. Для отмены или переноса свяжитесь с регистратором.',
    expired: 'Выбор устарел и был очищен. Проверьте актуальные варианты и выберите время заново.',
    policyChanged: 'Условия записи изменились. Проверьте текущие варианты и подтвердите продолжение.',
    policyConfirm: 'Условия изменились',
    policyAck: 'Я проверил(а) обновлённые условия и хочу продолжить.',
    refresh: 'Проверить актуальные варианты',
    slotExpired: 'Выбранное время уже недоступно. Выберите другое время.',
    duplicate: 'У вас уже есть активная заявка на эти услугу, врача и время. Новая заявка не создана; свяжитесь с регистратором, если нужна помощь.',
    rateLimited: 'Слишком много заявок за короткое время. Подождите и попробуйте позже.',
    activeAppointmentLimit: 'У вас уже есть 5 активных записей на будущие даты. Свяжитесь с регистратором, если нужна помощь.',
    profileRequired: 'Для онлайн-заявки нужна собственная карточка пациента в клинике. Обратитесь к регистратору, чтобы проверить или активировать её.',
    requestUnknown: 'Не удалось подтвердить результат отправки. Чтобы избежать дубликата, повтор можно выполнить только для той же заявки.',
    recoverySessionChanged: 'Сессия изменилась. Чтобы проверить результат, войдите в тот же личный кабинет.',
    recoveryExpired: 'Срок повтора истёк. Перед новой записью проверьте результат в личном кабинете или свяжитесь с клиникой.',
    recoveryCheckFailed: 'Не удалось проверить незавершённую отправку. Не создавайте новую; повторите проверку или свяжитесь с клиникой.',
    checkRecovery: 'Проверить прежнюю отправку',
    requestFailed: 'Не удалось безопасно проверить заявку. Не отправляйте её повторно; свяжитесь с регистратором.',
    reconcileResubmit: 'Время в заявке могло измениться. Не отправляйте её повторно. Если в кабинете нет нового времени, свяжитесь с клиникой.',
    checkRequest: 'Проверить заявку в личном кабинете',
    retrySame: 'Повторить ту же отправку',
    resubmitContextExpired: 'Данные для изменения прежней заявки устарели или потеряны. Откройте её в личном кабинете и начните выбор времени заново.',
    contact: 'Связаться с клиникой',
    home: 'На главную',
    switchLanguage: 'O‘zbekcha',
  },
  'uz-Latn': {
    title: 'Onlayn yozilish',
    intro: 'Xizmat, shifokor, sana va bo‘sh vaqtni tanlang. So‘rov jadvaldagi vaqtni band qilmaydi.',
    confirmedIntro: 'Xizmat, shifokor, sana va vaqtni tanlang. Jadval tekshirilgach, qabul yaratiladi va vaqt band qilinadi.',
    service: 'Xizmat',
    doctor: 'Shifokor',
    date: 'Sana',
    time: 'Bo‘sh vaqt',
    timezone: 'Barcha vaqtlar Toshkent vaqti bilan ko‘rsatilgan.',
    choose: 'Tanlang',
    loading: 'Mavjud variantlar yuklanmoqda…',
    loadingSlots: 'Jadval tekshirilmoqda…',
    retry: 'Qayta yuklash',
    unavailable: 'Onlayn yozilish hozir mavjud emas. Iltimos, klinika bilan bog‘laning.',
    modeClosed: 'Bu yozilish turi hali ulanmagan. Iltimos, klinika bilan bog‘laning.',
    resubmitModeClosed: 'Bu variant avvalgi so‘rovni o‘zgartirish uchun ishlatilmaydi. So‘rovni bemor kabinetida oching yoki registrator bilan bog‘laning.',
    choosePair: 'Bu xizmat uchun mavjud shifokorlardan birini tanlang.',
    noSlots: 'Bu sanada bo‘sh vaqt yo‘q. Boshqa kunni tanlang.',
    slotsError: 'Jadvalni tekshirib bo‘lmadi. Qayta urinib ko‘ring.',
    optionsError: 'Yozilish variantlarini yuklab bo‘lmadi. Qayta urinib ko‘ring.',
    loginRequired: 'Onlayn yozilishni davom ettirish uchun bemor kartangizga kiring. Klinikada kartangiz oldindan ochilgan bo‘lsa, uni faollashtirishingiz mumkin.',
    activate: 'Kartani faollashtirish',
    login: 'Bemor sifatida kirish',
    submit: 'So‘rov yuborish',
    resubmit: 'Yangi vaqtni yuborish',
    submitting: 'Tekshirilmoqda va yuborilmoqda…',
    requestSent: 'So‘rov registratorga yuborildi. Bu hali tasdiqlangan qabul emas.',
    requestResubmitted: 'Yangi vaqt avvalgi so‘rovingiz doirasida registratorga yuborildi.',
    appointmentSubmit: 'Yozilishni tasdiqlash',
    appointmentNotice: 'Bo‘sh vaqt yakuniy tekshirilgach, qabul avtomatik yaratiladi.',
    appointmentCreated: 'Qabul tasdiqlandi.',
    appointmentCreatedNotice: 'Siz tanlagan vaqtga yozildingiz. Qabul ma’lumotlari bemor kabinetida ko‘rinadi.',
    appointmentUnknown: 'Natijani tasdiqlab bo‘lmadi. Ikki marta yozilib qolmasligi uchun faqat ayni amalni takrorlang.',
    requestNotice: 'Registrator tanlangan vaqtni qayta tekshiradi. Tasdiqlanguncha vaqtni boshqa bemor egallashi mumkin.',
    nonReserving: 'So‘rov vaqtni band qilmaydi.',
    responseTime: 'Hozircha aniq javob muddati belgilanmagan. Bekor qilish yoki ko‘chirish uchun registratorga murojaat qiling.',
    expired: 'Tanlov eskirdi va tozalandi. Joriy variantlarni tekshirib, vaqtni qayta tanlang.',
    policyChanged: 'Yozilish shartlari o‘zgardi. Joriy variantlarni tekshiring va davom etishni tasdiqlang.',
    policyConfirm: 'Shartlar o‘zgardi',
    policyAck: 'Yangilangan shartlarni tekshirdim va davom etmoqchiman.',
    refresh: 'Joriy variantlarni tekshirish',
    slotExpired: 'Tanlangan vaqt endi mavjud emas. Boshqa vaqtni tanlang.',
    duplicate: 'Bu xizmat, shifokor va vaqt uchun faol so‘rovingiz bor. Yangi so‘rov yaratilmadi; yordam uchun registratorga murojaat qiling.',
    rateLimited: 'Qisqa vaqt ichida juda ko‘p so‘rov yuborildi. Biroz kutib, keyinroq urinib ko‘ring.',
    activeAppointmentLimit: 'Sizda kelajak sanalar uchun 5 ta faol qabul yozuvi bor. Yordam uchun registrator bilan bog‘laning.',
    profileRequired: 'Onlayn so‘rov uchun klinikada o‘zingizning bemor kartangiz bo‘lishi kerak. Uni tekshirish yoki faollashtirish uchun registratorga murojaat qiling.',
    requestUnknown: 'Yuborish natijasini tasdiqlab bo‘lmadi. Takroriy so‘rovni oldini olish uchun faqat ayni so‘rovni qayta tekshirish mumkin.',
    recoverySessionChanged: 'Seans o‘zgardi. Natijani tekshirish uchun avvalgi shaxsiy kabinetingizga kiring.',
    recoveryExpired: 'Qayta yuborish muddati tugadi. Qayta yozilishdan oldin natijani shaxsiy kabinetingizda tekshiring yoki klinikaga murojaat qiling.',
    recoveryCheckFailed: 'Tugallanmagan yuborishni tekshirib bo‘lmadi. Yangisini yaratmang; tekshiruvni takrorlang yoki klinika bilan bog‘laning.',
    checkRecovery: 'Avvalgi yuborishni tekshirish',
    requestFailed: 'So‘rovni xavfsiz tekshirib bo‘lmadi. Uni qayta yubormang; registrator bilan bog‘laning.',
    reconcileResubmit: 'So‘rovdagi vaqt o‘zgargan bo‘lishi mumkin. So‘rovni qayta yubormang. Kabinetda yangi vaqt ko‘rinmasa, klinika bilan bog‘laning.',
    checkRequest: 'So‘rovni shaxsiy kabinetda tekshirish',
    retrySame: 'Ayni yuborishni takrorlash',
    resubmitContextExpired: 'Avvalgi so‘rovni o‘zgartirish ma’lumotlari eskirgan yoki yo‘qolgan. Bemor kabinetida so‘rovni ochib, vaqt tanlashni qaytadan boshlang.',
    contact: 'Klinika bilan bog‘lanish',
    home: 'Bosh sahifa',
    switchLanguage: 'Русский',
  },
};

function tashkentToday(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tashkent', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function addCalendarDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function isDateWithinHorizon(date: string, today: string, maxDate?: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(date)
    && Boolean(maxDate)
    && date >= today
    && date <= (maxDate ?? '');
}

function displayTime(value: string): string | null {
  const match = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?$/.exec(value);
  return match ? value.slice(0, 5) : null;
}

function isPatientSession(): boolean {
  const state = getState();
  return Boolean(state.token)
    && String((state.profile as unknown as Record<string, unknown> | null)?.role ?? '').toLowerCase() === 'patient';
}

function subscribeBookingAuth(onChange: () => void): () => void {
  window.addEventListener('authStateChanged', onChange);
  // Credential-only chat rejection can end the session without store notify.
  window.addEventListener('authSessionEnded', onChange);
  return () => {
    window.removeEventListener('authStateChanged', onChange);
    window.removeEventListener('authSessionEnded', onChange);
  };
}

function getBookingAuthSnapshot(): string {
  const kind = isPatientSession() ? 'patient' : getState().token ? 'other' : 'anonymous';
  return `${getAuthSessionGeneration()}:${kind}`;
}

interface PatientBookingResubmitContext {
  requestId: string;
  expectedVersion: number;
  serviceSlug: string;
  doctorSlug: string;
}

type PatientBookingAttempt =
  | {
    kind: 'create';
    body: PublicBookingRequestBody;
    key: string;
    rawBody?: string;
    recoveryRecord?: PublicBookingAttemptRecovery;
  }
  | {
    kind: 'confirmed';
    body: PublicBookingRequestBody;
    key: string;
    rawBody?: string;
    recoveryRecord?: PublicBookingAttemptRecovery;
  }
  | {
    kind: 'resubmit';
    requestId: string;
    // Only the original live form supplies this pair. A restored payload
    // for a time change has no service or doctor identity of its own.
    displayPair?: { serviceSlug: string; doctorSlug: string };
    body: PublicBookingRequestResubmitBody;
    key: string;
    rawBody?: string;
    recoveryRecord?: PublicBookingAttemptRecovery;
  };

type PatientBookingDelivery = PatientBookingAttempt & { sessionGeneration: number };
type CompletionDetails = {
  serviceSlug: string;
  doctorSlug: string;
  date: string;
  time: string;
};

function getCompletionDetails(attempt: PatientBookingAttempt): CompletionDetails | null {
  const pair = attempt.kind === 'resubmit' ? attempt.displayPair : {
    serviceSlug: attempt.body.service_slug,
    doctorSlug: attempt.body.doctor_slug,
  };
  const date = attempt.body.appointment_date;
  const rawTime = attempt.body.appointment_time;
  const time = typeof rawTime === 'string' ? displayTime(rawTime) : null;
  if (!pair || typeof pair.serviceSlug !== 'string' || !pair.serviceSlug
    || typeof pair.doctorSlug !== 'string' || !pair.doctorSlug
    || typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !time) return null;
  return { ...pair, date, time };
}
type PatientBookingRecovery =
  | { attempt: PatientBookingDelivery; record: PublicBookingAttemptRecovery; rateLimited: boolean }
  | 'expired'
  | 'session-changed'
  | 'reconcile-resubmit'
  | 'check-failed';

function remainingRetryMs(record: PublicBookingAttemptRecovery): number {
  const deadline = Date.parse(record.expires_at);
  return Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : 0;
}

function recoveryOperationForAttempt(
  attempt: PatientBookingAttempt,
): PublicBookingAttemptRecoveryOperation {
  if (attempt.kind === 'resubmit') return 'resubmit_request';
  return attempt.kind === 'confirmed' ? 'confirmed_appointment' : 'create_request';
}

function restorePatientBookingAttempt(
  record: PublicBookingAttemptRecovery,
  sessionGeneration: number,
): PatientBookingDelivery {
  const parsed: unknown = JSON.parse(record.request_body);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Stored booking request body is invalid');
  }
  if (!record.id || !record.idempotency_key || record.idempotency_key.length > 128) {
    throw new Error('Stored booking recovery identity is invalid');
  }
  const common = {
    key: record.idempotency_key,
    rawBody: record.request_body,
    recoveryRecord: record,
    sessionGeneration,
  };
  if (record.operation === 'resubmit_request') {
    if (!record.request_id) throw new Error('Stored resubmit request ID is missing');
    return {
      ...common,
      kind: 'resubmit',
      requestId: record.request_id,
      body: parsed as PublicBookingRequestResubmitBody,
    };
  }
  if (record.operation === 'create_request') {
    if (record.request_id) throw new Error('Stored create request has an unexpected request ID');
    return { ...common, kind: 'create', body: parsed as PublicBookingRequestBody };
  }
  if (record.operation === 'confirmed_appointment') {
    if (record.request_id) throw new Error('Stored appointment has an unexpected request ID');
    return { ...common, kind: 'confirmed', body: parsed as PublicBookingRequestBody };
  }
  throw new Error('Stored booking recovery operation is invalid');
}

function supportsPublicBookingMode(mode: unknown): mode is 'registrar_request' | 'confirmed_appointment' {
  return mode === 'registrar_request' || mode === 'confirmed_appointment';
}

function getPatientBookingResubmitContext(state: unknown, now = Date.now()): PatientBookingResubmitContext | null {
  if (!state || typeof state !== 'object') return null;
  const value = (state as { publicBookingResubmit?: unknown }).publicBookingResubmit;
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<PatientBookingResubmitContext>;
  const expectedVersion = candidate.expectedVersion;
  const isHandoff = hasPublicBookingResubmitHandoff(state);
  const createdAt = (candidate as typeof candidate & { createdAt?: unknown }).createdAt;
  if (isHandoff && (getPublicBookingResubmitHandoffLocale(state) === null
    || typeof createdAt !== 'number'
    || !Number.isSafeInteger(createdAt)
    || createdAt <= 0
    || now < createdAt
    || now - createdAt > PUBLIC_BOOKING_SELECTION_TTL_MS)) return null;
  if (typeof candidate.requestId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(candidate.requestId)
    || typeof expectedVersion !== 'number'
    || !Number.isSafeInteger(expectedVersion)
    || expectedVersion < 1
    || typeof candidate.serviceSlug !== 'string'
    || candidate.serviceSlug.length < 1
    || candidate.serviceSlug.length > 120
    || typeof candidate.doctorSlug !== 'string'
    || candidate.doctorSlug.length < 1
    || candidate.doctorSlug.length > 120) return null;
  return {
    requestId: candidate.requestId,
    expectedVersion,
    serviceSlug: candidate.serviceSlug,
    doctorSlug: candidate.doctorSlug,
  };
}

function hasPatientBookingResubmitState(state: unknown): boolean {
  return hasPublicBookingResubmitHandoff(state)
    || Boolean(state && typeof state === 'object'
      && Object.prototype.hasOwnProperty.call(state, 'publicBookingResubmit'));
}

type BookingErrorKey = 'unavailable' | 'slotExpired' | 'policyChanged' | 'duplicate' | 'rateLimited'
  | 'activeAppointmentLimit' | 'profileRequired' | 'requestFailed' | 'optionsError' | 'slotsError'
  | 'recoverySessionChanged' | 'resubmitContextExpired';

function getErrorMessageKey(code: string | null): BookingErrorKey {
  switch (code) {
    case 'public_booking_unavailable':
    case 'booking_request_unavailable': return 'unavailable';
    case 'booking_time_unavailable': return 'slotExpired';
    case 'booking_settings_version_conflict':
    case 'booking_mode_changed': return 'policyChanged';
    case 'booking_request_duplicate': return 'duplicate';
    case 'booking_request_rate_limited': return 'rateLimited';
    case 'booking_active_appointment_limit': return 'activeAppointmentLimit';
    case 'patient_profile_required': return 'profileRequired';
    case 'booking_request_idempotency_conflict': return 'requestFailed';
    default: return 'optionsError';
  }
}

export default function PatientBookingPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const routeResubmitCandidate = getPatientBookingResubmitContext(location.state);
  const [retiredResubmitRequestId, setRetiredResubmitRequestId] = useState<string | null>(null);
  const routeResubmitContext = routeResubmitCandidate?.requestId === retiredResubmitRequestId
    ? null : routeResubmitCandidate;
  const hasRouteResubmitState = hasPatientBookingResubmitState(location.state);
  const locale: PublicBookingLocale = location.pathname.startsWith('/ru/') ? 'ru' : 'uz-Latn';
  const alternateLocale = locale === 'ru' ? 'uz-Latn' : 'ru';
  const copy = COPY[locale];
  // A route access boundary can retain the same child element on auth change.
  // Subscribe here rather than depending on unrelated navigation to re-render.
  const [generation, sessionKind] = useSyncExternalStore(
    subscribeBookingAuth, getBookingAuthSnapshot, getBookingAuthSnapshot,
  ).split(':');
  const patientSessionGeneration = Number(generation);
  const patient = sessionKind === 'patient';
  const otherRoleSignedIn = sessionKind === 'other';
  useDocumentLanguage(locale);
  useDocumentTitle(copy.title);
  const [resume, setResume] = useState<ReturnType<typeof takePendingPublicBookingResume>>(null);
  const [resumeLoaded, setResumeLoaded] = useState(false);
  const resumedResubmitContext = resume?.kind === 'selection' && resume.selection.resubmit
    ? resume.selection.resubmit
    : null;
  const resubmitContext = routeResubmitContext ?? resumedResubmitContext;
  const hasResubmitNavigationState = hasRouteResubmitState
    || Boolean(resumedResubmitContext)
    || Boolean(resume?.kind === 'expired' && resume.resubmitRequired);
  const [options, setOptions] = useState<PublicBookingOptions | null>(null);
  const [availability, setAvailability] = useState<PublicBookingAvailability | null>(null);
  const [optionsLoading, setOptionsLoading] = useState(true);
  const [availabilityLoading, setAvailabilityLoading] = useState(false);
  const [submittingOwner, setSubmittingOwner] = useState<number | null>(null);
  const submitting = patient && submittingOwner === patientSessionGeneration;
  const [serviceSlug, setServiceSlug] = useState(() => resubmitContext?.serviceSlug ?? '');
  const [doctorSlug, setDoctorSlug] = useState(() => resubmitContext?.doctorSlug ?? '');
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [errorKey, setErrorKey] = useState<BookingErrorKey | null>(null);
  const error = errorKey ? copy[errorKey] : '';
  const [noticeKey, setNoticeKey] = useState<'expired' | 'policyChanged' | null>(null);
  const [completionOwner, setCompletionOwner] = useState<number | null>(null);
  // Do not expose a previous principal's outcome even before effect cleanup.
  const completed = completionOwner !== null && patient
    && patientSessionGeneration === completionOwner;
  const [completedAsAppointment, setCompletedAsAppointment] = useState(false);
  const [completionDetails, setCompletionDetails] = useState<CompletionDetails | null>(null);
  // Store the definitive outcome, not the language active when it arrived.
  const [completionMessageKey, setCompletionMessageKey] = useState<
    'appointmentCreated' | 'requestResubmitted' | 'requestSent' | null
  >(null);
  const completionMessage = completionMessageKey ? copy[completionMessageKey] : '';
  const visibleNotice = completed ? completionMessage : noticeKey ? copy[noticeKey] : '';
  const [needsPolicyReview, setNeedsPolicyReview] = useState(false);
  const [policyAcknowledgedVersion, setPolicyAcknowledgedVersion] = useState<number | null>(null);
  const [recovery, setRecovery] = useState<PatientBookingRecovery | null>(null);
  const [recoveryLoading, setRecoveryLoading] = useState(false);
  const resumeConsumed = useRef(false);
  const optionsRequestGeneration = useRef(0);
  const explicitOptionsRead = useRef<{ owner: number; generation: number } | null>(null);
  const [optionsReloadGeneration, setOptionsReloadGeneration] = useState(0);
  const committedOptionsLocale = useRef<PublicBookingLocale | null>(null);
  const lastCommittedPolicy = useRef<Pick<PublicBookingOptions, 'settings_version' | 'mode'> | null>(null);
  useLayoutEffect(() => {
    // The temporary null options during language reload must not erase the
    // policy the patient previously reviewed on this page.
    if (options) {
      lastCommittedPolicy.current = { settings_version: options.settings_version, mode: options.mode };
    }
  }, [options]);
  const requireChangedPolicyReview = useCallback((accepted: PublicBookingOptions) => {
    const previous = lastCommittedPolicy.current;
    if (previous && (accepted.settings_version !== previous.settings_version || accepted.mode !== previous.mode)) {
      setNeedsPolicyReview(true);
      setPolicyAcknowledgedVersion(null);
      setNoticeKey('policyChanged');
    }
  }, []);
  // A previous language's policy refresh must not publish after a committed
  // navigation, even before the new locale's passive read effect starts.
  useLayoutEffect(() => {
    committedOptionsLocale.current = locale;
    return () => {
      committedOptionsLocale.current = null;
      optionsRequestGeneration.current += 1;
    };
  }, [locale]);
  const availabilityRequestGeneration = useRef(0);
  const recoveryRequestGeneration = useRef(0);
  const selectedTimeRef = useRef(time);
  selectedTimeRef.current = time;
  const availabilitySelectionRef = useRef({
    serviceSlug,
    doctorSlug,
    date,
    settingsVersion: options?.settings_version ?? null,
  });
  availabilitySelectionRef.current = {
    serviceSlug,
    doctorSlug,
    date,
    settingsVersion: options?.settings_version ?? null,
  };
  const invalidateAvailabilityRequests = () => {
    availabilityRequestGeneration.current += 1;
  };
  const today = tashkentToday();
  const bookingHorizon = options?.booking_horizon_days;
  const maxDate = Number.isInteger(bookingHorizon) && (bookingHorizon ?? -1) >= 0
    ? addCalendarDays(today, bookingHorizon ?? 0)
    : undefined;
  const bookingConfigurationUsable = Boolean(options?.available
    && (options.mode === 'registrar_request'
      || (options.mode === 'confirmed_appointment' && !resubmitContext))
    && Number.isInteger(bookingHorizon)
    && (bookingHorizon ?? -1) >= 0);

  useEffect(() => {
    if (resumeConsumed.current) return;
    resumeConsumed.current = true;
    const pending = takePendingPublicBookingResume();
    setResume(pending);
    if (pending?.kind === 'selection') {
      setServiceSlug(pending.selection.serviceSlug);
      setDoctorSlug(pending.selection.doctorSlug);
      setDate(pending.selection.date);
      setTime(pending.selection.time);
    } else if (pending?.kind === 'expired') {
      setNoticeKey('expired');
    }
    setResumeLoaded(true);
  }, []);

  useEffect(() => () => {
    availabilityRequestGeneration.current += 1;
  }, []);

  useEffect(() => {
    if (!resumeLoaded) return undefined;
    let active = true;
    explicitOptionsRead.current = null;
    const requestGeneration = ++optionsRequestGeneration.current;
    const isCurrentOptionsRead = () => active && requestGeneration === optionsRequestGeneration.current
      && committedOptionsLocale.current === locale;
    setOptionsLoading(true);
    setOptions(null);
    setAvailability(null);
    setErrorKey(null);
    getPublicBookingOptions(locale).then((result) => {
      if (!isCurrentOptionsRead()) return;
      requireChangedPolicyReview(result);
      setOptions(result);
      if (resume?.kind === 'selection') {
        const selection = resume.selection;
        const compatible = result.compatible_pairs.some((pair) => pair.service_slug === selection.serviceSlug
          && pair.doctor_slug === selection.doctorSlug);
        const modeAllowed = selection.resubmit
          ? result.mode === 'registrar_request'
          : supportsPublicBookingMode(result.mode);
        if (!result.available || !modeAllowed || !compatible) {
          setServiceSlug('');
          setDoctorSlug('');
          setDate('');
          setTime('');
          setErrorKey(!result.available || !modeAllowed ? 'unavailable' : 'slotExpired');
        } else if (result.settings_version !== selection.settingsVersion
          || (selection.mode !== undefined && result.mode !== selection.mode)) {
          setNeedsPolicyReview(true);
          setNoticeKey('policyChanged');
        }
      }
    }).catch(() => {
      if (isCurrentOptionsRead()) setErrorKey('optionsError');
    }).finally(() => {
      if (isCurrentOptionsRead()) setOptionsLoading(false);
    });
    return () => { active = false; };
  }, [copy.optionsError, copy.policyChanged, copy.slotExpired, copy.unavailable, locale, optionsReloadGeneration, requireChangedPolicyReview, resume, resumeLoaded]);

  const eligibleDoctors = useMemo(() => {
    if (!options || !serviceSlug) return [];
    const allowed = new Set(options.compatible_pairs
      .filter((pair) => pair.service_slug === serviceSlug)
      .map((pair) => pair.doctor_slug));
    return options.doctors.filter((doctor) => allowed.has(doctor.slug));
  }, [options, serviceSlug]);

  const pairIsAllowed = Boolean(options?.compatible_pairs.some((pair) => pair.service_slug === serviceSlug
    && pair.doctor_slug === doctorSlug));

  useEffect(() => {
    if (!resumeLoaded || !options || !bookingConfigurationUsable
      || !pairIsAllowed || !date || !isDateWithinHorizon(date, today, maxDate)) {
      setAvailability(null);
      setAvailabilityLoading(false);
      if (date && maxDate && !isDateWithinHorizon(date, today, maxDate)) {
        setTime('');
        setErrorKey('slotExpired');
      }
      return undefined;
    }
    let active = true;
    setAvailability(null);
    setAvailabilityLoading(true);
    getPublicBookingAvailability({ serviceSlug, doctorSlug, date }).then((result) => {
      if (!active) return;
      if (result.date !== date || result.timezone !== 'Asia/Tashkent') {
        setAvailability(null);
        setErrorKey('slotsError');
        return;
      }
      if (result.settings_version !== options.settings_version) {
        setAvailability(null);
        setNeedsPolicyReview(true);
        setPolicyAcknowledgedVersion(null);
        setErrorKey('policyChanged');
        return;
      }
      setAvailability(result);
      const returnedTimes = result.slots.map(displayTime).filter((slot): slot is string => Boolean(slot));
      if (selectedTimeRef.current && !returnedTimes.includes(selectedTimeRef.current)) {
        setTime('');
        setErrorKey('slotExpired');
      }
    }).catch(() => {
      if (active) {
        setAvailability(null);
        setErrorKey('slotsError');
      }
    }).finally(() => {
      if (active) setAvailabilityLoading(false);
    });
    return () => { active = false; };
  }, [bookingConfigurationUsable, copy.policyChanged, copy.slotExpired, copy.slotsError, date, doctorSlug, maxDate, options, pairIsAllowed, resumeLoaded, serviceSlug, today]);

  const previousPatientOwner = useRef<number | null>(patient ? patientSessionGeneration : null);
  const resubmitRequestId = resubmitContext?.requestId;
  useLayoutEffect(() => {
    const previous = previousPatientOwner.current;
    previousPatientOwner.current = patient ? patientSessionGeneration : null;
    // An anonymous choice is intentionally carried through first login.
    // Only a previously authenticated patient's own draft is retired.
    if (previous === null || (patient && previous === patientSessionGeneration)) return;
    if (resubmitRequestId) setRetiredResubmitRequestId(resubmitRequestId);
    if (explicitOptionsRead.current?.owner === previous) {
      // An authenticated retry/409 reload may never settle. Start the ordinary
      // public read for the replacement session rather than inheriting its lock.
      explicitOptionsRead.current = null;
      optionsRequestGeneration.current += 1;
      setOptionsReloadGeneration(current => current + 1);
    }
    setResume(null);
    availabilityRequestGeneration.current += 1;
    recoveryRequestGeneration.current += 1;
    setServiceSlug('');
    setDoctorSlug('');
    setDate('');
    setTime('');
    setAvailability(null);
    setAvailabilityLoading(false);
    setRecovery(null);
    setRecoveryLoading(patient);
    setErrorKey(null);
    setNoticeKey(null);
    setNeedsPolicyReview(false);
    setPolicyAcknowledgedVersion(null);
    setSubmittingOwner(current => current === previous ? null : current);
  }, [patient, patientSessionGeneration, resubmitRequestId]);

  useEffect(() => {
    if (completionOwner === null || (patient && patientSessionGeneration === completionOwner)) return;
    setCompletionOwner(null);
    setCompletedAsAppointment(false);
    setCompletionDetails(null);
    setCompletionMessageKey(null);
  }, [completionOwner, patient, patientSessionGeneration]);
  const loadCurrentRecovery = useCallback(async (): Promise<PublicBookingAttemptRecovery | null | 'failed'> => {
    const requestGeneration = ++recoveryRequestGeneration.current;
    const sessionGeneration = getAuthSessionGeneration();
    setRecoveryLoading(true);
    try {
      const record = await getPatientPublicBookingAttemptRecovery(sessionGeneration);
      if (requestGeneration !== recoveryRequestGeneration.current) return 'failed';
      if (!isPatientSession() || getAuthSessionGeneration() !== sessionGeneration) {
        setRecovery('session-changed');
      } else if (record) {
        const attempt = restorePatientBookingAttempt(record, sessionGeneration);
        // The recovery record can outlive a successful time change. Check the
        // original request before offering replay, including in a new tab.
        if (attempt.kind === 'resubmit') {
          const limit = 100;
          for (let offset = 0; ; offset += limit) {
            const page = await listPatientPublicBookingRequests({ limit, offset });
            if (requestGeneration !== recoveryRequestGeneration.current) return 'failed';
            if (!isPatientSession() || getAuthSessionGeneration() !== sessionGeneration) {
              setRecovery('session-changed');
              return 'failed';
            }
            if (!remainingRetryMs(record)) {
              setRecovery('expired');
              return record;
            }
            const original = page.find(item => item.id === attempt.requestId);
            if (original?.status === 'needs_new_time' && original.version === attempt.body.expected_version) break;
            if (original || page.length < limit) {
              setRecovery('reconcile-resubmit');
              return record;
            }
          }
        }
        setRecovery({ attempt, record, rateLimited: false });
      } else {
        setRecovery(null);
      }
      return record;
    } catch {
      if (requestGeneration === recoveryRequestGeneration.current) setRecovery('check-failed');
      return 'failed';
    } finally {
      if (requestGeneration === recoveryRequestGeneration.current) setRecoveryLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!resumeLoaded || !patient) {
      setRecovery(null);
      setRecoveryLoading(false);
      return undefined;
    }
    void loadCurrentRecovery();
    return () => { recoveryRequestGeneration.current += 1; };
  }, [loadCurrentRecovery, patient, patientSessionGeneration, resumeLoaded]);

  useEffect(() => {
    if (!recovery || typeof recovery !== 'object' || submitting) return;
    const expire = () => setRecovery(current => current === recovery ? 'expired' : current);
    const remaining = remainingRetryMs(recovery.record);
    if (!remaining) {
      expire();
      return;
    }
    const checkOnResume = () => {
      if (!remainingRetryMs(recovery.record)) expire();
    };
    const timer = window.setTimeout(expire, remaining);
    document.addEventListener('visibilitychange', checkOnResume);
    window.addEventListener('pageshow', checkOnResume);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', checkOnResume);
      window.removeEventListener('pageshow', checkOnResume);
    };
  }, [recovery, submitting]);

  const formLocked = completed || recovery !== null || recoveryLoading || submitting;
  const slots = availability?.slots.map(displayTime).filter((slot): slot is string => Boolean(slot)) ?? [];

  const saveSelectionAndNavigate = (path: string) => {
    if (!serviceSlug || !doctorSlug || !date || !time || !options) return;
    const createdAt = Date.now();
    savePublicBookingSelection({
      locale,
      serviceSlug,
      doctorSlug,
      date,
      time,
      settingsVersion: availability?.settings_version ?? options.settings_version,
      mode: options.mode,
      createdAt,
      ...(resubmitContext ? {
        resubmit: {
          requestId: resubmitContext.requestId,
          expectedVersion: resubmitContext.expectedVersion,
          serviceSlug: resubmitContext.serviceSlug,
          doctorSlug: resubmitContext.doctorSlug,
        } satisfies PublicBookingResubmitSelection,
      } : {}),
    });
    if (resubmitContext) {
      navigate(path, {
        state: {
          publicBookingResubmitRequired: true,
          publicBookingLocale: locale,
          publicBookingResubmit: { ...resubmitContext, locale, createdAt },
        },
      });
    } else {
      navigate(path);
    }
  };

  const sendAttempt = async (attempt: PatientBookingDelivery) => {
    const { key, sessionGeneration } = attempt;
    const sessionIsCurrent = () => isPatientSession()
      && getAuthSessionGeneration() === sessionGeneration;
    if (!sessionIsCurrent()) {
      if (recovery) setRecovery('session-changed');
      else setErrorKey('recoverySessionChanged');
      return;
    }

    // A background tab may receive a click before its expiry timer runs.
    if (attempt.recoveryRecord && !remainingRetryMs(attempt.recoveryRecord)) {
      setRecovery('expired');
      return;
    }
    setSubmittingOwner(sessionGeneration);
    setErrorKey(null);
    let record = attempt.recoveryRecord ?? null;
    let delivery = attempt;
    let mutationStarted = false;
    try {
      const rawBody = attempt.rawBody ?? JSON.stringify(attempt.body);
      if (!record) {
        record = await createPatientPublicBookingAttemptRecovery({
          operation: recoveryOperationForAttempt(attempt),
          requestId: attempt.kind === 'resubmit' ? attempt.requestId : undefined,
          idempotencyKey: key,
          requestBody: rawBody,
          sessionGeneration,
        });
        delivery = { ...attempt, rawBody, recoveryRecord: record };
      }
      // A prepared server record may outlive the login that started it.
      // Never dispatch its submission from a replacement patient session.
      if (!sessionIsCurrent()) return;
      mutationStarted = true;
      await submitPatientPublicBookingAttemptRecovery(record, sessionGeneration);
      if (!sessionIsCurrent()) return;
      // A failed cleanup is safe: the next page load replays the same stored
      // bytes and idempotency key, then attempts cleanup again.
      try {
        await resolvePatientPublicBookingAttemptRecovery(record.id, sessionGeneration);
      } catch {
        // The booking result is already definitive; idempotent recovery remains
        // available until its server-side TTL removes the row.
      }
      // Cleanup can settle after a different patient is already active.
      // Keep their current recovery and do not publish the old outcome.
      if (!sessionIsCurrent()) return;
      setRecovery(null);
      setCompletionOwner(sessionGeneration);
      // Never summarize the unrelated selection restored on this page.
      setCompletionDetails(getCompletionDetails(attempt));
      const isConfirmedAppointment = attempt.kind === 'confirmed';
      setCompletedAsAppointment(isConfirmedAppointment);
      setCompletionMessageKey(isConfirmedAppointment
        ? 'appointmentCreated'
        : attempt.kind === 'resubmit' ? 'requestResubmitted' : 'requestSent');
      setNoticeKey(null);
    } catch (requestError) {
      // The old outcome is owned by the original login, not by the current
      // patient's recovery read or error presentation.
      if (!sessionIsCurrent()) return;
      if (!mutationStarted || !record) {
        // The preparation request may have committed even when its response
        // was lost. Look up the server-owned record before allowing a new key.
        const current = await loadCurrentRecovery();
        if (!sessionIsCurrent() || current) return;
        const code = getPublicBookingErrorCode(requestError);
        setErrorKey(code ? getErrorMessageKey(code) : 'requestFailed');
        return;
      }
      // A throttled replay may still be hiding the response to the first send.
      const rateLimited = Boolean(attempt.recoveryRecord)
        && isPublicBookingRateLimited(requestError);
      if (attempt.kind === 'resubmit'
        && getPublicBookingErrorCode(requestError) === 'idempotency_reconciliation_required') {
        // Resubmissions cannot replay a stored success. Keep the server record intact.
        setRecovery('reconcile-resubmit');
      } else if (rateLimited || isUnknownPublicBookingOutcome(requestError)) {
        setRecovery({ attempt: delivery, record, rateLimited });
      } else {
        let cleanupFailed = false;
        try {
          await resolvePatientPublicBookingAttemptRecovery(record.id, sessionGeneration);
        } catch {
          cleanupFailed = true;
        }
        // The definitive error belongs to the original patient. Neverthe-
        // less its cleanup may have settled during another patient's read.
        if (!sessionIsCurrent()) return;
        // Keep the exact attempt locked if its recovery record could not be
        // cleared; retrying it is safe even when this response was definite.
        setRecovery(cleanupFailed ? { attempt: delivery, record, rateLimited: false } : null);
        const code = getPublicBookingErrorCode(requestError);
        setErrorKey(getErrorMessageKey(code));
        if (code === 'booking_settings_version_conflict' || code === 'booking_mode_changed') {
          // The already-sent attempt's definitive recovery cleanup above still
          // runs, but an unmounted page no longer owns a catalog refresh.
          const refreshLocale = committedOptionsLocale.current;
          if (refreshLocale === null) return;
          setNeedsPolicyReview(true);
          setPolicyAcknowledgedVersion(null);
          setNoticeKey('policyChanged');
          setErrorKey(null);
          const requestGeneration = ++optionsRequestGeneration.current;
          explicitOptionsRead.current = { owner: sessionGeneration, generation: requestGeneration };
          const isCurrentPolicyRefresh = () => sessionIsCurrent()
            && requestGeneration === optionsRequestGeneration.current
            && refreshLocale === committedOptionsLocale.current;
          setOptionsLoading(true);
          try {
            const freshOptions = await getPublicBookingOptions(refreshLocale);
            if (isCurrentPolicyRefresh()) setOptions(freshOptions);
          } catch {
            if (isCurrentPolicyRefresh()) setErrorKey('optionsError');
          } finally {
            if (explicitOptionsRead.current?.generation === requestGeneration) explicitOptionsRead.current = null;
            if (isCurrentPolicyRefresh()) setOptionsLoading(false);
          }
        }
        if (code === 'booking_time_unavailable') {
          if (!serviceSlug || !doctorSlug || !date || !options || !availability
            || availability.date !== date || availability.settings_version !== options.settings_version
            || !availability.timezone) return;
          const expectedTimezone = availability.timezone;
          const policyGeneration = optionsRequestGeneration.current;
          const isCurrentErrorSelection = () => sessionIsCurrent()
            && committedOptionsLocale.current === locale
            && optionsRequestGeneration.current === policyGeneration
            && availabilitySelectionRef.current.serviceSlug === serviceSlug
            && availabilitySelectionRef.current.doctorSlug === doctorSlug
            && availabilitySelectionRef.current.date === date
            && availabilitySelectionRef.current.settingsVersion === options.settings_version;
          if (!isCurrentErrorSelection()) return;
          setTime('');
          const requestGeneration = ++availabilityRequestGeneration.current;
          const isCurrentErrorRead = () => isCurrentErrorSelection()
            && availabilityRequestGeneration.current === requestGeneration;
          try {
            const latest = await getPublicBookingAvailability({ serviceSlug, doctorSlug, date });
            if (!isCurrentErrorRead()) return;
            if (!isDateWithinHorizon(date, today, maxDate)
              || latest.date !== date || latest.timezone !== expectedTimezone) {
              setAvailability(null);
              setErrorKey('slotsError');
              return;
            }
            if (latest.settings_version === options.settings_version) setAvailability(latest);
            else {
              setNeedsPolicyReview(true);
              setPolicyAcknowledgedVersion(null);
              setAvailability(null);
            }
          } catch {
            if (isCurrentErrorRead()) {
              setAvailability(null);
              setErrorKey('slotsError');
            }
          }
        }
      }
    } finally {
      setSubmittingOwner(current => current === sessionGeneration ? null : current);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (formLocked) return;
    setErrorKey(null);
    if (hasResubmitNavigationState
      && (!resubmitContext
        || (hasPublicBookingResubmitHandoff(location.state)
          && !getPatientBookingResubmitContext(location.state)))) {
      setErrorKey('resubmitContextExpired');
      return;
    }
    const modeSupportsSubmission = options?.mode === 'registrar_request'
      || (options?.mode === 'confirmed_appointment' && !resubmitContext);
    if ((hasResubmitNavigationState && !resubmitContext)
      || !patient || !options || !modeSupportsSubmission || !pairIsAllowed
      || !availability || !time || !date || !serviceSlug || !doctorSlug) return;
    if (resubmitContext && (serviceSlug !== resubmitContext.serviceSlug
      || doctorSlug !== resubmitContext.doctorSlug)) return;
    if (!isDateWithinHorizon(date, today, maxDate)) {
      setTime('');
      setErrorKey('slotExpired');
      return;
    }
    if (needsPolicyReview && policyAcknowledgedVersion !== options.settings_version) {
      setErrorKey('policyChanged');
      return;
    }

    const sessionGeneration = getAuthSessionGeneration();
    const preflightLocale = committedOptionsLocale.current;
    if (preflightLocale === null) return;
    const preflightGeneration = optionsRequestGeneration.current;
    const sessionIsCurrent = () => isPatientSession()
      && getAuthSessionGeneration() === sessionGeneration;
    const isCurrentPreflight = () => sessionIsCurrent()
      && preflightGeneration === optionsRequestGeneration.current
      && preflightLocale === committedOptionsLocale.current;
    const discardStalePreflight = () => {
      if (isCurrentPreflight()) return false;
      if (!sessionIsCurrent()) return true;
      // Nothing has been sent yet. Keep the current locale's accepted data and
      // require an explicit new submit rather than replaying the old click.
      if (committedOptionsLocale.current !== null) {
        setErrorKey(current => current ?? 'slotsError');
      }
      return true;
    };
    setSubmittingOwner(sessionGeneration);
    try {
      const freshOptions = await getPublicBookingOptions(preflightLocale);
      if (discardStalePreflight()) return;
      const acceptFreshOptions = () => {
        // Even a rejected date, pair or slot can introduce a new policy. The
        // next selection must not silently treat that version as acknowledged.
        requireChangedPolicyReview(freshOptions);
        setOptions(freshOptions);
      };
      const freshModeSupportsSubmission = freshOptions.mode === 'registrar_request'
        || (freshOptions.mode === 'confirmed_appointment' && !resubmitContext);
      if (!freshOptions.available || !freshModeSupportsSubmission) {
        acceptFreshOptions();
        setErrorKey('unavailable');
        return;
      }
      const freshHorizon = freshOptions.booking_horizon_days;
      const freshMaxDate = Number.isInteger(freshHorizon) && (freshHorizon ?? -1) >= 0
        ? addCalendarDays(today, freshHorizon ?? 0)
        : undefined;
      if (!isDateWithinHorizon(date, today, freshMaxDate)) {
        acceptFreshOptions();
        setAvailability(null);
        setTime('');
        setErrorKey('slotExpired');
        return;
      }
      const freshPairIsAllowed = freshOptions.compatible_pairs.some((pair) => pair.service_slug === serviceSlug
        && pair.doctor_slug === doctorSlug);
      if (!freshPairIsAllowed) {
        acceptFreshOptions();
        setServiceSlug('');
        setDoctorSlug('');
        setTime('');
        setErrorKey('slotExpired');
        return;
      }
      const freshAvailability = await getPublicBookingAvailability({ serviceSlug, doctorSlug, date });
      if (discardStalePreflight()) return;
      if (freshAvailability.date !== date || freshAvailability.timezone !== 'Asia/Tashkent') {
        setAvailability(null);
        setErrorKey('slotsError');
        return;
      }
      if (freshAvailability.settings_version !== freshOptions.settings_version) {
        acceptFreshOptions();
        setAvailability(null);
        setNeedsPolicyReview(true);
        setPolicyAcknowledgedVersion(null);
        setErrorKey('policyChanged');
        return;
      }
      acceptFreshOptions();
      setAvailability(freshAvailability);
      const freshSlots = freshAvailability.slots.map(displayTime).filter((slot): slot is string => Boolean(slot));
      if (!freshSlots.includes(time)) {
        setTime('');
        setErrorKey('slotExpired');
        return;
      }
      if (freshOptions.settings_version !== options.settings_version
        || freshOptions.mode !== options.mode) {
        setNeedsPolicyReview(true);
        setPolicyAcknowledgedVersion(null);
        setNoticeKey('policyChanged');
        return;
      }
      if (needsPolicyReview && policyAcknowledgedVersion !== freshOptions.settings_version) {
        setErrorKey('policyChanged');
        return;
      }

      const key = createPublicBookingIdempotencyKey();
      const attempt: PatientBookingAttempt = resubmitContext
        ? {
          kind: 'resubmit',
          requestId: resubmitContext.requestId,
          displayPair: { serviceSlug, doctorSlug },
          body: {
            expected_version: resubmitContext.expectedVersion,
            appointment_date: date,
            appointment_time: time,
            expected_settings_version: freshOptions.settings_version,
          },
          key,
        }
        : freshOptions.mode === 'confirmed_appointment'
          ? {
            kind: 'confirmed',
            body: {
              service_slug: serviceSlug,
              doctor_slug: doctorSlug,
              appointment_date: date,
              appointment_time: time,
              expected_settings_version: freshOptions.settings_version,
            },
            key,
          }
          : {
          kind: 'create',
          body: {
            service_slug: serviceSlug,
            doctor_slug: doctorSlug,
            appointment_date: date,
            appointment_time: time,
            expected_settings_version: freshOptions.settings_version,
          },
          key,
          };
      await sendAttempt({
        ...attempt,
        rawBody: JSON.stringify(attempt.body),
        sessionGeneration,
      });
    } catch {
      if (sessionIsCurrent() && committedOptionsLocale.current !== null) {
        if (isCurrentPreflight()) setErrorKey('slotsError');
        else setErrorKey(current => current ?? 'slotsError');
      }
    } finally {
      if (committedOptionsLocale.current !== null) {
        setSubmittingOwner(current => current === sessionGeneration ? null : current);
      }
    }
  };

  const retryOptions = async () => {
    const requestGeneration = ++optionsRequestGeneration.current;
    // Anonymous retries remain public and can finish across the first login.
    const owner = patient ? patientSessionGeneration : null;
    explicitOptionsRead.current = owner === null ? null : { owner, generation: requestGeneration };
    const isCurrentOptionsRead = () => requestGeneration === optionsRequestGeneration.current
      && committedOptionsLocale.current === locale
      && (owner === null || (isPatientSession() && getAuthSessionGeneration() === owner));
    setErrorKey(null);
    setOptionsLoading(true);
    try {
      const result = await getPublicBookingOptions(locale);
      if (!isCurrentOptionsRead()) return;
      requireChangedPolicyReview(result);
      setOptions(result);
      if (resume?.kind === 'selection') {
        const compatible = result.compatible_pairs.some((pair) => pair.service_slug === resume.selection.serviceSlug
          && pair.doctor_slug === resume.selection.doctorSlug);
        const modeAllowed = resume.selection.resubmit
          ? result.mode === 'registrar_request'
          : supportsPublicBookingMode(result.mode);
        if (!result.available || !modeAllowed || !compatible) {
          setServiceSlug('');
          setDoctorSlug('');
          setDate('');
          setTime('');
          setErrorKey(!result.available || !modeAllowed ? 'unavailable' : 'slotExpired');
        } else if (result.settings_version !== resume.selection.settingsVersion
          || (resume.selection.mode !== undefined && result.mode !== resume.selection.mode)) {
          setNeedsPolicyReview(true);
          setNoticeKey('policyChanged');
        }
      }
    } catch {
      if (isCurrentOptionsRead()) setErrorKey('optionsError');
    } finally {
      if (explicitOptionsRead.current?.generation === requestGeneration) explicitOptionsRead.current = null;
      if (isCurrentOptionsRead()) setOptionsLoading(false);
    }
  };

  const retryAvailability = async () => {
    if (!serviceSlug || !doctorSlug || !date || !options) return;
    const requestGeneration = ++availabilityRequestGeneration.current;
    const requestedSelection = { serviceSlug, doctorSlug, date, settingsVersion: options.settings_version };
    const isCurrentRequest = () => requestGeneration === availabilityRequestGeneration.current
      && availabilitySelectionRef.current.serviceSlug === requestedSelection.serviceSlug
      && availabilitySelectionRef.current.doctorSlug === requestedSelection.doctorSlug
      && availabilitySelectionRef.current.date === requestedSelection.date
      && availabilitySelectionRef.current.settingsVersion === requestedSelection.settingsVersion;
    setErrorKey(null);
    setAvailability(null);
    setAvailabilityLoading(true);
    try {
      const latest = await getPublicBookingAvailability({ serviceSlug, doctorSlug, date });
      if (!isCurrentRequest()) return;
      if (!isDateWithinHorizon(date, today, maxDate)
        || latest.date !== date || latest.timezone !== 'Asia/Tashkent') {
        setAvailability(null);
        setErrorKey('slotsError');
      } else if (latest.settings_version !== options.settings_version) {
        setNeedsPolicyReview(true);
        setPolicyAcknowledgedVersion(null);
        setErrorKey('policyChanged');
      } else {
        setAvailability(latest);
      }
    } catch {
      if (isCurrentRequest()) setErrorKey('slotsError');
    } finally {
      if (isCurrentRequest()) setAvailabilityLoading(false);
    }
  };

  const completedService = options?.services.find((service) => service.slug === completionDetails?.serviceSlug);
  const completedDoctor = options?.doctors.find((doctor) => doctor.slug === completionDetails?.doctorSlug);
  const showBookingAvailabilityStatus = !recovery && !completed;
  const showBookingForm = !optionsLoading && bookingConfigurationUsable && options && !completed
    && (!hasResubmitNavigationState || Boolean(resubmitContext && pairIsAllowed));

  // Keep a single announcement source. A policy-specific error already has
  // an assertive alert; other errors must not silence the acknowledgement.
  const policyInAlert = showBookingAvailabilityStatus && errorKey === 'policyChanged';
  const policyStatus = showBookingForm && needsPolicyReview && !policyInAlert ? copy.policyChanged : '';
  const policyDescriptionId = policyInAlert ? 'booking-form-error' : 'booking-policy-status';

  return (
    <div className="public-site">
      <PublicSiteAnalytics
        endpoint={getVitePublicSiteAnalyticsEndpoint()}
        event={showBookingForm ? 'booking_form_open' : undefined}
      />
      <a className="public-site__skip-link" href="#main-content">{locale === 'ru' ? 'Перейти к основному содержимому' : 'Asosiy mazmunga o‘tish'}</a>
      <header className="public-site__header">
        <a className="public-site__brand" href={locale === 'ru' ? '/ru' : '/'}>
          <span className="public-site__brand-mark" aria-hidden="true">K</span>
          <span>Doktor KosMed Clinic</span>
        </a>
        <Link
          className="public-site__language"
          to={getPublicBookingPath(alternateLocale)}
          lang={alternateLocale}
          state={location.state}
        >
          {copy.switchLanguage}
        </Link>
      </header>
      <main id="main-content" lang={locale} className="public-site__main public-site__section" tabIndex={-1}>
        <h1>{copy.title}</h1>
        {recovery ? (
          <>
            <p id="booking-recovery-message" role="alert" className="public-site__empty">
              {recovery === 'expired' ? copy.recoveryExpired
                : recovery === 'session-changed' ? copy.recoverySessionChanged
                  : recovery === 'check-failed' ? copy.recoveryCheckFailed
                    : recovery === 'reconcile-resubmit' ? copy.reconcileResubmit
                      : recovery.attempt.kind === 'confirmed' ? copy.appointmentUnknown : copy.requestUnknown}
              {typeof recovery === 'object' && recovery.rateLimited ? ` ${copy.rateLimited}` : null}
            </p>
            {recovery === 'reconcile-resubmit' ? (
              <Link to="/patient" className="public-site__button" aria-describedby="booking-recovery-message">
                {copy.checkRequest}
              </Link>
            ) : null}
            {recovery === 'check-failed' || typeof recovery === 'object' ? (
              <button type="button" className="public-site__button"
                aria-describedby="booking-recovery-message" disabled={submitting || recoveryLoading}
                onClick={() => {
                  if (recovery === 'check-failed') void loadCurrentRecovery();
                  else void sendAttempt(recovery.attempt);
                }}>
                {submitting || recoveryLoading
                  ? copy.submitting
                  : recovery === 'check-failed' ? copy.checkRecovery : copy.retrySame}
              </button>
            ) : null}
          </>
        ) : (
          <p className="public-site__muted">
            {options?.mode === 'confirmed_appointment' && !resubmitContext ? copy.confirmedIntro : copy.intro}
          </p>
        )}

        {!recovery && visibleNotice && !(needsPolicyReview && !completed && noticeKey === 'policyChanged')
          ? <p role="status" aria-live="polite" className="public-site__empty">{visibleNotice}</p>
          : null}
        <p id="booking-policy-status" role="status" aria-atomic="true"
          className={policyStatus ? 'public-site__empty' : 'sr-only'}>{policyStatus}</p>
        {showBookingAvailabilityStatus && error ? <p id="booking-form-error" role="alert" className="public-site__empty">{error}</p> : null}

        {showBookingAvailabilityStatus && (optionsLoading || !resumeLoaded) ? <p role="status">{copy.loading}</p> : null}
        {showBookingAvailabilityStatus && !optionsLoading && !options && error ? (
          <button type="button" className="public-site__button public-site__button--primary" onClick={retryOptions}>{copy.retry}</button>
        ) : null}
        {showBookingAvailabilityStatus && !optionsLoading && options && !options.available ? (
          <section className="public-site__section" aria-labelledby="booking-unavailable-title">
            <h2 id="booking-unavailable-title">{copy.unavailable}</h2>
            <a className="public-site__button public-site__button--primary" href={locale === 'ru' ? '/ru/contacts' : '/contacts'}>{copy.contact}</a>
          </section>
        ) : null}
        {showBookingAvailabilityStatus && !optionsLoading && options?.available
          && (!supportsPublicBookingMode(options.mode)
            || (Boolean(resubmitContext) && options.mode !== 'registrar_request')) ? (
          <section className="public-site__section" aria-labelledby="booking-mode-title">
            <h2 id="booking-mode-title">
              {resubmitContext && options.mode === 'confirmed_appointment'
                ? copy.resubmitModeClosed : copy.modeClosed}
            </h2>
            <a className="public-site__button public-site__button--primary" href={locale === 'ru' ? '/ru/contacts' : '/contacts'}>{copy.contact}</a>
          </section>
        ) : null}
        {showBookingAvailabilityStatus && !optionsLoading && hasResubmitNavigationState && !resubmitContext ? (
          <section className="public-site__section" role="alert">
            <h2>{copy.unavailable}</h2>
            <p>{copy.resubmitContextExpired}</p>
            <a className="public-site__button public-site__button--primary" href={locale === 'ru' ? '/ru/contacts' : '/contacts'}>{copy.contact}</a>
          </section>
        ) : null}
        {showBookingAvailabilityStatus && !optionsLoading && options?.available && supportsPublicBookingMode(options.mode)
          && !bookingConfigurationUsable ? (
          <section className="public-site__section" aria-labelledby="booking-config-unavailable-title">
            <h2 id="booking-config-unavailable-title">{copy.unavailable}</h2>
            <a className="public-site__button public-site__button--primary" href={locale === 'ru' ? '/ru/contacts' : '/contacts'}>{copy.contact}</a>
          </section>
        ) : null}
        {showBookingAvailabilityStatus && !optionsLoading && bookingConfigurationUsable && options && resubmitContext && !pairIsAllowed ? (
          <section className="public-site__section" role="alert">
            <h2>{copy.unavailable}</h2>
            <a className="public-site__button public-site__button--primary" href={locale === 'ru' ? '/ru/contacts' : '/contacts'}>{copy.contact}</a>
          </section>
        ) : null}
        {showBookingForm ? (
          <form className="public-site__booking-form" onSubmit={handleSubmit} aria-label={copy.title}>
            <label className="public-site__booking-field" htmlFor="public-booking-service">
              {copy.service}
              <select id="public-booking-service" className="public-site__booking-control" value={serviceSlug} disabled={formLocked || Boolean(resubmitContext)} required
                onChange={(event) => { invalidateAvailabilityRequests(); setServiceSlug(event.target.value); setDoctorSlug(''); setDate(''); setTime(''); setAvailability(null); setErrorKey(null); setNoticeKey(null); }}>
                <option value="">{copy.choose}</option>
                {options.services.map((service) => <option key={service.slug} value={service.slug}>{service.name}</option>)}
              </select>
            </label>
            <label className="public-site__booking-field" htmlFor="public-booking-doctor">
              {copy.doctor}
              <select id="public-booking-doctor" className="public-site__booking-control" value={doctorSlug} disabled={formLocked || !serviceSlug || Boolean(resubmitContext)} required
                onChange={(event) => { invalidateAvailabilityRequests(); setDoctorSlug(event.target.value); setDate(''); setTime(''); setAvailability(null); setErrorKey(null); setNoticeKey(null); }}>
                <option value="">{copy.choose}</option>
                {eligibleDoctors.map((doctor) => <option key={doctor.slug} value={doctor.slug}>{doctor.name}</option>)}
              </select>
            </label>
            {serviceSlug && eligibleDoctors.length === 0 ? <p className="public-site__muted">{copy.choosePair}</p> : null}
            <label className="public-site__booking-field" htmlFor="public-booking-date">
              {copy.date}
            <input id="public-booking-date" aria-label={copy.date} className="public-site__booking-control" type="date" value={date} min={today} max={maxDate}
                disabled={formLocked || !doctorSlug || !maxDate} required
                onChange={(event) => { invalidateAvailabilityRequests(); setDate(event.target.value); setTime(''); setErrorKey(null); setNoticeKey(null); }} />
            </label>
            {availabilityLoading ? <p role="status">{copy.loadingSlots}</p> : null}
            {!formLocked && !availability && !availabilityLoading && serviceSlug && doctorSlug && date ? (
              <button type="button" className="public-site__button" onClick={retryAvailability}>{copy.refresh}</button>
            ) : null}
            {availability && !availabilityLoading ? (
              <fieldset className="public-site__section public-site__booking-fieldset" disabled={formLocked}>
                <legend>{copy.time}</legend>
                <p className="public-site__muted">{copy.timezone}</p>
                {slots.length === 0 ? <p className="public-site__muted">{copy.noSlots}</p> : (
                  <div className="public-site__booking-times">
                    {slots.map((slot) => (
                      <label key={slot} className="public-site__booking-time">
                        <input type="radio" aria-label={slot} name="public-booking-time" value={slot} checked={time === slot} required
                          onChange={() => { setTime(slot); setErrorKey(null); }} />
                        {slot}
                      </label>
                    ))}
                  </div>
                )}
              </fieldset>
            ) : null}
            {needsPolicyReview ? (
              <fieldset className="public-site__section public-site__booking-policy" disabled={formLocked}>
                <legend>{copy.policyConfirm}</legend>
                <label className="public-site__booking-policy-ack">
                  <input type="checkbox" aria-label={copy.policyAck} aria-describedby={policyDescriptionId}
                    checked={policyAcknowledgedVersion === options.settings_version}
                    onChange={(event) => setPolicyAcknowledgedVersion(event.target.checked ? options.settings_version : null)} />
                  {copy.policyAck}
                </label>
              </fieldset>
            ) : null}
            {!patient ? (
              <section className="public-site__section" aria-labelledby="booking-login-title">
                <h2 id="booking-login-title">{otherRoleSignedIn ? copy.profileRequired : copy.loginRequired}</h2>
                {serviceSlug && doctorSlug && date && time ? (
                  <div className="public-site__booking-actions">
                    <button type="button" className="public-site__button public-site__button--primary" disabled={formLocked}
                      onClick={() => saveSelectionAndNavigate('/patient/login')}>{copy.login}</button>
                    {!otherRoleSignedIn ? <button type="button" className="public-site__button" disabled={formLocked}
                      onClick={() => saveSelectionAndNavigate('/patient/activate')}>{copy.activate}</button>
                      : null}
                  </div>
                ) : null}
              </section>
            ) : (
              <section
                className="public-site__section"
                aria-label={options.mode === 'confirmed_appointment' ? copy.appointmentNotice : copy.requestNotice}
              >
                {options.mode === 'confirmed_appointment' ? (
                  <p>{copy.appointmentNotice}</p>
                ) : (
                  <>
                    <p><strong>{copy.nonReserving}</strong> {copy.requestNotice}</p>
                    <p className="public-site__muted">{copy.responseTime}</p>
                  </>
                )}
                <button type="submit" className="public-site__button public-site__button--primary"
                  disabled={formLocked || !serviceSlug || !doctorSlug || !date || !time || !availability || !slots.includes(time)
                    || (needsPolicyReview && policyAcknowledgedVersion !== options.settings_version)}>
                  {submitting ? copy.submitting : resubmitContext ? copy.resubmit
                    : options.mode === 'confirmed_appointment' ? copy.appointmentSubmit : copy.submit}
                </button>
              </section>
            )}
          </form>
        ) : null}
        {completed ? (
          <section className="public-site__section" role="status" aria-live="polite">
            <h2>{completionMessage || (completedAsAppointment ? copy.appointmentCreated : copy.requestSent)}</h2>
            {completedAsAppointment ? (
              <p>{copy.appointmentCreatedNotice}</p>
            ) : (
              <>
                <p>{copy.nonReserving} {copy.requestNotice}</p>
                <p className="public-site__muted">{copy.responseTime}</p>
              </>
            )}
            {completionDetails && completedService && completedDoctor
              ? <p>{completedService.name} · {completedDoctor.name} · {completionDetails.date} {completionDetails.time}</p>
              : null}
          </section>
        ) : null}
        <footer className="public-site__footer">
          <a href={locale === 'ru' ? '/ru' : '/'}>{copy.home}</a>
          <a href={locale === 'ru' ? '/ru/contacts' : '/contacts'}>{copy.contact}</a>
        </footer>
      </main>
    </div>
  );
}
