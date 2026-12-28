import { Activity, Brain, Calendar, FileText, User, Users } from 'lucide-react';

import { Badge } from '../../../components/ui/macos';
import type { TranslateFn } from '../doctorStatus';

const sections = [
  ['dashboard', 'doctor.tab_dashboard', Activity],
  ['patients', 'doctor.tab_patients', User],
  ['appointments', 'doctor.tab_appointments', Calendar],
  ['queue', 'doctor.tab_queue', Users],
  ['ai', 'doctor.tab_ai', Brain],
  ['reports', 'doctor.tab_reports', FileText],
] as const;

export default function DoctorTabsNav({
  activeTab,
  setDoctorTab,
  queueStatsWaiting,
  t,
}: {
  activeTab: string;
  setDoctorTab: (tabId: string) => void;
  queueStatsWaiting: number | string | null | undefined;
  t: TranslateFn;
}) {
  return (
    <nav className="doctor-sections" aria-label={t('nav.doctor')}>
      {sections.map(([id, label, Icon]) => {
        // Keep saved reports links usable without advertising unavailable tools.
        if (id === 'reports' && activeTab !== id) return null;
        const waiting = id === 'queue' && Number(queueStatsWaiting) > 0;
        const disclaimer = id === 'ai' ? t('nav.ai_disclaimer_aria') : undefined;
        return (
          <button type="button" key={id} className="doctor-section"
            aria-current={activeTab === id ? 'page' : undefined}
            aria-label={t('doctor.aria_open_tab', { name: t(label) })}
            aria-description={waiting ? t('misc.wta_in_queue', { count: queueStatsWaiting }) : disclaimer}
            title={disclaimer}
            onClick={() => setDoctorTab(id)}>
            <Icon size={17} aria-hidden="true" />
            <span>{t(label)}</span>
            {waiting && <Badge variant="warning">{queueStatsWaiting}</Badge>}
            {disclaimer && <small>{t('nav.ai_disclaimer_badge')}</small>}
          </button>
        );
      })}
    </nav>
  );
}
