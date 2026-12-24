import { useEffect, useId, useRef, useState } from 'react';
import { Printer, QrCode } from 'lucide-react';
import { createMorningPoster, type MorningPoster } from '../../api/queue';
import { useTranslation } from '../../i18n/useTranslation';
import ModernDialog from '../dialogs/ModernDialog';
import { Button, Input } from '../ui/macos';
import './MorningQueuePrint.css';

const clinicDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Tashkent', year: 'numeric', month: '2-digit', day: '2-digit',
});
const today = () => clinicDate.format(new Date());

type DoctorOption = { id: string | number; label: string };
type Props = { doctor?: DoctorOption };

export default function MorningQueuePrint({ doctor }: Props) {
  const { t } = useTranslation();
  const fieldId = useId();
  const [minimum, setMinimum] = useState(today);
  const [day, setDay] = useState(minimum);
  useEffect(() => {
    const refresh = () => setMinimum(today());
    const timer = window.setInterval(refresh, 30000);
    window.addEventListener('focus', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, []);
  return (
    <section className="mqm-morning" aria-label={t('misc.mqm_morning')}>
      <div className="mqm-morning-intro">
        <h4><QrCode size={18} aria-hidden="true" />{t('misc.mqm_morning')}</h4>
        <p>{t('misc.mqm_morning_hours')}</p>
      </div>
      <div className="mqm-input-group">
        <label htmlFor={fieldId} className="mqm-label">{t('misc.mqm_morning_day')}</label>
        <Input id={fieldId} type="date" min={minimum} value={day}
          onChange={(event) => setDay(event.target.value)} />
      </div>
      {/* Discard a pending request or preview when the selected queue or day changes. */}
      <PosterActions key={JSON.stringify([day, minimum, doctor?.id])}
        day={day} doctor={doctor} validDay={day >= minimum && /^\d{4}-\d{2}-\d{2}$/.test(day)} />
    </section>
  );
}

function PosterActions({ day, doctor, validDay }: Props & { day: string; validDay: boolean }) {
  const { t } = useTranslation();
  const [poster, setPoster] = useState<MorningPoster | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const id = Number(doctor?.id);
  const label = poster?.scope === 'doctor' ? doctor?.label : t('misc.mqm_clinic_qr');
  const date = day.split('-').reverse().join('.');
  const hours = t('misc.mqm_morning_hours');
  const instruction = t('misc.mqm_morning_scan');

  const prepare = async (scope: 'clinic' | 'doctor') => {
    setBusy(true);
    setError(false);
    try {
      setPoster(await createMorningPoster({
        target_date: day, scope, ...(scope === 'doctor' ? { specialist_id: id } : {}),
      }));
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };

  // Build an isolated sheet. Never print or clone the registrar page or its rows.
  const print = () => {
    const sheet = frame.current?.contentDocument;
    if (!poster || !sheet || !sheet.defaultView || day < today()) {
      setError(true);
      return;
    }
    setError(false);
    setBusy(true);
    const content = sheet.createElement('main');
    content.style.cssText = 'text-align:center;font:18pt/1.4 Arial,sans-serif;color:black;padding:12mm 0';
    const title = sheet.createElement('h1');
    title.textContent = date;
    const queue = sheet.createElement('strong');
    queue.textContent = label ?? '';
    const schedule = sheet.createElement('p');
    schedule.textContent = hours;
    const qr = sheet.createElement('img');
    qr.style.cssText = 'width:100mm;max-width:90%;height:auto';
    const caption = sheet.createElement('p');
    caption.textContent = instruction;
    content.append(title, queue, schedule, qr, caption);
    sheet.body.replaceChildren(content);
    qr.onerror = () => { setError(true); setBusy(false); };
    qr.onload = () => {
      if (sheet !== frame.current?.contentDocument) return;
      try {
        sheet.defaultView?.print();
      } catch {
        setError(true);
      } finally {
        setBusy(false);
      }
    };
    qr.src = poster.qr_code_base64;
  };

  const failure = <p role="alert" className="mqm-morning-error">{t('misc.mqm_morning_error')}</p>;
  return (
    <>
      <div className="mqm-morning-actions" aria-busy={busy}>
        <Button type="button" variant="primary" onClick={() => prepare('clinic')}
          disabled={!validDay || busy}>
          {t('misc.mqm_morning_clinic')}
        </Button>
        <Button type="button" variant="outline" onClick={() => prepare('doctor')}
          title={doctor?.label ?? t('misc.mqm_select_doctor')}
          disabled={!validDay || busy || !Number.isSafeInteger(id) || id <= 0}>
          {t('misc.mqm_morning_doctor')}
        </Button>
      </div>
      {!validDay && <p className="mqm-morning-error" role="alert">{t('misc.mqm_morning_invalid')}</p>}
      {error && !poster && failure}
      {poster && (
        <ModernDialog isOpen onClose={() => { setPoster(null); setError(false); }}
          title={t('misc.mqm_morning')} maxWidth="32rem" maxHeight="calc(100dvh - 2rem)">
          <div className="mqm-morning-preview">
            <strong>{date}</strong>
            <b>{label}</b>
            <p>{hours}</p>
            <img alt={t('misc.mqm_morning')} src={poster.qr_code_base64} />
            <p>{instruction}</p>
            {error && failure}
            <Button type="button" variant="primary" disabled={busy} onClick={print}>
              <Printer size={16} aria-hidden="true" />{t('misc.mqm_morning_print')}
            </Button>
            <iframe title={t('misc.mqm_morning_print')} ref={frame} tabIndex={-1}
              aria-hidden="true" className="mqm-morning-frame" />
          </div>
        </ModernDialog>
      )}
    </>
  );
}
