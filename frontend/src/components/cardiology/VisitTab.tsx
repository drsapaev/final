
/** The visit-scoped EMR editor owns both patient identity and document status. */
import { Calendar } from 'lucide-react';
import { Button, Card, AppEmpty } from '../ui/macos';
import { EMRContainerV2 } from '../emr-v2/EMRContainerV2';
import DoctorDiagnostics from '../doctor/DoctorDiagnostics';
import { useTranslation } from '../../i18n/useTranslation';
import React from 'react';

export function VisitTab({
  selectedPatient,
  loading = false,
  onCancel,
  onComplete,
  onCompletionBlocked,
  onGoToAppointments,
  onOpenStudy,
}: {
  selectedPatient?: {
    patient_name?: string;
    patient?: { full_name?: string; id?: number };
    patient_id?: number;
    number?: string | number;
    phone?: string;
    visit_id?: number | string;
    completion_policy?: 'optional' | 'saved' | 'signed';
    status?: string | null;
  } | null;
  loading?: boolean;
  onCancel: () => void;
  onComplete: (savedData: Record<string, unknown>) => Promise<void> | void;
  onCompletionBlocked?: () => void;
  onGoToAppointments: () => void;
  onOpenStudy?: (study: 'ecg' | 'echo') => void;
}): React.JSX.Element | null {
  const { t } = useTranslation();
  const isCompleted = ['served', 'completed', 'done', 'closed'].includes(String(selectedPatient?.status ?? '').toLowerCase());
  const patientId = selectedPatient?.patient?.id ?? selectedPatient?.patient_id;
  const visitId = selectedPatient?.visit_id;
  const consistentPatient = selectedPatient?.patient == null || (selectedPatient.patient.id != null
    && (selectedPatient.patient_id == null || String(selectedPatient.patient_id) === String(selectedPatient.patient.id)));
  const diagnosticTarget = React.useMemo(() => consistentPatient && patientId && visitId
    ? { patientId: Number(patientId), visitId: Number(visitId), completed: isCompleted } : null,
  [consistentPatient, patientId, visitId, isCompleted]);
  // Empty state: no patient selected
  if (!selectedPatient) {
    return (
      <Card className="cardio-empty-state" style={{ padding: '48px' }}>
        <AppEmpty
          icon={Calendar}
          title={t('cardio.cardio_visit_empty_title')}
          description={t('cardio.cardio_visit_empty_desc')}
          action={
            <Button variant="outline" onClick={onGoToAppointments} style={{ marginTop: 'var(--mac-spacing-4)' }}>
              {t('cardio.cardio_visit_goto_appointments')}
            </Button>
          }
        />
      </Card>
    );
  }

  return (
    <div className="cardio-flex-col-visible">
      <EMRContainerV2
        key={selectedPatient?.visit_id ?? 'no-visit'}
        visitId={selectedPatient?.visit_id ?? ''}
        patientId={selectedPatient?.patient?.id || selectedPatient?.patient_id}
        patientName={selectedPatient.patient_name || selectedPatient.patient?.full_name}
        patientPhone={selectedPatient.phone}
        specialty="cardiology"
        requireVisitStatus={!!selectedPatient.visit_id && !selectedPatient.status}
        isReadOnly={isCompleted}
        readOnlyActions={isCompleted ? 'completed' : undefined}
        requireSignatureForCompletion={selectedPatient?.completion_policy === 'signed'}
        completionBusy={loading}
        onComplete={isCompleted ? undefined : onComplete}
        onCompletionBlocked={onCompletionBlocked}
        onOpenCardiacStudy={onOpenStudy}
        renderVisitActions={diagnosticTarget ? canRefer => (
          <DoctorDiagnostics target={diagnosticTarget} canRefer={canRefer} />
        ) : undefined}
      />
      <div className="flex justify-end">
        <Button variant="outline" onClick={onCancel} disabled={loading}>
          {t('cardio.cardio_visit_back_to_queue')}
        </Button>
      </div>
    </div>
  );
}


export default VisitTab;
