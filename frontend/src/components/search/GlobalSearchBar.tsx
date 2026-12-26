
/**
 * GlobalSearchBar - macOS-style global search component
 * Aggregated search across patients, visits, and lab results
 */
import { useState, useEffect, useRef, useCallback, type CSSProperties } from 'react';
import ReactDOM from 'react-dom';
import { generatePath, useLocation } from 'react-router-dom';
// PR 3351: guarded navigate — глобальный поиск уводит с /lab на роуты
// пациентов; при несохранённых lab-черновиках — dirty-guard.
import { useGuardedLabNavigate } from '../laboratory/LabDirtyGuardContext';
// ADR-0015: import api from api/client directly (api/index.ts barrel is also
// flagged by the boundary scanner because it lives under api/). Both api/client
// and the barrel re-export the same axios instance.
import { api } from '../../api/client';
import { useDebouncedValue } from '../../hooks/useDebouncedCallback';
import auth from '../../stores/auth';
import logger from '../../utils/logger';
import { getCanonicalRouteById, getRoleHomeRoute, hasRouteAccess } from '../../routing/routeSelectors';
import { Input } from '../ui/macos';
import { useTranslation } from '../../i18n/useTranslation';
import { HEADER_PORTAL_Z } from '../../theme/zLayers';
import {
  canReadLabReports,
  canUseGlobalSearch,
  type GlobalSearchAccessProfile,
} from './globalSearchAccess';

const clinicalPickupPath = getCanonicalRouteById('clinical-pickup')?.path || '/clinical/pickup/:patientId';

interface GlobalSearchBarProps {
  className?: string;
}

interface PatientResult {
  id: string | number;
  last_name?: string;
  first_name?: string;
  middle_name?: string;
  phone?: string;
  patient_id?: string | number;
  patient_name?: string;
}

interface VisitResult {
  id: string | number;
  patient_id?: string | number;
  patient_name?: string;
  visit_date?: string | null;
  status?: string;
  test_type?: string;
}

interface LabResult {
  patient_id?: number | null;
  id: string | number;
  patient_name?: string;
  test_type?: string;
  status?: string;
}

interface SearchResults {
  patients: PatientResult[];
  visits: VisitResult[];
  labResults: LabResult[];
}

type SearchResultType = 'patient' | 'visit' | 'lab';

type SearchItemData = PatientResult | VisitResult | LabResult;

interface SearchItem {
  type: SearchResultType;
  data: SearchItemData;
}

function routeWithQuery(path: string, params: Record<string, string | number | undefined>) {
  const searchParams = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null) {
      searchParams.append(key, String(value));
    }
  });
  return `${path}?${searchParams.toString()}`;
}

function patientPickupRoute(patientId: string | number) {
  return generatePath(clinicalPickupPath, { patientId: String(patientId) });
}

const emptyResults: SearchResults = { patients: [], visits: [], labResults: [] };
const validId = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;

function destination(type: SearchResultType, item: SearchItemData) {
  const user = auth.getState().profile;
  const profile = user && {
    ...user,
    roles: Array.isArray(user.roles) ? user.roles.filter(role => typeof role === 'string') : [],
    is_superuser: user.is_superuser === true,
    is_admin: user.is_admin === true,
    admin: user.admin === true,
  };
  if (!validId(item.id) || !profile) return null;
  const home = getRoleHomeRoute(profile);
  const patientId = type === 'patient' ? item.id : item.patient_id;
  if (!validId(patientId)) return null;
  const specialist = ['/doctor/cardiology', '/doctor/dermatology', '/doctor/dentistry'].includes(home);
  if (type === 'visit') {
    return specialist && hasRouteAccess(profile, home)
      ? routeWithQuery(home, { patientId, visitId: item.id }) : null;
  }
  if (type === 'patient' && (specialist || ['/doctor', '/cashier', '/registrar'].includes(home))) {
    return hasRouteAccess(profile, home) ? routeWithQuery(home, { patientId }) : null;
  }
  if (type === 'lab' && !canReadLabReports(profile)) return null;
  const pickup = patientPickupRoute(patientId);
  if (!hasRouteAccess(profile, pickup)) return null;
  return type === 'lab' ? routeWithQuery(pickup, { tab: 'lab', orderId: item.id }) : pickup;
}

function GlobalSearchBarInner({ className = '' }: GlobalSearchBarProps) {
  const { t: rawT } = useTranslation(); const t = rawT;
  const navigate = useGuardedLabNavigate();
  const location = useLocation();
  const keyboardSelection = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const [dropdownPos, setDropdownPos] = useState({ top: 0, left: 0, width: 0 });

  const [query, setQuery] = useState('');
  const [isOpen, setIsOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [results, setResults] = useState<SearchResults>(emptyResults);
  const [selectedIndex, setSelectedIndex] = useState(-1);

  const [failed, setFailed] = useState(false);
  const generation = useRef(0);
  const request = useRef<AbortController | null>(null);
  const [version, setVersion] = useState(0);
  const settledVersion = useDebouncedValue(version, 300);

  const search = useCallback((value: string, open = true) => {
    generation.current += 1;
    setVersion(generation.current);
    request.current?.abort();
    setQuery(value);
    setIsOpen(open);
    setSelectedIndex(-1);
    setResults(emptyResults);
    setFailed(false);
    setIsLoading(open && value.trim().length >= 2);
  }, []);

  useEffect(() => {
    if (!isOpen || version !== settledVersion || query.trim().length < 2) return;
    const controller = new AbortController();
    request.current = controller;
    const current = () => version === generation.current && !controller.signal.aborted;
    const run = async () => {
      if (!current()) return;
      try {
        const { data } = await api.get('/global-search', {
          params: { q: query.trim(), limit: 5 }, signal: controller.signal
        });
        if (current()) setResults({
          patients: data.patients ?? [], visits: data.visits ?? [], labResults: data.labResults ?? []
        });
      } catch {
        if (current()) setFailed(true);
      } finally {
        if (current()) setIsLoading(false);
      }
    };
    void run();
    return () => controller.abort();
  }, [version, settledVersion, query, isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const close = () => search(query, false);
    const outside = (event: Event) => {
      const node = event.target as Node;
      if (!containerRef.current?.contains(node) && !dropdownRef.current?.contains(node)) close();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('open-command-palette', close);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('open-command-palette', close);
    };
  }, [isOpen, query, search]);

  // Update dropdown position when open
  useEffect(() => {
    if (!isOpen) return;
    const position = () => {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(window.innerWidth - 16, Math.max(rect.width, 380));
      setDropdownPos({ top: rect.bottom + 4, width,
        left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)) });
    };
    position();
    window.addEventListener('resize', position);
    return () => window.removeEventListener('resize', position);
  }, [isOpen]);

  // Get all items as flat list for keyboard navigation
  const getAllItems = (): SearchItem[] => {
    const items: SearchItem[] = [];
    results.patients.forEach((p) => items.push({ type: 'patient', data: p }));
    results.visits.forEach((v) => items.push({ type: 'visit', data: v }));
    results.labResults.forEach((l) => items.push({ type: 'lab', data: l }));
    return items;
  };

  const retrySearch = () => {
    // The retry button unmounts as soon as the request starts.
    inputRef.current?.focus({ preventScroll: true });
    search(query);
  };

  // Handle keyboard navigation
  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    const items = getAllItems();

    if (!isOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        search(query);
      }
      return;
    }
    switch (e.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        e.preventDefault();
        keyboardSelection.current = true;
        const step = e.key === 'ArrowDown' ? 1 : -1;
        let index = selectedIndex + step;
        while (items[index] && !destination(items[index].type, items[index].data)) index += step;
        if (index < items.length) setSelectedIndex(Math.max(-1, index));
        break;
      }
      case 'Enter':
        e.preventDefault();
        if (failed) {
          retrySearch();
        } else if (selectedIndex >= 0 && items[selectedIndex]) {
          handleItemClick(items[selectedIndex].type, items[selectedIndex].data);
        }
        break;
      case 'Escape':
        search(query, false);
        break;
    }
  };

  const handleItemClick = (type: SearchResultType, item: SearchItemData) => {
    if (!isOpen || isLoading || version !== generation.current) return;
    const target = destination(type, item);
    if (!target) return;
    const repeatPatient = type === 'patient' && target === location.pathname + location.search;
    navigate(target, { replace: repeatPatient, onLeave: () => {
      search('', false);
      void api.post('/global-search/log-click', {
        opened_type: type, opened_id: item.id, query: '[redacted]'
      }).catch(() => logger.error('Search audit unavailable'));
    } });
  };

  const hasResults = results.patients.length > 0 || results.visits.length > 0 || results.labResults.length > 0;
  const listboxId = 'global-search-results';
  const activeOptionId = selectedIndex >= 0 ? `global-search-option-${selectedIndex}` : undefined;
  useEffect(() => {
    if (keyboardSelection.current && activeOptionId) {
      dropdownRef.current?.querySelector<HTMLElement>(`#${activeOptionId}`)
        ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
    keyboardSelection.current = false;
  }, [activeOptionId]);

  const searchStatus = !isOpen ? '' : failed ? t('misc.gsb_error') : isLoading
    ? t('misc.gsb_poisk')
    : query.trim().length < 2
      ? t('misc.gsb_nachnite_vvod_minimum_2_simv')
      : hasResults
        ? t('misc.gsb_rezultaty_poiska_dostupny')
        : t('misc.gsb_nichego_ne_naydeno');

  const handleResultItemKeyDown = (event: React.KeyboardEvent<HTMLElement>, onActivate: () => void) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onActivate();
    }
  };

  // Styles
  const styles = {
    container: {
      position: 'relative',
      width: '100%',
      maxWidth: '400px'
    },
    inputWrapper: {
      position: 'relative',
      display: 'flex',
      alignItems: 'center'
    },
    input: {
      width: '100%',
      padding: '8px 12px 8px 36px',
      fontSize: 'var(--mac-font-size-base)',
      border: '1px solid var(--mac-border, #d1d5db)',
      borderRadius: 'var(--mac-radius-md)',
      background: 'var(--mac-bg-secondary, #f8fafc)',
      color: 'var(--mac-text-primary, #1e293b)',
      outline: 'none',
      transition: 'all 0.2s ease'
    },
    searchIcon: {
      position: 'absolute',
      left: '12px',
      top: '50%',
      transform: 'translateY(-50%)',
      color: 'var(--mac-text-tertiary, #94a3b8)',
      pointerEvents: 'none'
    },
    dropdown: {
      position: 'fixed',
      top: `${dropdownPos.top}px`,
      left: `${dropdownPos.left}px`,
      width: `${dropdownPos.width}px`,
      background: 'var(--mac-bg-primary, white)',
      border: '1px solid var(--mac-border, #e2e8f0)',
      borderRadius: 'var(--mac-radius-lg)',
      boxShadow: 'var(--mac-shadow-md, none)',
      // HDR-FX-1 (P2-3): shared header-portal layer instead of INT32_MAX
      // (which painted this dropdown above the session-expiry modal).
      zIndex: HEADER_PORTAL_Z,
      maxHeight: `min(400px, calc(100dvh - ${dropdownPos.top + 8}px))`,
      boxSizing: 'border-box',
      overflowY: 'auto'
    },
    section: {
      padding: 'var(--mac-spacing-2) 0',
      borderBottom: '1px solid var(--mac-separator, #e2e8f0)'
    },
    sectionTitle: {
      padding: '4px 12px',
      fontSize: 'var(--mac-font-size-xs)',
      fontWeight: 'var(--mac-font-weight-semibold)',
      color: 'var(--mac-text-tertiary, #64748b)',
      textTransform: 'uppercase',
      letterSpacing: '0.5px'
    },
    item: {
      padding: '10px 12px',
      cursor: 'pointer',
      display: 'flex',
      alignItems: 'center',
      gap: '10px',
      transition: 'background 0.15s ease'
    },
    itemSelected: {
      background: 'var(--mac-accent-blue, #3b82f6)',
      color: 'white'
    },
    itemIcon: {
      fontSize: 'var(--mac-font-size-lg)',
      width: '24px',
      textAlign: 'center'
    },
    itemContent: {
      flex: 1,
      minWidth: 0
    },
    itemTitle: {
      fontSize: 'var(--mac-font-size-base)',
      fontWeight: 'var(--mac-font-weight-medium)',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap'
    },
    itemSubtitle: {
      fontSize: 'var(--mac-font-size-xs)',
      opacity: 0.7,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap'
    },
    loading: {
      padding: 'var(--mac-spacing-5)',
      textAlign: 'center',
      color: 'var(--mac-text-tertiary, #64748b)'
    },
    noResults: {
      padding: 'var(--mac-spacing-5)',
      textAlign: 'center',
      color: 'var(--mac-text-tertiary, #64748b)'
    },
    srOnly: {
      position: 'absolute',
      width: '1px',
      height: '1px',
      padding: 0,
      margin: '-1px',
      overflow: 'hidden',
      clip: 'rect(0, 0, 0, 0)',
      whiteSpace: 'nowrap',
      border: 0
    }
  };

  let flatIndex = -1;

  return (
    <div style={styles.container as CSSProperties} className={className} ref={containerRef}>
            <div style={styles.inputWrapper as CSSProperties}>
                <span style={styles.searchIcon as CSSProperties}>🔍</span>
                <Input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => search(e.target.value)}
          onFocus={() => !isOpen && search(query)}
          onClick={() => !isOpen && search(query)}
          onKeyDown={handleKeyDown}
          placeholder={t('misc.gsb_poisk_patsientov_vizitov')}
          aria-label={t('misc.gsb_globalnyy_poisk_patsientov_v')}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={isOpen}
          aria-controls={listboxId}
          aria-activedescendant={activeOptionId}
          style={styles.input as CSSProperties} />

                <span style={styles.srOnly as CSSProperties} role="status" aria-live="polite">{searchStatus}</span>
            </div>

            {isOpen && ReactDOM.createPortal(
        <div
          id={listboxId}
          role="listbox"
          tabIndex={-1}
          onKeyDown={event => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            inputRef.current?.focus({ preventScroll: true });
            search(query, false);
          }}
          aria-busy={isLoading}
          aria-label={t('misc.gsb_rezultaty_globalnogo_poiska')}
          style={styles.dropdown as CSSProperties}
          ref={dropdownRef}>
                    {isLoading &&
          <div style={styles.loading as CSSProperties}>{t('misc.gsb_poisk_2')}</div>
          }

                    {!isLoading && query.trim().length < 2 &&
          <div style={styles.noResults as CSSProperties}>{t('misc.gsb_nachnite_vvod_minimum_2_simv_2')}</div>
          }

                    {failed && <div role="alert">{t('misc.gsb_error')} <button type="button" onClick={retrySearch}>{t('misc.gsb_retry')}</button></div>}
          {!failed && !isLoading && !hasResults && query.trim().length >= 2 &&
          <div style={styles.noResults as CSSProperties}>{t('misc.gsb_nichego_ne_naydeno_2')}</div>
          }

                    {!isLoading && hasResults &&
          <>
                            {/* Patients */}
                            {results.patients.length > 0 &&
            <div style={styles.section as CSSProperties}>
                                    <div style={styles.sectionTitle as CSSProperties}>{t('misc.gsb_patsienty')}</div>
                                    {results.patients.map((p) => {
                flatIndex++;
                const itemIndex = flatIndex;
                const disabled = !destination('patient', p);
                const isSelected = itemIndex === selectedIndex;
                return (
                  <div
                    key={`patient-${p.id}`}
                    id={`global-search-option-${itemIndex}`}
                    role="option"
                    aria-selected={isSelected}
                    aria-disabled={disabled}
                    tabIndex={-1}
                    style={{ ...styles.item, ...(disabled ? { cursor: 'default' } : {}), ...(isSelected ? styles.itemSelected : {}) } as CSSProperties}
                    onClick={() => handleItemClick('patient', p)}
                    onKeyDown={(event: React.KeyboardEvent<HTMLElement>) => handleResultItemKeyDown(event, () => handleItemClick('patient', p))}
                    onMouseMove={() => !disabled && setSelectedIndex(itemIndex)}>
                    
                                                <span style={styles.itemIcon as CSSProperties}>👤</span>
                                                <div style={styles.itemContent as CSSProperties}>
                                                    <div style={styles.itemTitle as CSSProperties}>
                                                        {p.last_name} {p.first_name} {p.middle_name || ''}
                                                    </div>
                                                    <div style={styles.itemSubtitle as CSSProperties}>
                                                        #{p.id} {p.phone && `• ${p.phone}`}
                                                    {disabled && <div>{t('misc.gsb_unavailable')}</div>}
                                                    </div>
                                                </div>
                                            </div>);

              })}
                                </div>
            }

                            {/* Visits */}
                            {results.visits.length > 0 &&
            <div style={styles.section as CSSProperties}>
                                    <div style={styles.sectionTitle as CSSProperties}>{t('misc.gsb_vizity')}</div>
                                    {results.visits.map((v) => {
                flatIndex++;
                const itemIndex = flatIndex;
                const disabled = !destination('visit', v);
                const isSelected = itemIndex === selectedIndex;
                return (
                  <div
                    key={`visit-${v.id}`}
                    id={`global-search-option-${itemIndex}`}
                    role="option"
                    aria-selected={isSelected}
                    aria-disabled={disabled}
                    tabIndex={-1}
                    style={{ ...styles.item, ...(disabled ? { cursor: 'default' } : {}), ...(isSelected ? styles.itemSelected : {}) } as CSSProperties}
                    onClick={() => handleItemClick('visit', v)}
                    onKeyDown={(event: React.KeyboardEvent<HTMLElement>) => handleResultItemKeyDown(event, () => handleItemClick('visit', v))}
                    onMouseMove={() => !disabled && setSelectedIndex(itemIndex)}>
                    
                                                <span style={styles.itemIcon as CSSProperties}>📋</span>
                                                <div style={styles.itemContent as CSSProperties}>
                                                    <div style={styles.itemTitle as CSSProperties}>
                                                        {v.patient_name || t('misc.gsb_vizit_v_id', { id: v.id })}
                                                    </div>
                                                    <div style={styles.itemSubtitle as CSSProperties}>
                                                        {v.visit_date && v.visit_date + ' • '}{v.status || t('misc.gsb_net_statusa')}
                                                    {disabled && <div>{t('misc.gsb_unavailable')}</div>}
                                                    </div>
                                                </div>
                                            </div>);

              })}
                                </div>
            }

                            {/* Lab Results */}
                            {results.labResults.length > 0 &&
            <div style={{ ...styles.section, borderBottom: 'none' } as CSSProperties}>
                                    <div style={styles.sectionTitle as CSSProperties}>{t('misc.gsb_analizy')}</div>
                                    {results.labResults.map((l) => {
                flatIndex++;
                const itemIndex = flatIndex;
                const disabled = !destination('lab', l);
                const isSelected = itemIndex === selectedIndex;
                const statusIcon = l.status === 'done' ? '🟢' : l.status === 'in_progress' ? '🟡' : '⚪';
                return (
                  <div
                    key={`lab-${l.id}`}
                    id={`global-search-option-${itemIndex}`}
                    role="option"
                    aria-selected={isSelected}
                    aria-disabled={disabled}
                    tabIndex={-1}
                    style={{ ...styles.item, ...(disabled ? { cursor: 'default' } : {}), ...(isSelected ? styles.itemSelected : {}) } as CSSProperties}
                    onClick={() => handleItemClick('lab', l)}
                    onKeyDown={(event: React.KeyboardEvent<HTMLElement>) => handleResultItemKeyDown(event, () => handleItemClick('lab', l))}
                    onMouseMove={() => !disabled && setSelectedIndex(itemIndex)}>
                    
                                                <span style={styles.itemIcon as CSSProperties}>{statusIcon}</span>
                                                <div style={styles.itemContent as CSSProperties}>
                                                    <div style={styles.itemTitle as CSSProperties}>
                                                        {l.patient_name || t('misc.gsb_zakaz_l_id', { id: l.id })}
                                                    </div>
                                                    <div style={styles.itemSubtitle as CSSProperties}>
                                                        {l.test_type || t('misc.gsb_laboratornyy_analiz')} • {l.status}
                                                    {disabled && <div>{!validId(l.patient_id) ? t('misc.gsb_unlinked') : t('misc.gsb_unavailable')}</div>}
                                                    </div>
                                                </div>
                                            </div>);

              })}
                                </div>
            }
                        </>
          }
                </div>,
        document.body
      )}
        </div>);

}


// NURSE-V2 N2-2 (review P2 round 3 — PR 3333): self-gate on the backend
// GLOBAL_SEARCH_ROLES mirror (./globalSearchAccess). GET /global-search
// answers 403 for every role outside that allowlist; without the gate any
// app-shell surface open to such a role (the nurse home /clinical/profile
// reaches this bar through HeaderNew) ships a control whose every request
// is guaranteed to fail and be swallowed into an empty "nothing found"
// list. Gating inside the component — instead of at each mount site —
// covers every current and future mount point. Fail closed: no profile,
// no search bar. All hooks stay in GlobalSearchBarInner, so the
// conditional render never violates the rules of hooks.
function useSearchProfile() {
  const [state, setState] = useState(auth.getState());
  useEffect(() => auth.subscribe(setState), []);
  return state.profile as GlobalSearchAccessProfile | null;
}

export default function GlobalSearchBar(props: GlobalSearchBarProps) {
  const profile = useSearchProfile();
  if (!canUseGlobalSearch(profile)) return null;
  return <GlobalSearchBarInner key={JSON.stringify([profile?.id, profile?.role, profile?.specialty, profile?.roles, profile?.is_superuser, profile?.is_active])} {...props} />;
}


// audit/strict: removed self-referencing propTypes spread
