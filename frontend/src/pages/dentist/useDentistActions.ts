import { useCallback, useLayoutEffect, useRef } from 'react';

import notify from '../../services/notify';
import { reportVisitCompletionCall } from '../../utils/visitCompletionChoice';
import logger from '../../utils/logger';
import { apiClient, getAuthSessionGeneration } from '../../api/client';
import { queueService } from '../../services/queue';
import { printPanelTicket } from '../../services/panelPrint';
import { getErrorMessage } from '../../utils/type-guards';
import type { Appointment } from '../../types/domain/clinic';
import { SPECIALTY_KEYS } from '../../utils/doctorPanelShared';
import {
  resolveDoctorQueueEntryId,
  type SelectedPatient,
} from './dentistContracts';

/**
 * PR-UI-15-5: the dentist business-action handler slice extracted verbatim
 * from pages/DentistPanelUnified.tsx (registrar/cashier decomposition
 * precedent: useRegistrarRowActions / useCashierActions — deps-object hook,
 * verbatim handler bodies, panel stays the single composition point).
 *
 * Owns:
 *  - resolvePatientId / resolvePatientName (patient field normalization)
 *  - appointment-table handlers: handleAppointmentRowClick +
 *    handleAppointmentActionClick (view / call / payment / print / complete)
 *  - handlePatientSelect (queue → visit tab routing with no-visit guard)
 *  - C-3 critical ICD-10 gate: CRITICAL_ICD10_CODES (K04/K10) +
 *    getCriticalDiagnosisWarning (prefix matching)
 *  - handleCompleteVisit (tiered confirm C-1 + C-3 danger intent,
 *    queueService.completeVisit + explicit optional callNextWaiting)
 *  - dialog-opening patient handlers: handleDiagnosis / handleVisitProtocol /
 *    handlePhotoArchive / handleProtocolTemplates / handleReports /
 *    handleDentalChart / handleTreatmentPlanner
 *  - protocol-template drafting: buildVisitProtocolDraftFromTemplate +
 *    handleProtocolTemplateSelect
 *
 * NOT extracted (remain in the panel): the URL deep-link patient effect (location-bound), session warning /
 * hotkeys wiring, stats and render functions (PR-UI-15-6 surface).
 */

function validClinicalId(value: unknown): value is string | number {
  return (typeof value === 'number' || typeof value === 'string')
    && /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));
}

export type UseDentistActionsParams = {
  navigationKey: string;
  locationSearch?: string;
  tI18n: (key: string, params?: Record<string, unknown>) => string;
  confirm: (options: Record<string, unknown>) => Promise<boolean>;
  setLoading: (value: boolean) => void;
  selectedPatient: SelectedPatient | null;
  setSelectedPatient: (patient: SelectedPatient | Record<string, unknown> | null) => void;
  handleTabChange: (tab: string, onAccepted: () => void) => void;
  ensureCanonicalVisitId: (row: Appointment | Record<string, unknown>) => Promise<string | number | null>;
  loadDentistryAppointments: (forceRefresh?: boolean) => Promise<Appointment[]>;
  loadDentistVisitProtocolByVisitId: (
    visitId: string | number,
    patient: SelectedPatient | Record<string, unknown> | null,
  ) => Promise<Record<string, unknown> | null>;
  setShowDiagnosisForm: (value: boolean) => void;
  setShowVisitProtocol: (value: boolean) => void;
  setShowPhotoArchive: (value: boolean) => void;
  setShowProtocolTemplates: (value: boolean) => void;
  setShowReports: (value: boolean) => void;
  setShowDentalChart: (value: boolean) => void;
  setShowTreatmentPlanner: (value: boolean) => void;
  setDentalChartData: (value: Record<string, unknown> | null) => void;
  setProtocolTemplateDraft: (value: SelectedPatient | null) => void;
};

export function useDentistActions({
  navigationKey,
  locationSearch,
  tI18n,
  confirm,
  setLoading,
  selectedPatient,
  setSelectedPatient,
  handleTabChange,
  ensureCanonicalVisitId,
  loadDentistryAppointments,
  loadDentistVisitProtocolByVisitId,
  setShowDiagnosisForm,
  setShowVisitProtocol,
  setShowPhotoArchive,
  setShowProtocolTemplates,
  setShowReports,
  setShowDentalChart,
  setShowTreatmentPlanner,
  setDentalChartData,
  setProtocolTemplateDraft,
}: UseDentistActionsParams) {
  // Manual choices, including Escape with no selection, revoke URL hydration.
  // A URL-driven change of the loaded patient must not revoke its own lookup.
  const patientSelectionEpoch = useRef(0);
  const clearPatientSelection = useCallback(() => {
    patientSelectionEpoch.current += 1;
    setSelectedPatient(null);
  }, [setSelectedPatient]);

  const resolvePatientId = useCallback((patient: SelectedPatient | Record<string, unknown> | null | undefined) => {
    const record = (patient ?? {}) as Record<string, unknown>;
    const nestedPatient = record.patient as { id?: string | number; [k: string]: unknown } | undefined;
    return nestedPatient?.id || record.patient_id || record.id || null;
  }, []);

  const resolvePatientName = useCallback((patient: SelectedPatient | Record<string, unknown> | null | undefined) => {
    const record = (patient ?? {}) as Record<string, unknown>;
    return (record.patient_name as string) || (record.patient_fio as string) || (record.name as string) || tI18n('dental.dental_panel_patient_default');
  }, [tI18n]);

  // A server response can outlive its history entry, patient or visit.
  // Invalidate on every committed switch (including away and back), on
  // unmount, and synchronously when the clinician chooses another target.
  const actionEpoch = useRef(0);
  const owner = JSON.stringify([
    navigationKey, locationSearch, resolvePatientId(selectedPatient), selectedPatient?.visit_id,
    resolveDoctorQueueEntryId(selectedPatient),
  ]);
  useLayoutEffect(() => () => { actionEpoch.current += 1; }, [owner]);
  const beginSelection = () => {
    const action = ++actionEpoch.current;
    const selection = ++patientSelectionEpoch.current;
    const session = getAuthSessionGeneration();
    return (acknowledgeAfterClear = false) => action === actionEpoch.current &&
      session === getAuthSessionGeneration() && (acknowledgeAfterClear || selection === patientSelectionEpoch.current);
  };

  // Обработчики для таблицы записей
  const handleAppointmentRowClick = async (row: Appointment) => {
    // Можно открыть детали записи или переключиться на прием
    if (row.patient_fio) {
      const current = beginSelection();
      const visitId = await ensureCanonicalVisitId(row);
      if (!current()) return;
      if (!visitId) {
        logger.warn('[Dentist] Could not resolve canonical visit id');
        return;
      }

      // Создаем объект пациента для переключения на прием
      // DENTWORK-FE-001 (audit 3892): carry the canonical patient_id from the
      // queue row — `row.id` is the queue entry id and must never be used as
      // the patient identity for history lookups or completion payloads.
      const patientData: SelectedPatient = {
        id: row.id,
        patient_id: row.patient_id,
        appointment_id: (row.appointment_id as string | number | null | undefined) || null,
        visit_id: visitId,
        patient_name: row.patient_fio,
        phone: row.patient_phone || (row.phone as string) || '',
        number: row.id,
        doctor_queue_entry_id: resolveDoctorQueueEntryId(row as Record<string, unknown>),
        source: 'appointments'
      };
      handleTabChange('visit', () => {
        if (current()) setSelectedPatient(patientData);
      });
    }
  };

  const handleAppointmentActionClick = async (action: string, row: Appointment, event: React.MouseEvent<HTMLElement>) => {
    event.stopPropagation();

    switch (action) {
      case 'view':
        await handleAppointmentRowClick(row);
        break;
      case 'call':
        // Вызвать пациента
        try {
          const queueEntryId = resolveDoctorQueueEntryId(row as Record<string, unknown>);
          if (queueEntryId === null) {
            logger.warn('[Dentist] Cannot start visit without queue entry id');
            notify.error(tI18n('dental.no_queue_id_for_visit'));
            break;
          }
          const response = await apiClient.post(`/doctor/queue/${queueEntryId}/start-visit`);

          if (response.status < 400) {
            logger.info('[Dentist] Queue entry started');
            await loadDentistryAppointments(true);
          }
        } catch {
          logger.error('[Dentist] Failed to start queue entry');
        }
        break;
      case 'payment':
        notify.info(tI18n('dental.dental_panel_payment_todo', { name: row.patient_fio }));
        break;
      case 'print':
        try {
          const printResult = await printPanelTicket(row as Record<string, unknown>, {
            specialtyName: tI18n('dental.dental_panel_specialty_name')
          }) as { message?: string } | undefined;
          notify.success(printResult?.message || tI18n('dental.dental_panel_ticket_printed', { name: row.patient_fio }));
        } catch (error: unknown) {
          logger.error('[Dentist] Failed to print ticket');
          notify.error(getErrorMessage(error) || tI18n('dental.dental_panel_ticket_print_failed'));
        }
        break;
      case 'complete':
        // Завершить приём
        try {
          const current = beginSelection();
          const visitId = await ensureCanonicalVisitId(row);
          if (!current()) return;
          if (!visitId) {
            logger.warn('[Dentist] Cannot open visit without canonical visit id');
            break;
          }

          // DENTWORK-FE-001 (audit 3892): same canonical patient_id fix as the
          // row-click path — the completion payload must identify the patient,
          // not the queue entry.
          const patient: SelectedPatient = {
            id: row.id,
            patient_id: row.patient_id,
            appointment_id: (row.appointment_id as string | number | null | undefined) || null,
            visit_id: visitId,
            patient_name: row.patient_fio,
            phone: row.patient_phone || (row.phone as string) || '',
            number: row.id,
            doctor_queue_entry_id: resolveDoctorQueueEntryId(row as Record<string, unknown>),
            source: 'appointments',
            status: 'in_cabinet'
          };
          handleTabChange('visit', () => {
            if (current()) setSelectedPatient(patient);
          });
        } catch {
          logger.error('[Dentist] Failed to open visit for completion');
        }
        break;
      case 'edit':
        // Логика редактирования записи
        break;
      case 'cancel':
        // Логика отмены записи
        break;
      default:
        break;
    }
  };

  // Обработчики
  const handlePatientSelect = async (patient: SelectedPatient | Record<string, unknown> | null) => {
    if (!patient) return clearPatientSelection();
    const isCurrent = beginSelection();
    const normalizedPatient: SelectedPatient = {
      ...(patient as Record<string, unknown>),
      patient_id: resolvePatientId(patient),
      patient_name: resolvePatientName(patient),
      patient_fio: resolvePatientName(patient)
    } as SelectedPatient;
    // A patient search may outlive the current tab, and a leave decision may
    // outlive the search. Commit only after both boundaries have been checked.
    const select = (target: SelectedPatient, lookupFailed = false) => {
      if (!isCurrent()) return;
      handleTabChange(target.visit_id ? 'visit' : 'patients', () => {
        if (!isCurrent()) return;
        setSelectedPatient(target);
        if (lookupFailed) notify.error(tI18n('dental.dental_dpt_search_error'));
        else if (!target.visit_id) notify.info(tI18n('dental.no_active_visit'));
      });
    };

    if (normalizedPatient.visit_id) {
      select(normalizedPatient);
      return;
    }

    const patientId = normalizedPatient.patient_id;
    if (validClinicalId(patientId)) {
      try {
        // Patient search returns demographics. Resolve visits only from the
        // authenticated dentist's own queue, which owns the visit mapping.
        const response = await apiClient.get('/doctor/dentistry/queue/today');
        if (!isCurrent()) return;
        const snapshot = response.data as { doctor?: { id?: unknown }; entries?: unknown };
        if (!validClinicalId(snapshot?.doctor?.id) || !Array.isArray(snapshot.entries)) throw new Error('Invalid queue response');
        const matches = snapshot.entries.filter((entry: Record<string, unknown>) =>
          entry && validClinicalId(entry.patient_id) && String(entry.patient_id) === String(patientId) &&
          (entry.status === 'in_progress' || entry.status === 'diagnostics') &&
          validClinicalId(entry.id) && validClinicalId(entry.visit_id)
        ) as Record<string, unknown>[];
        if (matches.length > 1) throw new Error('Ambiguous active visit');
        if (matches.length === 1) {
          const entry = matches[0];
          select({
            ...normalizedPatient,
            visit_id: Number(entry.visit_id),
            doctor_queue_entry_id: Number(entry.id),
            source: 'queue',
            status: String(entry.status),
          });
          return;
        }
      } catch {
        select(normalizedPatient, true);
        return;
      }
    }
    select(normalizedPatient);
  };

  const handleStartQueueVisit = async (calledPatient: Record<string, unknown> | null | undefined): Promise<boolean> => {
    if (!calledPatient || !validClinicalId(calledPatient.id)) {
      notify.error(tI18n('dental.no_queue_id_for_visit'));
      return false;
    }

    const current = beginSelection();
    const queueEntryId = calledPatient.id;
    try {
      const response = await queueService.startVisit(queueEntryId) as Record<string, unknown>;
      const patientId = response.patient_id as string | number | null | undefined;
      const visitId = response.visit_id as string | number | null | undefined;
      if (response.success !== true || !validClinicalId(patientId) || !validClinicalId(visitId)
        || (response.entry_id != null && String(response.entry_id) !== String(queueEntryId))
        || (calledPatient.patient_id != null && String(calledPatient.patient_id) !== String(patientId))
        || (calledPatient.visit_id != null && String(calledPatient.visit_id) !== String(visitId))) {
        if (current()) notify.error(tI18n('dental.dental_panel_start_visit_failed'));
        return false;
      }
      // Escape can dismiss this selection while its start is in flight.
      // Acknowledge the validated start without reopening the dismissed visit.
      if (!current()) return current(true);

      const patientName = (calledPatient.name as string | undefined) || tI18n('dental.dental_panel_patient_default');
      handlePatientSelect({
        id: patientId,
        patient_id: patientId,
        visit_id: visitId,
        doctor_queue_entry_id: queueEntryId,
        queue_entry_id: queueEntryId,
        patient_name: patientName,
        patient_fio: patientName,
        number: (calledPatient.number as string | number | undefined) ?? null,
        source: 'queue',
        status: (response.status as string | undefined) || 'in_progress',
      });
      return true;
    } catch {
      if (current()) notify.error(tI18n('dental.dental_panel_start_visit_failed'));
      return false;
    }
  };

  // C-3 (UX audit, port of cardio P-020): critical ICD-10 codes that require
  // secondary confirmation before the visit can be completed. These are
  // dental diagnoses with high clinical stakes — an erroneous entry could
  // trigger unnecessary surgical intervention, hospitalization, or IV
  // antibiotics. The doctor must explicitly confirm when one of these codes
  // is present in the visit's icd10 field.
  const CRITICAL_ICD10_CODES = useRef(['K04', 'K10']).current;

  // DENTICD-FE-001 (audit 3892): the backend extractor (emr_contract.py
  // extract_icd10_code) prioritizes the structured diagnosis object's
  // `icd10_code`/`icd_10_code` over the flat aliases, so the safety gate and
  // the queue payload must read the SAME canonical source — a stale flat
  // alias must never downgrade a critical nested code to a primary
  // confirmation.
  const extractCanonicalIcd10 = useCallback((draft: Record<string, unknown>): string => {
    const diagnosis = draft?.diagnosis;
    if (diagnosis && typeof diagnosis === 'object' && !Array.isArray(diagnosis)) {
      const nestedCode = (diagnosis as Record<string, unknown>).icd10_code ?? (diagnosis as Record<string, unknown>).icd_10_code;
      if (typeof nestedCode === 'string' && nestedCode.trim()) {
        return nestedCode;
      }
    }
    const flatCode = draft?.icd10_code ?? draft?.icd_10_code ?? draft?.icd10;
    if (typeof flatCode === 'string' && flatCode.trim()) {
      return flatCode;
    }
    return '';
  }, []);

  // DENTSYNC-FE-001 (audit 3892): the dental protocol editor persists its
  // recommendations under specialty_data.visit_protocol.recommendations. The
  // queue completion notes fall back to that canonical nested field when the
  // top-level recommendation/notes are empty, so the clinically intended
  // instruction is not silently dropped from the queue payload.
  const extractCanonicalNotes = useCallback((draft: Record<string, unknown>): string => {
    if (typeof draft?.recommendations === 'string' && draft.recommendations.trim()) {
      return draft.recommendations;
    }
    if (typeof draft?.notes === 'string' && draft.notes.trim()) {
      return draft.notes;
    }
    const specialtyData = (draft?.specialty_data ?? {}) as Record<string, unknown>;
    const visitProtocol = (specialtyData.visit_protocol ?? {}) as Record<string, unknown>;
    const nestedRecommendations = visitProtocol.recommendations;
    if (typeof nestedRecommendations === 'string' && nestedRecommendations.trim()) {
      return nestedRecommendations;
    }
    return '';
  }, []);

  // DOCFLOW-FE-002 (audit 3886): the LATEST selected patient must be
  // reachable from a ref so a completion flow that started for patient A can
  // re-verify the selection identity after every async boundary (confirm
  // dialog, network) before the irreversible POST and the clinical UI reset.
  const selectedPatientRef = useRef(selectedPatient);
  selectedPatientRef.current = selectedPatient;

  const getCriticalDiagnosisWarning = useCallback(
    (icd10Code: unknown) => {
      if (!icd10Code || typeof icd10Code !== 'string') return null;
      const code = icd10Code.trim().toUpperCase();
      // Match by prefix (e.g. "K04" matches "K04.0", "K04.9", "K049")
      for (const prefix of CRITICAL_ICD10_CODES) {
        if (code.startsWith(prefix)) {
          return {
            code: prefix,
            label: tI18n(`dental.dental_panel_critical_${prefix}`),
            fullCode: code,
          };
        }
      }
      return null;
    },
    [CRITICAL_ICD10_CODES, tI18n]
  );

  // Завершение визита
  //
  // Унифицированная функция завершения приёма для стоматолога.
  // Следует тому же контракту, что и Cardiologist/Dermatologist:
  //   1. resolveDoctorQueueEntryId(selectedPatient) — canonical entry id
  //   2. queueService.completeVisit(entryId, payload) — POST /doctor/queue/{id}/complete
  //   3. Сброс состояния и возврат на вкладку очереди
  //   4. callNextWaiting('dentistry') — только по выбору в подтверждении
  //
  // Контракт SSOT (DoctorPanels.contract.test.jsx) требует:
  //   - НЕ использовать row.id / selectedPatient.id напрямую
  //   - НЕ использовать /registrar/queue/${...}/start-visit
  //   - использовать resolveDoctorQueueEntryId + /doctor/queue/${queueEntryId}/complete
  const handleCompleteVisit = async (latestDraft?: Record<string, unknown>) => {
    if (!selectedPatient) {
      notify.error(tI18n('dental.no_patient_for_complete'));
      return;
    }

    const queueEntryId = resolveDoctorQueueEntryId(selectedPatient);
    if (queueEntryId === null) {
      logger.warn('[Dentistry] Cannot complete visit without queue entry id');
      notify.error(tI18n('dental.no_queue_id_for_complete'));
      return;
    }

    if (!latestDraft) {
      notify.error(tI18n('dental2.visit_protocol_save_failed'));
      return;
    }

    // DOCFLOW-FE-002 (audit 3886): snapshot the queue-entry/patient/visit identity
    // BEFORE the async confirm boundary so the completion can be re-verified
    // against the live selection after the dialog resolves.
    const isCurrent = beginSelection();
    const completionIdentity = {
      queueEntryId,
      patientId: resolvePatientId(selectedPatient),
      visitId: selectedPatient.visit_id,
    };

    // C-1 + C-3 (UX audit): tiered confirmation before completing the visit.
    // C-3: if the ICD-10 code matches a critical dental diagnosis (K04 —
    // pulp/periapical diseases, K10 — jaw diseases including osteomyelitis
    // and abscess), we show the strongest warning (intent='danger') and
    // require explicit confirmation. This prevents accidental entry of a
    // diagnosis that could trigger unnecessary surgical intervention,
    // hospitalization, or IV antibiotics.
    // DENTICD-FE-001 (audit 3892): the check runs on the CANONICAL ICD code
    // (structured diagnosis first, flat aliases as legacy fallback).
    const icd10ForCheck = extractCanonicalIcd10(latestDraft as Record<string, unknown>);
    const criticalWarning = getCriticalDiagnosisWarning(icd10ForCheck);

    let confirmOptions: Record<string, unknown>;
    if (criticalWarning) {
      confirmOptions = {
        title: tI18n('dental.dental_panel_critical_title', { label: criticalWarning.label, code: criticalWarning.code }),
        message: tI18n('dental.dental_panel_critical_message', { fullCode: criticalWarning.fullCode, label: criticalWarning.label }),
        description: tI18n('dental.dental_panel_critical_description'),
        confirmLabel: tI18n('dental.dental_panel_critical_confirm'),
        cancelLabel: tI18n('dental.dental_panel_critical_cancel'),
        intent: 'danger',
      };
    } else {
      confirmOptions = {
        title: tI18n('dental.dental_panel_complete_title'),
        message: tI18n('dental.dental_panel_complete_message'),
        description: tI18n('dental.dental_panel_complete_description'),
        confirmLabel: tI18n('dental.dental_panel_complete_confirm'),
        cancelLabel: tI18n('dental.dental_panel_complete_cancel'),
        intent: 'primary',
      };
    }

    let callNext = false;
    confirmOptions.confirmationOption = {
      label: tI18n('misc.visit_completion_call_next_option'),
      onConfirm: (checked: boolean) => { callNext = checked; },
    };

    const ok = await confirm(confirmOptions);
    if (!ok) {
      // DENTVISIT-FE-002 (audit 3892): an explicit user abort is not a
      // failure — report it as an abort so the visit screen shows no error.
      return undefined;
    }

    // DOCFLOW-FE-002 (audit 3886): the confirm dialog is an async boundary —
    // the selection may have changed while it was pending. Bind the
    // completion to the snapshotted queue-entry/patient identity and abort
    // (no POST, no UI reset) when the panel has moved to another patient;
    // otherwise a stale handler could complete A and wipe B's state.
    const stillCurrent = () => {
      const current = selectedPatientRef.current;
      return current !== null && isCurrent() &&
        String(current.visit_id) === String(completionIdentity.visitId) &&
        String(resolveDoctorQueueEntryId(current)) === String(completionIdentity.queueEntryId) &&
        String(resolvePatientId(current)) === String(completionIdentity.patientId);
    };
    if (!stillCurrent()) {
      logger.warn('[Dentistry] Selection changed during completion confirmation — aborting stale completion');
      return undefined;
    }

    try {
      setLoading(true);
      logger.info('[Dentistry] Completing queue visit');

      const patientId = completionIdentity.patientId;

      // Минимальный payload: стоматолог использует EMR v2 для протокола визита,
      // а в queue completeVisit передаём только ключевые поля для закрытия очереди.
      // DENTDIAG-FE-001 (audit 3892): the EMR draft may carry the canonical
      // structured diagnosis {main, icd10_code, secondary}; the queue payload
      // keeps a plain string — extract .main instead of shipping the object.
      const draftDiagnosis = latestDraft.diagnosis as unknown;
      const queueDiagnosisText =
        typeof draftDiagnosis === 'string'
          ? draftDiagnosis
          : (draftDiagnosis && typeof draftDiagnosis === 'object' && typeof (draftDiagnosis as { main?: unknown }).main === 'string'
              ? (draftDiagnosis as { main: string }).main
              : '');
      const visitPayload = {
        patient_id: patientId,
        complaint: latestDraft.anamnesis_morbi || latestDraft.complaints || latestDraft.chiefComplaint || latestDraft.complaint || '',
        diagnosis: queueDiagnosisText,
        // DENTICD-FE-001 (audit 3892): the queue payload carries the canonical
        // ICD code (structured diagnosis priority) — never a stale flat alias.
        icd10: extractCanonicalIcd10(latestDraft as Record<string, unknown>),
        services: [],
        // DENTSYNC-FE-001 (audit 3892): nested visit-protocol recommendations
        // are the fallback when the top-level fields are empty.
        notes: extractCanonicalNotes(latestDraft as Record<string, unknown>),
      };

      // DOCFLOW-FE-001 (audit 3886): only a confirmed `success: true` DTO
      // completes the visit in the UI. An ambiguous (unreadable 2xx) or
      // rejected response keeps the clinical state intact; the ambiguous
      // branch additionally reconciles the visible queue with the canonical
      // server snapshot instead of blindly retrying.
      const completionAck = await queueService.completeVisit(queueEntryId, visitPayload);
      // Preserve the result for the caller without notifying, resetting or
      // calling the next patient over a different visit.
      if (!stillCurrent()) return completionAck?.success === true;
      if (completionAck?.success !== true) {
        const ackMessage = (completionAck as { message?: unknown } | undefined)?.message;
        notify.error(
          (typeof ackMessage === 'string' && ackMessage) || tI18n('dental.dental_panel_complete_failed')
        );
        logger.error('[Dentistry] Visit completion NOT confirmed by the server');
        if ((completionAck as { unknown?: unknown } | undefined)?.unknown === true) {
          // Ambiguous outcome — refresh the visible queue from the server.
          void loadDentistryAppointments(true);
        }
        // DENTVISIT-FE-002 (audit 3892): report the failure so the visit
        // screen can surface its persistent completion-failed state.
        return false;
      }
      logger.info('[Dentistry] Queue visit completed');
      notify.success(tI18n('dental.visit_completed'));

      handleTabChange('queue', () => {
        if (!stillCurrent()) return;
        setSelectedPatient(null);
        setShowVisitProtocol(false);
        setProtocolTemplateDraft(null);
      });

      if (callNext) {
        await reportVisitCompletionCall(
          () => queueService.callNextWaiting(SPECIALTY_KEYS.DENTISTRY),
          tI18n,
          'dental.dental_panel_next_patient_called',
        );
      }
      // DENTVISIT-FE-002 (audit 3892): the queue completion itself succeeded —
      // report completion even if the best-effort next-patient call failed.
      return true;
    } catch (error: unknown) {
      if (!stillCurrent()) return false;
      logger.error('[Dentistry] Failed to complete queue visit');
      notify.error(
        getErrorMessage(error) || tI18n('dental.dental_panel_complete_failed')
      );
      return false;
    } finally {
      setLoading(false);
    }
  };

  const handleDiagnosis = (patient: SelectedPatient | Record<string, unknown> | null) => {
    setSelectedPatient({
      ...(patient as Record<string, unknown>),
      patient_id: resolvePatientId(patient),
      patient_name: resolvePatientName(patient),
      patient_fio: resolvePatientName(patient)
    } as SelectedPatient);
    setShowDiagnosisForm(true);
  };

  const handleVisitProtocol = async (patient: SelectedPatient | Record<string, unknown> | null) => {
    const current = beginSelection();
    const patientRecord = (patient ?? {}) as Record<string, unknown>;
    const visitId = (patientRecord.visit_id as string | number | null | undefined) || await ensureCanonicalVisitId(patientRecord);
    if (!current()) return;
    if (!visitId) {
      notify.error(tI18n('dental.protocol_needs_visit_id'));
      return;
    }

    const backendProtocol = await loadDentistVisitProtocolByVisitId(visitId, patient);
    if (!current()) return;
    const backendRecord = (backendProtocol ?? {}) as Record<string, unknown>;
    setSelectedPatient({
      ...(patient as Record<string, unknown>),
      patient_id: resolvePatientId(patient),
      patient_name: resolvePatientName(patient),
      patient_fio: resolvePatientName(patient),
      visit_id: visitId,
      visitData: (backendRecord.visitData as Record<string, unknown> | null) || (patientRecord.visitData as Record<string, unknown> | null) || null,
      source: (backendRecord.source as string) || (patientRecord.source as string) || 'appointments',
    } as SelectedPatient);
    setShowVisitProtocol(true);
  };

  const handlePhotoArchive = (patient: SelectedPatient | Record<string, unknown> | null) => {
    setSelectedPatient({
      ...(patient as Record<string, unknown>),
      patient_id: resolvePatientId(patient),
      patient_name: resolvePatientName(patient),
      patient_fio: resolvePatientName(patient)
    } as SelectedPatient);
    setShowPhotoArchive(true);
  };

  const handleProtocolTemplates = () => {
    setShowProtocolTemplates(true);
  };

  const buildVisitProtocolDraftFromTemplate = useCallback((template: Record<string, unknown> | null) => {
    if (!template) {
      return null;
    }

    const templatePhotos = template.photos as Array<Record<string, unknown>> | undefined;
    const templateSteps = template.steps as Array<Record<string, unknown> | string> | undefined;
    const templateMaterials = template.materials as Array<Record<string, unknown>> | undefined;
    const templateAnesthesia = template.anesthesia as Array<Record<string, unknown>> | undefined;
    const templatePrescriptions = template.prescriptions as Array<Record<string, unknown>> | undefined;

    const mapPhotoList = (type: string) => (
      Array.isArray(templatePhotos)
        ? templatePhotos.filter((photo) => photo?.type === type).map((photo: Record<string, unknown>, index: number) => ({
          id: `${type}-${index}-${Date.now()}`,
          url: '',
          filename: (photo.description as string) || `${type} photo ${index + 1}`,
          size: 0,
          type,
          uploadedAt: new Date().toISOString(),
          description: (photo.description as string) || '',
        }))
        : []
    );

    return {
      chiefComplaint: (template.description as string) || (template.name as string) || '',
      historyOfPresentIllness: (template.description as string) || '',
      procedures: Array.isArray(templateSteps)
        ? templateSteps.map((step: Record<string, unknown> | string, index: number) => ({
          name: typeof step === 'string' ? step : (step?.name as string) || tI18n('dental.dental_panel_step_label', { index: index + 1 }),
          teeth: '',
          notes: '',
          duration: typeof step === 'object' && step !== null ? (step as Record<string, unknown>).duration as number || 0 : 0,
        }))
        : [],
      materials: Array.isArray(templateMaterials)
        ? templateMaterials.map((material: Record<string, unknown>) => ({
          name: (material?.name as string) || '',
          quantity: (material?.quantity as string) || '',
          notes: material?.required ? tI18n('dental.dental_panel_required_material') : '',
        }))
        : [],
      anesthesia: Array.isArray(templateAnesthesia)
        ? templateAnesthesia.map((anesthesia: Record<string, unknown>) => ({
          drug: (anesthesia?.drug as string) || '',
          dose: (anesthesia?.dose as string) || '',
          method: (anesthesia?.method as string) || '',
          required: Boolean(anesthesia?.required),
        }))
        : [],
      photos: {
        before: mapPhotoList('before'),
        during: mapPhotoList('during'),
        after: mapPhotoList('after'),
      },
      radiographs: [],
      prescriptions: Array.isArray(templatePrescriptions)
        ? templatePrescriptions.map((prescription: Record<string, unknown>) => ({
          medication: (prescription?.medication as string) || '',
          dosage: (prescription?.dosage as string) || '',
          instructions: (prescription?.instructions as string) || '',
          required: Boolean(prescription?.required),
        }))
        : [],
      recommendations: (template.aftercare as string) || '',
      nextVisit: { date: '', time: '', purpose: '' },
    };
  }, [tI18n]);

  const handleProtocolTemplateSelect = useCallback((template: Record<string, unknown> | null) => {
    const templateName = (template?.name as string) || tI18n('dental.dental_panel_template_default');
    const currentPatientName = resolvePatientName(selectedPatient);
    const draft: SelectedPatient = {
      patient_id: (selectedPatient?.patient_id as string | number | null) || (selectedPatient?.id as string | number | null) || null,
      patient_name: currentPatientName || tI18n('dental.dental_panel_template_label', { name: templateName }),
      patient_fio: currentPatientName || tI18n('dental.dental_panel_template_label', { name: templateName }),
      visit_id: (selectedPatient?.visit_id as string | number | null) || null,
      source: 'protocol-template',
      visitData: buildVisitProtocolDraftFromTemplate(template),
    };

    setProtocolTemplateDraft(draft);
    setShowProtocolTemplates(false);
    setShowVisitProtocol(true);
  }, [buildVisitProtocolDraftFromTemplate, resolvePatientName, selectedPatient, tI18n, setProtocolTemplateDraft, setShowProtocolTemplates, setShowVisitProtocol]);

  const handleReports = () => {
    setShowReports(true);
  };

  const handleDentalChart = async (patient: SelectedPatient | Record<string, unknown> | null) => {
    const current = beginSelection();
    const patientRecord = (patient ?? {}) as Record<string, unknown>;
    // DENTDIALOG-FE-001 (audit 3892): an editable dental chart writes tooth
    // records into the visit's EMR — it requires the canonical visit, exactly
    // like the treatment planner. A patient object without a visit fails
    // closed instead of opening a chart that can only pretend to save.
    const visitId = (patientRecord.visit_id as string | number | null | undefined) || await ensureCanonicalVisitId(patientRecord);
    if (!current()) return;
    if (!visitId) {
      notify.error(tI18n('dental.dental_chart_needs_visit_id'));
      return;
    }

    setSelectedPatient({
      ...(patient as Record<string, unknown>),
      patient_id: resolvePatientId(patient),
      patient_name: resolvePatientName(patient),
      patient_fio: resolvePatientName(patient),
      visit_id: visitId
    } as SelectedPatient);
    setDentalChartData((patient as Record<string, unknown>)?.dentalChart as Record<string, unknown> | null | undefined || null);
    setShowDentalChart(true);
  };

  const handleTreatmentPlanner = async (patient: SelectedPatient | Record<string, unknown> | null) => {
    const current = beginSelection();
    const patientRecord = (patient ?? {}) as Record<string, unknown>;
    const visitId = (patientRecord.visit_id as string | number | null | undefined) || await ensureCanonicalVisitId(patientRecord);
    if (!current()) return;
    if (!visitId) {
      notify.error(tI18n('dental.treatment_plan_needs_visit_id'));
      return;
    }

    setSelectedPatient({
      ...(patient as Record<string, unknown>),
      patient_id: resolvePatientId(patient),
      patient_name: resolvePatientName(patient),
      patient_fio: resolvePatientName(patient),
      visit_id: visitId
    } as SelectedPatient);
    setShowTreatmentPlanner(true);
  };

  return {
    patientSelectionEpoch,
    clearPatientSelection,
    resolvePatientId,
    resolvePatientName,
    handleAppointmentRowClick,
    handleAppointmentActionClick,
    handlePatientSelect,
    handleStartQueueVisit,
    CRITICAL_ICD10_CODES,
    getCriticalDiagnosisWarning,
    handleCompleteVisit,
    handleDiagnosis,
    handleVisitProtocol,
    handlePhotoArchive,
    handleProtocolTemplates,
    buildVisitProtocolDraftFromTemplate,
    handleProtocolTemplateSelect,
    handleReports,
    handleDentalChart,
    handleTreatmentPlanner,
  };
}
