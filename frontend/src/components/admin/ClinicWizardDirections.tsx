import { useState } from 'react';
import {
  createDirection, readDirectionInventory, type CompletionPolicy, type DirectionInventory,
  type DirectionProposal,
} from '../../api/clinicDirectionSetup';
import { readClinicSetup, type ClinicSnapshot } from '../../api/clinicWizard';
import ru from '../../i18n/locales/ru';
import { useTranslation } from '../../i18n/useTranslation';
import { Button, Checkbox, Input, Select } from '../ui/macos';
import { clinicPresets, type ClinicPreset } from './clinicWizardPresets';
import './ClinicWizardDirections.css';

const codes: Record<ClinicPreset['key'], string> = {
  cardiology: 'K01', neurology: 'N01', endocrinology: 'E01', pediatrics: 'PED01',
  ent: 'ENT01', gynecology: 'G01', xray: 'X01', ultrasound: 'U01',
  laboratory: 'L01', physiotherapy: 'PHY01', procedures: 'P01',
};
const policies = ['saved', 'signed', 'optional'] as const;
type Row = DirectionProposal & { checked: boolean; skip: string };
const validPrice = (value: string) => /^\d{1,10}([.,]\d{1,2})?$/.test(value.trim());

function proposals(data: DirectionInventory): Row[] {
  return clinicPresets.map(({ key, kind, category }) => {
    const dept = data.departments.find(d => d.key === key);
    const direction = data.directions.find(d => d.profile.key === key);
    const tags = direction?.profile.queue_tags ?? [key];
    const specialty = data.specialties.find(item => item.code === key);
    const needsDoctor = kind === 'doctor' || key === 'xray' || key === 'ultrasound';
    const services = data.services.filter(s => s.department_key === key || (s.queue_tag && tags.includes(s.queue_tag)));
    // Leave partial, archived, differently linked and overlapping setups in
    // their dedicated editors. Never infer an alias from a display name.
    const mismatched = !!dept !== !!direction || (dept && !dept.active) ||
      (direction && (!direction.profile.is_active || direction.effective_availability !== 'available' ||
        !tags.includes(key) || (direction.profile.department_key && direction.profile.department_key !== key))) ||
      (!direction && data.directions.some(d => d.profile.queue_tags.includes(key))) ||
      (needsDoctor && specialty && !specialty.active);
    const title = ru.clinicWizard[key];
    const name = kind === 'doctor' ? ru.admin2.fo_cat_consultation + ' · ' + title
      : key === 'laboratory' ? ru.misc.iss_srv_cbc : title;
    return {
      key, title, kind, name, price: '', code: codes[key], checked: false,
      category: key === 'ent' && !dept ? 'H' : category,
      addDepartment: !dept, addSpecialty: needsDoctor && !specialty,
      skip: mismatched ? 'quickSetup.review' : services.length ? 'quickSetup.already' : '',
    };
  });
}

function errorFor(row: Row, checked: Row[], data: DirectionInventory) {
  if (!row.name.trim()) return 'admin2.dept_first_required';
  if (!/^[A-Z0-9]+(?:_[A-Z0-9]+)*$/.test(row.code)) return 'admin2.dept_first_code';
  if (checked.some(r => r !== row && r.code === row.code) || data.services.some(s =>
    s.service_code?.toUpperCase() === row.code || s.code?.toUpperCase() === row.code)) return 'quickSetup.duplicate';
  if (!validPrice(row.price)) return 'admin2.dept_first_price';
  return '';
}

interface Props {
  currency: string;
  version: number;
  locked: boolean;
  onBusy: (busy: boolean) => void;
  onApplied: (data: ClinicSnapshot, created: string[]) => void;
}

export default function ClinicWizardDirections({ currency, version, locked, onBusy, onApplied }: Props) {
  const { t } = useTranslation();
  const [inventory, setInventory] = useState<DirectionInventory>();
  const [rows, setRows] = useState<Row[]>([]);
  const [policy, setPolicy] = useState<CompletionPolicy>('saved');
  const [price, setPrice] = useState('');
  const [preview, setPreview] = useState(false);
  const [validate, setValidate] = useState(false);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState('');
  const [applied, setApplied] = useState<string[]>([]);
  const checked = rows.filter(r => r.checked);
  const available = rows.filter(r => !r.skip);
  const all = available.length > 0 && checked.length === available.length;
  const label = (key: string) => t('clinicWizard.' + key);

  async function open() {
    if (locked) return;
    setError('');
    setApplied([]);
    onBusy(true);
    try {
      const data = await readDirectionInventory();
      setRows(proposals(data).map(row => {
        const previous = rows.find(r => r.key === row.key);
        return previous ? { ...row, name: previous.name, code: previous.code, price: previous.price,
          checked: !row.skip && previous.checked } : row;
      }));
      setInventory(data);
      setValidate(false);
    } catch { setError('clinicWizard.readFailed'); }
    finally { onBusy(false); }
  }

  function review() {
    if (!inventory || locked || !checked.length) return;
    setValidate(true);
    if (!checked.some(row => errorFor(row, checked, inventory))) setPreview(true);
  }

  async function apply() {
    if (!inventory || locked || !preview || !checked.length) return;
    onBusy(true);
    setError('');
    const completed: string[] = [];
    let current = '';
    try {
      // Recheck the selected operations, including code conflicts and new
      // specialties added by a colleague while this preview was open.
      const [before, live] = await Promise.all([readClinicSetup(), readDirectionInventory()]);
      const refreshed = proposals(live);
      if (before.version !== version || before.clinic.currency !== currency || checked.some(row => {
        const now = refreshed.find(r => r.key === row.key);
        return !now || now.skip || now.addDepartment !== row.addDepartment ||
          now.addSpecialty !== row.addSpecialty || errorFor(row, checked, live);
      })) {
        setError('clinicWizard.conflict');
        return;
      }
      for (const row of checked) {
        current = row.key;
        setProgress(current);
        await createDirection({
          ...row, name: row.name.trim(), price: row.price.trim().replace(',', '.'),
        }, currency, policy);
        completed.push(row.key);
      }
      current = '';
    } catch {
      setError(current ? 'quickSetup.partial' : 'clinicWizard.readFailed');
    } finally {
      setInventory(undefined);
      setPreview(false);
      setProgress(current);
      if (current || completed.length) {
        try {
          const after = await readClinicSetup();
          if (after.version !== version) setError('clinicWizard.conflict');
          else {
            const confirmed = completed.filter(key => after.profiles.some(p => p.key === key && p.active && p.services > 0));
            if (confirmed.length !== completed.length) setError('clinicWizard.failed');
            setApplied(confirmed);
            onApplied(after, confirmed);
          }
        } catch { setError('clinicWizard.failed'); }
      }
      onBusy(false);
    }
  }

  function patch(key: string, changes: Partial<Row>) {
    setRows(rows.map(row => row.key === key ? { ...row, ...changes } : row));
  }

  const actions = (row: Row) => [
    row.addDepartment && t('quickSetup.department'), row.addSpecialty && t('quickSetup.specialty'),
    t('admin2.dept_first_title'),
  ].filter(Boolean).join(' · ');

  return <section className="cw-task cw-quick" aria-label={t('quickSetup.title')}>
    <h4>{t('quickSetup.title')}</h4>
    {applied.length > 0 && <p role="status">{t('clinicWizard.applied')} · {applied.map(label).join(', ')}</p>}
    {error && <p role="alert">{progress && label(progress) + ' · '}{t(error)}</p>}
    {locked && progress && <p role="status">{t('common.loading')} · {label(progress)}</p>}
    {!inventory && <div className="cw-actions">
      <Button disabled={locked} onClick={() => void open()}>{t('quickSetup.start')}</Button>
      <small>{t('quickSetup.info')}</small>
    </div>}
    {inventory && !preview && <>
      <p>{t('quickSetup.info')}</p>
      {available.length > 0 && <div className="cw-actions">
        <Checkbox label={t('quickSetup.all')} checked={all} disabled={locked}
          onChange={value => setRows(rows.map(r => ({ ...r, checked: !r.skip && value })))} />
        <label>{t('quickSetup.price')} · {currency}
          <Input inputMode="decimal" disabled={locked} value={price} onChange={e => setPrice(e.target.value)} />
        </label>
        <Button disabled={locked || !validPrice(price) || !checked.some(r => !r.price.trim())}
          variant="secondary" onClick={() => setRows(rows.map(r =>
            r.checked && !r.price.trim() ? { ...r, price } : r))}>{t('quickSetup.fill')}</Button>
      </div>}
      {rows.map(row => {
        const problem = validate && row.checked && errorFor(row, checked, inventory);
        const field = (key: string) => t('admin2.dept_service_' + key + '_label');
        return <div key={row.key} className="cw-quick-row">
          {row.skip ? <small>{label(row.key)} · {t(row.skip)}</small> :
            <Checkbox checked={row.checked} disabled={locked} label={label(row.key)}
              description={actions(row)} onChange={value => patch(row.key, { checked: value })} />}
          {row.checked && <>
            <label>{field('name')}<Input aria-label={label(row.key) + ' · ' + field('name')} disabled={locked}
              maxLength={256} value={row.name} onChange={e => patch(row.key, { name: e.target.value })} /></label>
            <label>{field('code')}<Input aria-label={label(row.key) + ' · ' + field('code')} disabled={locked}
              maxLength={10} value={row.code} onChange={e => patch(row.key, { code: e.target.value.trim().toUpperCase() })} /></label>
            <label>{field('price')} · {currency}<Input aria-label={label(row.key) + ' · ' + field('price')}
              disabled={locked} inputMode="decimal" value={row.price}
              onChange={e => patch(row.key, { price: e.target.value })} /></label>
            {problem && <p role="alert">{t(problem)}</p>}
          </>}
        </div>;
      })}
      {checked.some(r => r.addSpecialty) && <Select
        aria-label={t('admin2.spec_policy')} label={t('admin2.spec_policy')} value={policy}
        options={policies.map(value => ({ value, label: t('admin2.spec_policy_' + value) }))}
        onValueChange={value => setPolicy(value as CompletionPolicy)} disabled={locked} manageFocus />}
    </>}
    {inventory && preview && <>
      <h4>{t('quickSetup.preview')} · {checked.length}</h4>
      {checked.map(row => <div className="cw-quick-row" key={row.key}>
        <div><strong>{row.title} · {row.key}</strong><br />{actions(row)}</div>
        <div>{t(row.kind === 'doctor' ? 'admin2.sdx_owner_doctor' : 'admin2.dept_first_shared')}
          {row.addSpecialty && <p>{t('admin2.spec_policy')} · {t('admin2.spec_policy_' + policy)}</p>}</div>
        <div>{row.name} · {row.code}</div><strong>{row.price} {currency}</strong>
      </div>)}
      <p>{t('quickSetup.notice')}</p>
    </>}
    {inventory && <div className="cw-actions">
      <Button variant="secondary" disabled={locked} onClick={() => preview ? setPreview(false) : setInventory(undefined)}>
        {t(preview ? 'admin2.sdx_back' : 'common.cancel')}</Button>
      <Button key={preview ? 'create' : 'review'} disabled={locked || !checked.length} onClick={() => preview ? void apply() : review()}>
        {t(preview ? 'quickSetup.create' : 'quickSetup.preview')} · {checked.length}</Button>
    </div>}
  </section>;
}
