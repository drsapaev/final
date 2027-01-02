import { type ReactNode, useEffect, useRef, useState } from 'react';
import { forceRefreshToken, getAuthSessionGeneration, getToken } from '../../api/client';
import { getTokenExpiryMs } from '../../hooks/useSessionTimeoutWarning';
import { useTranslation } from '../../i18n/useTranslation';

interface SessionWarningActionsProps {
  onRenewed: () => void;
  children: (actions: { pending: boolean; extend: () => void }) => ReactNode;
}

/** Keep the current form mounted while an explicit extension is being verified. */
export default function SessionWarningActions({ onRenewed, children }: SessionWarningActionsProps) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<'idle' | 'pending' | 'failed'>('idle');
  const mounted = useRef(false);
  const inFlight = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const extend = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setStatus('pending');
    let renewed = false;
    try {
      // A login replacement must never count as extending this operator's session.
      const generation = getAuthSessionGeneration();
      const previous = getToken();
      const previousExpiry = previous ? getTokenExpiryMs(previous) : null;
      if (previousExpiry !== null) {
        const next = await forceRefreshToken();
        renewed = !!next && next !== previous && next === getToken()
          && generation === getAuthSessionGeneration()
          && (getTokenExpiryMs(next) ?? 0) > Math.max(previousExpiry, Date.now());
      }
    } catch {
      // Leave the warning and the current input available for recovery.
    } finally {
      inFlight.current = false;
    }
    if (!mounted.current) return;
    setStatus(renewed ? 'idle' : 'failed');
    if (renewed) onRenewed();
  };

  return (
    <>
      {status === 'failed' && <p role="alert">{t('common.session_extension_failed')}</p>}
      {children({ pending: status === 'pending', extend })}
    </>
  );
}
