import { useRef, useState } from 'react';
import { api } from '../../../api/client';
import { createRegistrarCart } from '../../../api/patients';
import { Button, Modal } from '../../../components/ui/macos';
import { createIdempotencyKey } from '../../../components/wizard/wizardUtils';

interface Referral {
  id: number;
  patient_id: number;
  patient_name: string;
  source_visit_id: number;
  service_id: number;
  service_name: string;
  queue_tag: string;
  visit_date: string;
  price: string;
  currency: string;
}

interface Confirmation {
  referral: Referral;
  token: string;
  total: string;
  key: string;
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

  const preview = async (referral: Referral) => {
    const current = ++generation.current;
    setBusy(true);
    setError(null);
    setTicket(null);
    try {
      const { data } = await api.post('/registrar/cart/quote', {
        items: [{ service_id: referral.service_id, quantity: 1 }],
        pricing_mode: 'cart', discount_mode: 'none', all_free: false,
      });
      if (current !== generation.current) return;
      const item = data?.items?.[0];
      const total = String(data?.total_amount);
      if (data?.items?.length !== 1 || item?.service_id !== referral.service_id ||
          item.quantity !== 1 || item.service_name !== referral.service_name ||
          data.currency !== referral.currency || data.approval_status !== 'approved' ||
          typeof data.quote_token !== 'string' || !data.quote_token.trim() ||
          !/^\d+(\.\d{1,2})?$/.test(total) || Number(total) <= 0 ||
          Number(item.final_price) !== Number(total)) {
        setError('price');
        return;
      }
      setConfirmation({ referral, token: data.quote_token, total, key: createIdempotencyKey() });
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
    const { referral, token, key } = confirmation;
    try {
      const result = await createRegistrarCart({
        patient_id: referral.patient_id,
        diagnostic_referral_id: referral.id,
        today_only: true,
        quote_token: token,
        visits: [{
          visit_date: referral.visit_date,
          department: referral.queue_tag,
          services: [{ service_id: referral.service_id, quantity: 1 }],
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
          <span>{confirmation.referral.service_name} · {confirmation.referral.visit_date}</span>
          <span>{t('registrarPanel.referrals_source')} № {confirmation.referral.source_visit_id}</span>
          <strong>{confirmation.total} {confirmation.referral.currency}</strong>
          <Button variant="primary" onClick={confirm} disabled={disabled || busy}>
            {error === 'uncertain' ? t('registrarPanel.ds_retry') : t('registrarPanel.referrals_confirm')}
          </Button>
          {error !== 'uncertain' && <Button onClick={refresh} disabled={busy}>
            {t('registrarPanel.referrals_back')}
          </Button>}
        </> : <>
          {!busy && !error && pending.length === 0 && <p>{t('registrarPanel.referrals_empty')}</p>}
          {!busy && !error && pending.map((row) => (
            <Button key={row.id} onClick={() => preview(row)} disabled={disabled}>
              {row.patient_name} · #{row.patient_id} · {row.service_name} · {row.price} {row.currency}
            </Button>
          ))}
          <Button disabled={busy} onClick={refresh}>{t('registrarPanel.referrals_refresh')}</Button>
        </>}
      </div>
    </Modal>}
  </>;
}
