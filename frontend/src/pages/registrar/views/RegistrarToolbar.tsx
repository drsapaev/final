import { useEffect, useState } from 'react';
import { Button } from '../../../components/ui/macos';
import { useLocalStorage } from '../../../hooks/useLocalStorage';
import { useTranslation } from '../../../i18n/useTranslation';
import { REGISTRAR_STATUS_LABEL_KEYS } from '../registrarHelpers';
import type { useRegistrarNavigation } from '../useRegistrarNavigation';

type ToolbarOptions = Pick<ReturnType<typeof useRegistrarNavigation>,
  'currentView' | 'activeDoctorId' | 'searchParams' | 'setSearchParams' | 'searchQuery' | 'statusFilter' | 'navigate' | 'patientPrefillError' | 'retryPatientPrefill'> & {
    selectedDate: string;
    onNew: () => void;
  };

export function useRegistrarToolbar({
  currentView, activeDoctorId, searchParams, setSearchParams, searchQuery, statusFilter, selectedDate, navigate, onNew,
  patientPrefillError, retryPatientPrefill,
}: ToolbarOptions) {
  const { t: tI18n } = useTranslation();
  const filters = [
    ['', 'registrarPanel.allRows'], ['waiting', 'misc.eat_status_waiting'], ['called', 'misc.eat_status_called'],
    ['in_progress', 'misc.eat_status_in_progress'], ['due', 'registrarPanel.due'],
    ['partial', 'admin2.bill_status_partially_paid'], ['done', 'misc.eat_status_done'],
  ];
  const statusFilterLabel = statusFilter ? tI18n(filters.find(([key]) => key === statusFilter)?.[1]
    ?? 'registrarPanel.' + (REGISTRAR_STATUS_LABEL_KEYS[statusFilter as keyof typeof REGISTRAR_STATUS_LABEL_KEYS] || statusFilter)) : null;
  const [patientSearch, setPatientSearch] = useState('');
  const linkedId = searchParams.get('action') === 'new' ? null : searchParams.get('patientId');
  useEffect(() => {
    if (linkedId !== null) setPatientSearch('');
  }, [linkedId]);
  const appliedSearch = linkedId ?? (patientSearch.trim().toLowerCase() || searchQuery);
  const [mode, setMode] = useLocalStorage('registrar.classic', 0);
  const classic = mode === 1;
  const [offline, setOffline] = useState(!navigator.onLine);
  useEffect(() => {
    const sync = () => setOffline(!navigator.onLine);
    window.addEventListener('offline', sync);
    window.addEventListener('online', sync);
    return () => {
      window.removeEventListener('offline', sync);
      window.removeEventListener('online', sync);
    };
  }, []);
  const changeFilter = (key: string, value: string) => {
    const params = new URLSearchParams(searchParams);
    if (key === 'q' && linkedId !== null) params.delete('patientId');
    if (value) params.set(key, value); else params.delete(key);
    setSearchParams(params, { replace: true });
  };

  const queueParams = new URLSearchParams(searchParams);
  if (activeDoctorId) queueParams.set('doctor', String(activeDoctorId));
  const tabs = [
    ['/registrar', 'nav.registrar_worklist'], ['/registrar/queue', 'nav.queue'],
    ['/registrar/booking-requests', 'nav.public_booking_requests'], ['/clinical/search', 'nav.patients'],
    ['/registrar/welcome', 'nav.overview'],
  ];
  const toolbar = (
    <>
      {patientPrefillError && (
        <div className="registrar-ds-indicator registrar-ds-error" role="alert">
          <span>{tI18n('registrarPanel.patient_prefill_error')}</span>
          <Button variant="secondary" size="small" onClick={() => {
            const params = new URLSearchParams(searchParams);
            params.delete('action');
            params.delete('patientId');
            setSearchParams(params, { replace: true });
          }}>{tI18n('common.cancel')}</Button>
          <Button
            variant="outline"
            size="small"
            className="registrar-ds-retry-btn"
            onClick={retryPatientPrefill}
          >
            {tI18n('registrarPanel.patient_prefill_retry')}
          </Button>
        </div>
      )}

      {offline && <div role="alert" className="registrar-stale-banner">{tI18n('registrarPanel.offline')}</div>}
      {!classic && <nav className="reg-toolbar" aria-label={tI18n('nav.registrar')}>
        {tabs.map(([path, key]) => <button key={path} type="button"
          aria-current={path === window.location.pathname ? 'page' : undefined}
          onClick={() => navigate(path === '/registrar/queue' ? path + '?' + queueParams :
            path === '/registrar' ? path + '?' + searchParams : path)}>{tI18n(key)}</button>)}
        {currentView === 'queue' && <button type="button" className="registrar-local-create" onClick={onNew}>
          {tI18n('registrarPanel.new_appointment')}
        </button>}
      </nav>}
      {!currentView && <div className="reg-toolbar">
        {!classic && <>
          <input type="date" value={selectedDate} aria-label={tI18n('misc.mqm_aria_queue_date')}
            onChange={e => changeFilter('date', e.target.value)} />
          <button type="button" onClick={() => changeFilter('date', '')}>{tI18n('registrarPanel.today')}</button>
          <input type="search" value={linkedId ?? (patientSearch || searchParams.get('q') || '')} placeholder={tI18n('registrarPanel.findPatient')}
            aria-label={tI18n('registrarPanel.findPatient')} onChange={e => {
              setPatientSearch(e.target.value);
              if (linkedId !== null || searchParams.has('q')) changeFilter('q', '');
            }} />
        </>}
        <button type="button" onClick={() => {
          setMode(classic ? 0 : 1);
          setPatientSearch('');
        }}>{tI18n(classic ? 'registrarPanel.compact' : 'registrarPanel.classic')}</button>
      </div>}
    </>
  );
  const statusChips = (
    !classic && !currentView && <div className="reg-toolbar">
        {filters.map(([value, label]) => <button key={value} type="button" aria-pressed={(statusFilter || '') === value}
          onClick={() => changeFilter('status', value)}>{tI18n(label)}</button>)}
      </div>
  );
  return { toolbar, statusChips, statusFilterLabel, appliedSearch, classic, offline };
}
