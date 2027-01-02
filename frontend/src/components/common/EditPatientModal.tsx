// QW-02 (UX audit): EditPatientModal — functional wrapper around AppointmentWizardV2.
//
// Background (P-002 Critical): this component was previously a stub that
// rendered "This legacy modal has been replaced by AppointmentWizardV2"
// and a Close button. The cardiologist/dermatologist/dentist panels still
// call `setEditPatientModal({ open: true, ... })` from their action
// handlers, so doctors ended up in a functional dead-end: clicking
// "Edit patient" opened a stub modal instead of an actual edit form.
//
// Fix: render AppointmentWizardV2 in editMode with the row data passed
// through `patient`. The wizard already supports editMode + initialData
// (used by RegistrarPanel), enforces RBAC via useRoleAccess, and emits
// onComplete when the edit succeeds. We delegate to that path instead
// of duplicating the form.
import type { ComponentProps } from 'react';
import { useClinicDay } from '../../hooks/useClinicDay';
import { resolveEditRecordDate } from '../wizard/wizardUtils';
import AppointmentWizardV2 from '../wizard/AppointmentWizardV2';
import logger from '../../utils/logger';

interface EditPatientModalProps {
  isOpen?: boolean;
  onClose?: () => void;
  patient?: Record<string, unknown>;
  onSave?: (data?: Record<string, unknown>) => void | Promise<void>;
  loading?: boolean;
  theme?: unknown;
  specialtyFilter?: string;
}

// Only the open editor with an undated row needs its own clinic clock.
// Keep the wizard props stable when the clock arrives so drafts survive.
function WizardWithClinicClock(props: ComponentProps<typeof AppointmentWizardV2>) {
  const clock = useClinicDay();
  return (
    <AppointmentWizardV2
      {...props}
      clinicDay={clock.ready ? clock.day : ''}
      retryClinicDay={clock.retry}
    />
  );
}

const EditPatientModal = ({ isOpen, onClose, patient, onSave, loading = false, theme, specialtyFilter }: EditPatientModalProps = {}) => {
  if (!isOpen) {
    return null;
  }

  // Translate the legacy `patient` shape (partial row from the appointments
  // table) into the initialData contract expected by AppointmentWizardV2
  // in edit mode. The wizard is tolerant of missing fields — it normalizes
  // internally — but we at least make sure the queue entry id and patient
  // identity are passed through when available.
  // CARDPAT-FE-002 (audit 3886 round 24): the wizard's edit-mode initializer
  // reads the FLAT fields first (patient_fio / patient_birth_date /
  // patient_birth_year / phone / address / gender) and only falls back to
  // the nested patient object. The nested-only mapping silently dropped
  // FIO and birth date for every caller that passed a fully hydrated
  // patient. Pass both shapes through; values come from the same
  // authoritative sources, so this is additive for all callers.
  const initialData = patient
    ? {
        record_date: resolveEditRecordDate(patient),
        id: patient?.id ?? patient?.appointment_id ?? patient?.queue_entry_id ?? null,
        queue_entry_id:
          patient?.queue_entry_id ?? patient?.queueEntryId ?? patient?.id ?? null,
        patient_fio: patient?.patient_fio ?? patient?.fio ?? patient?.fullName ?? '',
        patient_birth_date:
          patient?.patient_birth_date ?? patient?.birth_date ?? patient?.birthday ?? '',
        patient_birth_year: patient?.patient_birth_year ?? null,
        phone: patient?.phone ?? '',
        patient_phone: patient?.patient_phone ?? patient?.phone ?? '',
        address: patient?.address ?? '',
        gender: patient?.gender ?? '',
        sex: patient?.sex ?? '',
        patient: {
          id: patient?.patient_id ?? patient?.id ?? null,
          fio: patient?.patient_fio ?? patient?.fio ?? patient?.fullName ?? '',
          birth_date: patient?.birth_date ?? patient?.birthday ?? '',
          phone: patient?.phone ?? '',
          address: patient?.address ?? '',
          gender: patient?.gender ?? ''
        },
        // Carry over the original row so the wizard can read services /
        // doctor / discount if present.
        __raw: patient
      }
    : null;

  const handleComplete = (wizardData: unknown) => {
    logger.info('[EditPatientModal] AppointmentWizardV2 completed (edit mode)', wizardData);
    if (typeof onSave === 'function') {
      // Fire-and-forget: parent decides whether to await.
      Promise.resolve(onSave(wizardData as Record<string, unknown> | undefined)).catch((err) => {
        logger.warn('[EditPatientModal] onSave rejected', err);
      });
    }
    if (typeof onClose === 'function') {
      onClose();
    }
  };

  const Wizard = initialData?.record_date ? AppointmentWizardV2 : WizardWithClinicClock;
  return (
    <Wizard
      isOpen={isOpen}
      editMode={true}
      // The wizard's `initialData` prop is inferred as `null | undefined` from
      // its default value (it is otherwise untyped — see AppointmentWizardV2).
      // We carry a structured object here at runtime; the wizard does its own
      // null/undefined checks before reading fields, so the assertion is safe
      // and preserves runtime behavior.
      initialData={initialData as unknown as null | undefined}
      isProcessing={loading}
      setIsProcessing={() => { /* no-op: parent does not track processing state */ }}
      onClose={onClose}
      onComplete={handleComplete}
    />
  );
};

// audit/strict: removed self-referencing propTypes spread

export default EditPatientModal;
