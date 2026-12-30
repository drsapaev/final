import { useEffect } from 'react';
import { VisitIdentity } from '../../../components/common/VisitIdentity';
import { Button, Modal } from '../../../components/ui/macos';

import { getDoctorStatusText, type PatientRecord, type TranslateFn } from '../doctorStatus';

export default function DoctorPatientInfo({
  patient,
  onClose,
  t,
}: {
  patient: PatientRecord | null;
  onClose: () => void;
  t: TranslateFn;
}) {
  // Header links can remove the search combobox before this dialog mounts.
  // The shared modal handles normal focus trapping and return to row buttons.
  useEffect(() => {
    if (!patient?.id) return;
    const previous = document.activeElement;
    if (previous !== document.body && previous?.getAttribute('role') !== 'combobox') return;
    return () => {
      if (document.activeElement === document.body || document.activeElement === previous) {
        document.querySelector<HTMLElement>('.hdr-center > button')?.focus();
      }
    };
  }, [patient?.id]);

  if (!patient) {
    return null;
  }

  const status = getDoctorStatusText(patient.status, t);
  return (
    <Modal
      isOpen
      title={t('doctor.aria_patient_info')}
      onClose={onClose}
      actions={
        <Button onClick={onClose} aria-label={t('doctor.aria_close_patient_info')}>
          {t('common.close')}
        </Button>
      }
    >
      <VisitIdentity name={patient.name} patientId={patient.id} phone={patient.phone} age={patient.age} />
      <div className="doctor-modal-info-grid">
        <div>
          <p className="doctor-modal-info-label">{t('emr_workspace.status')}</p>
          <p className="doctor-modal-info-value">
            {status && status !== patient.status ? status : t('doctor.unknown')}
          </p>
        </div>
      </div>
    </Modal>
  );
}
