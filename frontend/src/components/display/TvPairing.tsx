import { useEffect, useState } from 'react';
import { checkApproval, requestCode } from '../../api/displayPairing';
import { useTranslation } from '../../i18n/useTranslation';

export default function TvPairing({ onPaired }: { onPaired: (board: string) => void }) {
  const { t } = useTranslation();
  const [cycle, setCycle] = useState(0);
  const [code, setCode] = useState('');
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    let clock: ReturnType<typeof setInterval>;
    let deadline = 0;
    let finalRetry = false;
    setCode('');
    setError(false);

    function restart() {
      if (!signal.aborted) setCycle((value) => value + 1);
    }

    // Only one poll can consume the approval. Never abort it just because
    // the code timed out while the server was preparing the response.
    function schedulePoll() {
      const remaining = Math.max(0, deadline - Date.now());
      timer = setTimeout(poll, Math.min(3000, remaining));
    }

    async function poll() {
      const finalPoll = Date.now() >= deadline;
      try {
        const board = await checkApproval(signal);
        if (signal.aborted) return;
        if (board) {
          clearInterval(clock);
          setCode('');
          onPaired(board);
          return;
        }
        setError(false);
      } catch (reason) {
        if (signal.aborted) return;
        const status = (reason as { response?: { status?: number } }).response?.status;
        if (status === 410 || status === 422) {
          setCode('');
          if (finalPoll) return restart();
          setError(true);
          timer = setTimeout(restart, Math.max(0, deadline - Date.now()));
          return;
        }
        setError(true);
      }
      if (!finalPoll) schedulePoll();
      else if (!finalRetry) {
        // An approval may still be finishing, or the last request failed.
        finalRetry = true;
        timer = setTimeout(poll, 1000);
      } else restart();
    }

    async function start() {
      try {
        const challenge = await requestCode(signal);
        if (signal.aborted) return;
        deadline = Date.now() + challenge.expires_in * 1000;
        setCode(challenge.verification_code);
        setSeconds(challenge.expires_in);
        clock = setInterval(() => {
          const left = Math.ceil((deadline - Date.now()) / 1000);
          if (left <= 0) {
            clearInterval(clock);
            setCode('');
          } else setSeconds(left);
        }, 1000);
        schedulePoll();
      } catch {
        if (signal.aborted) return;
        setError(true);
        timer = setTimeout(restart, 15000);
      }
    }
    // Defer the mutating request past React's development mount/cleanup cycle.
    timer = setTimeout(start, 0);
    return () => {
      controller.abort();
      clearTimeout(timer);
      clearInterval(clock);
    };
  }, [cycle, onPaired]);

  return (
    <main className="display-device-provisioning">
      <section className="display-device-provisioning__card tv-pairing">
        <h1>{t('admin2.tv_title')}</h1>
        <p>{t('admin2.tv_instruction')}</p>
        {code && <>
          <strong className="tv-pairing-code" dir="ltr">{code.slice(0, 3)} {code.slice(3)}</strong>
          <p>{t('admin2.tv_time')} {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</p>
        </>}
        {error && <p role="alert">{t('admin2.tv_error')}</p>}
        {!code && !error && <p role="status">{t('admin2.db_loading')}</p>}
        {error && !code && <button type="button" className="display-device-provisioning__submit"
          onClick={() => setCycle((value) => value + 1)}>{t('admin2.db_refresh')}</button>}
      </section>
    </main>
  );
}
