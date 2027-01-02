import { useEffect, useState } from 'react';
import {
  getAdminRegistrarTabs, registrarTabIdentity, saveRegistrarTabs,
  type AdminRegistrarTabsResponse, type RegistrarTabInput, type ResolvedRegistrarTab,
} from '../../api/registrarTabs';
import { writeFailure, type ClinicSelection } from '../../api/clinicWizard';
import { useTranslation } from '../../i18n/useTranslation';
import { Button, Checkbox } from '../ui/macos';

// The backend owns availability. Add by stable profile ID, never by a title or a doctor name.
// A first setup may narrow automatic tabs, but never remove a saved desk configuration.
export function proposeTabs(current: AdminRegistrarTabsResponse, { mode, selected }: ClinicSelection) {
  const choices = current.options.filter(tab => tab.target_kind === 'profile' && tab.available);
  const chosen = selected.map(key => choices.find(tab => tab.profile_key === key));
  const unmatched = selected.filter((_, i) => !chosen[i]);
  const fresh = current.mode === 'legacy' && mode === 'new';
  const next = fresh ? [] : current.tabs.map(tab =>
    tab.target_kind === 'profile' && chosen.some(item => item?.target_id === tab.target_id)
      ? { ...tab, visible: true } : tab,
  );
  const seen = new Set(next.map(registrarTabIdentity));
  for (const item of chosen) {
    if (item && !seen.has(registrarTabIdentity(item))) {
      next.push({ ...item, visible: true });
      seen.add(registrarTabIdentity(item));
    }
  }
  const input = (tab: ResolvedRegistrarTab): RegistrarTabInput => ({
    target_kind: tab.target_kind, target_id: tab.target_id, title: tab.custom_title, visible: tab.visible,
  });
  const tabs = next.map(input);
  const changed = current.mode === 'legacy' || JSON.stringify(current.tabs.map(input)) !== JSON.stringify(tabs);
  return { tabs, next, unmatched, changed, fresh };
}

interface Props {
  selection: ClinicSelection;
  locked: boolean;
  onBusy: (value: boolean) => void;
  onSaved: () => void;
}

export default function ClinicWizardTabs({ selection, locked, onBusy, onSaved }: Props) {
  const { t, language } = useTranslation();
  const [current, setCurrent] = useState<AdminRegistrarTabsResponse>();
  const [error, setError] = useState('');
  const [excluded, setExcluded] = useState<string[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    let active = true;
    getAdminRegistrarTabs().then(data => { if (active) setCurrent(data); })
      .catch(() => { if (active) setError('clinicWizard.readFailed'); });
    return () => { active = false; };
  }, []);
  if (error) return <p role="alert">{t(error)}</p>;
  if (!current) return <p role="status">{t('common.loading')}</p>;
  const selected = selection.selected.filter(key => !excluded.includes(key));
  const { tabs, next, unmatched, changed, fresh } = proposeTabs(current, { ...selection, selected });
  const allowed = changed && selected.length > 0 && !unmatched.length && !locked;
  const additions = selection.selected.filter(key => fresh || !current.tabs.some(tab =>
    tab.target_kind === 'profile' && tab.profile_key === key && tab.visible && tab.available));
  const visible = (options: ResolvedRegistrarTab[]) => options.filter(tab => tab.visible && tab.available)
    .map(tab => language === 'ru' ? tab.title_ru || tab.title : tab.title).join(' · ') || '—';
  async function apply(version: number) {
    if (!allowed || !confirmed) return;
    onBusy(true);
    setConfirmed(false);
    try {
      const result = await saveRegistrarTabs({ expected_version: version, tabs, reason: 'configure_registrar_tabs' });
      setCurrent(result);
      setSaved(true);
      window.dispatchEvent(new CustomEvent('registrar-tabs:updated'));
      onBusy(false); onSaved();
    } catch (e) { setError(writeFailure(e)); onBusy(false); }
  }
  return <div className="cw-task">
    <h4>{t('clinicWizard.tabs')}</h4>
    {current.mode === 'legacy' && <p role="alert">{t('clinicWizard.manualTabs')}</p>}
    <p>{t(fresh ? 'clinicWizard.onlySelected' : 'clinicWizard.keepTabs')}</p>
    {additions.length > 1 && !saved && <fieldset>
      <legend>{t('clinicWizard.tabSelection')}</legend>
      <div className="cw-grid">{additions.map(key => {
        const tab = current.options.find(item => item.target_kind === 'profile' && item.profile_key === key);
        const label = (language === 'ru' && tab?.title_ru) || tab?.title || key;
        return <Checkbox key={key} label={label} checked={selected.includes(key)} disabled={locked}
          onChange={include => {
            setConfirmed(false);
            setExcluded(previous => include ? previous.filter(item => item !== key) : [...previous, key]);
          }} />;
      })}</div>
    </fieldset>}
    <dl className="cw-summary">
      <div><dt>{t('clinicWizard.before')}</dt><dd>{visible(current.tabs)}</dd></div>
      <div><dt>{t('clinicWizard.after')}</dt><dd>{visible(next)}</dd></div>
    </dl>
    {unmatched.length > 0 && <p role="alert">{t('clinicWizard.unavailable')} {unmatched.join(', ')}</p>}
    {saved && <p role="status">{t('clinicWizard.applied')}</p>}
    {!changed && !saved && <p role="status">{t('clinicWizard.unchanged')}</p>}
    {changed && <div className="cw-actions">
      <Checkbox label={t('clinicWizard.confirmTabs')} checked={confirmed} onChange={setConfirmed} disabled={!allowed} />
      <Button disabled={!allowed || !confirmed} onClick={() => void apply(current.version)}>{t('clinicWizard.apply')}</Button>
    </div>}
  </div>;
}
