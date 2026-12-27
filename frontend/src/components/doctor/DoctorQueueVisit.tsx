import { lazy, Suspense } from 'react';
import { useTranslation } from '../../i18n/useTranslation';
import { useLabDirtyGuard } from '../laboratory/LabDirtyGuardContext';
import { Button } from '../ui/macos';
import type { QueueVisitTarget } from './queueVisitIdentity';

const VisitEditor = lazy(() => import('../emr-v2/EMRContainerV2')
  .then(({ EMRContainerV2 }) => ({ default: EMRContainerV2 })));

interface DoctorQueueVisitProps {
  target: QueueVisitTarget;
  specialty: string;
  patientName?: string;
  onBack: () => void;
  onPersisted: () => Promise<void>;
  onComplete?: () => Promise<void>;
  onCompletionBlocked: () => void;
  busy: boolean;
}

export default function DoctorQueueVisit({
  target, specialty, patientName, onBack, onPersisted, onComplete, onCompletionBlocked, busy,
}: DoctorQueueVisitProps) {
  const { t } = useTranslation();
  const { guardTransition, hasPendingOperations } = useLabDirtyGuard();
  const { patientId, visitId, completed } = target;
  const leave = () => {
    if (busy || hasPendingOperations) return;
    guardTransition(onBack, { sourceIds: [`emr-visit-${visitId}`], intentPolicy: 'leave' });
  };

  return (
    <>
      <Button type="button" variant="outline" disabled={busy || hasPendingOperations} onClick={leave}>
        {t('common.back')}
      </Button>
      <Suspense fallback={<div role="status">{t('common.loading')}</div>}>
        <VisitEditor key={`${specialty}:${patientId}:${visitId}`}
          patientId={patientId} patientName={patientName} visitId={visitId} specialty={specialty}
          requireVisitStatus isReadOnly={completed} readOnlyActions={completed ? 'completed' : undefined}
          onPersisted={onPersisted} onComplete={completed ? undefined : onComplete}
          onCompletionBlocked={onCompletionBlocked} completionBusy={busy} />
      </Suspense>
    </>
  );
}
