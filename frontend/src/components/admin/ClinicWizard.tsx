import { useEffect, useState, type MouseEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { z } from 'zod';
import { ExternalLink } from 'lucide-react';
import {
  checkClinicSetup, readClinicSetup, saveClinicProgress, writeFailure,
  type ClinicProfile, type ClinicReport, type ClinicSelection, type ClinicSnapshot,
} from '../../api/clinicWizard';
import { useTranslation } from '../../i18n/useTranslation';
import type { QueueAdminDirection } from '../../types/domain/adminQueueDirections';
import { Button, Checkbox } from '../ui/macos';
import ClinicWizardDirections from './ClinicWizardDirections';
import ClinicWizardLab from './ClinicWizardLab';
import ClinicWizardNames from './ClinicWizardNames';
import ClinicWizardTeam from './ClinicWizardTeam';
import ClinicWizardStaff, { DiagnosticStaff } from './ClinicWizardStaff';
import ClinicWizardTabs from './ClinicWizardTabs';
import { clinicPresets, departmentEditor } from './clinicWizardPresets';
import './ClinicWizard.css';

const suggested = clinicPresets.map(item => item.key);
const steps = ['clinic', 'profiles', 'staff', 'services', 'desk', 'check'];
const modes = ['new', 'existing', 'add'] as const;
const navigationState = z.object({
  version: z.number().int().nonnegative(), mode: z.enum(modes), modePicked: z.boolean(),
  step: z.number().int().min(1).max(6), selected: z.array(z.string().min(1).max(128)).max(500),
});

const editors: Record<number, [string, string][]> = {
  1: [['clinicWizard.clinic', '/admin/clinic-settings']],
  2: [['admin2.spec_catalog_title', '/admin/doctors'], ['admin2.cm_tab_departments', departmentEditor],
    ['admin2.qp_page_title', '/admin/services?servicesTab=queue-profiles']],
  3: [['admin2.sdx_axis_doctor_link', '/admin/users'], ['admin2.sdx_assignment_fix_doctors', '/admin/doctors'],
    ['admin2.sdx_view_resources', '/admin/setup-directions?section=resources']],
  4: [['admin2.asv_tab_catalog', '/admin/services?servicesTab=catalog'], ['clinicWizard.templates', '/lab?tab=templates']],
  5: [['admin2.qp_page_title', '/admin/services?servicesTab=queue-profiles'],
    ['clinicWizard.display', '/admin/display-settings'], ['admin2.cm_tab_equipment', '/admin/medical-equipment'],
    ['clinicWizard.queue', '/admin/queue-settings']],
};

function ProfileFacts({ profile: p, step }: { profile: ClinicProfile; step: number }) {
  const { t } = useTranslation();
  const flag = (value: boolean) => t(value ? 'admin2.sdx_yes' : 'admin2.sdx_no');
  const facts = [
    ['registration', flag(p.registration_ready)], ['execution', flag(p.service_ready)],
    ['result', p.result_ready === null ? '—' : flag(p.result_ready)], ['qr', flag(p.qr_ready)],
  ];
  return <article className="cw-task">
    <h4>{p.title} <small>· {p.key}</small></h4>
    {step === 3 && <p>{t('admin2.sdx_assignment_fix_doctors')} {p.doctors} · {t('clinicWizard.station')} {p.resources}
      {' · '}{t('clinicWizard.nurses')} {p.nurses}</p>}
    {step !== 3 && <p>{t('clinicWizard.bookable')} {p.bookable} / {p.services}</p>}
    <dl className="cw-summary">{facts.map(([label, value]) =>
      <div key={label}><dt>{t('clinicWizard.' + label)}</dt><dd>{value}</dd></div>)}</dl>
    {!!p.issues.length && <ul>{p.issues.map(issue => {
      const codes = p.service_issues?.[issue];
      return <li key={issue}>{t('clinicWizard.' + issue)}
        {!!codes?.length && <strong> · {codes.join(', ')}</strong>}
      </li>;
    })}</ul>}
  </article>;
}

interface Props {
  directions: QueueAdminDirection[];
  onRefresh: () => void;
}

export default function ClinicWizard({ directions, onRefresh }: Props) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const [snapshot, setSnapshot] = useState<ClinicSnapshot>();
  const [draft, setDraft] = useState<ClinicSelection>();
  const [modePicked, setModePicked] = useState(false);
  const [report, setReport] = useState<ClinicReport>();
  const [failure, setFailure] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let active = true;
    readClinicSetup().then(data => {
      if (!active) return;
      setSnapshot(data);
      const restored = navigationState.safeParse(location.state?.clinicWizard);
      // Only navigation choices survive a round trip. Always read current facts,
      // and let newer saved progress supersede the temporary history entry.
      if (!reload && restored.success && restored.data.version === data.version) {
        const { mode, modePicked: picked, step, selected } = restored.data;
        setModePicked(picked);
        setDraft({ mode, step: picked ? step : 1, selected: [...new Set(selected)] });
      } else {
        setModePicked(data.version > 0);
        setDraft({ mode: data.mode, step: data.version > 0 ? data.step : 1, selected: data.selected });
      }
    }).catch(() => { if (active) setFailure('clinicWizard.readFailed'); });
    return () => { active = false; };
  }, [reload, location.state]);

  function resume() {
    setDraft(undefined);
    setSnapshot(undefined);
    setFailure('');
    setSaved(false);
    setReport(undefined);
    setReload(value => value + 1);
    onRefresh();
  }

  if (!snapshot || !draft) return failure
    ? <div role="alert">{t(failure)} <Button onClick={resume}>{t('admin2.sdx_retry')}</Button></div>
    : <p role="status">{t('common.loading')}</p>;

  const { step, selected, mode } = draft;
  const { clinic, profiles, version } = snapshot;
  const active = profiles.filter(p => p.active && selected.includes(p.key));
  const valid = selected.length > 0 && selected.length === active.length;
  // The saved draft can have a different scope. Use server-resolved visibility
  // for this selection, including any fresher read returned by the dry run.
  const scopedProfiles = report?.profiles ?? active;
  const hiddenTabs = scopedProfiles.filter(p => p.issues.includes('registrar_tab_missing')).length;
  const checks = snapshot.checks.map(check => check.code === 'registrar_tabs'
    ? { ...check, count: hiddenTabs, status: hiddenTabs ? 'warning' : 'ok' }
    : check);

  const laboratory = active.filter(p => p.issues.some(issue => issue.startsWith('lab_')) ||
    directions.some(d => d.profile.key === p.key && d.profile.queue_tags.some(tag => tag === 'lab' || tag === 'laboratory')));
  const conflict = failure === 'clinicWizard.conflict';
  const locked = busy || conflict;
  const canEnter = (n: number) => n === 1 || (modePicked && (n === 2 || valid));
  const resourceIds = directions.filter(d => active.some(p => p.key === d.profile.key))
    .flatMap(d => d.booking_targets.filter(item => item.owner_type === 'resource' && item.is_active)
      .map(item => item.owner_id));
  const missing = [...new Set([...selected, ...(mode !== 'existing' ? suggested : [])])]
    .filter(key => !profiles.some(p => p.key === key));
  function openEditor(event: MouseEvent<HTMLAnchorElement>, path: string) {
    event.preventDefault();
    if (locked || !draft) return;
    // Sign-in is tab-scoped. Retain only step and scope on this history entry.
    navigate({ pathname: location.pathname, search: location.search }, {
      replace: true, state: { clinicWizard: { ...draft, modePicked, version } },
    });
    navigate(path, { state: { clinicWizardEditor: true } });
  }

  function change(patch: Partial<ClinicSelection>) {
    if (!draft || locked) return;
    setDraft({ ...draft, ...patch });
    setSaved(false);
    setReport(undefined);
    setFailure('');
  }

  async function request(action: 'save' | 'refresh' | 'check' | 'applied') {
    if (!draft || busy) return;
    setFailure('');
    setBusy(true);
    setSaved(false);
    setReport(undefined);
    try {
      if (action === 'save') {
        const result = await saveClinicProgress(version, draft);
        setSnapshot(result);
        setDraft({ mode: result.mode, selected: result.selected, step: result.step });
        setSaved(true);
        return;
      }
      const result = await readClinicSetup();
      if (result.version !== version) { setFailure('clinicWizard.conflict'); return; }
      setSnapshot(result);
      if (action === 'check') setReport(await checkClinicSetup(selected));
      if (action === 'refresh') { setRevision(value => value + 1); onRefresh(); }
    } catch (error) {
      setFailure(action === 'save' ? writeFailure(error) : 'clinicWizard.readFailed');
    } finally { setBusy(false); }
  }

  const shared = { locked, onBusy: setBusy, onSaved: () => void request('applied') };
  const select = (key: string, value: boolean) =>
    change({ selected: value ? [...selected, key] : selected.filter(k => k !== key) });
  return <section className="cw-panel" aria-label={t('clinicWizard.title')} aria-busy={busy}>
    <nav className="cw-nav" aria-label={t('clinicWizard.title')}>
      {steps.map((key, i) =>
        <button key={key} type="button" aria-current={i + 1 === step ? 'step' : undefined}
          disabled={locked || !canEnter(i + 1)} onClick={() => change({ step: i + 1 })}>
          <span>{i + 1}</span>{t('clinicWizard.' + key)}
        </button>)}
    </nav>
    <div className="cw-content">
      <div className="cw-actions">
        <h3>{step} / 6 · {t('clinicWizard.' + steps[step - 1])}</h3>
        <Button variant="secondary" size="sm" onClick={() => void request('refresh')}
          disabled={locked}>{t('admin2.sdx_refresh')}</Button>
      </div>
      <p>{t('clinicWizard.hint' + step)}</p>
      {step === 1 && <>
        <strong>{clinic.name || '—'} · {clinic.timezone || '—'} · {clinic.currency || '—'}</strong>
        <div className="cw-grid">
          {modes.map(key => <button type="button" key={key} disabled={locked} aria-pressed={modePicked && mode === key}
            onClick={() => {
              change({ mode: key, selected: key === mode ? selected : [] });
              setModePicked(true);
            }}>{t('clinicWizard.' + key)}</button>)}
        </div>
      </>}
      {editors[step] && <div className="cw-links">
        {editors[step].map(([label, path]) =>
          <a href={path} aria-disabled={locked} onClick={event => openEditor(event, path)} key={path}>
            {t(label)} <ExternalLink size={14} aria-hidden="true" />
          </a>)}
        <small>{t('clinicWizard.return')}</small>
      </div>}
      {step === 2 && <>
        {mode === 'new' && <ClinicWizardDirections key={revision} locked={locked}
          currency={clinic.currency} version={version} onBusy={setBusy}
          onApplied={(fresh, created) => {
            setSnapshot(fresh);
            change({ selected: [...new Set([...selected, ...created])] });
            onRefresh();
          }} />}
        {!profiles.length && <p>{t('admin2.sdx_no_profiles')}</p>}
        <div className="cw-grid">{profiles.map(p => <Checkbox key={p.key} disabled={locked || (!p.active && !selected.includes(p.key))}
          label={p.title + ' · ' + p.key + (p.active ? '' : ' · ' + t('admin2.sdx_profile_inactive'))}
          checked={selected.includes(p.key)} onChange={value => select(p.key, value)} />)}
        </div>
        {missing.length > 0 && <div className="cw-task"><h4>{t('clinicWizard.missing')}</h4>
          <div className="cw-grid">{missing.map(key => selected.includes(key)
            ? <Checkbox key={key} disabled={locked} checked label={key} onChange={() => select(key, false)} />
            : <a key={key} href={departmentEditor + '&firstService=' + encodeURIComponent(key)}
              aria-disabled={locked} onClick={event => openEditor(event, event.currentTarget.pathname + event.currentTarget.search)}>
              {t('clinicWizard.' + key)} · {key} <ExternalLink size={14} aria-hidden="true" />
            </a>)}</div>
        </div>}
      </>}
      {step >= 2 && !valid && <p role="alert">{t('clinicWizard.pick')}</p>}
      {step === 3 && valid && <ClinicWizardTeam key={selected.join(',')} profiles={active}
        locked={locked} onBusy={setBusy} onSaved={() => void request('refresh')} />}
      {step === 3 && valid && snapshot.names && <ClinicWizardNames
        key={'names-' + revision + '-' + selected.join(',')} {...shared}
        candidates={snapshot.names.filter(row => directions.some(d => selected.includes(d.profile.key) &&
          (d.profile.queue_tags.includes(row.specialty) || d.profile.key === row.specialty)))}
      />}
      {step === 3 && valid && resourceIds.length > 0 &&
        <>
          <ClinicWizardStaff key={'nurse-' + revision} resourceIds={resourceIds} {...shared} />
          <DiagnosticStaff key={'doctor-' + revision} resourceIds={resourceIds} {...shared} />
        </>}
      {step === 4 && valid && laboratory.length > 0 && <ClinicWizardLab key={revision} {...shared}
        codes={mode === 'new' ? laboratory.flatMap(p => p.service_issues?.lab_template ?? []) : []} />}
      {step === 5 && valid && <ClinicWizardTabs key={revision} selection={draft} {...shared} />}
      {step === 6 && <>
        <h4>{t('clinicWizard.configChecks')}</h4>
        <div className="cw-grid">{checks.map(check =>
          <p key={check.code}>{t('clinicWizard.' + check.code)} · <strong>
            {t('clinicWizard.' + check.status)} ({check.count})</strong></p>)}</div>
        <Button onClick={() => void request('check')} disabled={locked || !valid}>{t('clinicWizard.run')}</Button>
        {report && <div role="status" className="cw-task">
          <strong>{t(report.ready ? 'clinicWizard.ready' : 'clinicWizard.notReady')}</strong>
          <p>{t('clinicWizard.bookable')} {report.bookable_count} / {report.service_count}</p>
        </div>}
      </>}
      {step > 2 && <div className="cw-grid">
        {scopedProfiles.map(p => <ProfileFacts profile={p} step={step} key={p.key} />)}
      </div>}
      {step === 6 && <section className="cw-task">
        <h4>{t('clinicWizard.manualTitle')}</h4>
        <ol>
          <li>{t('clinicWizard.manualChecks')}</li>
          <li>{t('clinicWizard.testVisit')}</li>
          <li>{t('clinicWizard.testReceipt')}</li>
        </ol>
      </section>}
      {failure && <div role="alert">{t(failure)} {conflict &&
        <Button variant="secondary" onClick={resume}>{t('clinicWizard.resume')}</Button>}</div>}
      {saved && <p role="status">{t('clinicWizard.saved')}</p>}
      <div className="cw-actions">
        {step > 1 && <Button disabled={locked} variant="secondary"
          onClick={() => change({ step: step - 1 })}>{t('admin2.sdx_back')}</Button>}
        <Button variant="secondary" disabled={locked || !modePicked || (selected.length > 0 && !valid)}
          onClick={() => void request('save')}>{t('clinicWizard.save')}</Button>
        {step < 6 && <Button disabled={locked || !canEnter(step + 1)}
          onClick={() => change({ step: step + 1 })}>{t('admin2.sdx_next')}</Button>}
      </div>
    </div>
  </section>;
}
