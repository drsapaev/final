import { lazy, Suspense } from 'react';
import { useTranslation } from '../../i18n/useTranslation';
import { Button } from '../ui/macos';

const VisitRecord = lazy(() => import('./EMRContainerV2').then(({ EMRContainerV2 }) => ({ default: EMRContainerV2 })));

export type ReviewTarget = { patientId: number; visitId: number };

export function EMRVisitReview({ patientId, visitId, specialty, onBack }: ReviewTarget & {
  specialty: string;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <Button type="button" variant="outline" onClick={onBack}>{t('common.back')}</Button>
      <Suspense fallback={<div role="status">{t('common.loading')}</div>}>
        <VisitRecord key={`${specialty}:${patientId}:${visitId}`}
          visitId={visitId} patientId={patientId} specialty={specialty}
          isReadOnly readOnlyActions="review" />
      </Suspense>
    </>
  );
}
