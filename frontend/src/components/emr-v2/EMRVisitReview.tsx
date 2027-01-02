import { lazy, Suspense } from 'react';
import { useTranslation } from '../../i18n/useTranslation';
import { Button } from '../ui/macos';
import { useLabDirtyGuard } from '../laboratory/LabDirtyGuardContext';

const VisitRecord = lazy(() => import('./EMRContainerV2').then(({ EMRContainerV2 }) => ({ default: EMRContainerV2 })));

export type ReviewTarget = { patientId: number; visitId: number };

export function EMRVisitReview({ patientId, visitId, specialty, onBack, completed = false }: ReviewTarget & {
  specialty: string;
  completed?: boolean;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const { guardTransition, hasPendingOperations } = useLabDirtyGuard();
  const leaveReview = () => {
    if (hasPendingOperations) return;
    guardTransition(onBack, { sourceIds: [`emr-visit-${visitId}`], intentPolicy: 'leave' });
  };
  return (
    <>
      <Button type="button" variant="outline" disabled={hasPendingOperations} onClick={leaveReview}>
        {t('common.back')}
      </Button>
      <Suspense fallback={<div role="status">{t('common.loading')}</div>}>
        <VisitRecord key={`${specialty}:${patientId}:${visitId}`}
          visitId={visitId} patientId={patientId} specialty={specialty}
          isReadOnly readOnlyActions={completed ? 'completed' : 'review'} />
      </Suspense>
    </>
  );
}
