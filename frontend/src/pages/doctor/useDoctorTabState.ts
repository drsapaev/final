import { useCallback, useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useGuardedLabNavigate } from '../../components/laboratory/LabDirtyGuardContext';

import { resolveDoctorTab, clearPatientLinkParams } from '../../routing/panelTabs';
import { DOCTOR_PANEL_TABS } from './doctorStatus';

/**
 * PR-UI-15-1: tab/URL/filter view-state slice extracted verbatim from
 * pages/DoctorPanel.tsx (registrar/cashier decomposition precedent).
 *
 * Owns:
 *  - activeTab + initial-tab resolution from URL (?tab= / ?patientId=)
 *  - setDoctorTab (guard + QW#2 filter reset + QW#1 replace:false navigate)
 *  - one URL source of truth shared with the sidebar
 *  - searchQuery / filterStatus (reset on tab change — QW#2)
 *
 * Behavior contract:
 *  - unknown ?tab= values fall back to patientId→'patients'→'dashboard'
 *  - Back button works between tabs (replace: false, P-029 fix)
 *  - switching tabs resets search + status filter
 */
export function useDoctorTabState() {
  const location = useLocation();
  const navigate = useGuardedLabNavigate();

  const activeTab = resolveDoctorTab(new URLSearchParams(location.search));

  const [searchQuery, setSearchQuery] = useState('');
  const [filterStatus, setFilterStatus] = useState('all');

  const setDoctorTab = useCallback((tabId: string) => {
    if (!DOCTOR_PANEL_TABS.has(tabId)) {
      return;
    }

    const params = new URLSearchParams(location.search);
    if (tabId === activeTab && !params.has('patientId')) return;
    clearPatientLinkParams(params);
    params.set('tab', tabId);
    // UX Audit Doctor QW#1: replace: false — Back-кнопка браузера работает между вкладками (P-029 fix).
    navigate({ pathname: location.pathname, search: `?${params.toString()}` }, { replace: false });
  }, [activeTab, location.pathname, location.search, navigate]);

  // The same reset applies to sidebar navigation and browser history.
  useEffect(() => {
    setFilterStatus('all');
    setSearchQuery('');
  }, [activeTab]);

  // A deep link already implies the Patients tab. Consume the link on close
  // without adding a second history entry or losing unrelated query keys.
  const closePatientLink = useCallback(() => {
    const params = new URLSearchParams(location.search);
    if (!params.has('patientId')) return;
    params.delete('patientId');
    params.set('tab', activeTab);
    navigate({ pathname: location.pathname, search: params.toString() }, { replace: true });
  }, [activeTab, location.pathname, location.search, navigate]);

  return {
    activeTab,
    closePatientLink,
    setDoctorTab,
    searchQuery,
    setSearchQuery,
    filterStatus,
    setFilterStatus,
  };
}
