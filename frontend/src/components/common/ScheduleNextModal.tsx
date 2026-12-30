import { api } from '../../api/client';
import { useState, useEffect, useLayoutEffect, useRef } from 'react';
import type { CSSProperties } from 'react';
import { extractApiMessage, getErrorStatus } from '../../utils/error-utils';
import logger from '../../utils/logger';
import { Input } from '../ui/macos';
import { cartIdempotencyGuard, createIdempotencyKey } from '../wizard/wizardUtils';
import { useTranslation } from '../../i18n/useTranslation';
import {
  Calendar,
  Clock,
  User,



  X,
  Plus,
  Trash2,
  CheckCircle,
  AlertCircle } from
'lucide-react';

/**
 * Универсальный компонент для назначения следующих визитов
 * Используется во всех панелях врачей
 */
interface ScheduleNextModalProps {
  isOpen?: boolean;
  onClose?: () => void;
  onSuccess?: (result?: unknown, formData?: Record<string, unknown>) => void;
  patient?: Record<string, unknown>;
  theme?: { getColor: (color: string, shade?: number | string) => string; getSpacing: (size: string) => string; getFontSize: (size: string) => string; isDark?: boolean };
  specialtyFilter?: string | null;
}

interface PatientRecord {
  id?: string | number;
  first_name?: string;
  last_name?: string;
  phone?: string;
}

interface ServiceItem {
  id?: string | number;
  name?: string;
  category?: string;
  code?: string;
  price?: string | number;
}

const ScheduleNextModal = ({
  isOpen,
  onClose,
  onSuccess,
  patient,
  theme,
  specialtyFilter = null
}: ScheduleNextModalProps) => {
  const { getColor, getSpacing, getFontSize } = theme ?? { getColor: () => '', getSpacing: () => '', getFontSize: () => '' };
  const { t: rawT } = useTranslation();
  const t = rawT;

  // Состояния формы
  const [formData, setFormData] = useState({
    patient_id: '',
    visit_date: '',
    visit_time: '',
    services: [{ service_id: '', quantity: 1 }],
    discount_mode: 'none',
    all_free: false,
    confirmation_channel: 'telegram'
  });

  const [patients, setPatients] = useState<PatientRecord[]>([]);
  const [services, setServices] = useState<ServiceItem[]>([]);
  const [filteredServices, setFilteredServices] = useState<ServiceItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  // Retain uncertain operation keys if the form switches to another patient.
  const attempts = useRef(new Map<string, { key: string; payload: string | null; pending: boolean }>());

  // DERMSCHED-FE-003: server-side patient search + the identity of the
  // currently selected patient (see loadPatients and the select below).
  const [patientSearch, setPatientSearch] = useState('');
  const [selectedPatientOption, setSelectedPatientOption] = useState<{ id: string; label: string } | null>(null);

  // The parent can keep this component mounted across patients and opens.
  // Associate late save feedback and its timer with the committed dialog.
  const hostPatientId = String(patient?.patient_id ?? patient?.id ?? '');
  const sessionRef = useRef<{ completed: boolean } | null>(null);
  const successTimerRef = useRef<number | null>(null);

  const invalidateSession = () => {
    sessionRef.current = null;
    if (successTimerRef.current !== null) {
      window.clearTimeout(successTimerRef.current);
      successTimerRef.current = null;
    }
  };

  useLayoutEffect(() => {
    if (!isOpen) return;
    sessionRef.current = { completed: false };
    setLoading(false);
    setError('');
    setSuccess('');
    return invalidateSession;
  }, [isOpen, hostPatientId, formData.patient_id]);

  const handleClose = () => {
    if (!onClose) return;
    invalidateSession();
    onClose();
  };

  // Загрузка данных при открытии модала
  useEffect(() => {
    if (isOpen) {
      // DERMSCHED-FE-003: every fresh dialog generation starts with a
      // clean search and (when no patient is supplied) no carried-over
      // selected-patient identity.
      setPatientSearch('');
      if (!patient) {
        setSelectedPatientOption(null);
      }
      loadPatients();
      loadServices();

      // Если передан пациент, устанавливаем его
      if (patient) {
        // DERMSCHED-FE-002 (audit 3892): prefer the canonical patient_id.
        // A queue-row-shaped patient carries the visit/queue record id in
        // `id` — the backend resolves `Patient.id`, so `patient_id` wins
        // whenever it is present.
        const canonicalPatient = patient as PatientRecord;
        const canonicalId = hostPatientId;
        setFormData((prev) => ({ ...prev, patient_id: canonicalId }));
        // DERMSCHED-FE-003: keep the canonical selected-patient identity —
        // the supplied patient may sit outside the loaded first page.
        if (canonicalId !== '') {
          setSelectedPatientOption({
            id: canonicalId,
            label: `${canonicalPatient.first_name ?? ''} ${canonicalPatient.last_name ?? ''}`.trim() || `#${canonicalId}`,
          });
        }
      }
    }
  }, [isOpen, patient, hostPatientId]);

  // Фильтрация услуг по специальности
  useEffect(() => {
    if (services.length > 0) {
      let filtered = services;

      // Применяем фильтр по специальности если указан
      if (specialtyFilter) {
        filtered = services.filter((service: ServiceItem) => {
          const category = service.category?.toLowerCase();
          const name = service.name?.toLowerCase();

          switch (specialtyFilter) {
            case 'cardiology':
              return category?.includes(t('misc.snm_kardio')) ||
              name?.includes(t('misc.snm_kardio')) ||
              name?.includes(t('misc.snm_ekg')) ||
              service.code?.startsWith('K');
            case 'dermatology':
              return category?.includes(t('misc.snm_derma')) ||
              name?.includes(t('misc.snm_derma')) ||
              name?.includes(t('misc.snm_kozha')) ||
              service.code?.startsWith('D');
            case 'dentistry':
              return category?.includes(t('misc.snm_stomat')) ||
              name?.includes(t('misc.snm_zub')) ||
              name?.includes(t('misc.snm_stomat')) ||
              service.code?.startsWith('S');
            default:
              return true;
          }
        });
      }

      setFilteredServices(filtered);
    }
  }, [services, specialtyFilter]);

  const loadPatients = async (search?: string) => {
    try {
      // DERMSCHED-FE-001 (audit 3892): raw `fetch('patients/')`-style
      // SPA-relative URLs resolve under the panel route (e.g.
      // /doctor/patients/), not the configured API origin, which silently
      // dead-ends the whole schedule-next feature. Use the shared
      // authenticated client with absolute versioned API paths.
      // DERMSCHED-FE-003: the canonical patient-list API defaults to
      // limit=100 and supports server-side `q` search — the explicit
      // surface plus a bounded search page replace the silent
      // first-page-only picker.
      const trimmed = (search ?? '').trim();
      const response = await api.get('/patients/', trimmed
        ? { params: { q: trimmed, limit: 50 } }
        : { params: { limit: 100 } });
      if (response.status < 400) {
        const data = Array.isArray(response.data) ? response.data : [];
        setPatients(data as PatientRecord[]);
      }
    } catch (err) {
      logger.error('Ошибка загрузки пациентов:', err);
    }
  };

  const loadServices = async () => {
    try {
      // DERMSCHED-FE-001 (audit 3892): same shared-client fix as patients.
      const response = await api.get('/services');
      if (response.status < 400) {
        const data = Array.isArray(response.data) ? response.data : [];
        setServices(data as ServiceItem[]);
      }
    } catch (err) {
      logger.error('Ошибка загрузки услуг:', err);
    }
  };

  const handleInputChange = (field: string, value: unknown) => {
    setFormData((prev) => ({ ...prev, [field]: value }));
    setError('');
  };

  const handleServiceChange = (index: number, field: string, value: unknown) => {
    const newServices = [...formData.services];
    newServices[index] = { ...newServices[index], [field]: value };
    setFormData((prev) => ({ ...prev, services: newServices }));
  };

  const addService = () => {
    setFormData((prev) => ({
      ...prev,
      services: [...prev.services, { service_id: '', quantity: 1 }]
    }));
  };

  const removeService = (index: number) => {
    if (formData.services.length > 1) {
      const newServices = formData.services.filter((_, i) => i !== index);
      setFormData((prev) => ({ ...prev, services: newServices }));
    }
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const session = sessionRef.current;
    if (!session || session.completed) return;
    const patientId = formData.patient_id;
    const previousAttempt = attempts.current.get(patientId);
    if (previousAttempt?.pending) return;
    let pendingAttempt: typeof previousAttempt;
    setLoading(true);
    setError('');
    setSuccess('');

    try {
      // Валидация
      if (!formData.patient_id) {
        setError(t('misc.snm_err_select_patient'));
        return;
      }
      if (!formData.visit_date) {
        setError(t('misc.snm_err_select_visit_date'));
        return;
      }
      if (formData.services.some((s) => !s.service_id)) {
        setError(t('misc.snm_err_select_all_services'));
        return;
      }

      const attempt = cartIdempotencyGuard({
        existingKey: previousAttempt?.key ?? null,
        existingPayload: previousAttempt?.payload ?? null,
        payload: JSON.stringify(formData),
        newKey: previousAttempt?.key ?? createIdempotencyKey(),
      });
      if (attempt.action === 'block' || !attempt.key) {
        setError(t('misc.aw_cart_retry_payload_changed'));
        return;
      }
      pendingAttempt = { key: attempt.key, payload: attempt.payload, pending: true };
      attempts.current.set(patientId, pendingAttempt);

      // DERMSCHED-FE-001 (audit 3892): submit through the shared
      // authenticated client — absolute `/api/v1/doctor/visits/
      // schedule-next` path, interceptors own auth/refresh/CSRF.
      const response = await api.post('/doctor/visits/schedule-next', formData, {
        headers: { 'Idempotency-Key': attempt.key },
      });
      const result = response.data as {
        visit_id?: number | string;
        confirmation?: { token?: string; channel?: string };
      };
      if (!result?.visit_id) {
        if (sessionRef.current === session) setError(t('misc.snm_err_create_visit'));
        return;
      }
      session.completed = true;
      attempts.current.delete(patientId);
      const normalizedFormData = {
        ...formData,
        patient_id: formData.patient_id ? Number(formData.patient_id) : null,
        services: formData.services.map((service) => ({
          ...service,
          service_id: service.service_id ? Number(service.service_id) : service.service_id,
          quantity: Number(service.quantity || 1)
        }))
      };

      logger.info('[DOC-05] schedule-next succeeded', {
        visitId: result?.visit_id,
        patientId: normalizedFormData.patient_id,
        confirmationChannel: result?.confirmation?.channel || normalizedFormData.confirmation_channel
      });

      if (typeof onSuccess === 'function') {
        try {
          onSuccess(result, normalizedFormData);
        } catch (callbackError) {
          logger.error('[DOC-05] schedule-next success callback failed', callbackError);
        }
      }

      // The save succeeded even if its form is gone; only its UI is stale.
      if (sessionRef.current !== session) return;
      setSuccess(t('misc.snm_visit_scheduled', { token: result?.confirmation?.token ?? '' }));

      // Сброс формы через 2 секунды (DERMSCHED-FE-004: хэндл отслеживается
      // и отменяется при новом открытии / ручном закрытии / unmount)
      if (successTimerRef.current !== null) {
        window.clearTimeout(successTimerRef.current);
      }
      successTimerRef.current = window.setTimeout(() => {
        if (sessionRef.current !== session) return;
        successTimerRef.current = null;
        resetForm();
        handleClose();
      }, 2000);
    } catch (err) {
      const status = getErrorStatus(err);
      // A denial of a replay cannot determine the result of the original request.
      if (!previousAttempt && pendingAttempt && status !== null && [400, 401, 403, 404, 422].includes(status)) {
        attempts.current.delete(patientId);
      }
      if (sessionRef.current === session) {
        setError(extractApiMessage(err) ?? t('misc.snm_err_create_visit'));
      }
    } finally {
      if (pendingAttempt) pendingAttempt.pending = false;
      if (sessionRef.current === session) setLoading(false);
    }
  };

  const resetForm = () => {
    setFormData({
      patient_id: '',
      visit_date: '',
      visit_time: '',
      services: [{ service_id: '', quantity: 1 }],
      discount_mode: 'none',
      all_free: false,
      confirmation_channel: 'telegram'
    });
    setError('');
    setSuccess('');
  };

  if (!isOpen) return null;

  // Стили
  const overlayStyle: CSSProperties = {
    position: 'fixed',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'color-mix(in srgb, black, transparent 50%)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 1000,
    padding: getSpacing('md')
  };

  const modalStyle: CSSProperties = {
    backgroundColor: getColor('background'),
    borderRadius: 'var(--mac-radius-xl)',
    padding: getSpacing('xl'),
    maxWidth: '600px',
    width: '100%',
    maxHeight: '90vh',
    overflowY: 'auto',
    boxShadow: 'var(--mac-shadow-lg)'
  };

  const headerStyle: CSSProperties = {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: getSpacing('lg'),
    paddingBottom: getSpacing('md'),
    borderBottom: `1px solid ${getColor('border')}`
  };

  const titleStyle: CSSProperties = {
    fontSize: getFontSize('xl'),
    fontWeight: 'var(--mac-font-weight-bold)',
    color: getColor('text'),
    margin: 0
  };

  const closeButtonStyle: CSSProperties = {
    background: 'none',
    border: 'none',
    color: getColor('text-secondary'),
    cursor: 'pointer',
    padding: getSpacing('sm'),
    borderRadius: 'var(--mac-radius-md)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center'
  };

  const formGroupStyle: CSSProperties = {
    marginBottom: getSpacing('lg')
  };

  const labelStyle: CSSProperties = {
    display: 'block',
    fontSize: getFontSize('sm'),
    fontWeight: 'var(--mac-font-weight-semibold)',
    color: getColor('text'),
    marginBottom: getSpacing('sm')
  };

  const inputStyle: CSSProperties = {
    width: '100%',
    padding: getSpacing('md'),
    border: `1px solid ${getColor('border')}`,
    borderRadius: 'var(--mac-radius-md)',
    fontSize: getFontSize('sm'),
    backgroundColor: getColor('background'),
    color: getColor('text')
  };

  const selectStyle: CSSProperties = {
    ...inputStyle,
    cursor: 'pointer'
  };

  const buttonStyle: CSSProperties = {
    padding: `${getSpacing('md')} ${getSpacing('lg')}`,
    border: 'none',
    borderRadius: 'var(--mac-radius-md)',
    fontSize: getFontSize('sm'),
    fontWeight: 'var(--mac-font-weight-semibold)',
    cursor: 'pointer',
    display: 'flex',
    alignItems: 'center',
    gap: getSpacing('sm')
  };

  const primaryButtonStyle: CSSProperties = {
    ...buttonStyle,
    backgroundColor: getColor('primary'),
    color: 'white'
  };

  const secondaryButtonStyle: CSSProperties = {
    ...buttonStyle,
    backgroundColor: getColor('secondary'),
    color: getColor('text')
  };

  const dangerButtonStyle: CSSProperties = {
    ...buttonStyle,
    backgroundColor: getColor('danger'),
    color: 'white'
  };

  const serviceRowStyle: CSSProperties = {
    display: 'flex',
    gap: getSpacing('md'),
    alignItems: 'end',
    marginBottom: getSpacing('md')
  };

  const alertStyle: CSSProperties = {
    padding: getSpacing('md'),
    borderRadius: 'var(--mac-radius-md)',
    marginBottom: getSpacing('lg'),
    display: 'flex',
    alignItems: 'center',
    gap: getSpacing('sm')
  };

  const errorStyle: CSSProperties = {
    ...alertStyle,
    backgroundColor: getColor('danger-light'),
    color: getColor('danger'),
    border: `1px solid ${getColor('danger')}`
  };

  const successStyle: CSSProperties = {
    ...alertStyle,
    backgroundColor: getColor('success-light'),
    color: getColor('success'),
    border: `1px solid ${getColor('success')}`
  };

  // Определяем заголовок в зависимости от специальности
  const getModalTitle = () => {
    switch (specialtyFilter) {
      case 'cardiology':
        return t('misc.snm_title_cardiology');
      case 'dermatology':
        return t('misc.snm_title_dermatology');
      case 'dentistry':
        return t('misc.snm_title_dentistry');
      default:
        return t('misc.snm_title_default');
    }
  };
  const handleActivationKeyDown = (event: React.KeyboardEvent<HTMLElement>, action: () => void) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      action();
    }
  };

  return (
    <div
      style={overlayStyle}
      role="button"
      tabIndex={0}
      onClick={handleClose}
      onKeyDown={(event: React.KeyboardEvent<HTMLElement>) => handleActivationKeyDown(event, handleClose)}>
      <div style={modalStyle} onClickCapture={(e) => e.stopPropagation()}>
        {/* Заголовок */}
        <div style={headerStyle}>
          <h2 style={titleStyle}>{getModalTitle()}</h2>
          <button
            style={closeButtonStyle}
            onClick={handleClose}
            aria-label="Close schedule next visit modal"
          >
            <X size={20} />
          </button>
        </div>

        {/* Сообщения об ошибках и успехе */}
        {error &&
        <div style={errorStyle}>
            <AlertCircle size={16} />
            <span>{error}</span>
          </div>
        }

        {success &&
        <div style={successStyle}>
            <CheckCircle size={16} />
            <span>{success}</span>
          </div>
        }

        {/* Форма */}
        <form onSubmit={handleSubmit}>
          {/* Пациент */}
          <div style={formGroupStyle}>
            <label htmlFor="schedule-next-patient" style={labelStyle}>
              <User size={16} style={{ display: 'inline', marginRight: getSpacing('xs') }} />
              {t('misc.snm_label_patient')}
            </label>
            {/* DERMSCHED-FE-003: server-side search over the canonical
            patient-list API (`q`) — the picker is no longer silently
            limited to the first default page. */}
            <input
              type="search"
              aria-label="Schedule next visit patient search"
              style={inputStyle}
              value={patientSearch}
              onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
                const value = String(e.target.value ?? '');
                setPatientSearch(value);
                void loadPatients(value);
              }}
            />
            <select
              id="schedule-next-patient"
              aria-label="Schedule next visit patient"
              style={selectStyle}
              value={formData.patient_id}
              onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
                handleInputChange('patient_id', e.target.value);
                // DERMSCHED-FE-003: identity validation — remember the
                // chosen patient so the option survives search-list
                // replacement instead of turning into a false blank.
                const found = patients.find((p: PatientRecord) => String(p.id) === String(e.target.value));
                setSelectedPatientOption(found ? {
                  id: String(found.id),
                  label: `${found.first_name ?? ''} ${found.last_name ?? ''}`.trim() || `#${found.id}`,
                } : null);
              }}
              required>

              <option value="">{t('misc.snm_select_patient')}</option>
              {patients.map((p: PatientRecord) =>
              <option key={p.id} value={p.id}>
                  {p.first_name} {p.last_name} - {p.phone}
                </option>
              )}
              {selectedPatientOption &&
                String(formData.patient_id) === selectedPatientOption.id &&
                !patients.some((p: PatientRecord) => String(p.id) === selectedPatientOption.id) && (
                <option key={`selected-patient-${selectedPatientOption.id}`} value={selectedPatientOption.id}>
                  {selectedPatientOption.label}
                </option>
              )}
            </select>
          </div>

          {/* Дата и время */}
          <div style={{ display: 'flex', gap: getSpacing('md') }}>
            <div style={{ ...formGroupStyle, flex: 1 }}>
              <label htmlFor="schedule-next-visit-date" style={labelStyle}>
                <Calendar size={16} style={{ display: 'inline', marginRight: getSpacing('xs') }} />
                {t('misc.snm_label_visit_date')}
              </label>
              <Input
                id="schedule-next-visit-date"
                type="date"
                aria-label="Schedule next visit date"
                style={inputStyle}
                value={formData.visit_date}
                onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => handleInputChange('visit_date', e.target.value)}
                min={new Date().toISOString().split('T')[0]}
                required />
              
            </div>

            <div style={{ ...formGroupStyle, flex: 1 }}>
              <label htmlFor="schedule-next-visit-time" style={labelStyle}>
                <Clock size={16} style={{ display: 'inline', marginRight: getSpacing('xs') }} />
                {t('misc.snm_label_time')}
              </label>
              <Input
                id="schedule-next-visit-time"
                type="time"
                aria-label="Schedule next visit time"
                style={inputStyle}
                value={formData.visit_time}
                onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => handleInputChange('visit_time', e.target.value)}
                required />
              
            </div>
          </div>

          {/* Услуги */}
          <div style={formGroupStyle}>
            <label style={labelStyle}>
              {t('misc.snm_label_services')} {specialtyFilter && `(${specialtyFilter === 'cardiology' ? t('misc.snm_specialty_cardiology') :
              specialtyFilter === 'dermatology' ? t('misc.snm_specialty_dermatology') :
              specialtyFilter === 'dentistry' ? t('misc.snm_specialty_dentistry') : ''})`}
            </label>
            {formData.services.map((service, index) =>
            <div key={index} style={serviceRowStyle}>
                <div style={{ flex: 2 }}>
                  <select
                  id={`schedule-next-service-${index}`}
                  aria-label={`Schedule next visit service ${index + 1}`}
                  style={selectStyle}
                  value={service.service_id}
                  onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => handleServiceChange(index, 'service_id', e.target.value)}
                  required>
                  
                    <option value="">{t('misc.snm_select_service')}</option>
                    {filteredServices.map((s: ServiceItem) =>
                  <option key={s.id} value={s.id}>
                        {t('misc.snm_service_option', { name: s.name, price: s.price })}
                      </option>
                  )}
                  </select>
                </div>
                <div style={{ flex: 1 }}>
                  <Input
                  id={`schedule-next-service-quantity-${index}`}
                  type="number"
                  aria-label={`Schedule next visit service ${index + 1} quantity`}
                  style={inputStyle}
                  value={service.quantity}
                  onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => handleServiceChange(index, 'quantity', parseInt(e.target.value))}
                  min="1"
                  placeholder={t('misc.snm_qty_placeholder')} />
                
                </div>
                <button
                type="button"
                style={dangerButtonStyle}
                onClick={() => removeService(index)}
                disabled={formData.services.length === 1}
                aria-label={`Remove service ${index + 1}`}>
                
                  <Trash2 size={16} />
                </button>
              </div>
            )}
            <button
              type="button"
              style={secondaryButtonStyle}
              onClick={addService}>
              
              <Plus size={16} />
              {t('misc.snm_btn_add_service')}
            </button>
          </div>

          {/* Тип визита */}
          <div style={formGroupStyle}>
            <label htmlFor="schedule-next-discount-mode" style={labelStyle}>{t('misc.snm_label_visit_type')}</label>
            <select
              id="schedule-next-discount-mode"
              aria-label="Schedule next visit type"
              style={selectStyle}
              value={formData.discount_mode}
              onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => handleInputChange('discount_mode', e.target.value)}>
              
              <option value="none">{t('misc.snm_visit_type_paid')}</option>
              <option value="repeat">{t('misc.snm_visit_type_repeat')}</option>
            </select>
          </div>

          {/* Канал подтверждения */}
          <div style={formGroupStyle}>
            <label htmlFor="schedule-next-confirmation-channel" style={labelStyle}>{t('misc.snm_label_confirmation_channel')}</label>
            <select
              id="schedule-next-confirmation-channel"
              aria-label="Schedule next visit confirmation channel"
              style={selectStyle}
              value={formData.confirmation_channel}
              onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => handleInputChange('confirmation_channel', e.target.value)}>
              
              <option value="telegram">
                {t('misc.snm_channel_telegram')}
              </option>
              <option value="pwa">
                {t('misc.snm_channel_pwa')}
              </option>
              <option value="phone">
                {t('misc.snm_channel_phone')}
              </option>
            </select>
          </div>

          {/* Кнопки */}
          <div style={{ display: 'flex', gap: getSpacing('md'), justifyContent: 'flex-end' }}>
            <button
              type="button"
              style={secondaryButtonStyle}
              onClick={handleClose}
              disabled={loading}>
              
              {t('misc.snm_btn_cancel')}
            </button>
            <button
              type="submit"
              style={primaryButtonStyle}
              disabled={loading || Boolean(success)}>
              
              {loading ? t('misc.snm_btn_creating') : t('misc.snm_btn_schedule')}
            </button>
          </div>
        </form>
      </div>
    </div>);

};


export default ScheduleNextModal;
