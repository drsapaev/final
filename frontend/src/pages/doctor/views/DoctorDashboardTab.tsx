import { Button } from '../../../components/ui/macos';
import DoctorDiagnostics from '../../../components/doctor/DoctorDiagnostics';
import DiagnosticRoom from '../../../components/doctor/DiagnosticRoom';
import { useTranslation } from '../../../i18n/useTranslation';

export default function DoctorDashboardTab({
  patientsCount,
  appointmentStats,
  loading,
  loadError,
  onRetry,
}: {
  patientsCount: number;
  appointmentStats: { scheduled: number; inProgress: number; completed: number };
  loading: boolean;
  loadError: string | null;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <div className="doctor-workspace-tools">
        <DoctorDiagnostics />
        <DiagnosticRoom />
      </div>
      {loading ? <p role="status">{t('common.loading')}</p> : loadError ? (
        <div className="doctor-flex-wrap" role="alert">
          {loadError}
          <Button type="button" variant="outline" onClick={onRetry}>{t('doctor.btn_retry')}</Button>
        </div>
      ) : (
        <dl className="doctor-worklist-stats">
          <div><dt>{t('doctor.tab_patients')}</dt><dd>{patientsCount}</dd></div>
          <div><dt>{t('doctor.status_scheduled')}</dt><dd>{appointmentStats.scheduled}</dd></div>
          <div><dt>{t('doctor.status_in_progress')}</dt><dd>{appointmentStats.inProgress}</dd></div>
          <div><dt>{t('misc.ms_zaversheno_segodnya')}</dt><dd>{appointmentStats.completed}</dd></div>
        </dl>
      )}
    </>
  );
}
