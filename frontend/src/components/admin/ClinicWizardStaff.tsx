import { useEffect, useState } from 'react';
import {
  assignNurse, readDiagnosticAssignments, updateDiagnosticAssignment, readAssignments, readNurses, unassignNurse, writeFailure, type Assignment,
} from '../../api/clinicWizard';
import { listQueueResources, type QueueResourceDto } from '../../api/queueResources';
import { useTranslation } from '../../i18n/useTranslation';
import { Button, Input, Select } from '../ui/macos';

interface Props {
  resourceIds: number[];
  locked: boolean;
  onBusy: (value: boolean) => void;
  onSaved: () => void;
}

export default function ClinicWizardStaff({ resourceIds, locked, onBusy, onSaved }: Props) {
  const { t } = useTranslation();
  const [resources, setResources] = useState<QueueResourceDto[]>();
  const [nurses, setNurses] = useState<Awaited<ReturnType<typeof readNurses>>>();
  const [station, setStation] = useState(0);
  const [nurse, setNurse] = useState(0);
  const [room, setRoom] = useState('');
  const [assignments, setAssignments] = useState<Assignment[]>();
  const [action, setAction] = useState<'create' | Assignment>();
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    Promise.all([listQueueResources(true), readNurses()]).then(([stations, users]) => {
      if (active) { setResources(stations); setNurses(users); }
    }).catch(() => { if (active) setError('clinicWizard.readFailed'); });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!station) return;
    let active = true;
    readAssignments(station).then(rows => { if (active) setAssignments(rows); })
      .catch(() => { if (active) setError('clinicWizard.readFailed'); });
    return () => { active = false; };
  }, [station, revision]);

  if (error) return <p role="alert">{t(error)}</p>;
  if (!resources || !nurses) return <p role="status">{t('common.loading')}</p>;
  const stations = resources.filter(item => item.active && resourceIds.includes(item.id));
  const selected = stations.find(item => item.id === station);
  const available = nurses.filter(user => !assignments?.some(row => row.user_id === user.id));
  const person = available.find(user => user.id === nurse);
  const label = (a: Assignment) => (a.user_username || '#' + a.user_id) + ' · ' + (a.effective_cabinet || '—');

  async function confirm() {
    if (locked || !selected || !action || (action === 'create' && !person)) return;
    onBusy(true);
    try {
      if (action === 'create') {
        await assignNurse({ queue_resource_id: station, user_id: nurse, cabinet_override: room.trim() || null });
      } else {
        await unassignNurse(action.id);
      }
      setAssignments(undefined);
      setRevision(value => value + 1);
      setNurse(0);
      setRoom('');
      setSaved(true);
      onBusy(false); onSaved();
    } catch (e) { setError(writeFailure(e)); onBusy(false); }
    finally { setAction(undefined); }
  }

  return <section className="cw-task">
    <h4>{t('clinicWizard.nurses')}</h4>
    {!stations.length ? <p>{t('clinicWizard.noStations')}</p> : <>
      <Select label={t('clinicWizard.station')} aria-label={t('clinicWizard.station')} value={station || ''}
        placeholder={t('clinicWizard.choose')} disabled={locked || !!action}
        options={stations.map(s => ({ value: s.id, label: s.display_name + ' · ' + (s.default_cabinet || s.code) }))}
        onValueChange={value => {
          if (station === Number(value)) return;
          setStation(Number(value)); setAssignments(undefined); setNurse(0); setRoom(''); setSaved(false);
        }} />
      {selected && !assignments && <p role="status">{t('common.loading')}</p>}
      {selected && assignments && <>
        {saved && <p role="status">{t('clinicWizard.applied')}</p>}
        {!assignments.length && <p>{t('clinicWizard.no_nurse')}</p>}
        {assignments.map(row => <div className="cw-actions" key={row.id}>
          <span>{label(row)}</span>
          <Button size="sm" variant="secondary" disabled={locked || !!action}
            onClick={() => { setSaved(false); setAction(row); }}>{t('clinicWizard.remove')}</Button>
        </div>)}
        {available.length > 0 ? <div className="cw-grid">
          <Select label={t('admin2.umdl_role_nurse')} aria-label={t('admin2.umdl_role_nurse')}
            value={nurse || ''} placeholder={t('clinicWizard.choose')} disabled={locked || !!action}
            options={available.map(user => ({ value: user.id, label: user.username }))}
            onValueChange={value => { setNurse(Number(value)); setSaved(false); }} />
          <label>{t('admin2.qrm_field_cabinet')}
            <Input value={room} maxLength={20} disabled={locked || !!action}
              placeholder={selected.default_cabinet || ''} onChange={e => setRoom(e.target.value)} />
          </label>
          <Button variant="secondary" disabled={locked || !!action || !person}
            onClick={() => setAction('create')}>{t('clinicWizard.assign')}</Button>
        </div> : <p>{t('clinicWizard.noAdditional')}</p>}
        {action && <div className="cw-actions">
          <strong>{t(action === 'create' ? 'clinicWizard.assign' : 'clinicWizard.remove')} · {selected.display_name} · {' '}
            {action === 'create' ? person?.username + ' · ' + (room.trim() || selected.default_cabinet || '—') : label(action)}</strong>
          <Button disabled={locked} onClick={() => void confirm()}>{t('clinicWizard.confirm')}</Button>
          <Button variant="secondary" disabled={locked} onClick={() => setAction(undefined)}>{t('admin2.cancel')}</Button>
        </div>}
      </>}
    </>}
  </section>;
}

export function DiagnosticStaff({ resourceIds, locked, onBusy, onSaved }: Props) {
  const { t } = useTranslation();
  const [options, setOptions] = useState<Awaited<ReturnType<typeof readDiagnosticAssignments>>>();
  const [roomId, setRoomId] = useState(0);
  const [doctorId, setDoctorId] = useState(0);
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    readDiagnosticAssignments().then(response => { if (active) setOptions(response); })
      .catch(() => { if (active) setError('clinicWizard.readFailed'); });
    return () => { active = false; };
  }, []);
  if (error) return <p role="alert">{t('clinicWizard.signer')} · {t(error)}</p>;
  if (!options) return <p role="status">{t('common.loading')}</p>;
  const rooms = options.rooms.filter(item => resourceIds.includes(item.id));
  if (!rooms.length) return null;
  const room = rooms.find(item => item.id === roomId);
  const doctor = options.doctors.find(item => item.id === doctorId);
  const assigned = room?.doctor_ids.includes(doctorId);
  const action = t(assigned ? 'clinicWizard.remove' : 'clinicWizard.assign');
  async function confirm() {
    if (!room || !doctor || !pending || locked) return;
    onBusy(true);
    try {
      const response = await updateDiagnosticAssignment(room.id, doctor.id, !assigned);
      setOptions(response);
      setDoctorId(0);
      setSaved(true);
      onBusy(false);
      onSaved();
    } catch (e) { setError(writeFailure(e)); onBusy(false); }
    finally { setPending(false); }
  }
  return <section className="cw-task">
    <h4>{t('clinicWizard.signer')}</h4>
    <div className="cw-grid">
      <Select label={t('clinicWizard.station')} aria-label={t('clinicWizard.station')} value={roomId || ''}
        placeholder={t('clinicWizard.choose')} disabled={locked || pending}
        options={rooms.map(item => ({ value: item.id, label: item.name }))}
        onValueChange={value => { setRoomId(Number(value)); setDoctorId(0); setSaved(false); }} />
      {room && <Select label={t('admin2.sdx_owner_doctor')} aria-label={t('admin2.sdx_owner_doctor')}
        placeholder={t('clinicWizard.choose')} disabled={locked || pending} value={doctorId || ''}
        options={options.doctors.map(item => ({ value: item.id, label: item.name + ' · #' + item.id }))}
        onValueChange={value => { setDoctorId(Number(value)); setSaved(false); }} />}
    </div>
    {room && <p>{t('admin2.sdx_assignment_fix_doctors')} · {room.doctor_ids.map(id =>
      options.doctors.find(item => item.id === id)?.name || '#' + id).join(', ') || '—'}</p>}
    {saved && <p role="status">{t('clinicWizard.applied')}</p>}
    {room && doctor && <div className="cw-actions">
      {!pending ? <Button variant="secondary" disabled={locked} onClick={() => setPending(true)}>{action}</Button> : <>
        <strong>{action} · {room.name} · {doctor.name} · #{doctor.id}</strong>
        <Button disabled={locked} onClick={() => void confirm()}>{t('clinicWizard.confirm')}</Button>
        <Button variant="secondary" disabled={locked} onClick={() => setPending(false)}>{t('admin2.cancel')}</Button>
      </>}
    </div>}
  </section>;
}
