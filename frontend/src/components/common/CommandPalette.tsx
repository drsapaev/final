
/**
 * CommandPalette — global Cmd+K / Ctrl+K command palette for admin navigation.
 *
 * SW-05 fix: admin sidebar has 38 routes. Finding a function requires scanning
 * the sidebar manually. This palette lets the admin press Cmd+K, type 2-3 letters,
 * and jump to any route instantly. Also supports quick actions (create appointment,
 * new patient, etc.).
 *
 * Features:
 *   - Fuzzy search on route label, id, path, and section
 *   - Keyboard navigation (ArrowUp/Down, Enter, Escape)
 *   - Quick actions (not just navigation)
 *   - Recent items (last 5 visited via palette)
 *   - Role-aware: only shows routes the current user can access
 *
 * Usage in App.jsx:
 *   <CommandPalette profile={authState.profile} navigate={navigate} />
 *   // The palette listens for Cmd+K globally and renders itself via portal.
 */
import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { Search, ArrowRight, Clock } from 'lucide-react';
import { getCanonicalRouteByPath, getCanonicalRoutes, isRouteAccessibleToProfile } from '../../routing/routeSelectors';
import { Input } from '../ui/macos';
import { useTranslation } from '../../i18n/useTranslation';
import React from 'react';
import { safeJsonParse } from '../../utils/safeJsonParse';

interface CommandItem {
  id: string;
  label: string;
  description?: string;
  path?: string;
  section?: string;
  keywords?: string[];
  action: 'navigate' | 'back';
  target?: string;
}

export type CommandProfile = {
  role?: string;
  role_name?: string;
  roles?: string[];
  is_superuser?: boolean;
  is_admin?: boolean;
  admin?: boolean;
  username?: string;
  email?: string;
  specialty?: string;
  [key: string]: unknown;
} | null | undefined;

const MAX_RESULTS = 8;
const MAX_RECENT = 5;
const RECENT_KEY = 'cmd_palette_recent';

const hasActiveModal = () => {
  if (typeof document === 'undefined') return false;
  return Array.from(document.querySelectorAll<HTMLElement>('[aria-modal="true"]')).some((modal) => {
    if (modal instanceof HTMLDialogElement) return modal.open;
    if (modal.hidden || modal.getAttribute('aria-hidden') === 'true') return false;
    const style = window.getComputedStyle(modal);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
};

// Quick actions available in the palette (not routes, but shortcuts)
const getQuickActions = (t: (key: string, options?: Record<string, unknown>) => string): CommandItem[] => [
  {
    id: 'action-new-appointment',
    label: t('misc.cpqa_new_appointment_label'),
    description: t('misc.cpqa_new_appointment_desc'),
    keywords: [t('misc.cpqa_kw_zapis'), t('misc.cpqa_kw_new'), t('misc.cpqa_kw_create'), 'appointment', 'new'],
    action: 'navigate',
    target: '/registrar?action=new',
    section: t('misc.cpqa_section_actions'),
  },
  {
    id: 'action-search-patient',
    label: t('misc.cpqa_search_patient_label'),
    description: t('misc.cpqa_search_patient_desc'),
    keywords: [t('misc.cpqa_kw_patient'), t('misc.cpqa_kw_search'), 'find', 'patient', 'search'],
    action: 'navigate',
    target: '/clinical/search',
    section: t('misc.cpqa_section_actions'),
  },
  {
    id: 'action-back',
    label: t('misc.cpqa_back_label'),
    description: t('misc.cpqa_back_desc'),
    keywords: [t('misc.cpqa_kw_back'), 'back', 'previous'],
    action: 'back',
    section: t('misc.cpqa_section_actions'),
  },
];

function loadRecent() {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    return raw ? safeJsonParse(raw) : [];
  } catch {
    return [];
  }
}

function saveRecent(items: unknown[]) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(items.slice(0, MAX_RECENT)));
  } catch {
    // ignore
  }
}

function fuzzyMatch(query: string, text: string) {
  if (!query) return true;
  const q = query.toLowerCase();
  const t = (text || '').toLowerCase();
  if (t.includes(q)) return true;
  // Simple fuzzy: check if all chars of query appear in order
  let qi = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) qi++;
  }
  return qi === q.length;
}

function scoreResult(query: string, item: CommandItem) {
  if (!query) return 0;
  const q = query.toLowerCase();
  const label = (item.label || '').toLowerCase();
  const id = (item.id || '').toLowerCase();
  const path = (item.path || '').toLowerCase();
  const keywords = (item.keywords || []).map((k: string) => k.toLowerCase());

  // Exact match = highest score
  if (label === q) return 100;
  if (id === q) return 95;

  // Starts with
  if (label.startsWith(q)) return 80;
  if (id.startsWith(q)) return 75;

  // Contains
  if (label.includes(q)) return 60;
  if (path.includes(q)) return 50;
  if (id.includes(q)) return 45;

  // Keywords
  for (const kw of keywords) {
    if (kw === q) return 70;
    if (kw.startsWith(q)) return 55;
    if (kw.includes(q)) return 40;
  }

  // Fuzzy match
  if (fuzzyMatch(q, label)) return 20;
  if (fuzzyMatch(q, id)) return 15;

  return 0;
}

export function CommandPalette({ profile, navigate }: { profile: CommandProfile; navigate: (path: string) => void }) {
  const { t: rawT } = useTranslation(); const t = rawT;
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [recent, setRecent] = useState(loadRecent);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // Build items from routes + quick actions
  const allItems = useMemo(() => {
    const routes = getCanonicalRoutes();
    const accessibleRoutes = routes.filter(route =>
      route.nav !== false &&
      route.group !== 'internal-demo' &&
      route.group !== 'public' &&
      isRouteAccessibleToProfile(route, profile)
    );

    const routeItems: CommandItem[] = accessibleRoutes.map(route => {
      const nav = typeof route.nav === 'object' && route.nav ? (route.nav as {
        label?: string; labelKey?: string; section?: string; sectionKey?: string;
      }) : null;
      // PR-UI-19 (C-6, Codex round 2): resolve nav labels/sections through the
      // palette's t() subscription so the command palette follows the active
      // language (labelKey) instead of falling back to mixed-language route
      // titles; raw values and route.title stay as fallbacks. The localized
      // label is also added to keywords so searching works in every language.
      const localizedLabel = nav?.labelKey
        ? t(nav.labelKey, { defaultValue: nav.label || route.title || route.id })
        : (nav?.label || route.title || route.id);
      const localizedSection = nav?.sectionKey
        ? t(nav.sectionKey, { defaultValue: nav.section || '' })
        : nav?.section;
      return {
        id: route.id,
        label: localizedLabel,
        description: localizedSection || t('misc.cp_marshruty'),
        path: route.path,
        section: localizedSection || t('misc.cp_marshruty'),
        keywords: [route.id, route.path, route.title, localizedLabel],
        action: 'navigate',
        target: route.path,
      };
    });

    // Filter quick actions by the CANONICAL ROUTE gate (N2-5 owner
    // review): the palette's route items already pass
    // isRouteAccessibleToProfile — the quick actions must not bypass
    // it. "Поиск пациента" targets /clinical/search, whose allowlist has
    // no Nurse: offering it on the Nurse tablet sent the user straight
    // to /forbidden. The target's canonical route decides; query
    // strings are stripped (matchPath is path-only); non-navigation
    // actions (back) stay.
    const actionItems = getQuickActions(t).filter(action => {
      if (action.action !== 'navigate' || !action.target) {
        return true; // 'back' is not a route jump
      }
      const targetRoute = getCanonicalRouteByPath(action.target.split('?')[0]);
      return isRouteAccessibleToProfile(targetRoute, profile);
    });

    return [...actionItems, ...routeItems];
  }, [profile, t]);

  // Filter + sort
  const results = useMemo(() => {
    if (!query.trim()) {
      // Show recent first, then first N items
      const recentItems = recent
        .map((id: string) => allItems.find(item => item.id === id))
        .filter(Boolean) as CommandItem[];
      const nonRecent = allItems.filter(item => !recent.includes(item.id));
      return [...recentItems, ...nonRecent].slice(0, MAX_RESULTS);
    }

    return allItems
      .map(item => ({ item, score: scoreResult(query, item) }))
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_RESULTS)
      .map(({ item }) => item);
  }, [query, allItems, recent]);

  // Global Cmd+K / Ctrl+K listener
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && (e.code === 'KeyK' || e.key.toLowerCase() === 'k')) {
        if (e.defaultPrevented || e.repeat || (!isOpen && hasActiveModal())) return;
        e.preventDefault();
        if (isOpen) setIsOpen(false);
        else document.dispatchEvent(new CustomEvent('open-command-palette'));
      }
      if (e.key === 'Escape' && isOpen) {
        setIsOpen(false);
      }
    };

    // PR-50: listen for custom 'open-command-palette' event from header ⌘K button.
    // Previously the header dispatched a synthetic KeyboardEvent which was brittle
    // and conflicted with GlobalSearchBar's own ⌘K handler.
    const handleOpenPalette = () => {
      if (!hasActiveModal()) setIsOpen(true);
    };

    window.addEventListener('keydown', handleKeyDown);
    document.addEventListener('open-command-palette', handleOpenPalette);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('open-command-palette', handleOpenPalette);
    };
  }, [isOpen]);

  // Focus input when opened
  useEffect(() => {
    if (isOpen) {
      setQuery('');
      setSelectedIndex(0);
      const previous = document.activeElement;
      inputRef.current?.focus();
      return () => {
        if (previous instanceof HTMLElement && previous.isConnected) {
          const fallback = document.querySelector<HTMLElement>('.hdr-center > button');
          (previous === document.body || previous.getAttribute('role') === 'combobox' ? fallback : previous)?.focus();
        }
      };
    }
  }, [isOpen]);

  // Reset selection when results change
  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  // Keyboard navigation
  const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    // IME confirmation may report keyCode 229 even after isComposing becomes false.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') inputRef.current?.focus();
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex(prev => Math.min(prev + 1, Math.max(0, results.length - 1)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex(prev => Math.max(prev - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const item = results[selectedIndex];
      if (item) handleSelect(item);
    }
  };

  const handleSelect = useCallback((item: CommandItem) => {
    // Save to recent
    const newRecent = [item.id, ...recent.filter((id: string) => id !== item.id)].slice(0, MAX_RECENT);
    setRecent(newRecent);
    saveRecent(newRecent);

    // Execute action
    if (item.action === 'navigate' && item.target) {
      navigate(item.target);
    } else if (item.action === 'back') {
      window.history.back();
    }

    setIsOpen(false);
  }, [navigate, recent]);

  // Scroll selected item into view
  useEffect(() => {
    if (listRef.current) {
      const selected = listRef.current.children[selectedIndex];
      if (selected) {
        selected.scrollIntoView?.({ block: 'nearest' });
      }
    }
  }, [selectedIndex]);

  // The tab stop changes as the query changes. With no matches only the input remains.
  const handleDialogKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab' || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    const active = listRef.current?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]');
    const next = event.target === inputRef.current && active ? active : inputRef.current;
    next?.focus();
  };

  if (!isOpen) return null;

  return createPortal(
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'center',
        paddingTop: '15vh',
        backgroundColor: 'rgba(0, 0, 0, 0.4)',
        backdropFilter: 'blur(4px)',
      }}
    >
      <button
        type="button"
        tabIndex={-1}
        aria-label={t('misc.cp_zakryt_panel_komand')}
        onClick={() => setIsOpen(false)}
        className="hdr-command-backdrop"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('misc.cp_dialog')}
        onKeyDown={handleDialogKeyDown}
        style={{
          position: 'relative',
          width: '90%',
          maxWidth: '560px',
          maxHeight: '60vh',
          display: 'flex',
          flexDirection: 'column',
          backgroundColor: 'var(--mac-bg-primary, #ffffff)',
          borderRadius: '14px',
          boxShadow: '0 20px 60px rgba(0, 0, 0, 0.3)',
          border: '1px solid var(--mac-border, rgba(0,0,0,0.1))',
          overflow: 'hidden',
        }}
      >
        {/* Search input */}
        <div style={{
          display: 'flex',
          alignItems: 'center',
          gap: '10px',
          padding: '14px 16px',
          borderBottom: '1px solid var(--mac-border, rgba(0,0,0,0.08))',
        }}>
          <Search size={18} style={{ color: 'var(--mac-text-secondary, #6b7280)', flexShrink: 0 }} />
          <Input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t('misc.cp_poisk_marshruta_ili_deystviy')}
            aria-label={t('misc.cp_search')}
            aria-controls="command-palette-results"
            aria-activedescendant={results[selectedIndex] ? `command-option-${selectedIndex}` : undefined}
            style={{
              flex: 1,
              border: 'none',
              outline: 'none',
              backgroundColor: 'transparent',
              color: 'var(--mac-text-primary, #1a1a1a)',
              fontSize: 'var(--mac-font-size-lg)',
              fontFamily: 'inherit',
            }}
          />
          <kbd style={{
            padding: '2px 6px',
            borderRadius: 'var(--mac-radius-sm)',
            backgroundColor: 'var(--mac-bg-secondary, rgba(0,0,0,0.05))',
            color: 'var(--mac-text-secondary, #6b7280)',
            fontSize: 'var(--mac-font-size-xs)',
            fontFamily: 'ui-monospace, monospace',
          }}>ESC</kbd>
        </div>

        {/* Results */}
        <div
          ref={listRef}
          id="command-palette-results"
          aria-label={t('misc.cp_dialog')}
          role="listbox"
          style={{
            overflowY: 'auto',
            flex: 1,
            padding: 'var(--mac-spacing-2)',
          }}
        >
          {results.length === 0 && (
            <div style={{
              padding: '24px 16px',
              textAlign: 'center',
              color: 'var(--mac-text-secondary, #6b7280)',
              fontSize: 'var(--mac-font-size-base)',
            }}>
              {t('misc.cp_empty', { query })}
            </div>
          )}
          {results.map((item, index) => {
            const isSelected = index === selectedIndex;
            const isRecent = !query && recent.includes(item.id);
            return (
              <div
                key={item.id}
                id={`command-option-${index}`}
                role="option"
                aria-selected={isSelected}
                onClick={() => handleSelect(item)}
                tabIndex={isSelected ? 0 : -1}
                onKeyDown={handleKeyDown}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                  padding: '10px 12px',
                  borderRadius: 'var(--mac-radius-md)',
                  cursor: 'pointer',
                  backgroundColor: isSelected
                    ? 'var(--mac-accent-blue, #007aff)'
                    : 'transparent',
                  color: isSelected
                    ? 'var(--mac-bg-primary)'
                    : 'var(--mac-text-primary, #1a1a1a)',
                  transition: 'background-color 0.1s ease',
                }}
              >
                {isRecent && (
                  <Clock size={14} style={{
                    color: isSelected ? 'color-mix(in srgb, white, transparent 30%)' : 'var(--mac-text-secondary, #6b7280)',
                    flexShrink: 0,
                  }} />
                )}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{
                    fontSize: 'var(--mac-font-size-base)',
                    fontWeight: 'var(--mac-font-weight-medium)',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}>
                    {item.label}
                  </div>
                  {item.description && (
                    <div style={{
                      fontSize: 'var(--mac-font-size-xs)',
                      color: isSelected ? 'color-mix(in srgb, white, transparent 30%)' : 'var(--mac-text-secondary, #6b7280)',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}>
                      {item.description}
                    </div>
                  )}
                </div>
                {isSelected && (
                  <ArrowRight size={14} style={{ color: 'color-mix(in srgb, white, transparent 30%)', flexShrink: 0 }} />
                )}
              </div>
            );
          })}
        </div>

        {/* Footer */}
        <div style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 'var(--mac-spacing-3)',
          padding: 'var(--mac-spacing-2) var(--mac-spacing-4)',
          borderTop: '1px solid var(--mac-border, rgba(0,0,0,0.08))',
          fontSize: 'var(--mac-font-size-xs)',
          color: 'var(--mac-text-secondary, #6b7280)',
        }}>
          <span>↑↓ {t('misc.cp_navigate')}</span>
          <span>↵ {t('misc.cp_select')}</span>
          <span>esc {t('misc.cp_close')}</span>
          <span style={{ marginLeft: 'auto' }}>{t('misc.cp_count', { count: results.length })}</span>
        </div>
      </div>
    </div>,
    document.body
  );
}

export default CommandPalette;
