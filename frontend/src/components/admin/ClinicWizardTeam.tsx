import { useEffect, useState } from 'react';
import { api } from '../../api/client';
import { readShiftOptions, saveFirstWeek, writeFailure, type ClinicProfile } from '../../api/clinicWizard';
import { createQueueResource, listQueueResources, type QueueResourceDto } from '../../api/queueResources';
import { useTranslation } from '../../i18n/useTranslation';
import { Button, Checkbox, Input, Select } from '../ui/macos';
import UserModal from './UserModal';
import { clinicPresets } from './clinicWizardPresets';

interface Props {
  profiles: ClinicProfile[];
  locked: boolean;
  onBusy: (busy: boolean) => void;
  onSaved: () => void;
}

type Staff = Awaited<ReturnType<typeof readShiftOptions>>;

export default function ClinicWizardTeam({ profiles, locked, onBusy, onSaved }: Props) {
  const { t, language } = useTranslation();
  const [adding, setAdding] = useState(false);
  const [accountError, setAccountError] = useState(false);
  const [open, setOpen] = useState(false);
  const [doctors, setDoctors] = useState<Staff>();
  const [rooms, setRooms] = useState<QueueResourceDto[]>();
  const [doctorId, setDoctorId] = useState(0);
  const [days, setDays] = useState<number[]>([]);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [room, setRoom] = useState('');
  const [cabinet, setCabinet] = useState('');
  const [error, fail] = useState('');
  const [saved, setSaved] = useState('');
  const [pending, setPending] = useState<'room' | 'week'>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!open) return;
    let active = true;
    Promise.all([readShiftOptions(), listQueueResources()]).then(([staff, resources]) => {
      if (active) { setDoctors(staff); setRooms(resources); }
    }).catch(() => { if (active) fail('clinicWizard.readFailed'); });
    return () => { active = false; };
  }, [revision, open]);

  const options = doctors?.filter(row => row.user?.is_active && !row.schedules.some(s => s.active)
    && profiles.some(profile => profile.key === row.specialty)) ?? [];
  const targets = profiles.filter(p => p.services && !p.resources &&
    clinicPresets.some(s => s.key === p.key && s.kind === 'resource') &&
    !rooms?.some(r => r.queue_tag === p.key || r.code === p.key));
  const station = targets.find(p => p.key === room);
  const doctor = options.find(o => o.id === doctorId);
  const label = (d: Staff[number]) => [
    d.user?.full_name, d.user?.username, profiles.find(p => p.key === d.specialty)?.title ?? d.specialty,
  ].filter(Boolean).join(' · ');
  const week = Array.from({ length: 7 }, (_, i) => new Intl.DateTimeFormat(language || 'ru', {
    weekday: 'short', timeZone: 'UTC',
  }).format(new Date(Date.UTC(2024, 0, i + 1))));
  const validWeek = !!doctor && !!days.length && !!start && start < end;
  const validRoom = !!station && !!cabinet.trim();
  const disabled = locked || !!pending;
  const refresh = () => {
    setPending(undefined); setDoctors(undefined); setRooms(undefined);
    setRevision(n => n + 1);
  };
  async function confirm() {
    if (locked || !pending || (pending === 'week' ? !validWeek : !validRoom)) return;
    setSaved('');
    onBusy(true);
    try {
      if (pending === 'week' && doctor && validWeek) {
        await saveFirstWeek(doctor.id, days, start, end);
        setSaved(label(doctor));
        setDoctorId(0); setDays([]); setStart(''); setEnd('');
      } else if (pending === 'room' && station && validRoom) {
        await createQueueResource({ code: station.key, queue_tag: station.key,
          display_name: station.title, active: true, default_cabinet: cabinet.trim() });
        setSaved([station.title, cabinet.trim()].join(' · '));
        setRoom(''); setCabinet('');
      }
      refresh();
    } catch (e) {
      fail(writeFailure(e)); setPending(undefined); return;
    } finally { onBusy(false); }
    onSaved();
  }

  return <section className="cw-task cw-team">
    <div className="cw-actions">
      <Button disabled={disabled} onClick={() => { setAccountError(false); setSaved(''); setAdding(true); }}>
        {t('admin2.umdl_title_add')}
      </Button>
      <Button variant="secondary" disabled={disabled} aria-expanded={open}
        onClick={() => { setOpen(!open); fail(''); }}>{t('clinicWizard.teamPlan')}</Button>
    </div>
    {adding && <UserModal isOpen staffOnly saveFailed={accountError} onClose={() => setAdding(false)}
      onSave={async data => {
        setAccountError(false);
        try { await api.post('/users/users', data); }
        catch { setAccountError(true); throw new Error('Staff creation failed'); }
        setAdding(false); setSaved(String(data.full_name || data.username)); refresh(); onSaved();
      }} />}
    {saved && <p role="status">{t('clinicWizard.applied')} · {saved}</p>}
    {open && (error ? <p role="alert">{t(error)} <Button onClick={() => { fail(''); refresh(); }}>
      {t('admin2.sdx_retry')}</Button></p> : (!doctors || !rooms) ? <p role="status">{t('common.loading')}</p> : <>
      {pending !== 'room' && (!options.length ? <small>{t('clinicWizard.noMissingWeek')}</small> : <>
        <Select disabled={disabled} label={t('clinicWizard.firstWeek')} aria-label={t('clinicWizard.firstWeek')}
          value={doctorId || ''} placeholder={t('clinicWizard.choose')}
          options={options.map(d => ({ value: d.id, label: label(d) }))}
          onValueChange={v => { setDoctorId(Number(v)); setDays([]); setStart(''); setEnd(''); }} />
        {doctor && <>
          <div className="cw-actions">{week.map((day, i) =>
            <Checkbox key={i} disabled={disabled} label={day} checked={days.includes(i)}
              onChange={add => setDays(old => add ? [...old, i].sort() : old.filter(n => n !== i))} />)}</div>
          <div className="cw-grid">
            <label>{t('clinicWizard.fromTime')}<Input disabled={disabled} type="time" value={start}
              onChange={e => setStart(e.target.value)} /></label>
            <label>{t('clinicWizard.toTime')}<Input disabled={disabled} type="time" value={end}
              onChange={e => setEnd(e.target.value)} /></label>
          </div>
          <Button disabled={disabled || !validWeek} variant="secondary" onClick={() => setPending('week')}>
            {t('clinicWizard.saveWeek')}</Button>
        </>}
      </>)}
      {pending !== 'week' && !!targets.length && <>
        <div className="cw-grid">
          <Select disabled={disabled} aria-label={t('clinicWizard.station')} label={t('clinicWizard.station')}
            value={room} placeholder={t('clinicWizard.choose')}
            options={targets.map(p => ({ value: p.key, label: p.title }))}
            onValueChange={v => { setRoom(String(v)); setCabinet(''); }} />
          <label>{t('clinicWizard.roomNumber')}<Input disabled={disabled || !station} value={cabinet}
            maxLength={20} onChange={e => setCabinet(e.target.value)} /></label>
        </div>
        <Button disabled={disabled || !validRoom} variant="secondary" onClick={() => setPending('room')}>
          {t('clinicWizard.openRoom')}</Button>
      </>}
      {pending && <div className="cw-actions">
        <strong>{pending === 'week' && doctor
          ? [label(doctor), days.map(d => week[d]).join(', '), start + '–' + end].join(' · ')
          : [t('clinicWizard.openRoom'), station?.title, cabinet].join(' · ')}</strong>
        <Button disabled={locked || (pending === 'week' ? !validWeek : !validRoom)}
          onClick={() => void confirm()}>{t('clinicWizard.confirm')}</Button>
        <Button variant="secondary" disabled={locked} onClick={() => setPending(undefined)}>{t('admin2.cancel')}</Button>
      </div>}
    </>)}
  </section>;
}
