import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Calendar, CheckCircle2, RotateCw } from 'lucide-react';
import { api } from '../../api/client';
import type { PublicBookingLocale } from '../../api/publicBooking';
import { telegramMiniAppApi } from '../../api/telegramMiniAppSession';
import { useTranslation } from '../../i18n/useTranslation';
import type { HttpApiError } from '../../types/errors';
import { extractDetailReason } from '../../utils/error-utils';
import {
  readTelegramMiniAppInitData,
  getDefaultAppointmentDate,
  getTodayDateInputValue,
  describePatientError,
} from './patientUtils';
import PanelEmptyState from './PanelEmptyState';
import { Badge, Button, Input, Select } from '../ui/macos';
import React from 'react';

type BookingMode = 'confirmed_appointment' | 'registrar_request' | null;
type BookingStatus = 'pending' | 'needs_new_time' | 'confirmed' | 'rejected' | 'withdrawn';

interface BookingOption {
  slug: string;
  name: string;
}

interface CompatiblePair {
  service_slug: string;
  doctor_slug: string;
}

interface BookingOptions {
  settings_version: number;
  available: boolean;
  mode: BookingMode;
  booking_horizon_days: number | null;
  services: BookingOption[];
  doctors: BookingOption[];
  compatible_pairs: CompatiblePair[];
}

interface BookingAvailability {
  settings_version: number;
  slots: string[];
}

interface PatientBookingRequest {
  service_name_ru?: string | null;
  service_name_uz?: string | null;
  doctor_display_name?: string | null;
  appointment_date: string;
  appointment_time: string;
  timezone: 'Asia/Tashkent';
  status: BookingStatus;
  created_at: string;
  updated_at: string;
}

interface BookingRequestListResponse {
  items: PatientBookingRequest[];
}

interface BookingRequestCreateResponse extends PatientBookingRequest {}

interface PatientBookingPanelProps {
  authPayload?: Record<string, unknown> | null;
}

const STATUS_KEYS: Record<BookingStatus, string> = {
  pending: 'publicBookingRequests.status.pending',
  needs_new_time: 'publicBookingRequests.status.needsNewTime',
  confirmed: 'publicBookingRequests.status.confirmed',
  rejected: 'publicBookingRequests.status.rejected',
  withdrawn: 'publicBookingRequests.status.withdrawn',
};

function bookingOptionsLocale(language: string): PublicBookingLocale {
  return language.trim().toLowerCase().split('-')[0] === 'uz' ? 'uz-Latn' : 'ru';
}

function formatRequestedSlot(request: PatientBookingRequest, language: string): string {
  const date = new Date(`${request.appointment_date}T${request.appointment_time.slice(0, 8)}+05:00`);
  if (Number.isNaN(date.getTime())) {
    return `${request.appointment_date} · ${request.appointment_time.slice(0, 5)}`;
  }
  const locale = String(language || '').startsWith('uz')
    ? (language === 'uz-Cyrl' ? 'uz-Cyrl-UZ' : 'uz-Latn-UZ')
    : language === 'en' ? 'en-GB' : language === 'kk' ? 'kk-KZ' : 'ru-RU';
  const day = new Intl.DateTimeFormat(locale, {
    timeZone: 'Asia/Tashkent',
    dateStyle: 'medium',
  }).format(date);
  const time = new Intl.DateTimeFormat(locale, {
    timeZone: 'Asia/Tashkent',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
  return `${day} · ${time}`;
}

function createIdempotencyKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function badgeVariant(status: BookingStatus): 'success' | 'info' | 'warning' | 'secondary' {
  if (status === 'confirmed') return 'success';
  if (status === 'pending') return 'info';
  if (status === 'needs_new_time') return 'warning';
  return 'secondary';
}

function isBookingOption(value: unknown): value is BookingOption {
  if (!value || typeof value !== 'object') return false;
  const option = value as Partial<BookingOption>;
  return typeof option.slug === 'string' && option.slug.trim().length > 0
    && typeof option.name === 'string' && option.name.trim().length > 0;
}

function isCompatiblePair(value: unknown): value is CompatiblePair {
  if (!value || typeof value !== 'object') return false;
  const pair = value as Partial<CompatiblePair>;
  return typeof pair.service_slug === 'string' && pair.service_slug.length > 0
    && typeof pair.doctor_slug === 'string' && pair.doctor_slug.length > 0;
}

/** Telegram booking is a non-reserving request reviewed by the Registrar. */
function PatientBookingPanel({ authPayload: suppliedAuthPayload }: PatientBookingPanelProps) {
  const { t: rawT, language } = useTranslation();
  const t = rawT as unknown as (key: string, options?: Record<string, unknown>) => string;
  const initData = typeof suppliedAuthPayload?.initData === 'string'
    ? suppliedAuthPayload.initData
    : readTelegramMiniAppInitData();

  const [options, setOptions] = useState<BookingOptions | null>(null);
  const [optionsStatus, setOptionsStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [serviceSlug, setServiceSlug] = useState('');
  const [doctorSlug, setDoctorSlug] = useState('');
  const [appointmentDate, setAppointmentDate] = useState(getDefaultAppointmentDate());
  const [appointmentTime, setAppointmentTime] = useState('');
  const [availability, setAvailability] = useState<BookingAvailability | null>(null);
  const [availabilityStatus, setAvailabilityStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [previewReady, setPreviewReady] = useState(false);
  const [submitted, setSubmitted] = useState<BookingRequestCreateResponse | null>(null);
  const [submitError, setSubmitError] = useState('');
  const [requestItems, setRequestItems] = useState<PatientBookingRequest[]>([]);
  const [requestListStatus, setRequestListStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [requestItemsContext, setRequestItemsContext] = useState<string | null>(null);
  const [refreshingRequests, setRefreshingRequests] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submittedContext, setSubmittedContext] = useState<string | null>(null);
  const idempotencyAttempt = useRef<{ fingerprint: string; key: string } | null>(null);
  const activeInitDataRef = useRef(initData);
  activeInitDataRef.current = initData;
  const locale = bookingOptionsLocale(language || 'ru');

  useEffect(() => {
    // Do not carry a pending submission or its idempotency key across patients.
    idempotencyAttempt.current = null;
    setIsSubmitting(false);
    setSubmitted(null);
    setSubmittedContext(null);
    setSubmitError('');
    setPreviewReady(false);
    setRequestItems([]);
    setRequestItemsContext(null);
    setRequestListStatus('loading');
    setRefreshingRequests(false);
  }, [initData]);

  const loadRequests = useCallback(async (showLoading = false) => {
    if (!initData) return;
    const requestInitData = initData;
    if (showLoading) setRequestListStatus('loading');
    else setRefreshingRequests(true);
    try {
      const response = await telegramMiniAppApi.post(
        '/telegram/mini-app/booking-requests/list',
        { initData: requestInitData },
        { silent: true },
      );
      if (activeInitDataRef.current !== requestInitData) return;
      const data = response.data as BookingRequestListResponse;
      setRequestItems(Array.isArray(data?.items) ? data.items : []);
      setRequestItemsContext(requestInitData);
      setRequestListStatus('ready');
    } catch {
      if (activeInitDataRef.current !== requestInitData) return;
      setRequestItems([]);
      setRequestItemsContext(requestInitData);
      setRequestListStatus('error');
    } finally {
      if (activeInitDataRef.current === requestInitData) setRefreshingRequests(false);
    }
  }, [initData]);

  useEffect(() => {
    if (!initData) return;
    let cancelled = false;
    setOptionsStatus('loading');
    api.get(`/public-site/booking-options?locale=${encodeURIComponent(locale)}`)
      .then((response) => {
        if (cancelled) return;
        const data = response.data as BookingOptions;
        if (!data || !Number.isInteger(data.settings_version) || typeof data.available !== 'boolean'
          || ![null, 'confirmed_appointment', 'registrar_request'].includes(data.mode)
          || !Array.isArray(data.services) || !data.services.every(isBookingOption)
          || !Array.isArray(data.doctors) || !data.doctors.every(isBookingOption)
          || !Array.isArray(data.compatible_pairs) || !data.compatible_pairs.every(isCompatiblePair)
          || !(data.booking_horizon_days === null || Number.isInteger(data.booking_horizon_days))) {
          throw new Error('booking_options_invalid');
        }
        setOptions(data);
        setServiceSlug((current) => data.services.some((row) => row.slug === current) ? current : '');
        setDoctorSlug((current) => data.doctors.some((row) => row.slug === current) ? current : '');
        setOptionsStatus('ready');
      })
      .catch(() => {
        if (cancelled) return;
        setOptions(null);
        setOptionsStatus('error');
      });
    return () => { cancelled = true; };
  }, [initData, locale]);

  useEffect(() => {
    if (!initData) return;
    void loadRequests(true);
  }, [initData, loadRequests]);

  const eligibleDoctorSlugs = useMemo(() => new Set(
    (options?.compatible_pairs || [])
      .filter((pair) => pair.service_slug === serviceSlug)
      .map((pair) => pair.doctor_slug),
  ), [options?.compatible_pairs, serviceSlug]);
  const eligibleDoctors = (options?.doctors || []).filter((doctor) => eligibleDoctorSlugs.has(doctor.slug));
  const selectedService = options?.services.find((service) => service.slug === serviceSlug);
  const selectedDoctor = eligibleDoctors.find((doctor) => doctor.slug === doctorSlug);
  const requestModeReady = Boolean(
    options?.available && options.mode === 'registrar_request' && selectedService && selectedDoctor && eligibleDoctorSlugs.has(doctorSlug),
  );
  const visibleSubmitted = submittedContext === initData ? submitted : null;
  const visibleRequestItems = requestItemsContext === initData ? requestItems : [];
  const visibleRequestListStatus = requestItemsContext === initData
    ? requestListStatus
    : 'loading';

  useEffect(() => {
    if (!options?.available || options.mode !== 'registrar_request' || !serviceSlug || !doctorSlug || !appointmentDate) {
      setAvailability(null);
      setAvailabilityStatus('idle');
      setAppointmentTime('');
      return;
    }
    let cancelled = false;
    setAvailability(null);
    setAppointmentTime('');
    setAvailabilityStatus('loading');
    setPreviewReady(false);
    const query = new URLSearchParams({
      service_slug: serviceSlug,
      doctor_slug: doctorSlug,
      date: appointmentDate,
    });
    api.get(`/public-site/availability?${query.toString()}`)
      .then((response) => {
        if (cancelled) return;
        const data = response.data as BookingAvailability;
        if (!data || !Number.isInteger(data.settings_version) || !Array.isArray(data.slots)) {
          throw new Error('booking_availability_invalid');
        }
        const slots = data.slots
          .map((slot) => String(slot).slice(0, 5))
          .filter((slot) => /^\d{2}:\d{2}$/.test(slot));
        setAvailability({ settings_version: data.settings_version, slots });
        setAvailabilityStatus('ready');
      })
      .catch(() => {
        if (cancelled) return;
        setAvailability(null);
        setAvailabilityStatus('error');
      });
    return () => { cancelled = true; };
  }, [options?.available, options?.mode, serviceSlug, doctorSlug, appointmentDate]);

  const updateForm = (update: () => void) => {
    update();
    setPreviewReady(false);
    setSubmitted(null);
    setSubmitError('');
  };

  const handlePreview = () => {
    if (!requestModeReady || !appointmentTime || !availability?.slots.includes(appointmentTime)) {
      setSubmitError(t('patient.pat_book_select_available_time'));
      return;
    }
    setSubmitError('');
    setPreviewReady(true);
  };

  const handleSubmit = async () => {
    if (!initData || !requestModeReady || !appointmentTime || !availability?.slots.includes(appointmentTime)) {
      setSubmitError(t('patient.pat_book_select_available_time'));
      return;
    }
    const body = {
      service_slug: serviceSlug,
      doctor_slug: doctorSlug,
      appointment_date: appointmentDate,
      appointment_time: appointmentTime,
      expected_settings_version: availability.settings_version,
    };
    const fingerprint = JSON.stringify(body);
    if (!idempotencyAttempt.current || idempotencyAttempt.current.fingerprint !== fingerprint) {
      idempotencyAttempt.current = { fingerprint, key: createIdempotencyKey() };
    }
    const requestInitData = initData;
    setSubmitError('');
    setIsSubmitting(true);
    try {
      const response = await telegramMiniAppApi.post(
        '/telegram/mini-app/booking-requests',
        { initData: requestInitData, ...body },
        {
          silent: true,
          headers: { 'Idempotency-Key': idempotencyAttempt.current.key },
        },
      );
      if (activeInitDataRef.current !== requestInitData) return;
      setSubmitted(response.data as BookingRequestCreateResponse);
      setSubmittedContext(requestInitData);
      idempotencyAttempt.current = null;
      setPreviewReady(false);
      await loadRequests();
    } catch (error) {
      if (activeInitDataRef.current !== requestInitData) return;
      const reason = extractDetailReason(error as HttpApiError) || 'booking_request_failed';
      setSubmitError(describePatientError('booking', reason) || t('patient.pat_book_submit_error'));
    } finally {
      if (activeInitDataRef.current === requestInitData) setIsSubmitting(false);
    }
  };

  if (!initData) {
    return (
      <PanelEmptyState
        icon={Calendar}
        title={t('patient.pat_book_missing_init_title')}
        description={t('patient.pat_book_missing_init_desc')}
      />
    );
  }

  return (
    <div className="pp-booking-root" data-testid="telegram-booking-request-panel">
      <div className="pp-card">
        <div className="pp-card-header">
          <div>
            <div className="pp-card-title">{t('patient.pat_book_title')}</div>
            <p className="pp-card-subtitle">{t('patient.pat_book_subtitle')}</p>
          </div>
          <Badge variant={visibleSubmitted ? 'success' : 'info'}>
            {visibleSubmitted ? t(STATUS_KEYS[visibleSubmitted.status]) : t('patient.pat_book_status_secure')}
          </Badge>
        </div>
        <div className="pp-card-body pp-grid-2">
          {optionsStatus === 'loading' && (
            <div className="pp-grid-span-2" role="status">{t('patient.pat_book_options_loading')}</div>
          )}
          {optionsStatus === 'error' && (
            <div className="pp-grid-span-2 pp-message pp-message--error" role="alert">
              <AlertTriangle size={16} aria-hidden="true" />{t('patient.pat_book_options_error')}
            </div>
          )}
          {optionsStatus === 'ready' && (!options?.available || options.mode !== 'registrar_request') && (
            <div className="pp-grid-span-2 pp-summary-services" role="status">
              {t('patient.pat_book_mode_unavailable')}
            </div>
          )}
          {optionsStatus === 'ready' && options?.available && options.mode === 'registrar_request' && (
            <>
              <Select
                label={t('patient.pat_book_label_services')}
                value={serviceSlug}
                disabled={isSubmitting || options.services.length === 0}
                placeholder={t('patient.pat_book_placeholder_services')}
                options={options.services.map((service) => ({ value: service.slug, label: service.name }))}
                onValueChange={(value) => updateForm(() => {
                  setServiceSlug(String(value));
                  setDoctorSlug('');
                  setAppointmentTime('');
                  setAvailability(null);
                })}
              />
              <Select
                label={t('patient.pat_book_label_doctor')}
                value={doctorSlug}
                disabled={isSubmitting || !serviceSlug || eligibleDoctors.length === 0}
                placeholder={t('patient.pat_book_placeholder_doctor')}
                options={eligibleDoctors.map((doctor) => ({ value: doctor.slug, label: doctor.name }))}
                onValueChange={(value) => updateForm(() => {
                  setDoctorSlug(String(value));
                  setAppointmentTime('');
                  setAvailability(null);
                })}
              />
              <Input
                type="date"
                label={t('patient.pat_book_label_date')}
                value={appointmentDate}
                min={getTodayDateInputValue()}
                required
                disabled={isSubmitting || !serviceSlug || !doctorSlug}
                onChange={(event: React.ChangeEvent<HTMLInputElement>) => updateForm(() => setAppointmentDate(event.target.value))}
              />
              <Select
                label={t('patient.pat_book_label_time')}
                value={appointmentTime}
                disabled={isSubmitting || availabilityStatus !== 'ready' || (availability?.slots.length || 0) === 0}
                placeholder={availabilityStatus === 'loading'
                  ? t('patient.pat_book_availability_loading')
                  : t('patient.pat_book_placeholder_time')}
                options={(availability?.slots || []).map((slot) => ({ value: slot, label: slot }))}
                onValueChange={(value) => updateForm(() => setAppointmentTime(String(value)))}
              />
              {availabilityStatus === 'error' && (
                <div className="pp-grid-span-2 pp-message pp-message--error" role="alert">
                  <AlertTriangle size={16} aria-hidden="true" />{t('patient.pat_book_availability_error')}
                </div>
              )}
              {availabilityStatus === 'ready' && availability?.slots.length === 0 && (
                <div className="pp-grid-span-2 pp-summary-services" role="status">
                  {t('patient.pat_book_no_slots')}
                </div>
              )}
              <div className="pp-grid-span-2 pp-summary-services" role="note">
                {t('patient.pat_book_time_not_reserved')}
              </div>
              {previewReady && selectedService && selectedDoctor && (
                <div className="pp-grid-span-2 pp-booking-summary" data-testid="booking-request-preview">
                  <div className="pp-summary-title">{t('patient.pat_book_summary_title')}</div>
                  <div className="pp-summary-grid">
                    <div>{t('patient.pat_book_summary_service', { value: selectedService.name })}</div>
                    <div>{t('patient.pat_book_summary_doctor', { value: selectedDoctor.name })}</div>
                    <div>{t('patient.pat_book_summary_date', { value: appointmentDate })}</div>
                    <div>{t('patient.pat_book_summary_time', { value: appointmentTime })}</div>
                  </div>
                </div>
              )}
              {visibleSubmitted && (
                <div className="pp-grid-span-2 pp-message pp-message--success" role="status">
                  <CheckCircle2 size={16} aria-hidden="true" />{t('patient.pat_book_created')}
                </div>
              )}
              {submitError && (
                <div className="pp-grid-span-2 pp-message pp-message--error" role="alert">
                  <AlertTriangle size={16} aria-hidden="true" />{submitError}
                </div>
              )}
              <div className="pp-grid-span-2 pp-actions-row">
                {!previewReady ? (
                  <Button
                    variant="outline"
                    size="small"
                    disabled={isSubmitting || !serviceSlug || !doctorSlug || !appointmentTime || availabilityStatus !== 'ready' || Boolean(visibleSubmitted)}
                    onClick={handlePreview}
                  >
                    <Calendar size={16} aria-hidden="true" />{t('patient.pat_book_preview_button')}
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    size="small"
                    disabled={isSubmitting || Boolean(visibleSubmitted)}
                    onClick={() => { void handleSubmit(); }}
                  >
                    {t('patient.pat_book_book_button')}
                  </Button>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      <div className="pp-card" data-testid="telegram-booking-request-list">
        <div className="pp-card-header">
          <div className="pp-card-title">{t('patient.pat_book_requests_title')}</div>
          <Button
            variant="outline"
            size="small"
            disabled={isSubmitting || refreshingRequests || visibleRequestListStatus === 'loading'}
            onClick={() => { void loadRequests(); }}
          >
            <RotateCw size={16} aria-hidden="true" />{t('patient.pat_book_refresh_requests')}
          </Button>
        </div>
        <div className="pp-card-body">
          {visibleRequestListStatus === 'loading' && <div role="status">{t('patient.pat_book_requests_loading')}</div>}
          {visibleRequestListStatus === 'error' && (
            <div className="pp-message pp-message--error" role="alert">
              <AlertTriangle size={16} aria-hidden="true" />{t('patient.pat_book_requests_error')}
            </div>
          )}
          {visibleRequestListStatus === 'ready' && visibleRequestItems.length === 0 && (
            <div className="pp-summary-services" role="status">{t('patient.pat_book_requests_empty')}</div>
          )}
          {visibleRequestListStatus === 'ready' && visibleRequestItems.length > 0 && (
            <div className="pp-grid-2">
              {visibleRequestItems.map((item, index) => (
                <article className="pp-booking-summary" key={`${item.created_at}-${index}`}>
                  <div className="pp-card-header">
                    <strong>{item.service_name_uz && String(language).startsWith('uz') ? item.service_name_uz : item.service_name_ru || item.service_name_uz}</strong>
                    <Badge variant={badgeVariant(item.status)}>{t(STATUS_KEYS[item.status])}</Badge>
                  </div>
                  <div className="pp-summary-grid">
                    {item.doctor_display_name && <div>{t('patient.pat_book_summary_doctor', { value: item.doctor_display_name })}</div>}
                    <div>{formatRequestedSlot(item, language || 'ru')}</div>
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default PatientBookingPanel;
