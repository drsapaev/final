import { useEffect, useRef, useState } from 'react';
import { api, getAuthSessionGeneration } from '../../api/client';
import { useTranslation } from '../../i18n/useTranslation';
import { formatRegistrarDateTime } from '../../utils/dateUtils';
import { LabCriticalBatch } from '../laboratory/LabCriticalAcknowledgement';
import { getLabOperationsLabels } from '../laboratory/labOperationsLabels';
import { Button, Modal, Textarea } from '../ui/macos';
import type { QueueVisitTarget } from './queueVisitIdentity';
import './DiagnosticRoom.css';

type StudyServiceDto = { id: number; name: string; price?: string | number | null; currency?: string | null };
// An appointment or a direct link can open a verified chart without a queue ticket.
type VisitTarget = Omit<QueueVisitTarget, 'entryId'> & { entryId?: number };
type Result = {
  next_cursor?: string | null;
  id: number; lab_report_id?: number | null; source_visit_id: number; patient_id: number; patient_name: string;
  service_name: string; conclusion: string; signed_at: string; version: number; acknowledged: boolean;
  visit_id: number; repeat_of_id?: number | null; repeat_version?: number | null;
  repeat_reason?: string | null; next_referral_id?: number | null; can_repeat?: boolean;
};

type Repeat = { item: Result; key: string; reason: string; uncertain: boolean };

// Keep a single UUID through network retries. Non-HTTPS clinic workstations
// may have getRandomValues but not randomUUID.
function repeatKey() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes, (b, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + b.toString(16).padStart(2, '0')).join('');
}

const validId = (id: unknown) => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
const hasText = (value: unknown) => typeof value === 'string' && Boolean(value.trim());

function isResult(item: Result, target?: VisitTarget): boolean {
  return Boolean(item) && validId(item.id) && validId(item.version) && validId(item.patient_id)
    && (item.repeat_of_id == null || (validId(item.repeat_of_id) && item.repeat_of_id < item.id
      && validId(item.repeat_version) && hasText(item.repeat_reason)))
    && (item.next_referral_id == null || (validId(item.next_referral_id) && item.next_referral_id > item.id))
    && (item.lab_report_id == null || item.lab_report_id === item.version)
    && validId(item.source_visit_id) && hasText(item.patient_name) && hasText(item.service_name)
    && hasText(item.conclusion) && hasText(item.signed_at) && typeof item.acknowledged === 'boolean'
    && (!target || (item.patient_id === target.patientId && item.source_visit_id === target.visitId));
}

function mergeResults(previous: Result[], rows: Result[], target?: VisitTarget): Result[] {
  if (!Array.isArray(rows) || !rows.every(item => isResult(item, target))) throw new Error('unexpected result');
  const results = new Map<number, Result>();
  const patients = new Map<number, number>();
  const reports = new Map<number, Result>();
  for (const item of [...previous, ...rows]) {
    const seen = results.get(item.id);
    const patient = patients.get(item.source_visit_id);
    const report = item.lab_report_id != null ? reports.get(item.lab_report_id) : null;
    if ((patient != null && patient !== item.patient_id) || (report != null && (report.source_visit_id !== item.source_visit_id || report.visit_id !== item.visit_id)) ||
        (seen && (seen.version !== item.version || seen.source_visit_id !== item.source_visit_id))) {
      throw new Error('inconsistent report identity');
    }
    patients.set(item.source_visit_id, item.patient_id);
    if (item.lab_report_id != null) reports.set(item.lab_report_id, item);
    results.set(item.id, item);
  }
  return Array.from(results.values());
}

type Props = { target?: VisitTarget; canRefer?: boolean };

/** Mount a fresh request scope for every chart, session and inbox. */
export default function DoctorDiagnostics({ target, canRefer }: Props) {
  const session = getAuthSessionGeneration();
  const scope = target ? [target.entryId, target.visitId, target.patientId].join('-') : 'inbox';
  return <DiagnosticControls key={`${session}:${scope}`} session={session} target={target} canRefer={canRefer} />;
}

function DiagnosticControls({ session, target, canRefer }: Props & { session: number }) {
  const { t, language } = useTranslation();
  const [tab, setTab] = useState<'results' | 'services' | null>(null);
  const [results, setResults] = useState<Result[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [moreError, setMoreError] = useState(false);
  const [moreBusy, setMoreBusy] = useState(false);
  const nextRequest = useRef<AbortController | null>(null);
  const resultPath = target ? `/diagnostics/visits/${target.visitId}/results` : '/diagnostics/inbox';
  const [services, setServices] = useState<StudyServiceDto[]>([]);
  const [serviceId, setServiceId] = useState('');
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [notice, setNotice] = useState<'created' | 'confirmed' | 'unconfirmed' | 'reviewFailed' | 'repeatFailed' | null>(null);
  const [repeat, setRepeat] = useState<Repeat | null>(null);
  const [refresh, setRefresh] = useState(0);
  const submitted = useRef(false);
  const mounted = useRef(false);
  const allowReferral = Boolean(target && !target.completed && canRefer);
  const selected = services.find(item => String(item.id) === serviceId);
  const current = () => mounted.current && getAuthSessionGeneration() === session;

  // Multiple lines can point at the same signed report. Keep a single
  // clinical receipt beside that report, never beside a different visit.
  const firstLine = new Map<number, number>();
  for (const item of results) {
    if (item.lab_report_id != null && !firstLine.has(item.lab_report_id)) {
      firstLine.set(item.lab_report_id, item.id);
    }
  }

  const closeRepeat = () => {
    if (submitted.current) return;
    if (repeat?.uncertain) setRefresh(n => n + 1);
    setRepeat(null);
  };

  const submitRepeat = async () => {
    if (!repeat || !target || !allowReferral || !current() || submitted.current || !repeat.reason.trim()) return;
    const { item, key, reason } = repeat;
    if (!isResult(item, target) || item.can_repeat !== true || item.next_referral_id != null) return;
    submitted.current = true;
    setPending(true);
    try {
      const { data } = await api.post(`/diagnostics/referrals/${item.id}/repeat`, {
        source_visit_id: target.visitId,
        patient_id: target.patientId,
        expected_version: item.version,
        repeat_reason: reason.trim(),
        request_id: key,
        confirm: true,
      });
      if (!current()) return;
      if (!validId(data?.id) || data.id <= item.id || data.repeat_of_id !== item.id ||
          data.repeat_version !== item.version || !['pending', 'confirmed'].includes(data.status)) {
        throw new Error('invalid repeat receipt');
      }
      setRepeat(null);
      setNotice(data.status === 'confirmed' ? 'confirmed' : 'created');
      setRefresh(n => n + 1);
    } catch (cause) {
      if (!current()) return;
      const code = (cause as { response?: { status?: number } })?.response?.status;
      if (code && [400, 403, 404, 409, 422].includes(code)) {
        setRepeat(null);
        setNotice('repeatFailed');
        setRefresh(n => n + 1);
      } else {
        setRepeat({ ...repeat, uncertain: true });
      }
    } finally {
      submitted.current = false;
      if (current()) setPending(false);
    }
  };

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!tab) return;
    if (tab === 'services' && !allowReferral) {
      setTab(null);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const path = tab === 'services' ? '/diagnostics/services' : resultPath;
    const active = () => !signal.aborted && getAuthSessionGeneration() === session;
    setLoading(true);
    setFailed(false);
    setServiceId('');
    setServices([]);
    setResults([]);
    setCursor(null);
    setMoreBusy(false);
    setMoreError(false);
    void api.get(path, { signal }).then(({ data }) => {
      if (!active()) return;
      if (!Array.isArray(data)) throw new Error('invalid list');
      if (tab === 'services') {
        if (!data.every(item => item && validId(item.id) && hasText(item.name))) throw new Error('invalid service');
        setServices(data);
      } else {
        setResults(mergeResults([], data, target));
        setCursor(data.at(-1)?.next_cursor ?? null);
      }
    }).catch(() => {
      if (active()) setFailed(true);
    }).finally(() => {
      if (active()) setLoading(false);
    });
    return () => {
      controller.abort();
      nextRequest.current?.abort();
      nextRequest.current = null;
    };
  }, [tab, refresh, session, target, allowReferral, resultPath]);

  const loadMore = async () => {
    if (!current() || !cursor || nextRequest.current) return;
    const request = new AbortController();
    nextRequest.current = request;
    setMoreBusy(true);
    setMoreError(false);
    try {
      const { data } = await api.get<Result[]>(resultPath, { params: { cursor }, signal: request.signal });
      if (request.signal.aborted || !current()) return;
      const merged = mergeResults(results, data, target);
      const next = data.at(-1)?.next_cursor ?? null;
      if (next === cursor) throw new Error('repeated cursor');
      setResults(merged);
      setCursor(next);
    } catch {
      if (!request.signal.aborted && current()) setMoreError(true);
    } finally {
      if (nextRequest.current === request) {
        nextRequest.current = null;
        if (current()) setMoreBusy(false);
      }
    }
  };

  const refer = async () => {
    if (!target || !allowReferral || !selected || submitted.current || !current()) return;
    submitted.current = true;
    setPending(true);
    try {
      const { data } = await api.post('/diagnostics/referrals', {
        source_visit_id: target.visitId, service_id: selected.id,
      });
      if (!validId(data?.id) || !['pending', 'confirmed'].includes(data?.status)) throw new Error('unconfirmed referral');
      if (current()) setNotice(data.status === 'confirmed' ? 'confirmed' : 'created');
    } catch {
      if (current()) setNotice('unconfirmed');
    } finally {
      submitted.current = false;
      if (current()) {
        setPending(false);
        setTab(null);
      }
    }
  };

  const acknowledge = async (item: Result) => {
    if (submitted.current || !current() || item.acknowledged) return;
    submitted.current = true;
    setPending(true);
    setNotice(null);
    try {
      const { data } = await api.post(`/diagnostics/referrals/${item.id}/acknowledge`, { version: item.version });
      if (data?.version !== item.version) throw new Error('version changed');
    } catch {
      if (current()) setNotice('reviewFailed');
    } finally {
      submitted.current = false;
      if (current()) {
        setPending(false);
        // An amended report is a separate acknowledgement, even after a successful write.
        setRefresh(count => count + 1);
      }
    }
  };

  const toggle = (next: 'results' | 'services') => {
    setNotice(null);
    setTab(tab === next ? null : next);
  };
  return (
    <section className="doctor-diagnostics" aria-label={t('doctor.diagnostic_results')}>
      <div className="diagnostic-room__row">
        <Button type="button" variant={tab === 'results' ? 'primary' : 'outline'} disabled={pending} aria-expanded={tab === 'results'}
          onClick={() => toggle('results')}>{t('doctor.diagnostic_results')}</Button>
        {allowReferral && <Button type="button" variant={tab === 'services' ? 'primary' : 'outline'} disabled={pending} aria-expanded={tab === 'services'}
          onClick={() => toggle('services')}>{t('doctor.diagnostic_referral')}</Button>}
        {tab && <Button type="button" variant="ghost" disabled={pending || loading}
          onClick={() => {
            setNotice(null);
            setRefresh(count => count + 1);
          }}>{t('common.refresh')}</Button>}
      </div>
      {notice && <p role={notice === 'created' || notice === 'confirmed' ? 'status' : 'alert'}>
        {notice === 'repeatFailed' ? t('doctor.repeat_failed') : notice === 'confirmed'
          ? `${t('doctor.diagnostic_confirmed')} ${t('doctor.repeat_from_result')}`
          : notice === 'created' ? t('doctor.diagnostic_created') : notice === 'unconfirmed'
          ? t('doctor.diagnostic_uncertain') : t('doctor.diagnostic_review_error')}
      </p>}
      {tab && (loading ? <p role="status">{t('common.loading')}</p>
        : failed ? <p role="alert">{t('doctor.diagnostic_unavailable')}</p>
          : tab === 'services' && allowReferral ? (
            services.length ? <div className="flex flex-col items-start gap-2">
              <p>{t('doctor.diagnostic_visit')} №{target?.visitId} · {t('doctor.patient_default')} #{target?.patientId}</p>
              <label className="flex max-w-full flex-col gap-1">
                {t('doctor.diagnostic_select')}
                <select className="max-w-full rounded border p-2" value={serviceId} disabled={pending}
                  onChange={event => setServiceId(event.target.value)}>
                  <option value="">—</option>
                  {services.map(service => <option value={service.id} key={service.id}>
                    {service.name}{service.price != null ? ` · ${service.price} ${service.currency ?? ''}` : ''}
                  </option>)}
                </select>
              </label>
              <p>{t('doctor.diagnostic_terms')}</p>
              <Button type="button" disabled={!selected || pending} onClick={() => void refer()}>
                {t('doctor.diagnostic_submit')}
              </Button>
            </div> : <p>{t('doctor.diagnostic_no_services')}</p>
          ) : tab === 'results' && (
            results.length ? <>
              <LabCriticalBatch refresh={refresh} labels={getLabOperationsLabels(language)}
                visitIds={results.filter(item => item.lab_report_id != null).map(item => item.source_visit_id)}>
                {receipts => results.map(item => (
                  <article key={`${item.id}:${item.version}`} className="doctor-diagnostics__result">
                    <h3 className="font-semibold">{item.service_name} · {item.patient_name} (#{item.patient_id})</h3>
                    <p>{t('doctor.diagnostic_visit')} №{item.source_visit_id} · {t('emr_workspace.version', { version: item.version })}
                      {' · '}<time dateTime={item.signed_at}>{formatRegistrarDateTime(item.signed_at)}</time></p>
                    <p>{t('doctor.repeat_referral')} №{item.id}
                      {item.repeat_of_id != null && <> · {t('doctor.repeat_of')} №{item.repeat_of_id}
                        {' · '}{t('emr_workspace.version', { version: item.repeat_version })}</>}
                    </p>
                    {item.repeat_of_id != null && <p className="break-words">{t('doctor.repeat_reason')}: {item.repeat_reason}</p>}
                    <p className="my-2 whitespace-pre-wrap break-words">{item.conclusion}</p>
                    {item.lab_report_id != null && firstLine.get(item.lab_report_id) === item.id &&
                      receipts([item.lab_report_id])}
                    {item.acknowledged ? <span>{t('doctor.diagnostic_reviewed')}</span>
                      : <Button type="button" variant="outline" disabled={pending}
                        onClick={() => void acknowledge(item)}>{t('doctor.diagnostic_review')}</Button>}
                    {item.next_referral_id != null && <p>{t('doctor.repeat_ordered')} №{item.next_referral_id}</p>}
                    {allowReferral && item.can_repeat === true && item.next_referral_id == null &&
                      validId(item.visit_id) && item.visit_id !== item.source_visit_id && (
                      <Button type="button" variant="outline" disabled={pending} onClick={() => {
                        setNotice(null);
                        setRepeat({ item, reason: '', key: repeatKey(), uncertain: false });
                      }}>{t('doctor.repeat_action')}</Button>
                    )}
                  </article>
                ))}
              </LabCriticalBatch>
              {moreError && <p role="alert">{t('doctor.diagnostic_unavailable')}</p>}
              {cursor && <Button type="button" disabled={pending || moreBusy} onClick={() => void loadMore()}>
                {t(moreBusy ? 'common.loading' : 'doctor.diagnostic_more')}
              </Button>}
            </> : <p>{t('doctor.diagnostic_empty')}</p>
          ))}
      {repeat && allowReferral && <Modal isOpen title={t('doctor.repeat_action')}
        closeOnBackdrop={false} closeOnEscape={!pending}
        onClose={pending ? undefined : closeRepeat}>
        <div className="flex flex-col gap-3">
          <strong>{repeat.item.patient_name} (#{repeat.item.patient_id}) · {repeat.item.service_name}</strong>
          <p>{t('doctor.repeat_referral')} №{repeat.item.id} · {t('emr_workspace.version', { version: repeat.item.version })}
            {' · '}{formatRegistrarDateTime(repeat.item.signed_at)}</p>
          <p>{t('doctor.repeat_terms')}</p>
          <label>{t('doctor.repeat_reason')}
            <Textarea minRows={3} maxLength={500} required value={repeat.reason}
              readOnly={pending || repeat.uncertain} onChange={e => setRepeat({ ...repeat, reason: e.target.value })} />
          </label>
          {repeat.uncertain && <p role="alert">{t('doctor.repeat_uncertain')}</p>}
          <div className="diagnostic-room__row">
            <Button type="button" variant="primary" disabled={pending || !repeat.reason.trim()}
              onClick={() => void submitRepeat()}>
              {t(repeat.uncertain ? 'registrarPanel.ds_retry' : 'doctor.repeat_confirm')}
            </Button>
            <Button type="button" variant="outline" disabled={pending} onClick={closeRepeat}>{t('confirm.cancel')}</Button>
          </div>
        </div>
      </Modal>}
    </section>
  );
}
