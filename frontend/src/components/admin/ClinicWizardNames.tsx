import { useState } from 'react';
import { repairName, type NameCandidate } from '../../api/clinicWizard';
import { useTranslation } from '../../i18n/useTranslation';
import { Button } from '../ui/macos';

export default function ClinicWizardNames({ candidates, locked, onBusy, onSaved }: {
  candidates: NameCandidate[]; locked: boolean; onBusy: (busy: boolean) => void; onSaved: () => void;
}) {
  const { t } = useTranslation();
  const [selected, select] = useState<NameCandidate>();
  const [failed, fail] = useState(false);
  if (!candidates.length) return null;

  async function confirm(candidate: NameCandidate) {
    if (locked) return;
    if (candidate !== selected) { select(candidate); return; }
    onBusy(true);
    try {
      await repairName(candidate);
      onSaved();
    } catch {
      fail(true);
      onBusy(false);
    }
  }

  return <article className="cw-task">
    <h4>{t('clinicWizard.missing_names')}</h4>
    <p>{t('clinicWizard.checkName')}</p>
    {failed && <p role="alert">{t('clinicWizard.conflict')}</p>}
    {candidates.map(row => <div key={row.user_id}>
      <p>{row.username} · {row.specialty} → <strong>{row.name}</strong></p>
      <Button disabled={locked || failed} variant={selected === row ? 'primary' : 'outline'}
        onClick={() => void confirm(row)}>
        {t(selected === row ? 'clinicWizard.confirmName' : 'clinicWizard.copyName')}
      </Button>
    </div>)}
  </article>;
}
