/**
 * useDoctorPanelState — shared state hook for doctor panels.
 *
 * P-009 fix: extract common logic from DoctorPanel, CardiologistPanelUnified,
 * DermatologistPanelUnified, and DentistPanelUnified. Each panel previously
 * duplicated:
 *   - URL <-> activeTab sync (different implementations: getInitialTab vs
 *     getActiveTabFromURL useCallback)
 *   - patientId / visitId parsing from URL
 *   - selectedPatient state + setter
 *   - handleTabChange with URL update
 *
 * The hook consolidates these into one tested implementation. Specialty panels
 * declare their allowed tabs and deep-link destinations in concert with the sidebar.
 */
import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from 'react';
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { clearPatientLinkParams, readPatientLink, resolveSpecialistTab } from '../routing/panelTabs';
import { useGuardedLabNavigate, useLabDirtyGuard } from '../components/laboratory/LabDirtyGuardContext';

const DEFAULT_DEFAULT_TAB = 'appointments';
const DEFAULT_VISIT_DEEP_LINK_TAB = 'visit';
const EMPTY_TAB_ALIASES: Record<string, string> = {};

export function useDoctorPanelState({
  defaultTab = DEFAULT_DEFAULT_TAB,
  visitDeepLinkTab = DEFAULT_VISIT_DEEP_LINK_TAB,
  patientDeepLinkTab = 'appointments',
  initialTab = null,
  validTabs = null,
  tabAliases = EMPTY_TAB_ALIASES,
}: {
  defaultTab?: string;
  visitDeepLinkTab?: string;
  patientDeepLinkTab?: string;
  initialTab?: string | null;
  validTabs?: string[] | null;
  tabAliases?: Record<string, string>;
} = {}) {
  const location = useLocation();
  const navigate = useNavigate();
  const navigationType = useNavigationType();

  const searchParams = useMemo(() => new URLSearchParams(location.search), [location.search]);

  const [patientIdFromUrl, visitIdFromUrl, invalidPatientLink] = useMemo(
    () => readPatientLink(searchParams), [searchParams],
  );
  const urlTab = resolveSpecialistTab(
    searchParams, validTabs, tabAliases, defaultTab, visitDeepLinkTab, patientDeepLinkTab,
  );
  const [activeTab, setActiveTab] = useState(initialTab || urlTab);

  // The browser can go Back before a pending route update renders. Keep the
  // visible tab in sync with the committed location, never a pending intent.
  useLayoutEffect(() => {
    setActiveTab(urlTab);
  }, [urlTab, location.search]);

  // The router subscribes during layout, so normalize legacy links after mount.
  useEffect(() => {
    const explicitTab = searchParams.get('tab');
    if (explicitTab && explicitTab !== urlTab) {
      const params = new URLSearchParams(searchParams);
      params.set('tab', urlTab);
      navigate({ pathname: location.pathname, search: params.toString() }, { replace: true });
    }
  }, [urlTab, searchParams, location.pathname, navigate]);

  // RETRO-3971-04 P1 hotfix: таб-переключение (sidebar-клик И Ctrl+1..5 через
  // useCardiologistHotkeys → goToTab) размонтирует VisitTab с keyed
  // EMRContainerV2 — dirty клинический черновик терялся БЕЗ какого-либо
  // решения: pathname не менялся, поэтому browser-Back sentinel вмешаться не
  // мог. Все панельные таб-переходы теперь идут через общий route-level
  // leave guard (pending-блок + Stay/Save/Discard диалог; при чистом
  // реестре переход выполняется немедленно — мгновенная навигация по
  // чистым табам сохранена). Хук используется cardiology/dermatology/
  // dentistry панелями — гвард покрывает все три специализации; standalone
  // fallback (рендер без LabDirtyGuardProvider в тестах) деградирует в
  // прежнее поведение без диалога.
  const guardedNavigate = useGuardedLabNavigate();
  const { guardTransition, hasPendingOperations } = useLabDirtyGuard();
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;

  const handleTabChange = useCallback((
    tabId: string,
    beforeTransition?: () => void,
    { clearPatientLink = false }: { clearPatientLink?: boolean } = {},
  ) => {
    const aliasedTab = tabAliases[tabId] || tabId;
    const resolvedTab = !validTabs || validTabs.includes(aliasedTab) ? aliasedTab : defaultTab;
    // Тот же таб: ни решения, ни дублирующей записи истории (прежний код
    // пушал дубликат URL при повторном клике на активную вкладку).
    const sameTab = resolvedTab === activeTabRef.current;
    // Choosing another patient may keep the same tab. Retire the old
    // deep link in that history entry before a later tab can replay it.
    if (sameTab && !clearPatientLink) return;
    if (sameTab && !invalidPatientLink && !patientIdFromUrl && !visitIdFromUrl) {
      // Clearing a manual selection without changing the URL is local.
      // A route-leave intent would wait forever for a new history location.
      if (beforeTransition && !hasPendingOperations) guardTransition(beforeTransition, { intentPolicy: 'leave' });
      return;
    }
    const params = new URLSearchParams(location.search);
    if (invalidPatientLink || clearPatientLink) clearPatientLinkParams(params);
    params.set('tab', resolvedTab);
    // Internal actions and hotkeys must retire the same temporary Back
    // entry as the sidebar when leaving a dirty editor.
    guardedNavigate({ pathname: location.pathname, search: params.toString() }, {
      replace: sameTab,
      onLeave: beforeTransition,
    });
  }, [defaultTab, guardedNavigate, guardTransition, hasPendingOperations, invalidPatientLink, location.pathname, location.search, patientIdFromUrl, tabAliases, validTabs, visitIdFromUrl]);

  const [selectedPatient, setSelectedPatient] = useState(null);

  // Back/Forward into an unlinked entry cannot prove which patient it
  // belonged to. A regular tab click can keep the current manual choice.
  const linked = Boolean(patientIdFromUrl || visitIdFromUrl);
  const previousLinked = useRef(linked);
  useLayoutEffect(() => {
    if (invalidPatientLink || (navigationType === 'POP' && previousLinked.current && !linked)) {
      setSelectedPatient(null);
    }
    previousLinked.current = linked;
  }, [invalidPatientLink, linked, navigationType, location.key]);

  return {
    activeTab,
    setActiveTab,
    handleTabChange,
    patientIdFromUrl,
    visitIdFromUrl,
    invalidPatientLink,
    searchParams,
    selectedPatient,
    setSelectedPatient,
  };
}

export default useDoctorPanelState;
