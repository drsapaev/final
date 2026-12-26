import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLocation } from 'react-router-dom';

import { getProfile } from '../../stores/auth';
import type { UserProfile } from '../../types/domain/auth';
import tokenManager from '../../utils/tokenManager';
import { getApiOrigin } from '../../api/runtime';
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

  const loadData = useCallback(() => setRetry(value => value + 1), []);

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
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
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
        setPatients(prev => [patient, ...prev.filter(p => p.id !== patient.id)]);
        setSearchQuery(patient.name ?? '');
        setSelection(patient);
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    }
    void loadPatient();
    return () => controller.abort();
  }, [patientId, retry, setSearchQuery]);

  return {
    patients,
    appointments,
    loading,
    loadError: failed || invalidId ? t('misc.ppu_load_error') : null,
    hasPatientLink: ids.length > 0,
    linkedPatient: selection?.id === patientId ? selection : null,
    loadData,
    appointmentStats,
    doctorSpecialty,
    handleScheduleNextSuccess,
  };
}
