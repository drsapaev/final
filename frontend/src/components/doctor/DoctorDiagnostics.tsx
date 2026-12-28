import { useEffect, useRef, useState } from 'react';
import { api, getAuthSessionGeneration } from '../../api/client';
import { useTranslation } from '../../i18n/useTranslation';
import { formatRegistrarDateTime } from '../../utils/dateUtils';
import LabCriticalAcknowledgement from '../laboratory/LabCriticalAcknowledgement';
import { getLabOperationsLabels } from '../laboratory/labOperationsLabels';
import { Button } from '../ui/macos';
import type { QueueVisitTarget } from './queueVisitIdentity';
import './DiagnosticRoom.css';

type StudyServiceDto = { id: number; name: string; price?: string | number | null; currency?: string | null };
// An appointment or a direct link can open a verified chart without a queue ticket.
type VisitTarget = Omit<QueueVisitTarget, 'entryId'> & { entryId?: number };
type Result = {
  id: number; lab_report_id?: number | null; source_visit_id: number; patient_id: number; patient_name: string;
  service_name: string; conclusion: string; signed_at: string; version: number; acknowledged: boolean;
};

const validId = (id: unknown) => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
const hasText = (value: unknown) => typeof value === 'string' && Boolean(value.trim());

function isResult(item: Result, target?: VisitTarget): boolean {
  return Boolean(item) && validId(item.id) && validId(item.version) && validId(item.patient_id)
    && (item.lab_report_id == null || item.lab_report_id === item.version)
    && validId(item.source_visit_id) && hasText(item.patient_name) && hasText(item.service_name)
    && hasText(item.conclusion) && hasText(item.signed_at) && typeof item.acknowledged === 'boolean'
    && (!target || (item.patient_id === target.patientId && item.source_visit_id === target.visitId));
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
  const [services, setServices] = useState<StudyServiceDto[]>([]);
  const [serviceId, setServiceId] = useState('');
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [notice, setNotice] = useState<'created' | 'confirmed' | 'unconfirmed' | 'reviewFailed' | null>(null);
  const [refresh, setRefresh] = useState(0);
  const submitted = useRef(false);
  const mounted = useRef(false);
  const allowReferral = Boolean(target && !target.completed && canRefer);
  const selected = services.find(item => String(item.id) === serviceId);
  const current = () => mounted.current && getAuthSessionGeneration() === session;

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
    const path = tab === 'services' ? '/diagnostics/services'
      : target ? `/diagnostics/visits/${target.visitId}/results` : '/diagnostics/inbox';
    const active = () => !signal.aborted && getAuthSessionGeneration() === session;
    setLoading(true);
    setFailed(false);
    setServiceId('');
    setServices([]);
    setResults([]);
    void api.get(path, { signal }).then(({ data }) => {
      if (!active()) return;
      if (!Array.isArray(data)) throw new Error('invalid list');
      if (tab === 'services') {
        if (!data.every(item => item && validId(item.id) && hasText(item.name))) throw new Error('invalid service');
        setServices(data);
      } else {
        if (!data.every(item => isResult(item, target))) throw new Error('unexpected result');
        setResults(data);
      }
    }).catch(() => {
      if (active()) setFailed(true);
    }).finally(() => {
      if (active()) setLoading(false);
    });
    return () => controller.abort();
  }, [tab, refresh, session, target, allowReferral]);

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
          onClick={() => setRefresh(count => count + 1)}>{t('common.refresh')}</Button>}
      </div>
      {notice && <p role={notice === 'created' || notice === 'confirmed' ? 'status' : 'alert'}>
        {notice === 'confirmed' ? t('doctor.diagnostic_confirmed')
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
            results.length ? results.map(item => (
              <article key={`${item.id}:${item.version}`} className="doctor-diagnostics__result">
                <h3 className="font-semibold">{item.service_name} · {item.patient_name} (#{item.patient_id})</h3>
                <p>{t('doctor.diagnostic_visit')} №{item.source_visit_id} · {t('emr_workspace.version', { version: item.version })}
                  {' · '}<time dateTime={item.signed_at}>{formatRegistrarDateTime(item.signed_at)}</time></p>
                <p className="my-2 whitespace-pre-wrap break-words">{item.conclusion}</p>
                {item.lab_report_id != null && (
                  <LabCriticalAcknowledgement
                    visitId={item.source_visit_id}
                    reportIds={[item.lab_report_id]}
                    reportsReady
                    refresh={refresh}
                    labels={getLabOperationsLabels(language)}
                  />
                )}
                {item.acknowledged ? <span>{t('doctor.diagnostic_reviewed')}</span>
                  : <Button type="button" variant="outline" disabled={pending}
                    onClick={() => void acknowledge(item)}>{t('doctor.diagnostic_review')}</Button>}
              </article>
            )) : <p>{t('doctor.diagnostic_empty')}</p>
          ))}
    </section>
  );
}
