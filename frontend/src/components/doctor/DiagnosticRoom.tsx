import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, getAuthSessionGeneration } from '../../api/client';
import { useTranslation } from '../../i18n/useTranslation';
import { Button, Textarea } from '../ui/macos';
import { useLabDirtyGuard } from '../laboratory/LabDirtyGuardContext';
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
  next_cursor?: string | null;
  execution_id: number; visit_id: number; patient_id: number; patient_name: string;
  service_name: string; version: number; conclusion: string | null;
};

export default function DiagnosticRoom({ onRoomOpenChange }: {
  onRoomOpenChange?: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const guard = useLabDirtyGuard();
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
        aria-pressed={selected?.id === room.id} onClick={() => guard.guardRouteLeave(
          () => setSelected(selected?.id === room.id ? undefined : room)
        )}>
        {room.name}
      </Button>)}
    </div>
    {selected && <RoomPanel key={session + '-' + selected.id} room={selected} session={session} guard={guard} />}
    {guard.guardDialog}
  </section>;
}

function RoomPanel({ room, session, guard }: {
  room: Room; session: number; guard: ReturnType<typeof useLabDirtyGuard>;
}) {
  const { t } = useTranslation();
  const url = '/diagnostics/rooms/' + room.id;
  const [revision, refresh] = useState(0);
  const [station, setStation] = useState<Station>();
  const [studies, setStudies] = useState<Study[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const nextRequest = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(false);
  const [queueError, setQueueError] = useState(false);
  const [queueChanged, setQueueChanged] = useState(false);
  const [editing, setEditing] = useState<Study>();
  const [text, setText] = useState('');
  const [absent, setAbsent] = useState<number>();
  const [confirm, setConfirm] = useState(false);
  const pending = useRef(false);
  const [interruption, setInterruption] = useState<{entry: Entry; line?: Line}>();
  const [reason, setReason] = useState('');
  const { registerDirtySource, setPendingOperationSources, setHistoryGuardPendingSources } = guard;
  const changed = editing ? text !== (editing.conclusion ?? '') : Boolean(interruption && reason);
  const sourceId = ['imaging', session, room.id, editing?.execution_id, editing?.version, interruption?.entry.id].join('-');
  useLayoutEffect(() => {
    if (!changed) return;
    // No clinical text leaves the component. In particular, Save must never
    // silently become Sign or persist the text in shared browser storage.
    return registerDirtySource({ id: sourceId, isDirty: () => true, save: null });
  }, [registerDirtySource, sourceId, changed]);

  const writing = busy && pending.current;
  useLayoutEffect(() => {
    if (!writing) return;
    setPendingOperationSources([sourceId]);
    setHistoryGuardPendingSources([sourceId]);
    return () => {
      setPendingOperationSources([]);
      setHistoryGuardPendingSources([]);
    };
  }, [writing, sourceId, setPendingOperationSources, setHistoryGuardPendingSources]);

  useEffect(() => {
    const abort = new AbortController();
    const config = { signal: abort.signal };
    setAbsent(undefined);
    setQueueError(false);
    setFailure(false);
    setStation(undefined);
    setStudies([]);
    setCursor(null);
    setBusy(true);
    void Promise.allSettled([
      api.get<Station>(url + '/queue', config), api.get<Study[]>(url + '/studies', config),
    ]).then(([queue, reports]) => {
      if (abort.signal.aborted || session !== getAuthSessionGeneration()) return;
      if (queue.status === 'fulfilled' && queue.value?.data?.queue_resource_id === room.id && Array.isArray(queue.value.data.active) && Array.isArray(queue.value.data.waiting)) {
        setStation(queue.value.data);
      } else setQueueError(true);
      if (reports.status === 'fulfilled' && Array.isArray(reports.value?.data)) {
        setStudies(reports.value.data);
        setCursor(reports.value.data.at(-1)?.next_cursor ?? null);
      } else setFailure(true);
      setBusy(false);
    });
    return () => {
      abort.abort();
      nextRequest.current?.abort();
      nextRequest.current = null;
    };
  }, [url, room.id, session, revision]);

  async function loadMore() {
    if (!cursor || busy || nextRequest.current || session !== getAuthSessionGeneration()) return;
    const request = new AbortController();
    nextRequest.current = request;
    setBusy(true);
    setFailure(false);
    try {
      const { data } = await api.get<Study[]>(url + '/studies', { params: { cursor }, signal: request.signal });
      if (request.signal.aborted || session !== getAuthSessionGeneration()) return;
      if (!Array.isArray(data) || data.at(-1)?.next_cursor === cursor) throw new Error('invalid study page');
      const combined = new Map(studies.map(study => [study.execution_id, study]));
      for (const row of data) {
        const prior = combined.get(row.execution_id);
        if (prior && (prior.visit_id !== row.visit_id || prior.patient_id !== row.patient_id ||
          prior.version > row.version)) throw new Error('changed identity');
        combined.set(row.execution_id, row);
      }
      setStudies(Array.from(combined.values()));
      setCursor(data.at(-1)?.next_cursor ?? null);
    } catch {
      if (!request.signal.aborted && session === getAuthSessionGeneration()) setFailure(true);
    } finally {
      if (nextRequest.current === request) {
        nextRequest.current = null;
        setBusy(false);
      }
    }
  }

  async function action(path: string, data?: object) {
    if (busy || pending.current || session !== getAuthSessionGeneration()) return;
    pending.current = true;
    setBusy(true);
    setFailure(false);
    setQueueChanged(false);
    try {
      await api.post(path, data);
      if (session !== getAuthSessionGeneration()) return;
      setEditing(undefined);
      setInterruption(undefined);
      setReason('');
      setConfirm(false);
      setText('');
      refresh(n => n + 1);
    } catch (error) {
      if (session !== getAuthSessionGeneration()) return;
      const status = (error as { response?: { status?: number } })?.response?.status;
      // Another operator may have claimed the final ticket or finished this
      // service. Read the station again without replaying a clinical action.
      // A version conflict in a form must leave the unsaved text in place.
      if (!editing && !interruption && (status === 404 || status === 409)) {
        setQueueChanged(true);
        refresh(n => n + 1);
        return;
      }
      setFailure(true);
      setBusy(false);
      setConfirm(false);
    } finally {
      pending.current = false;
    }
  }

  return <>
    {failure && <p role="alert">{t('imaging.error')}</p>}
    {queueChanged && !busy && !failure && !queueError && !editing && !interruption &&
      <p role="status">{t('nurse.notice_state_changed')}</p>}
    {interruption ? <div className="diagnostic-room__form">
      <strong>№{interruption.entry.number} · {interruption.entry.patient_name} {interruption.line?.name}</strong>
      <label>{t('imaging.interruptReason')}
        <Textarea value={reason} maxLength={200} minRows={2} readOnly={busy}
          onChange={event => setReason(event.target.value)} />
      </label>
      <p>{t(interruption.line ? 'imaging.attemptHint' : 'imaging.entryHint')}</p>
      <div className="diagnostic-room__row">
        <Button variant="danger" disabled={busy || !reason.trim()} onClick={() => void action(
          interruption.line
            ? '/diagnostics/executions/' + interruption.line.in_progress_execution_id + '/incomplete'
            : url + '/entries/' + interruption.entry.id + '/incomplete',
          { reason: reason.trim() },
        )}>{t(interruption.line ? 'imaging.interrupt' : 'imaging.endIncomplete')}</Button>
        <Button variant="outline" disabled={busy} onClick={() => guard.guardRouteLeave(() => {
          setInterruption(undefined);
          setReason('');
        })}>{t('imaging.back')}</Button>
      </div>
    </div> : editing ? <div className="diagnostic-room__form">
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
          else guard.guardRouteLeave(() => { setEditing(undefined); setText(''); refresh(n => n + 1); });
        }}>{t('imaging.back')}</Button>
      </div>
    </div> : <>
      <div className="diagnostic-room__row">
        <Button disabled={busy} variant="outline" onClick={() => {
          setQueueChanged(false);
          refresh(n => n + 1);
        }}>{t('imaging.update')}</Button>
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
              <div key={line.visit_service_id} className="diagnostic-room__row">
                <Button disabled={busy} onClick={() =>
                line.in_progress_execution_id ?
                  void action('/diagnostics/executions/' + line.in_progress_execution_id + '/complete')
                  : void action(url + '/executions', { queue_entry_id: entry.id, visit_service_id: line.visit_service_id })
              }>{t(line.in_progress_execution_id ? 'imaging.complete' : 'imaging.perform')} · {line.name}</Button>
                {line.in_progress_execution_id != null && (
                  <Button variant="outline" disabled={busy} onClick={() => setInterruption({ entry, line })}>
                    {t('imaging.interrupt')} · {line.name}
                  </Button>
                )}
              </div>)}
          {(entry.status === 'called' || !entry.services.some(line => line.in_progress_execution_id != null)) && (
            <Button variant="outline" disabled={busy} onClick={() => setInterruption({ entry })}>
              {t('imaging.endIncomplete')}
            </Button>
          )}
        </div>)}
      <strong>{t('imaging.studies')}</strong>
      {!busy && !failure && !studies.length && <span>{t('imaging.empty')}</span>}
      {studies.map(study => <div key={study.execution_id} className="diagnostic-room__row">
        <span>{study.patient_name} #{study.patient_id} · {study.service_name} · {t('imaging.visit')} #{study.visit_id}</span>
        <Button variant={study.version ? 'outline' : 'primary'} disabled={busy} onClick={() => {
          setEditing(study); setText(study.conclusion ?? ''); setConfirm(false);
        }}>{study.version ? t('imaging.amend') + ' · v' + study.version : t('imaging.conclusion')}</Button>
      </div>)}
      {cursor && <Button disabled={busy} variant="outline" onClick={() => void loadMore()}>
        {t('doctor.diagnostic_more')}
      </Button>}
    </>}
  </>;
}
