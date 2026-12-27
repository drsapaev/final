import { useEffect, useLayoutEffect, useRef } from 'react';

import logger from '../../utils/logger';
import { apiClient } from '../../api/client';
import type { Appointment } from '../../types/domain/clinic';
import { dentistCache, resolveDoctorQueueEntryId, type SelectedPatient } from './dentistContracts';

function normalizeNumericId(value: unknown): number | null {
  return /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

/**
 * PR-UI-15-6: the ?patientId / ?visitId URL deep-link hydration effect —
 * verbatim move of the former DentistPanelUnified effect (registrar/cashier
 * decomposition precedent; deps array and eslint-disable preserved exactly).
 *
 * Behaviour: skips when nothing to load or the patient is already loaded;
 * matches the deep link against the current appointments table (refreshing
 * once if needed); falls back to a safe URL-fallback patient object (with a
 * once-per-key logger guard) so stale deep links never crash the panel.
 *
 * DENTURL-FE-002 (audit 3892): every async resolution is bound to the URL
 * target it was started for AND to the selection state at resolution time.
 * A URL change or unmount cancels the run; a manual navigation to another
 * patient/visit revokes the stale resolution — a slow older URL load can
 * never overwrite a newer selection.
 */
export function useDentistUrlPatient({
  patientSelectionEpoch,
  locationSearch,
  patientIdFromUrl,
  visitIdFromUrl,
  selectedPatient,
  appointmentsTableData,
  loadDentistryAppointments,
  setSelectedPatient,
  handleTabChange,
  tI18n,
}: {
  patientSelectionEpoch?: { readonly current: number };
  locationSearch: string;
  patientIdFromUrl: number | null;
  visitIdFromUrl: number | null;
  selectedPatient: SelectedPatient | null;
  appointmentsTableData: Appointment[];
  loadDentistryAppointments: (forceRefresh?: boolean) => Promise<Appointment[]>;
  setSelectedPatient: (patient: SelectedPatient | Record<string, unknown> | null) => void;
  handleTabChange: (tab: string) => void;
  tI18n: (key: string, params?: Record<string, unknown>) => string;
}) {
  // Live view of the panel's selection for resolution-time checks (the
  // effect deps intentionally omit it — the verbatim PR-UI-15-6 contract).
  const selectedPatientRef = useRef(selectedPatient);
  selectedPatientRef.current = selectedPatient;

  const target = `${patientIdFromUrl ?? ''}|${visitIdFromUrl ?? ''}`;
  const previousTarget = useRef(target);
  // Only a new identity can re-arm a deep link. Refreshing the worklist or
  // changing tabs must not replay a dismissed URL over the manual selection.
  const targetEpoch = useRef(patientSelectionEpoch?.current);
  useLayoutEffect(() => {
    if (target === previousTarget.current) return;
    targetEpoch.current = patientSelectionEpoch?.current;
    previousTarget.current = target;
    const live = selectedPatientRef.current;
    if (live && ((patientIdFromUrl && normalizeNumericId(live.patient_id) !== patientIdFromUrl) ||
        (visitIdFromUrl && normalizeNumericId(live.visit_id) !== visitIdFromUrl))) {
      selectedPatientRef.current = null;
      setSelectedPatient(null);
    }
  }, [patientIdFromUrl, visitIdFromUrl, target, setSelectedPatient, patientSelectionEpoch]);

  // ✅ Автоматическая загрузка пациента из URL параметра patientId
  useEffect(() => {
    // DENTURL-FE-002 (audit 3892): cancellation for URL changes/unmount.
    let cancelled = false;

    const loadPatientFromUrl = async () => {
      // P-009: patientIdFromUrl / visitIdFromUrl come from useDoctorPanelState
      if (!patientIdFromUrl && !visitIdFromUrl) return;
      // A tab chosen while the request was pending takes precedence over
      // automatic navigation from an unqualified deep link.
      const explicitTab = new URLSearchParams(locationSearch).get('tab');
      const epoch = targetEpoch.current;
      if (patientSelectionEpoch?.current !== epoch) return;

      // The selection state observed when this run started. A resolution is
      // stale when the selection has since moved to a DIFFERENT target than
      // the one this URL run is about to select (manual navigation wins).
      const startedSelection = selectedPatientRef.current;
      const staleResolution = (resolvedVisitId?: number | null) => {
        if (patientSelectionEpoch?.current !== epoch) return true;
        const current = selectedPatientRef.current;
        if (current === startedSelection) return false;
        if (!current) return true;
        if (patientIdFromUrl && String(current.patient_id ?? '') !== String(patientIdFromUrl)) return true;
        if (visitIdFromUrl) {
          return String(normalizeNumericId(current.visit_id) ?? '') !== String(visitIdFromUrl);
        }
        return resolvedVisitId !== undefined && normalizeNumericId(current.visit_id) !== resolvedVisitId;
      };

      // Если пациент уже загружен с этим ID/визитом, пропускаем
      const currentPatientId = selectedPatient?.patient_id || null;
      const currentVisitId = normalizeNumericId(selectedPatient?.visit_id);
      if (
        patientIdFromUrl &&
        currentPatientId === patientIdFromUrl &&
        (!visitIdFromUrl || currentVisitId === visitIdFromUrl)
      ) {
        return;
      }
      if (
        visitIdFromUrl &&
        currentVisitId === visitIdFromUrl &&
        (!patientIdFromUrl || currentPatientId === patientIdFromUrl)
      ) {
        return;
      }

      try {
        const findMatchingAppointment = (appointments: Appointment[]) => {
          if (!Array.isArray(appointments)) {
            return null;
          }

          return appointments.find((appointment: Appointment) => {
            return normalizeNumericId(appointment.patient_id) !== null &&
              (!visitIdFromUrl || normalizeNumericId(appointment.visit_id) === visitIdFromUrl) &&
              (!patientIdFromUrl || String(appointment.patient_id) === String(patientIdFromUrl));
          }) || null;
        };

        let matchingAppointment = findMatchingAppointment(appointmentsTableData);
        if (!matchingAppointment) {
          const refreshedAppointments = await loadDentistryAppointments();
          // DENTURL-FE-002 (audit 3892): the URL or the selection may have
          // moved on while the queue refresh was in flight.
          if (cancelled || staleResolution()) return;
          matchingAppointment = findMatchingAppointment(refreshedAppointments || []);
        }

        if (matchingAppointment) {
          if (cancelled || staleResolution(normalizeNumericId(matchingAppointment.visit_id))) return;
          const patientName =
            matchingAppointment.patient_fio ||
            matchingAppointment.patient_name ||
            (matchingAppointment.name as string | undefined) ||
            tI18n('dental.dental_panel_patient_default');

          const patientObj: SelectedPatient = {
            id: (matchingAppointment.appointment_id as string | number | undefined) || matchingAppointment.id || patientIdFromUrl || visitIdFromUrl,
            patient_id: normalizeNumericId(matchingAppointment.patient_id),
            appointment_id: (matchingAppointment.appointment_id as string | number | null | undefined) || null,
            doctor_queue_entry_id: resolveDoctorQueueEntryId(matchingAppointment as Record<string, unknown>),
            visit_id: visitIdFromUrl || normalizeNumericId(matchingAppointment.visit_id) || null,
            patient_name: patientName,
            patient_fio: patientName,
            phone: matchingAppointment.patient_phone || (matchingAppointment.phone as string) || '',
            source: (matchingAppointment.source as string) || 'appointments',
            specialty: matchingAppointment.specialty || 'dental'
          };

          setSelectedPatient(patientObj);
          if (!explicitTab) handleTabChange(patientObj.visit_id ? 'visit' : 'patients');
          logger.info('[Dentist] Загружен пациент из URL');
          return;
        }

        if (visitIdFromUrl || patientIdFromUrl) {
          if (patientIdFromUrl && !visitIdFromUrl) {
            if (cancelled || staleResolution(null)) return;
            // Patient-scoped deep link: the patient id in the URL is the
            // canonical identity — keep the historical safe fallback.
            const fallbackLabel = tI18n('dental.dental_panel_patient_url_fallback', { id: patientIdFromUrl });

            const patientObj: SelectedPatient = {
              id: patientIdFromUrl,
              patient_id: patientIdFromUrl,
              appointment_id: null,
              visit_id: null,
              patient_name: fallbackLabel,
              patient_fio: fallbackLabel,
              phone: '',
              source: 'url',
              specialty: 'dental'
            };

            setSelectedPatient(patientObj);
            if (!explicitTab) handleTabChange('patients');
            const fallbackLogKey = `${patientIdFromUrl || ''}:${visitIdFromUrl || ''}`;
            if (!dentistCache.fallbackLoggedKeys.has(fallbackLogKey)) {
              dentistCache.fallbackLoggedKeys.add(fallbackLogKey);
              logger.info('[Dentist] Пациент из URL не найден в очереди, использую безопасный URL-fallback');
            }
            return;
          }

          // A visit link, with or without a patient, needs a verified owner. Never
          // fabricate patient_id from the visit id — ids from distinct tables
          // are not interchangeable. Resolve the authoritative patient/visit
          // relationship through an authorized EMR read and fail closed
          // (no selection) when the visit is missing, unauthorized or carries
          // no patient identity.
          try {
            const response = await apiClient.get(`/v2/emr/${visitIdFromUrl}`, {
              silent: true,
              validateStatus: (status: number) => status === 404 || (status >= 200 && status < 300),
            } as Record<string, unknown>) as { status?: number; data?: { patient_id?: unknown; visit_id?: unknown } };
            if (cancelled || staleResolution()) return;
            const authoritativePatientId = normalizeNumericId(response?.data?.patient_id);
            const visitResolved =
              response && response.status !== 404 && response.status !== undefined && response.status < 400 &&
              authoritativePatientId !== null && (!patientIdFromUrl || patientIdFromUrl === authoritativePatientId) &&
              (response.data?.visit_id == null || String(response.data.visit_id) === String(visitIdFromUrl));

            if (!visitResolved) {
              const fallbackLogKey = `${patientIdFromUrl || ''}:${visitIdFromUrl || ''}`;
              if (!dentistCache.fallbackLoggedKeys.has(fallbackLogKey)) {
                dentistCache.fallbackLoggedKeys.add(fallbackLogKey);
                logger.warn('[Dentist] Визит из URL не разрешается к пациенту — выбор не изменён (fail-closed)');
              }
              return;
            }

            const fallbackLabel = tI18n('dental.dental_panel_visit_url_fallback', { id: visitIdFromUrl });
            const patientObj: SelectedPatient = {
              id: authoritativePatientId,
              patient_id: authoritativePatientId,
              appointment_id: null,
              visit_id: visitIdFromUrl,
              patient_name: fallbackLabel,
              patient_fio: fallbackLabel,
              phone: '',
              source: 'url',
              specialty: 'dental'
            };

            setSelectedPatient(patientObj);
            if (!explicitTab) handleTabChange('visit');
            logger.info('[Dentist] Пациент из URL разрешён через авторизованный визит');
          } catch (_visitReadError: unknown) {
            logger.error('[Dentist] Не удалось разрешить визит из URL к пациенту');
          }
        }
      } catch (_error: unknown) {
        logger.error('[Dentist] Не удалось загрузить пациента из URL');
      }
    };

    loadPatientFromUrl();

    // DENTURL-FE-002 (audit 3892): a URL change or unmount revokes the
    // pending run — its late resolution can no longer touch the selection.
    return () => {
      cancelled = true;
    };
  }, [locationSearch, patientIdFromUrl, visitIdFromUrl, appointmentsTableData, loadDentistryAppointments]); // eslint-disable-line react-hooks/exhaustive-deps
}
