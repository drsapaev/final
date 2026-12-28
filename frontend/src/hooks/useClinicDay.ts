import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import { getLocalDateString, REGISTRAR_TIME_ZONE } from '../utils/dateUtils';

interface ClinicDay {
  day: string;
  timezone: string;
  refresh_after_seconds: number;
}

/** The server computes both the current day and the delay to local midnight. */
export function useClinicDay() {
  const [clock, setClock] = useState<ClinicDay | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt(n => n + 1), []);

  useEffect(() => {
    let alive = true;
    let loading = false;
    let lastRefresh = 0;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      if (!alive || loading) return;
      loading = true;
      clearTimeout(timer);
      let delay = 60_000;
      try {
        const { data } = await api.get<ClinicDay>('/clinic/day');
        if (!alive) return;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(data.day) || !data.timezone ||
            !Number.isSafeInteger(data.refresh_after_seconds) || data.refresh_after_seconds < 1) {
          throw new Error('Invalid clinic day');
        }
        new Intl.DateTimeFormat('en', { timeZone: data.timezone }).format();
        setClock(data);
        setError(false);
        delay = data.refresh_after_seconds * 1000;
      } catch {
        if (alive) setError(true);
      } finally {
        loading = false;
        lastRefresh = Date.now();
        if (alive) timer = setTimeout(refresh, delay);
      }
    };
    const wake = () => {
      if (document.visibilityState !== 'hidden' && Date.now() - lastRefresh >= 5000) void refresh();
    };
    void refresh();
    window.addEventListener('focus', wake);
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      alive = false;
      clearTimeout(timer);
      window.removeEventListener('focus', wake);
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [attempt]);

  return {
    day: clock?.day ?? getLocalDateString(),
    timezone: clock?.timezone ?? REGISTRAR_TIME_ZONE,
    ready: clock !== null && !error,
    error,
    retry,
  };
}
