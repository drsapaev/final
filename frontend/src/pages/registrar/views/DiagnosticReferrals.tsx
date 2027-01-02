import { useRef, useState } from 'react';
import { api } from '../../../api/client';
import { createRegistrarCart } from '../../../api/patients';
import { Button, Modal } from '../../../components/ui/macos';
import { createIdempotencyKey } from '../../../components/wizard/wizardUtils';

interface Referral {
  id: number;
  repeat_of_id?: number | null;
  patient_id: number;
  patient_name: string;
  source_visit_id: number;
  service_id: number;
  service_name: string;
  queue_tag: string;
  queue_resource_id: number;
  unavailable_reason?: 'service' | 'room' | 'release' | 'active_ticket' | null;
  visit_date: string;
  price: string;
  currency: string;
}

interface Confirmation {
  referral: Referral;
  additional: Referral[];
  prices: Record<number, string>;
  token: string;
  total: string;
  key: string;
}

function compatible(first: Referral, candidate: Referral) {
  return first.id !== candidate.id && first.service_id !== candidate.service_id && !candidate.unavailable_reason &&
    ['lab', 'laboratory'].includes(first.queue_tag) && first.queue_tag === candidate.queue_tag &&
    first.queue_resource_id > 0 && first.queue_resource_id === candidate.queue_resource_id &&
    first.patient_id === candidate.patient_id && first.source_visit_id === candidate.source_visit_id &&
    first.currency === candidate.currency && first.visit_date === candidate.visit_date;
}

function cartLines(referral: Referral, additional: Referral[]) {
  return [referral, ...additional].map(row => ({ service_id: row.service_id, quantity: 1 }));
}

function cents(value: unknown) {
  const raw = String(value);
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) return NaN;
  const [whole, part = ''] = raw.split('.');
  const amount = Number(whole + part.padEnd(2, '0'));
  return Number.isSafeInteger(amount) && amount > 0 ? amount : NaN;
}

type Ticket = { number: number; queue_tag: string; queue_cabinet?: string };
type Props = {
  disabled: boolean;
  onRegistered?: () => void;
  t: (key: string, options?: Record<string, unknown>) => string;
};

// The cart owns invoice creation and ticket allocation. A referral is only a
// proposal until a registrar has explicitly confirmed its current quote.
export default function DiagnosticReferrals({ disabled, onRegistered, t }: Props) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<Referral[]>([]);
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [error, setError] = useState<'load' | 'price' | 'changed' | 'uncertain' | null>(null);
  const submitting = useRef(false);
  const generation = useRef(0);
  const repeatLabel = (row: Referral) => row.repeat_of_id == null ? '' :
    ` · ${t('doctor.repeat_referral')} №${row.id} · ${t('doctor.repeat_of')} №${row.repeat_of_id}`;

  const refresh = async () => {
    const current = ++generation.current;
    setOpen(true);
    setPending([]);
    setError(null);
    setBusy(true);
    setConfirmation(null);
    try {
      const { data } = await api.get<Referral[]>('/diagnostics/pending');
      if (!Array.isArray(data)) throw new Error('Invalid referral list');
      if (current === generation.current) setPending(data);
    } catch {
      if (current === generation.current) setError('load');
    } finally {
      if (current === generation.current) setBusy(false);
    }
  };

  const preview = async (referral: Referral, additional: Referral[] = []) => {
    if (referral.unavailable_reason || additional.some(row => !compatible(referral, row))) return;
    const requested = [referral, ...additional];
    const current = ++generation.current;
    setBusy(true);
    setError(null);
    setTicket(null);
    try {
      const { data } = await api.post('/registrar/cart/quote', {
        items: cartLines(referral, additional),
        pricing_mode: 'cart', discount_mode: 'none', all_free: false,
      });
      if (current !== generation.current) return;
      const lines = Array.isArray(data?.items) ? data.items : [];
      const quoted = requested.map(row => lines.find((item: { service_id: number }) => item.service_id === row.service_id));
      const total = String(data?.total_amount);
      if (lines.length !== requested.length ||
          quoted.some((item, index) => item?.quantity !== 1 || item.service_name !== requested[index].service_name) ||
          data.currency !== referral.currency || data.approval_status !== 'approved' ||
          typeof data.quote_token !== 'string' || !data.quote_token.trim() ||
          quoted.reduce((sum, item) => sum + cents(item.final_price), 0) !== cents(total)) {
        setError('price');
        return;
      }
      const prices = Object.fromEntries(requested.map((row, index) => [row.id, String(quoted[index].final_price)]));
      setConfirmation({ referral, additional, prices, token: data.quote_token, total, key: createIdempotencyKey() });
    } catch {
      if (current === generation.current) setError('price');
    } finally {
      if (current === generation.current) setBusy(false);
    }
  };

  const confirm = async () => {
    if (!confirmation || submitting.current || disabled) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    const { referral, additional, token, key } = confirmation;
    try {
      const result = await createRegistrarCart({
        patient_id: referral.patient_id,
        diagnostic_referral_id: referral.id,
        ...(additional.length ? { additional_diagnostic_referral_ids: additional.map(row => row.id) } : {}),
        today_only: true,
        quote_token: token,
        visits: [{
          visit_date: referral.visit_date,
          department: referral.queue_tag,
          services: cartLines(referral, additional),
        }],
      }, { idempotencyKey: key });
      const visits = result.visit_ids;
      const tickets = result.queue_numbers as Record<number, Ticket[]> | undefined;
      const assigned = Array.isArray(visits) && visits.length === 1 ? tickets?.[visits[0]] : null;
      if (result.success !== true || assigned?.length !== 1 ||
          assigned[0].queue_tag !== referral.queue_tag || !Number.isSafeInteger(assigned[0].number) ||
          assigned[0].number < 1) {
        setError('uncertain');
        return;
      }
      setTicket(assigned[0]);
    } catch (cause) {
      const status = (cause as { response?: { status?: number } })?.response?.status;
      if (status === 409 || status === 422) {
        setConfirmation(null);
        setPending([]);
        setError('changed');
      } else {
        // A lost response must be retried with exactly the same payload and key.
        setError('uncertain');
      }
      return;
    } finally {
      submitting.current = false;
      setBusy(false);
    }
    void refresh();
    onRegistered?.();
  };

  const close = () => {
    if (submitting.current) return;
    generation.current++;
    setOpen(false);
    setTicket(null);
    setPending([]);
    setBusy(false);
    if (error !== 'uncertain') setConfirmation(null);
  };

  // A closed dialog discards the worklist. An uncertain retry still owns
  // the exact submitted lines and must show their original quoted prices.
  const additionalLines = !confirmation ? [] : error === 'uncertain'
    ? confirmation.additional
    : pending.filter(row => compatible(confirmation.referral, row));

  return <>
    <Button variant="secondary" disabled={disabled}
      onClick={() => confirmation && error === 'uncertain' ? setOpen(true) : void refresh()}>
      {t('registrarPanel.referrals_title')}
    </Button>
    {open && <Modal isOpen title={t('registrarPanel.referrals_title')}
      onClose={submitting.current ? undefined : close}
      closeOnBackdrop={!submitting.current} closeOnEscape={!submitting.current}>
      <div className="flex flex-col gap-3">
        {ticket && <div role="status" className="registrar-workflow-title">
          {t('registrarPanel.referrals_ticket')} № {ticket.number}
          {ticket.queue_cabinet && ` · ${t('registrarPanel.referrals_room')} ${ticket.queue_cabinet}`}
        </div>}
        {busy && <div role="status">{t('registrarPanel.loading')}</div>}
        {error && <div role="alert">{t(`registrarPanel.referrals_${error}`)}</div>}
        {confirmation ? <>
          <strong>{confirmation.referral.patient_name} · #{confirmation.referral.patient_id}</strong>
          <span>{confirmation.referral.service_name} · {confirmation.referral.visit_date}
            {confirmation.additional.length > 0 && ` · ${confirmation.prices[confirmation.referral.id]} ${confirmation.referral.currency}`}
          </span>
          <span>{t('registrarPanel.referrals_source')} № {confirmation.referral.source_visit_id}{repeatLabel(confirmation.referral)}</span>
          {additionalLines.length > 0 && (
            <fieldset className="flex flex-col gap-2" disabled={busy || disabled || error === 'uncertain'}>
              <legend>{t('registrarPanel.referrals_together')}</legend>
              {additionalLines.map(row => {
                const selected = confirmation.additional.some(item => item.id === row.id);
                const label = `${row.service_name} · ${confirmation.prices[row.id] ?? row.price} ${row.currency}${repeatLabel(row)}`;
                return <label key={row.id} className="flex items-center gap-2">
                  <input type="checkbox" aria-label={label} checked={selected} onChange={() => void preview(
                    confirmation.referral,
                    selected ? confirmation.additional.filter(item => item.id !== row.id) : [...confirmation.additional, row]
                  )} />
                  {label}
                </label>;
              })}
            </fieldset>
          )}
          <strong>{confirmation.total} {confirmation.referral.currency}</strong>
          <Button variant="primary" onClick={confirm} disabled={disabled || busy || error === 'price'}>
            {error === 'uncertain' ? t('registrarPanel.ds_retry') : t('registrarPanel.referrals_confirm')}
          </Button>
          {error !== 'uncertain' && <Button onClick={refresh} disabled={busy}>
            {t('registrarPanel.referrals_back')}
          </Button>}
        </> : <>
          {!busy && !error && pending.length === 0 && <p>{t('registrarPanel.referrals_empty')}</p>}
          {!busy && !error && pending.map((row) => (
            <div key={row.id}>
              <Button onClick={() => preview(row)} disabled={disabled || Boolean(row.unavailable_reason)}>
                {row.patient_name} · #{row.patient_id} · {row.service_name} · {row.price} {row.currency}{repeatLabel(row)}
              </Button>
              {row.unavailable_reason && <p role="status">
                {t(`registrarPanel.referrals_blocked_${row.unavailable_reason}`)}
              </p>}
            </div>
          ))}
          <Button disabled={busy} onClick={refresh}>{t('registrarPanel.referrals_refresh')}</Button>
        </>}
      </div>
    </Modal>}
  </>;
}
