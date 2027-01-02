import { useEffect, useState } from 'react';
import {
  changeLabAccess, prepareLabTemplates, readLabAccess, readLabEmployees, type LabAccess, type LabEmployee,
} from '../../api/clinicLabSetup';
import { writeFailure } from '../../api/clinicWizard';
import { useTranslation } from '../../i18n/useTranslation';
import { Button, Checkbox, Select } from '../ui/macos';

interface Props {
  codes: string[];
  locked: boolean;
  onBusy: (busy: boolean) => void;
  onSaved: () => void;
}

const employeeName = (row: LabEmployee) => [row.full_name, row.username].filter(Boolean).join(' · ');

export default function ClinicWizardLab({ codes, locked, onBusy, onSaved }: Props) {
  const { t } = useTranslation();
  const [employees, setEmployees] = useState<LabEmployee[]>();
  const [selected, setSelected] = useState<LabEmployee>();
  const [permissions, setPermissions] = useState<LabAccess[]>();
  const [pending, setPending] = useState<LabAccess>();
  const [confirmTemplates, setConfirmTemplates] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [unmapped, setUnmapped] = useState<string[]>([]);
  const permissionAction = (row: LabAccess) => t(row.overrideId ? 'setupLab.revoke' : 'setupLab.grant');
  const serviceCodes = [...new Set(codes.filter(code => code && !code.startsWith('#')))];

  useEffect(() => {
    let live = true;
    readLabEmployees().then(data => { if (live) setEmployees(data); })
      .catch(() => { if (live) setError('clinicWizard.readFailed'); });
    return () => { live = false; };
  }, []);

  async function select(id: number) {
    const person = employees?.find(item => item.id === id);
    if (!person || locked || pending) return;
    setSelected(person);
    setSaved('');
    setError('');
    setPermissions(undefined);
    onBusy(true);
    try { setPermissions(await readLabAccess(person)); }
    catch { setError('clinicWizard.readFailed'); }
    finally { onBusy(false); }
  }

  async function apply() {
    if (locked || !pending || !selected) return;
    onBusy(true);
    setError('');
    setSaved('');
    try {
      const result = await changeLabAccess(selected, pending);
      setPermissions(result);
      setSaved(permissionAction(pending) + ' · ' + employeeName(selected) + ' · ' + pending.code);
    } catch (e) {
      setError(writeFailure(e));
      setPermissions(undefined);
      setSelected(undefined);
    } finally {
      setPending(undefined);
      onBusy(false);
      onSaved();
    }
  }

  async function loadTemplates() {
    if (locked || pending || !confirmTemplates || !serviceCodes.length) return;
    setConfirmTemplates(false);
    setUnmapped([]);
    setSaved('');
    setError('');
    onBusy(true);
    try {
      setUnmapped(await prepareLabTemplates(serviceCodes));
      setSaved(t('setupLab.loaded'));
    } catch (e) { setError(writeFailure(e)); }
    finally { onBusy(false); onSaved(); }
  }

  return <section className="cw-task" aria-label={t('setupLab.title')}>
    <h4>{t('setupLab.title')}</h4>
    {serviceCodes.length > 0 && <>
      <p>{t('clinicWizard.lab_template')} · <strong>{serviceCodes.join(', ')}</strong></p>
      <p>{t('setupLab.scope')}</p>
      <div className="cw-actions">
        <Checkbox label={t('setupLab.consent')} checked={confirmTemplates} disabled={locked || !!pending}
          onChange={setConfirmTemplates} />
        <Button disabled={locked || !!pending || !confirmTemplates}
          onClick={() => void loadTemplates()}>{t('setupLab.load')}</Button>
      </div>
    </>}
    {unmapped.length > 0 && <p role="alert">{t('setupLab.unmapped')} · {unmapped.join(', ')}</p>}
    <p>{t('setupLab.configure')}</p>
    <h4>{t('setupLab.permissions')}</h4>
    <p>{t('setupLab.separation')}</p>
    {employees && !employees.length && <p>{t('clinicWizard.lab_author')}</p>}
    {employees && employees.length > 0 && <Select label={t('setupLab.employee')} aria-label={t('setupLab.employee')}
      value={selected?.id ?? ''} placeholder={t('clinicWizard.choose')} disabled={locked || !!pending}
      options={employees.map(person => ({ value: person.id, label: employeeName(person) }))}
      onValueChange={id => void select(Number(id))} />}
    {permissions && permissions.length < 3 && <p role="alert">{t('setupLab.missing')}</p>}
    {selected && permissions?.map(row =>
      <div className="cw-actions" key={row.code}>
        <span>{row.name} · {row.code} · <strong>{t(row.effective ? 'admin2.sdx_yes' : 'admin2.sdx_no')}</strong></span>
        {(!row.effective || !!row.overrideId) &&
          <Button variant="secondary" disabled={locked || !!pending} size="sm"
            onClick={() => { setPending(row); setConfirmTemplates(false); setSaved(''); setError(''); }}>
            {permissionAction(row)} · {row.code}
          </Button>}
      </div>)}
    {selected && pending && <div className="cw-task">
      <strong>{permissionAction(pending)} · {employeeName(selected)} · {pending.name} · {pending.code}</strong>
      <p>{t(pending.overrideId ? 'setupLab.revokeImpact' : 'setupLab.grantImpact')}</p>
      <div className="cw-actions">
        <Button variant="secondary" disabled={locked} onClick={() => setPending(undefined)}>{t('admin2.cancel')}</Button>
        <Button disabled={locked} onClick={() => void apply()}>{t('clinicWizard.confirm')} · {pending.code}</Button>
      </div>
    </div>}
    {error && <p role="alert">{t(error)}</p>}
    {saved && <p role="status">{t('clinicWizard.applied')} · {saved}</p>}
  </section>;
}
