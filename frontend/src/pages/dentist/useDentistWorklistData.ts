import { useCallback, useEffect, useRef, useState } from 'react';

import { apiClient, getAuthSessionGeneration } from '../../api/client';
import logger from '../../utils/logger';
import tokenManager from '../../utils/tokenManager';
import { adaptTimeFields } from '../../utils/registrarAggregation';
import { mergeCompletedDoctorQueueEntries } from '../../utils/doctorQueueAppointments';
import { isDentistrySpecialty } from '../../utils/dentistrySpecialty';
import { getAllPatientServices, makeEnsureCanonicalVisitId } from '../../utils/doctorPanelShared';
import { resolveCanonicalVisitId } from '../../utils/canonicalVisit';
import type { Appointment } from '../../types/domain/clinic';
import {
  buildPatientsFromAppointments,
  dentistCache,
  resolveDoctorQueueEntryId,
  type SelectedPatient,
} from './dentistContracts';

let dentistAppointmentsGeneration = 0;

/**
 * PR-UI-15-3: the dentistry worklist data lifecycle extracted verbatim from
 * pages/DentistPanelUnified.tsx (registrar/cashier decomposition precedent).
 *
 * Owns:
 *  - patients / appointmentsTableData (+ ref) / appointmentsLoading / services state
 *  - loadServices (module-cached)
 *  - loadDentistryAppointments — /registrar/queues/today → dentistry-filtered
 *    Appointment[] with the SSOT queue DTO mapping (payment_status /
 *    canonical_status / available_actions / can_* guards /
 *    doctor_queue_entry_id — DoctorPanels.contract.test.tsx surface)
 *  - loadPatients (derived from appointments, P0-14 single-call semantics)
 *  - loadData mount lifecycle
 *  - the queueUpdated window-listener (refresh on 'appointments' tab)
 *  - ensureCanonicalVisitId (canonical visit resolution on row click)
 */
export function useDentistWorklistData({
  tI18n,
  activeTab,
}: {
  tI18n: (key: string, params?: Record<string, unknown>) => string;
  activeTab: string;
}) {
  const [patients, setPatients] = useState<SelectedPatient[]>([]);
  const [appointmentsTableData, setAppointmentsTableData] = useState<Appointment[]>([]);
  const [appointmentsLoading, setAppointmentsLoading] = useState(false);
  const [services, setServices] = useState<Record<string, unknown>>({});
  const appointmentsTableDataRef = useRef<Appointment[]>([]);
  const appointmentsLoadPromiseRef = useRef<Promise<Appointment[]> | null>(null);
  // DENTCACHE-FE-001 (audit 3892): the epoch the hook-local in-flight promise
  // belongs to. An invalidated epoch's promise is not joinable — a fresh
  // load must start instead of returning the revoked one.
  const appointmentsLoadEpochRef = useRef<number>(-1);

  useEffect(() => {
    appointmentsTableDataRef.current = appointmentsTableData;
  }, [appointmentsTableData]);

  // Загрузка данных
  // Загрузка услуг для правильного отображения в tooltips
  const loadServices = useCallback(async () => {
    if (dentistCache.services) {
      setServices(dentistCache.services);
      return dentistCache.services;
    }

    if (dentistCache.servicesLoadPromise) {
      return dentistCache.servicesLoadPromise;
    }

    const loadPromise = (async () => {
      try {
        const token = tokenManager.getAccessToken();
        if (!token) return null;
        const response = await apiClient.get('/registrar/services');
        if (response.status < 400) {
          const data = response.data;
          const servicesData = data.services_by_group || {};
          dentistCache.services = servicesData;
          setServices(servicesData);
          logger.info('[Dentist] Услуги загружены:', Object.keys(servicesData).length, 'групп');
          return servicesData;
        }

        return null;
      } catch (_error: unknown) {
        logger.error('[Dentist] Ошибка загрузки услуг');
        return null;
      }
    })();

    dentistCache.servicesLoadPromise = loadPromise;

    try {
      return await loadPromise;
    } finally {
      if (dentistCache.servicesLoadPromise === loadPromise) {
        dentistCache.servicesLoadPromise = null;
      }
    }
  }, []);

  // Функция для получения всех услуг пациента из всех записей
  const getAllPatientServicesCb = useCallback((patientId: string | number | null | undefined, allAppointments: Appointment[] | null | undefined) => {
    return getAllPatientServices(patientId, allAppointments as unknown as Array<Record<string, unknown>> | null | undefined);
  }, []);

  // Загрузка записей стоматолога
  const loadDentistryAppointments = useCallback(async (forceRefresh = false): Promise<Appointment[]> => {
    if (!forceRefresh && dentistCache.appointments) {
      appointmentsTableDataRef.current = dentistCache.appointments;
      setAppointmentsTableData(dentistCache.appointments);
      setPatients((prev) => {
        const derivedPatients = buildPatientsFromAppointments(dentistCache.appointments, tI18n);
        return derivedPatients.length > 0 ? derivedPatients : prev;
      });
      return dentistCache.appointments;
    }

    if (appointmentsLoadPromiseRef.current && appointmentsLoadEpochRef.current === dentistCache.appointmentsEpoch) {
      return appointmentsLoadPromiseRef.current;
    }
    if (dentistCache.appointmentsLoadPromise) {
      return dentistCache.appointmentsLoadPromise;
    }

    // DENTCACHE-FE-001 (audit 3892): capture the ownership epoch BEFORE the
    // request — if the caches are invalidated while this load is in flight
    // (context switch, unmount, principal change), the response loses its
    // right to write the module cache or the panel state.
    const loadEpoch = dentistCache.appointmentsEpoch;
    const generation = ++dentistAppointmentsGeneration;
    const sessionAtLaunch = getAuthSessionGeneration();
    const isCurrent = () => loadEpoch === dentistCache.appointmentsEpoch
      && generation === dentistAppointmentsGeneration
      && sessionAtLaunch === getAuthSessionGeneration();
    const loadPromise = (async (): Promise<Appointment[]> => {
      setAppointmentsLoading(true);
      try {
        const token = tokenManager.getAccessToken();
        if (!token) {
          logger.info('Нет токена аутентификации');
          return [];
        }

        // Загружаем ВСЕ очереди для получения полной картины услуг пациентов
        const registrarRequest = apiClient.get('/registrar/queues/today');
        const completedRequest = apiClient.get('/doctor/dentistry/queue/today').catch(() => null);
        const response = await registrarRequest;

        if (response.status < 400) {
          // DENTCACHE-FE-001 (audit 3892): a revoked load (cache invalidated
          // while the request was in flight) must not repopulate the module
          // cache or the panel state — a newer load owns them now.
          if (!isCurrent()) {
            logger.info('[Dentist] Dropping a stale worklist response whose cache ownership was revoked');
            return [];
          }

          const data = response.data as Record<string, unknown>;

          // Собираем ВСЕ записи из всех очередей для получения полной картины услуг
          const allAppointments: Appointment[] = [];
          if (data && data.queues && Array.isArray(data.queues)) {
            (data.queues as Record<string, unknown>[]).forEach((queue) => {
              const entries = queue?.entries as Record<string, unknown>[] | undefined;
              if (entries) {
                entries.forEach((entry) => {
                  const doctorQueueEntryId = resolveDoctorQueueEntryId(entry);
                  const patientObj = entry.patient as { first_name?: string; last_name?: string; [k: string]: unknown } | undefined;
                  const entryWithTimes = { ...entry, ...adaptTimeFields(entry, data) };
                  allAppointments.push({
                    id: entry.id as string | number,
                    appointment_id: (entry.appointment_id as string | number | null | undefined) || null,
                    visit_id: (entry.visit_id as string | number | null | undefined) || null,
                    patient_id: entry.patient_id as string | number,
                    patient_fio: (entry.patient_name as string) || `${patientObj?.first_name || ''} ${patientObj?.last_name || ''}`.trim(),
                    patient_phone: (entry.phone as string) || '',
                    patient_birth_year: (entry.patient_birth_year as number | undefined) || undefined,
                    address: (entry.address as string) || '',
                    visit_type:
                      entry.discount_mode === 'repeat' ? tI18n('dental.dental_panel_discount_repeat') :
                      entry.discount_mode === 'benefit' ? tI18n('dental.dental_panel_discount_benefit') :
                      entry.discount_mode === 'all_free' ? 'All Free' :
                      tI18n('dental.dental_panel_discount_paid'),
                    discount_mode: (entry.discount_mode as string) || 'none',
                    services: (entry.services as unknown as Appointment['services']) || [],
                    service_codes: (entry.service_codes as string[]) || [],
                    payment_type: (entry.payment_type as string) || null,
                    payment_status: (entry.payment_status as string | undefined) ?? null,
                    available_actions: (entry.available_actions as unknown[]) || [],
                    can_mark_paid: Boolean(entry.can_mark_paid),
                    can_start_visit: Boolean(entry.can_start_visit) && doctorQueueEntryId !== null,
                    can_print_ticket: Boolean(entry.can_print_ticket),
                    can_complete: Boolean(entry.can_complete) && doctorQueueEntryId !== null,
                    can_cancel: Boolean(entry.can_cancel),
                    queue_entry_id: (entry.queue_entry_id as string | number | null | undefined) ?? null,
                    doctor_queue_entry_id: doctorQueueEntryId,
                    canonical_record_id: (entry.canonical_record_id as string | number | undefined) || entry.id as string | number,
                    record_kind: entry.record_kind,
                    source_kind: entry.source_kind,
                    canonical_status: (entry.canonical_status as string | null | undefined) ?? null,
                    queue_status: (entry.queue_status as string | null | undefined) ?? null,
                    queue_position: entry.queue_position,
                    doctor: (entry.doctor_name as string) || tI18n('dental.dental_panel_doctor_default'),
                    specialty: queue.specialty as string,
                    ...entryWithTimes,
                    status: (entry.status as string | null | undefined) ?? null,
                    cost: (entry.cost as number) || 0
                  } as unknown as Appointment);
                });
              }
            });
          }

          const appointmentsData = allAppointments.filter((apt) => isDentistrySpecialty(apt.specialty));
          const enrichAppointments = (rows: Appointment[]) => rows.map((apt) => {
            const allPatientServices = getAllPatientServicesCb(apt.patient_id, allAppointments);
            return {
              ...apt,
              all_patient_services: allPatientServices.services,
              all_patient_service_codes: allPatientServices.service_codes
            };
          });

          const publish = (rows: Appointment[]) => {
            dentistCache.appointments = rows;
            appointmentsTableDataRef.current = rows;
            setAppointmentsTableData(rows);
            setPatients((prev) => {
              if (!isCurrent()) return prev;
              const derivedPatients = buildPatientsFromAppointments(rows, tI18n);
              return derivedPatients.length > 0 ? derivedPatients : prev;
            });
          };
          const enrichedAppointmentsData = enrichAppointments(appointmentsData);
          publish(enrichedAppointmentsData);
          void completedRequest.then((completed) => {
            if (!completed || !isCurrent()) return;
            const current = appointmentsTableDataRef.current;
            const merged = mergeCompletedDoctorQueueEntries(current, completed.data, 'dentistry');
            if (merged.length > current.length) {
              publish([...current, ...enrichAppointments(merged.slice(current.length))]);
            }
          }).catch(() => { /* Keep the primary worklist if augmentation fails. */ });
          return enrichedAppointmentsData;
        }

        logger.error('Ошибка загрузки очередей:', response.status);
        return [];
      } catch (_error: unknown) {
        logger.error('Ошибка загрузки записей стоматолога');
        return [];
      } finally {
        if (loadEpoch === dentistCache.appointmentsEpoch && generation === dentistAppointmentsGeneration) {
          setAppointmentsLoading(false);
        }
      }
    })();

    appointmentsLoadEpochRef.current = loadEpoch;
    appointmentsLoadPromiseRef.current = loadPromise;
    dentistCache.appointmentsLoadPromise = loadPromise;

    try {
      return await loadPromise;
    } finally {
      if (appointmentsLoadPromiseRef.current === loadPromise) {
        appointmentsLoadPromiseRef.current = null;
      }
      if (dentistCache.appointmentsLoadPromise === loadPromise) {
        dentistCache.appointmentsLoadPromise = null;
      }
    }
  }, [getAllPatientServicesCb, tI18n]);

  // Загружаем записи при переключении на вкладку
  useEffect(() => {
    if (activeTab === 'appointments') {
      loadDentistryAppointments();
    }

    // Слушаем глобальные события обновления очереди
    const handleQueueUpdate = () => {
      logger.info('[Dentist] Получено событие обновления очереди');
      if (activeTab === 'appointments') {
        loadDentistryAppointments(true);
      }
    };
    window.addEventListener('queueUpdated', handleQueueUpdate);

    return () => {
      window.removeEventListener('queueUpdated', handleQueueUpdate);
    };
  }, [activeTab, loadDentistryAppointments]);

  const ensureCanonicalVisitId = useCallback(
    (row: Appointment | Record<string, unknown>) => makeEnsureCanonicalVisitId(setAppointmentsTableData as unknown as React.Dispatch<React.SetStateAction<unknown[]>>, resolveCanonicalVisitId)(row as Record<string, unknown>),
    []
  );

  const loadPatients = useCallback(async () => {
    try {
      const derivedPatients = buildPatientsFromAppointments(appointmentsTableDataRef.current, tI18n);
      if (derivedPatients.length > 0) {
        logger.info('[Dentist] Загружаю пациентов из уже загруженных записей', {
          count: derivedPatients.length,
        });
        setPatients(derivedPatients);
        return;
      }

      logger.info('[Dentist] Пациенты будут загружены из очереди и записей стоматолога');
      const loadEpoch = dentistCache.appointmentsEpoch;
      const sessionAtLaunch = getAuthSessionGeneration();
      await loadDentistryAppointments();
      if (loadEpoch !== dentistCache.appointmentsEpoch || sessionAtLaunch !== getAuthSessionGeneration()) return;
      const refreshedPatients = buildPatientsFromAppointments(appointmentsTableDataRef.current, tI18n);

      if (refreshedPatients.length > 0) {
        setPatients(refreshedPatients);
      }
    } catch (_error: unknown) {
      logger.error('Ошибка загрузки пациентов');
    }
  }, [loadDentistryAppointments, tI18n]);

  const loadData = useCallback(async () => {
    // PR-35 / P0-14: Removed duplicate loadPatients() call — was calling
    // Promise.all([loadPatients(), loadPatients()]) which fetched the
    // patient list twice on every mount.
    await Promise.all([
      loadPatients(),
      loadServices(),
    ]);
  }, [loadPatients, loadServices]);

  return {
    patients,
    setPatients,
    appointmentsTableData,
    setAppointmentsTableData,
    appointmentsTableDataRef,
    appointmentsLoading,
    services,
    loadServices,
    loadDentistryAppointments,
    loadPatients,
    loadData,
    ensureCanonicalVisitId,
  };
}
