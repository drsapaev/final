import { useEffect, useRef, useState } from 'react';
import { api, getAuthSessionGeneration } from '../../api/client';
import { useTranslation } from '../../i18n/useTranslation';
import { Button, Textarea } from '../ui/macos';
import './DiagnosticRoom.css';

type Room = { id: number; name: string };
type Line = {
  visit_service_id: number; name: string; pending: boolean;
  in_progress_execution_id: number | null; latest_attempt_status: string | null;
};
type Entry = {
  id: number; number: number; patient_name: string; status: string;
  is_my_claim: boolean; actionable_by_current_user?: boolean | null; services: Line[];
};
type Station = { queue_resource_id: number; waiting: Entry[]; active: Entry[] };
type Study = {
  execution_id: number; visit_id: number; patient_id: number; patient_name: string;
  service_name: string; version: number; conclusion: string | null;
};

export default function DiagnosticRoom({ onRoomOpenChange }: {
  onRoomOpenChange?: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const [rooms, setRooms] = useState<Room[]>([]);
  const [selected, setSelected] = useState<Room>();
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const session = getAuthSessionGeneration();
  useEffect(() => {
    onRoomOpenChange?.(Boolean(selected));
  }, [selected, onRoomOpenChange]);

  useEffect(() => {
    const abort = new AbortController();
    setSelected(undefined);
    setRooms([]);
    setFailed(false);
    void api.get<Room[]>('/diagnostics/rooms', { signal: abort.signal })
      .then(({ data }) => {
        if (!abort.signal.aborted && session === getAuthSessionGeneration() && Array.isArray(data)) setRooms(data);
      })
      .catch(() => { if (!abort.signal.aborted) setFailed(true); });
    return () => abort.abort();
  }, [session, reload]);

  if (failed) return <Button variant="outline" onClick={() => setReload(n => n + 1)}>{t('imaging.retry')}</Button>;
  if (!rooms.length) return null;
  return <section className="diagnostic-room" aria-label={t('imaging.title')}>
    <div className="diagnostic-room__row">
      <strong>{t('imaging.title')}</strong>
      {rooms.map(room => <Button key={room.id} variant={selected?.id === room.id ? 'primary' : 'outline'}
        aria-pressed={selected?.id === room.id} onClick={() => setSelected(selected?.id === room.id ? undefined : room)}>
        {room.name}
      </Button>)}
    </div>
    {selected && <RoomPanel key={session + '-' + selected.id} room={selected} session={session} />}
  </section>;
}

function RoomPanel({ room, session }: {room: Room; session: number}) {
  const { t } = useTranslation();
  const url = '/diagnostics/rooms/' + room.id;
  const [revision, refresh] = useState(0);
  const [station, setStation] = useState<Station>();
  const [studies, setStudies] = useState<Study[]>([]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(false);
  const [queueError, setQueueError] = useState(false);
  const [editing, setEditing] = useState<Study>();
  const [text, setText] = useState('');
  const [absent, setAbsent] = useState<number>();
  const [confirm, setConfirm] = useState(false);
  const pending = useRef(false);

  useEffect(() => {
    const abort = new AbortController();
    const config = { signal: abort.signal };
    setAbsent(undefined);
    setQueueError(false);
    setFailure(false);
    setStation(undefined);
    setStudies([]);
    setBusy(true);
    void Promise.allSettled([
      api.get<Station>(url + '/queue', config), api.get<Study[]>(url + '/studies', config),
    ]).then(([queue, reports]) => {
      if (abort.signal.aborted || session !== getAuthSessionGeneration()) return;
      if (queue.status === 'fulfilled' && queue.value?.data?.queue_resource_id === room.id && Array.isArray(queue.value.data.active) && Array.isArray(queue.value.data.waiting)) {
        setStation(queue.value.data);
      } else setQueueError(true);
      if (reports.status === 'fulfilled' && Array.isArray(reports.value?.data)) setStudies(reports.value.data);
      else setFailure(true);
      setBusy(false);
    });
    return () => abort.abort();
  }, [url, room.id, session, revision]);

  async function action(path: string, data?: object) {
    if (busy || pending.current || session !== getAuthSessionGeneration()) return;
    pending.current = true;
    setBusy(true);
    setFailure(false);
    try {
      await api.post(path, data);
      if (session !== getAuthSessionGeneration()) return;
      setEditing(undefined);
      setConfirm(false);
      setText('');
      refresh(n => n + 1);
    } catch {
      setFailure(true);
      setBusy(false);
      setConfirm(false);
    } finally {
      pending.current = false;
    }
  }

  return <>
    {failure && <p role="alert">{t('imaging.error')}</p>}
    {editing ? <div className="diagnostic-room__form">
      <strong>{editing.patient_name} #{editing.patient_id} · {editing.service_name} · {t('imaging.visit')} #{editing.visit_id}</strong>
      <label>{t('imaging.conclusion')}
        <Textarea value={text} maxLength={20000} minRows={5} readOnly={busy || confirm}
          onChange={e => setText(e.target.value)} />
      </label>
      {confirm && <p role="alert">{t('imaging.confirm')}</p>}
      <div className="diagnostic-room__row">
        <Button disabled={busy || !text.trim()} onClick={() => {
          if (!confirm) { setConfirm(true); return; }
          void action(url + '/studies/' + editing.execution_id + '/sign', {
            expected_version: editing.version, conclusion: text.trim(),
          });
        }}>{t(confirm ? 'imaging.sign' : 'imaging.review')}</Button>
        <Button variant="outline" disabled={busy} onClick={() => {
          if (confirm) setConfirm(false);
          else { setEditing(undefined); setText(''); refresh(n => n + 1); }
        }}>{t('imaging.back')}</Button>
      </div>
    </div> : <>
      <div className="diagnostic-room__row">
        <Button disabled={busy} variant="outline" onClick={() => refresh(n => n + 1)}>{t('imaging.update')}</Button>
        <Button disabled={busy || !station?.waiting.length || station.active.some(entry => entry.is_my_claim)}
          onClick={() => void action(url + '/call')}>{t('imaging.call')} ({station?.waiting.length ?? 0})</Button>
      </div>
      {queueError && <p role="status">{t('imaging.noQueue')}</p>}
      {station?.active.filter(entry => entry.is_my_claim || entry.actionable_by_current_user === true).map(entry =>
        <div key={entry.id} className="diagnostic-room__row">
          <strong>№{entry.number} · {entry.patient_name}</strong>
          {entry.status === 'called' ?
            <>
              <Button disabled={busy} onClick={() => void action(url + '/start/' + entry.id)}>{t('imaging.start')}</Button>
              <Button disabled={busy} variant={absent === entry.id ? 'danger' : 'outline'}
                onClick={() => absent === entry.id ? void action(url + '/no-show/' + entry.id) : setAbsent(entry.id)}>
                {t(absent === entry.id ? 'imaging.confirmAbsent' : 'imaging.absent')}
              </Button>
              {absent === entry.id && <Button disabled={busy} variant="ghost" onClick={() => setAbsent(undefined)}>{t('imaging.back')}</Button>}
            </>
            : entry.services.filter(line => line.pending || line.in_progress_execution_id).map(line =>
              <Button key={line.visit_service_id} disabled={busy} onClick={() =>
                line.in_progress_execution_id ?
                  void action('/diagnostics/executions/' + line.in_progress_execution_id + '/complete')
                  : void action(url + '/executions', { queue_entry_id: entry.id, visit_service_id: line.visit_service_id })
              }>{t(line.in_progress_execution_id ? 'imaging.complete' : 'imaging.perform')} · {line.name}</Button>)}
        </div>)}
      <strong>{t('imaging.studies')}</strong>
      {!busy && !failure && !studies.length && <span>{t('imaging.empty')}</span>}
      {studies.map(study => <div key={study.execution_id} className="diagnostic-room__row">
        <span>{study.patient_name} #{study.patient_id} · {study.service_name} · {t('imaging.visit')} #{study.visit_id}</span>
        <Button variant={study.version ? 'outline' : 'primary'} disabled={busy} onClick={() => {
          setEditing(study); setText(study.conclusion ?? ''); setConfirm(false);
        }}>{study.version ? t('imaging.amend') + ' · v' + study.version : t('imaging.conclusion')}</Button>
      </div>)}
    </>}
  </>;
}
