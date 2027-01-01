import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';

import { getProfile } from '../../stores/auth';
import type { UserProfile } from '../../types/domain/auth';
import tokenManager from '../../utils/tokenManager';
import { getApiOrigin } from '../../api/runtime';
import { api, getAuthSessionGeneration } from '../../api/client';
import type { VisitRecord } from '../../types/domain/clinic';
import { mapVisit } from '../../api/mappers/visit';
import type { AppointmentDto, PatientRecord, TranslateFn } from './doctorStatus';

// Interpret the calendar components locally to avoid shifting a birthday across time zones.
function completedYears(birthDate: unknown, today = new Date()): number | null {
  if (typeof birthDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(birthDate)) return null;
  const [year, month, day] = birthDate.split('-').map(Number);
  const birth = new Date(year, month - 1, day);
  if (birth.getFullYear() !== year || birth.getMonth() !== month - 1 ||
      birth.getDate() !== day || birth > today) return null;
  const currentMonth = today.getMonth() + 1;
  const beforeBirthday = currentMonth < month || (currentMonth === month && today.getDate() < day);
  return today.getFullYear() - year - Number(beforeBirthday);
}

/**
 * PR-UI-15-1: panel data lifecycle extracted verbatim from
 * pages/DoctorPanel.tsx (registrar/cashier decomposition precedent).
 *
 * Owns:
 *  - patients / appointments / loading / loadError state
 *  - appointmentStats memo (UX Audit Doctor M-46)
 *  - doctorSpecialty resolved from the auth profile (PR-27)
 *  - loadData lifecycle (UX Audit Doctor H-08: honest empty state)
 *  - handleScheduleNextSuccess (DOC-05 appointments refresh)
 *  - the ?patientId= deep-link effect (auto-load + open patient modal)
 *
 */
function clinicDayInZone(timeZone: string): string | null {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return values.year + '-' + values.month + '-' + values.day;
  } catch {
    return null;
  }
}
export function useDoctorPanelData({
  t,
  setSearchQuery,
}: {
  t: TranslateFn;
  setSearchQuery: (query: string) => void;
}) {
  const location = useLocation();

  const [patients, setPatients] = useState<PatientRecord[]>([]);
  const [appointments, setAppointments] = useState<AppointmentDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [worklistFailed, setWorklistFailed] = useState(false);
  const [linkLoading, setLinkLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [selection, setSelection] = useState<PatientRecord | null>(null);
  const ids = new URLSearchParams(location.search).getAll('patientId');
  const patientId = ids.length === 1 && /^[1-9]\d*$/.test(ids[0]) && Number.isSafeInteger(Number(ids[0]))
    ? Number(ids[0]) : null;
  const invalidId = ids.length > 0 && !patientId;

  // UX Audit Doctor M-46: useMemo for stat calculations (was 3 filter calls per render).
  const appointmentStats = useMemo(() => ({
    scheduled: appointments.filter((a) => a.status === 'scheduled').length,
    inProgress: appointments.filter((a) => a.status === 'in_progress').length,
    completed: appointments.filter((a) => a.status === 'completed').length,
  }), [appointments]);

  // PR-27: read specialty from profile instead of hardcoding 'general'
  const [doctorSpecialty, setDoctorSpecialty] = useState('general');

  useEffect(() => {
    getProfile().then((profile: UserProfile | null) => {
      if (profile?.specialty) {
        setDoctorSpecialty(String(profile.specialty ?? ''));
      }
    }).catch(() => {});
  }, []);

  // The server supplies the clinic day and the canonical Doctor.id. Visit
  // rows, including completed ones, are the source for this worklist.
  const loadRequestRef = useRef(0);
  const clinicDayRef = useRef<{ day: string; timeZone: string } | null>(null);
  const loadWorklist = useCallback(async () => {
    const requestId = ++loadRequestRef.current;
    const principal = getAuthSessionGeneration();
    const isCurrent = () => requestId === loadRequestRef.current &&
      principal === getAuthSessionGeneration();
    clinicDayRef.current = null;
    setLoading(true);
    setWorklistFailed(false);
    try {
      const [profileResponse, dayResponse] = await Promise.all([
        api.get<{ doctor?: { id?: unknown }; queue_settings?: { timezone?: unknown } }>('/doctor/my-info'),
        api.get<{ date?: unknown }>('/doctor/general/queue/today'),
      ]);
      if (!isCurrent()) return;
      const doctorId = Number(profileResponse.data?.doctor?.id);
      const day = dayResponse.data?.date;
      if (!Number.isSafeInteger(doctorId) || doctorId <= 0 ||
          typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
        throw new Error('Missing doctor or clinic day');
      }

      const visits: VisitRecord[] = [];
      const limit = 500;
      for (let offset = 0; ; offset += limit) {
        const { data: response } = await api.get<unknown>('/visits/visits', {
          params: { doctor_id: doctorId, planned_date: day, limit, offset },
        });
        if (!isCurrent()) return;
        if (!Array.isArray(response)) throw new Error('Invalid visit list');
        const data = response.map(mapVisit);
        if (data.some((v) =>
          !Number.isSafeInteger(v.id) || v.id <= 0 ||
          v.doctorId !== doctorId || v.plannedDate !== day ||
          !Number.isSafeInteger(v.patientId) || Number(v.patientId) <= 0)) {
          throw new Error('Invalid assigned visit');
        }
        visits.push(...data);
        if (data.length < limit) break;
      }

      // A scheduled appointment may not have a Visit row until it is started.
      // Include those patients as well as patients with walk-in visits.
      type Booking = {
        id: number; doctor_id: number | null; patient_id: number;
        appointment_date: string; appointment_time?: string | null;
        patient_name?: string | null;
        visit_type?: string | null; status: string;
      };
      const bookings: Booking[] = [];
      const bookingLimit = 1000;
      for (let skip = 0; ; skip += bookingLimit) {
        const { data } = await api.get<Booking[]>('/appointments/', {
          params: { doctor_id: doctorId, date_from: day, date_to: day, limit: bookingLimit, skip },
        });
        if (!isCurrent()) return;
        if (!Array.isArray(data) || data.some((b) =>
          !Number.isSafeInteger(b.id) || b.id <= 0 || b.doctor_id !== doctorId ||
          b.appointment_date !== day || !Number.isSafeInteger(b.patient_id) || b.patient_id <= 0)) {
          throw new Error('Invalid assigned appointment');
        }
        bookings.push(...data);
        if (data.length < bookingLimit) break;
      }
      // Patient detail access requires an assigned Visit. A booking without
      // a Visit already contains the permitted patient display name.
      const patientIds = [...new Set(visits.map((v) => Number(v.patientId)))];
      const patientRows: PatientRecord[] = [];
      // Bound concurrent reads while retaining every assigned patient.
      for (let i = 0; i < patientIds.length; i += 10) {
        const batch = patientIds.slice(i, i + 10);
        const rows = await Promise.all(batch.map(async (id): Promise<PatientRecord> => {
          const { data } = await api.get<Record<string, unknown>>('/patients/' + id);
          if (Number(data?.id) !== id) throw new Error('Invalid patient identity');
          const name = [data.last_name, data.first_name, data.middle_name].filter(Boolean).join(' ');
          return {
            id, name, phone: String(data.phone ?? ''), gender: String(data.sex ?? ''),
            age: completedYears(data.birth_date),
            status: typeof data.status === 'string' ? data.status : undefined,
          };
        }));
        if (!isCurrent()) return;
        patientRows.push(...rows);
      }
      const seenPatients = new Set(patientRows.map((p) => Number(p.id)));
      for (const booking of bookings) {
        if (seenPatients.has(booking.patient_id)) continue;
        seenPatients.add(booking.patient_id);
        patientRows.push({ id: booking.patient_id, name: booking.patient_name || '#' + booking.patient_id });
      }
      const byId = new Map(patientRows.map((p) => [Number(p.id), p]));
      const statusMap: Record<string, string> = {
        open: 'scheduled', in_progress: 'in_progress', closed: 'completed', canceled: 'cancelled',
      };
      // Bookings and visits have distinct identities. A same-day booking is
      // not evidence that a particular visit is already represented.
      const appointmentRows: AppointmentDto[] = [
        ...bookings.map((b) => ({
          id: 'booking-' + b.id, patientId: b.patient_id, patientName: byId.get(b.patient_id)?.name,
          time: b.appointment_time ?? undefined, type: b.visit_type ?? undefined,
          status: b.status, appointmentDate: day, source: 'appointment',
        })),
        ...visits.map((v) => ({
          id: v.id, patientId: Number(v.patientId), patientName: byId.get(Number(v.patientId))?.name,
          status: statusMap[v.status] ?? v.status, appointmentDate: day, source: 'visit',
        })),
      ];
      if (!isCurrent()) return;
      const timeZone = profileResponse.data?.queue_settings?.timezone;
      if (typeof timeZone === 'string') clinicDayRef.current = { day, timeZone };
      setPatients(patientRows);
      setAppointments(appointmentRows);
    } catch {
      if (!isCurrent()) return;
      setPatients([]);
      setAppointments([]);
      setWorklistFailed(true);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadWorklist();
    const checkDay = () => {
      const current = clinicDayRef.current;
      if (!current) return;
      const today = clinicDayInZone(current.timeZone);
      if (today && today !== current.day) void loadWorklist();
    };
    const timer = window.setInterval(checkDay, 60_000);
    window.addEventListener('focus', checkDay);
    document.addEventListener('visibilitychange', checkDay);
    return () => {
      loadRequestRef.current += 1;
      window.clearInterval(timer);
      window.removeEventListener('focus', checkDay);
      document.removeEventListener('visibilitychange', checkDay);
    };
  }, [loadWorklist]);

  const loadData = useCallback(() => {
    if (patientId !== null) setRetry(value => value + 1);
    void loadWorklist();
  }, [loadWorklist, patientId]);

  const handleScheduleNextSuccess = useCallback((result?: Record<string, unknown>, submittedFormData?: Record<string, unknown>) => {
    const confirmation = (result?.confirmation as Record<string, unknown> | undefined) ?? {};
    const patientIdRaw = submittedFormData?.patient_id;
    const normalizedPatientId = patientIdRaw ? Number(patientIdRaw) : null;
    const selectedPatient = normalizedPatientId
      ? patients.find((patient) => Number(patient.id) === normalizedPatientId)
      : null;
    const visitDate = String(confirmation.visit_date ?? submittedFormData?.visit_date ?? '');
    const visitTime = String(confirmation.visit_time ?? submittedFormData?.visit_time ?? '');
    const servicesRaw = submittedFormData?.services as unknown[] | undefined;

    const nextAppointment: AppointmentDto = {
      id: (result?.visit_id as string | number | undefined) ?? Date.now(),
      patientId: normalizedPatientId,
      patientName: String(confirmation.patient_name ?? selectedPatient?.name ?? t('doctor.new_patient')),
      time: visitTime,
      type:
        submittedFormData?.discount_mode === 'repeat'
          ? t('doctor.repeat_visit')
          : submittedFormData?.discount_mode === 'benefit'
            ? t('doctor.benefit_visit')
            : t('doctor.next_visit'),
      status: 'scheduled',
      notes: String(result?.message ?? (visitDate ? t('doctor.awaiting_confirmation_on_date', { date: visitDate }) : t('doctor.awaiting_confirmation'))),
      appointmentDate: visitDate,
      confirmationToken: (confirmation.token as string | null | undefined) ?? null,
      confirmationChannel: String(confirmation.channel ?? submittedFormData?.confirmation_channel ?? 'telegram'),
      totalAmount: (confirmation.total_amount as number | null | undefined) ?? null,
      servicesCount: Number(confirmation.services_count ?? servicesRaw?.length ?? 1),
      source: 'schedule-next'
    };

    setAppointments((prev) => [
      nextAppointment,
      ...prev.filter((appointment) => Number(appointment.id) !== Number(nextAppointment.id))
    ]);

  }, [patients, t]);

  // Only an identity change or explicit retry starts a new request. A late
  // response must not change the list, filter or modal, even after parsing.
  useEffect(() => {
    setSelection(null);
    setFailed(false);
    if (patientId === null) {
      setLinkLoading(false);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setLinkLoading(true);
    setSearchQuery('');

    async function loadPatient() {
      try {
        const token = tokenManager.getAccessToken();
        if (!token) throw new Error('Session unavailable');
        const response = await fetch(`${getApiOrigin()}/api/v1/patients/${patientId}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal,
        });
        if (!response.ok) throw new Error('Patient unavailable');
        const data = await response.json();
        if (signal.aborted) return;
        if (data?.id !== patientId) throw new Error('Patient identity mismatch');

        const patient: PatientRecord = {
          id: data.id,
          name: [data.last_name, data.first_name, data.middle_name].filter(Boolean).join(' ') || String(data.full_name ?? ''),
          phone: String(data.phone ?? ''),
          gender: String(data.sex ?? ''),
          diagnosis: '',
          status: 'active',
          age: completedYears(data.birth_date),
        };
        setSearchQuery(patient.name ?? '');
        setSelection(patient);
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        if (!signal.aborted) setLinkLoading(false);
      }
    }
    void loadPatient();
    return () => controller.abort();
  }, [patientId, retry, setSearchQuery]);

  const linkedPatient = selection?.id === patientId ? selection : null;
  return {
    patients: linkedPatient ? [linkedPatient, ...patients.filter(p => p.id !== linkedPatient.id)] : patients,
    appointments,
    loading: loading || linkLoading,
    loadError: failed || invalidId ? t('misc.ppu_load_error')
      : worklistFailed ? t('doctor.doctor_data_not_loaded') : null,
    hasPatientLink: ids.length > 0,
    linkedPatient,
    loadData,
    appointmentStats,
    doctorSpecialty,
    handleScheduleNextSuccess,
  };
}
