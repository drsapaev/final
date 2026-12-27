/**
 * useDermaQueueVisit — DERMAQUEUE-FE-001 (audit 3892, post-merge group 10):
 * the dermatologist's live queue gets the same Start Visit handoff
 * dentistry already has (`useDentistActions.handleStartQueueVisit`).
 *
 * The handler resolves the canonical patient/visit identity through the
 * backend `POST /doctor/queue/{entry_id}/start-visit` acknowledgement and
 * fails closed on any unconfirmed or identity-less response — the panel
 * only ever opens an EMR context the server explicitly acknowledged.
 */
import { useCallback } from 'react';
import { queueService } from '../services/queue';
import notify from '../services/notify';
import { useTranslation } from '../i18n/useTranslation';

function isClinicalId(value: unknown): value is string | number {
  return (typeof value === 'number' || typeof value === 'string') &&
    /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));
}

interface CalledQueuePatient {
  id?: unknown;
  name?: unknown;
  number?: unknown;
}

interface UseDermaQueueVisitDeps {
  /** Capture the panel selection when the queue action starts. */
  beginSelection?: () => () => boolean;
  selectPatient: (patient: Record<string, unknown>) => void;
  /**
   * Audit 3892 self-review (deferred start-visit ack): returns false when a
   * newer selection/navigation has replaced the queue row this ack belongs
   * to. The server-side start stays acknowledged, but the UI must not
   * override the newer selection without an explicit action.
   */
  shouldApplyAck?: (queueEntryId: string | number, patientId: string | number, visitId: string | number) => boolean;
  onDeferredAck?: (queueEntryId: string | number) => void;
}

export function useDermaQueueVisit({ beginSelection, selectPatient, shouldApplyAck, onDeferredAck }: UseDermaQueueVisitDeps) {
  const { t } = useTranslation();

  return useCallback(async (calledPatient: CalledQueuePatient | null | undefined): Promise<boolean> => {
    if (
      !calledPatient ||
      calledPatient.id === null ||
      calledPatient.id === undefined ||
      calledPatient.id === ''
    ) {
      notify.error(t('derma.no_queue_id_for_visit'));
      return false;
    }

    const stillCurrent = beginSelection?.();
    const queueEntryId = calledPatient.id as string | number;
    try {
      const response = await queueService.startVisit(queueEntryId) as Record<string, unknown>;
      const patientId = response.patient_id as string | number | null | undefined;
      const visitId = response.visit_id as string | number | null | undefined;
      if (
        response.success !== true ||
        !isClinicalId(patientId) ||
        !isClinicalId(visitId) ||
        (response.entry_id != null && (!isClinicalId(response.entry_id) || String(response.entry_id) !== String(queueEntryId)))
      ) {
        notify.error(t('derma.derma_panel_start_visit_failed'));
        return false;
      }

      // Audit 3892 self-review: a deferred ack must not replace a newer
      // manual selection — apply the handoff only while the panel's current
      // selection still allows it (no selection, or the same queue entry).
      if ((stillCurrent && !stillCurrent()) || (shouldApplyAck && !shouldApplyAck(queueEntryId, patientId, visitId))) {
        onDeferredAck?.(queueEntryId);
        return true;
      }

      const patientName =
        (typeof calledPatient.name === 'string' && calledPatient.name) ||
        t('derma.derma_panel_patient_default');
      selectPatient({
        id: patientId,
        patient_id: patientId,
        visit_id: visitId,
        doctor_queue_entry_id: queueEntryId,
        queue_entry_id: queueEntryId,
        patient_name: patientName,
        patient_fio: patientName,
        number: (calledPatient.number as string | number | undefined) ?? null,
        source: 'queue',
        status: (typeof response.status === 'string' && response.status) || 'in_progress',
      });
      return true;
    } catch {
      notify.error(t('derma.derma_panel_start_visit_failed'));
      return false;
    }
  }, [beginSelection, selectPatient, shouldApplyAck, onDeferredAck, t]);
}

export default useDermaQueueVisit;
