import { HEADER_PORTAL_Z } from '../../theme/zLayers';

import { useMemo, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { getRoleHomeRoute, hasRouteAccess } from '../../routing/routeSelectors';
import { canReadLabReports } from '../search/globalSearchAccess';
import { destination, validId } from '../search/searchDestination';
import {
  Archive,
  CheckCheck,
  Eye,
  Search,
  Sparkles
} from 'lucide-react';
import {
  Select,
  Input } from '../ui/macos';
import { useNotificationCenter } from '../../contexts/NotificationCenterContext';
import { getAuthSessionGeneration } from '../../api/client';
import logger from '../../utils/logger';
import { useTranslation } from '../../i18n/useTranslation';
import { useGuardedLabNavigate, useLabDirtyGuard } from '../laboratory/LabDirtyGuardContext';
import React from 'react';
import { safeJsonParse } from '../../utils/safeJsonParse';

function formatDate(value: string | null | undefined, language: string) {
  if (!value) return '';
  try {
    return new Date(value).toLocaleString(language);
  } catch {
    return value;
  }
}

function getSeverityStyle(severity = 'info') {
  switch (String(severity).toLowerCase()) {
    case 'critical':
    case 'error':
    case 'danger':
      return { color: 'var(--mac-error)', background: 'color-mix(in srgb, var(--mac-error), transparent 88%)' };
    case 'warning':
      return { color: 'var(--mac-warning-active, var(--mac-warning))', background: 'color-mix(in srgb, var(--mac-warning), transparent 88%)' };
    case 'success':
      return { color: 'var(--mac-success, var(--mac-success, var(--mac-success, #15803d)))', background: 'color-mix(in srgb, var(--mac-success), transparent 88%)' };
    default:
      return { color: 'var(--mac-accent-blue-hover)', background: 'color-mix(in srgb, var(--mac-accent-blue), transparent 90%)' };
  }
}

function extractMetadata(item: { payloadSnapshot?: unknown; raw?: unknown } | null | undefined): Record<string, unknown> {
  if (!item) {
    return {};
  }

  const raw = item.raw && typeof item.raw === 'object' && !Array.isArray(item.raw)
    ? item.raw as Record<string, unknown>
    : {};
  const payloadSnapshot = item.payloadSnapshot || raw.payload_snapshot || raw.payloadSnapshot;
  let snapshotData: unknown = payloadSnapshot;
  if (typeof snapshotData === 'string') {
    try {
      snapshotData = safeJsonParse(snapshotData);
    } catch {
      snapshotData = null;
    }
  }

  const snapshotRecord = (snapshotData && typeof snapshotData === 'object' ? snapshotData : {}) as Record<string, unknown>;
  const metadata: unknown =
    snapshotRecord.metadata ||
    raw.metadata ||
    raw.data ||
    {};

  return metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>) : {};
}

function resolveNotificationTarget(item: NormalizedNotificationLike, userRole: string | null | undefined, panelRole: string | null) {
  const role = String(userRole || '').toLowerCase();
  const specialty = role === 'doctor'
    ? ({ cardiologist: 'cardiology', dermatologist: 'dermatology', dentist: 'dentistry' } as Record<string, string>)[panelRole || '']
    : undefined;
  const profile = { role, specialty };
  const accessible = (link: string) => link.startsWith('/') && !link.startsWith('//') && !link.includes('\\')
    && hasRouteAccess(profile, link.split(/[?#]/)[0]);
  const home = getRoleHomeRoute(profile);
  const fallback = accessible(home) ? home : null;
  const link = String(item.deepLink || '').trim();
  if (link && accessible(link)) return link;

  // Older deliveries persisted these paths. Resolve them using the same
  // role-aware destinations as new events without an explicit deep link.
  const legacy: Record<string, string> = {
    '/queue': 'queue_update',
    '/registrar/patients': 'patient_registered',
    '/lab/results': 'lab_results',
    '/admin/all-free-requests': 'all_free_requested',
  };
  const type = legacy[link.split(/[?#]/)[0]] || String(item.type || item.eventType || '').toLowerCase();
  switch (type) {
    case 'all_free_requested':
    case 'all_free_approved':
    case 'all_free_rejected':
      return accessible('/admin/all-free') ? '/admin/all-free' : fallback;
    case 'lab_results':
    case 'lab_critical_result':
    case 'lab_critical_finding':
    case 'lab_result_sent_confirmation':
    case 'lab_new_study': {
      const metadata = extractMetadata(item);
      if (role === 'lab' || role === 'admin') {
        // A tab-less /lab selects the queue before the dirty-report dialog resolves.
        const reports = '/lab?tab=reports';
        return validId(metadata.report_instance_id) ? `${reports}&instance=${metadata.report_instance_id}` : reports;
      }
      if (role === 'patient') return '/patient';
      const report = destination('lab', { id: metadata.order_id, patient_id: metadata.patient_id }, profile);
      if (report) return report;
      if (metadata.order_id == null && validId(metadata.patient_id) && canReadLabReports(profile)) {
        const pickup = `/clinical/pickup/${metadata.patient_id}`;
        if (accessible(pickup)) return pickup + '?tab=lab';
      }
      return accessible('/clinical/search') ? '/clinical/search' : fallback;
    }
    case 'patient_registered':
      if (accessible('/admin/patients')) return '/admin/patients';
      return accessible('/clinical/search') ? '/clinical/search' : fallback;
    case 'queue_status_changed':
    case 'queue_call':
    case 'queue_position':
    case 'queue_reminder':
    case 'queue_update':
    case 'queue_changed':
    case 'diagnostics_return_needed':
      return accessible('/registrar/queue') ? '/registrar/queue' : fallback;
    case 'new_appointment':
    case 'price_change':
    case 'registrar_system_alert':
      return accessible('/registrar') ? '/registrar' : fallback;
    case 'payment_notification':
    case 'security_alert':
    case 'billing_alert':
    case 'system_alert':
      return fallback;
    default:
      return null;
  }
}

interface NotificationInboxProps {
  userRole: string | null | undefined;
  notificationRole?: string;
  onClose: () => void;
}

type NormalizedNotificationLike = {
  id: string | number;
  isSeen: boolean;
  isRead: boolean;
  isArchived: boolean;
  deepLink?: string | null;
  type?: string;
  eventType?: string;
  payloadSnapshot?: unknown;
  raw?: unknown;
  title?: string;
  message?: string;
  severity?: string;
  sequenceId?: string | number;
  createdAt: string;
};

export default function NotificationInbox({ userRole, notificationRole, onClose }: NotificationInboxProps) {
  const effectiveNotificationRole = notificationRole ?? userRole;
  const mountRevision = React.useRef(0);
  const latestOpenIntent = React.useRef(0);
  React.useLayoutEffect(() => () => { mountRevision.current += 1; }, []);
  const { t, language } = useTranslation();
  const statusOptions = [
    { value: 'all', label: t('misc.ni_all') },
    { value: 'unread', label: t('misc.ni_unread') },
    { value: 'seen', label: t('misc.ni_seen') },
    { value: 'archived', label: t('misc.ni_archive') },
  ];
  const {
    getNotificationsByRole,
    getUnreadCount,
    loadNotifications,
    nextCursor,
    nextArchiveCursor,
    lastSyncAt,
    panelRole,
    isLoading,
    markAsRead,
    archiveNotification,
    markAllAsRead
  } = useNotificationCenter();
  const location = useLocation();
  const navigateToNotificationTarget = useGuardedLabNavigate();
  const { isDialogOpen: leaveGuardOpen } = useLabDirtyGuard();
  const [statusFilter, setStatusFilter] = useState('all');
  const [searchText, setSearchText] = useState('');

  const [failed, setFailed] = useState(false);
  const [failedPage, setFailedPage] = useState<{ cursor: string | null } | null>(null);
  const archived = statusFilter === 'archived';
  const cursor = archived ? nextArchiveCursor : nextCursor;
  const loadPage = React.useCallback(async (after: string | null) => {
    setFailedPage(null);
    try {
      await loadNotifications({
        status: archived ? 'archived' : 'all',
        limit: 50,
        ...(after ? { cursor: after } : {})
      });
    } catch {
      setFailedPage({ cursor: after });
    }
  }, [archived, loadNotifications]);

  React.useEffect(() => {
    if (archived) void loadPage(null);
    else setFailedPage(null);
  }, [archived, lastSyncAt, loadPage]);

  const notifications = useMemo(() => {
    const scoped = getNotificationsByRole(effectiveNotificationRole ?? null, archived);
    const query = searchText.trim().toLowerCase();

    return scoped
      .filter((item) => {
        if (statusFilter === 'unread') {
          return !item.isRead && !item.isArchived;
        }

        if (statusFilter === 'archived') {
          return Boolean(item.isArchived);
        }

        if (statusFilter === 'seen') {
          return Boolean(item.isSeen) && !item.isRead && !item.isArchived;
        }

        return !item.isArchived;
      })
      .filter((item) => {
        if (!query) {
          return true;
        }

        return (
          String(item.title || '').toLowerCase().includes(query) ||
          String(item.message || '').toLowerCase().includes(query) ||
          String(item.type || '').toLowerCase().includes(query) ||
          String(item.eventType || '').toLowerCase().includes(query)
        );
      })
      .sort((a, b) => {
        const sequenceDiff = (Number(b.sequenceId) || 0) - (Number(a.sequenceId) || 0);
        if (sequenceDiff !== 0) {
          return sequenceDiff;
        }

        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      });
  }, [getNotificationsByRole, effectiveNotificationRole, searchText, archived, statusFilter]);

  // Match the bell's recipient-scoped count, not the filtered cached page.
  const unreadCount = getUnreadCount(effectiveNotificationRole ?? null);

  const markUnreadAsRead = async (item: NormalizedNotificationLike) => {
    setFailed(false);
    // The canonical read mutation also records seen_at. A separate seen
    // request adds a round trip and a second state update for the same click.
    if (!item.isRead && !item.isArchived) {
      await markAsRead(item.id);
    }
  };

  const handleMarkRead = async (item: NormalizedNotificationLike) => {
    try {
      await markUnreadAsRead(item);
    } catch {
      setFailed(true);
      logger.warn('[NotificationInbox] failed to mark notification as read');
    }
  };

  const handleOpen = async (item: NormalizedNotificationLike) => {
    const owner = getAuthSessionGeneration();
    const openedIn = mountRevision.current;
    const intent = ++latestOpenIntent.current;
    const isCurrent = () => owner === getAuthSessionGeneration() && openedIn === mountRevision.current &&
      intent === latestOpenIntent.current;
    try {
      await markUnreadAsRead(item);
      // Only the latest click may open anything, even if its read fails.
      // Also reject an obsolete session or drawer incarnation.
      if (!isCurrent()) return;

      const notificationType = String(item.type || item.eventType || '').trim().toLowerCase();
      if (notificationType === 'message_received' && typeof window !== 'undefined') {
        const metadata = extractMetadata(item);
        const senderId = Number(metadata.sender_id);
        const detail = Number.isSafeInteger(senderId) && senderId > 0
          ? { userId: senderId }
          : {};
        window.dispatchEvent(new CustomEvent('openChat', { detail }));
        onClose();
        return;
      }

      const target = resolveNotificationTarget(item, userRole, panelRole);
      if (!target || typeof window === 'undefined') {
        return;
      }
      if (location.pathname + location.search === target) {
        onClose();
        return;
      }
      navigateToNotificationTarget(target, { onLeave: onClose });
    } catch {
      if (!isCurrent()) return;
      setFailed(true);
      logger.warn('[NotificationInbox] failed to mark notification open state');
    }
  };

  const handleArchive = async (item: { id: string | number }, event: React.MouseEvent<HTMLElement>) => {
    event.stopPropagation();
    setFailed(false);
    try {
      await archiveNotification(item.id);
    } catch {
      setFailed(true);
      logger.warn('[NotificationInbox] failed to archive notification');
    }
  };

  const handleMarkAllRead = async () => {
    setFailed(false);
    try {
      await markAllAsRead(effectiveNotificationRole);
    } catch {
      setFailed(true);
      logger.warn('[NotificationInbox] failed to mark all notifications as read');
    }
  };

  const dialog = React.useRef<HTMLDivElement>(null);
  const filterTrigger = React.useRef<HTMLButtonElement>(null);
  const closeButton = React.useRef<HTMLButtonElement>(null);
  const closeAndRestore = React.useCallback(() => {
    onClose();
    document.querySelector<HTMLElement>('[data-inbox-trigger]')?.focus();
  }, [onClose]);
  React.useEffect(() => {
    closeButton.current?.focus({ preventScroll: true });
  }, []);
  React.useLayoutEffect(() => {
    const trigger = document.querySelector<HTMLElement>('[data-inbox-trigger]');
    const escape = (event: KeyboardEvent) => {
      // A dirty-leave guard owns Escape even while its save is pending
      // and intentionally cannot be cancelled. Keep its opener mounted.
      if (event.key === 'Escape' && !leaveGuardOpen) {
        closeAndRestore();
      }
    };
    const outside = (event: Event) => {
      const target = event.target as Node;
      // A pending dirty-leave modal must own focus and its controls without
      // dismissing the inbox. Its guarded onLeave closes only on confirmation.
      if (leaveGuardOpen && target instanceof Element && target.closest('[aria-modal="true"]')) return;
      // Select renders its listbox in a body portal, outside the inbox DOM.
      const popupId = filterTrigger.current?.getAttribute('aria-controls');
      if (popupId && document.getElementById(popupId)?.contains(target)) return;
      if (!dialog.current?.contains(target) && !trigger?.contains(target)) onClose();
    };
    document.addEventListener('keydown', escape);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('keydown', escape);
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [onClose, closeAndRestore, leaveGuardOpen]);

  return (
    <div
      ref={dialog}
      role="dialog"
      aria-label={t('misc.ni_tsentr_uvedomleniy')}
      style={{
        position: 'fixed',
        top: 'var(--inbox-offset, 60px)',
        right: 8,
        boxSizing: 'border-box',
        width: 'min(420px, 100vw - 16px)',
        maxHeight: 'min(560px, 100dvh - var(--inbox-offset, 60px) - 8px)',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        borderRadius: 16,
        border: '1px solid var(--mac-border)',
        background: 'var(--mac-bg-primary)',
        boxShadow: 'var(--mac-shadow-lg)',
        zIndex: HEADER_PORTAL_Z
      }}
    >
      <div
        style={{
          padding: 14,
          borderBottom: '1px solid var(--mac-border)',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 12
        }}
      >
        <div>
          <strong style={{ display: 'block' }}>{t('misc.ni_uvedomleniya')}</strong>
          <span style={{ fontSize: 12, color: 'var(--mac-text-tertiary)' }}>
            {t('misc.ni_unread_count', { count: unreadCount })}
          </span>
        </div>
        <button
          type="button"
          ref={closeButton}
          onClick={closeAndRestore}
          style={{
            border: 'none',
            background: 'transparent',
            cursor: 'pointer',
            color: 'var(--mac-text-secondary)',
            fontSize: 18,
            lineHeight: 1
          }}
          aria-label={t('misc.ni_zakryt_tsentr_uvedomleniy')}
        >
          ✕
        </button>
      </div>

      <div style={{ padding: 14, borderBottom: '1px solid var(--mac-border)', display: 'grid', gap: 10 }}>
        <label
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '8px 10px',
            borderRadius: 12,
            border: '1px solid var(--mac-border)',
            background: 'var(--mac-bg-secondary)'
          }}
        >
          <Search size={16} />
          <Input
            type="search"
            aria-label={t('misc.ni_poisk_po_uvedomleniyam')}
            value={searchText}
            onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setSearchText(event.target.value)}
            placeholder={t('misc.ni_poisk_po_uvedomleniyam')}
            style={{
              flex: 1,
              border: 'none',
              background: 'transparent',
              outline: 'none',
              color: 'var(--mac-text-primary)'
            }}
          />
        </label>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <button
            type="button"
            onClick={() => setStatusFilter(statusFilter === 'unread' ? 'all' : 'unread')}
            style={{
              padding: '7px 10px',
              borderRadius: 999,
              border: '1px solid var(--mac-border)',
              background: statusFilter === 'unread' ? 'color-mix(in srgb, var(--mac-accent-blue), transparent 88%)' : 'var(--mac-bg-secondary)',
              color: 'var(--mac-text-primary)',
              cursor: 'pointer'
            }}
          >
            {statusFilter === 'unread' ? t('misc.ni_vse_uvedomleniya') : t('misc.ni_tolko_neprochitannye')}
          </button>

          <Select
            ref={filterTrigger}
            manageFocus
            value={statusFilter}
            onValueChange={(value) => setStatusFilter(String(value))}
            options={statusOptions}
            size="small"
            style={{ minWidth: 190 }}
            aria-label={t('misc.ni_filter')}
          ></Select>

          <button
            type="button"
            onClick={handleMarkAllRead}
            style={{
              padding: '7px 10px',
              borderRadius: 999,
              border: '1px solid var(--mac-border)',
              background: 'var(--mac-bg-secondary)',
              color: 'var(--mac-text-primary)',
              cursor: 'pointer'
            }}
          >
            {t('misc.ni_read_all')}
          </button>
        </div>
      </div>

      <div style={{ padding: 14, overflowY: 'auto', flex: 1 }}>
        {failed && <div role="alert">{t('misc.ni_action_error')}</div>}
        {failedPage && <div role="alert">{t('misc.ni_load_error')}</div>}
        {notifications.length === 0 && !isLoading && !failedPage ? (
          <div style={{ color: 'var(--mac-text-secondary)', padding: 16, textAlign: 'center' }}>
            {t('misc.ni_empty')}
          </div>
        ) : (
          notifications.map((item) => {
            const severityStyle = getSeverityStyle(item.severity);
            const Icon = item.isArchived ? Archive : item.isRead ? CheckCheck : item.isSeen ? Eye : Sparkles;

            return (
              <div
                key={item.id}
                style={{
                  width: '100%',
                  textAlign: 'left',
                  display: 'grid',
                  gap: 8,
                  border: '1px solid var(--mac-border)',
                  borderRadius: 14,
                  marginBottom: 10,
                  padding: 12,
                  background: item.isRead ? 'var(--mac-bg-secondary)' : 'color-mix(in srgb, var(--mac-accent-blue), transparent 92%)',
                  cursor: 'pointer'
                }}
              >
                  <button
                  type="button"
                  onClick={() => void handleOpen(item)}
                  style={{
                    all: 'unset',
                    display: 'grid',
                    width: '100%',
                    textAlign: 'left',
                    gap: 8,
                    cursor: 'pointer'
                  }}
                  aria-label={t('misc.ni_otkryt_uvedomlenie_item_titl', { title: item.title })}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                      <span
                        aria-hidden="true"
                        style={{
                          width: 30,
                          height: 30,
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          borderRadius: 999,
                          background: severityStyle.background,
                          color: severityStyle.color,
                          flexShrink: 0
                        }}
                      >
                        <Icon size={16} />
                      </span>
                      <div style={{ minWidth: 0 }}>
                        <strong style={{ display: 'block', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {item.title}
                        </strong>
                        <span style={{ fontSize: 12, color: 'var(--mac-text-tertiary)' }}>
                          {item.type}
                        </span>
                      </div>
                    </div>

                    <span
                      style={{
                        alignSelf: 'start',
                        fontSize: 11,
                        padding: 'var(--mac-spacing-1) var(--mac-spacing-2)',
                        borderRadius: 999,
                        background: severityStyle.background,
                        color: severityStyle.color,
                        textTransform: 'uppercase',
                        letterSpacing: '0.04em'
                      }}
                    >
                      {item.severity || 'info'}
                    </span>
                  </div>

                  <div style={{ color: 'var(--mac-text-secondary)', fontSize: 13, lineHeight: 1.45 }}>
                    {item.message}
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 8,
                      fontSize: 12,
                      color: 'var(--mac-text-tertiary)'
                    }}
                  >
                    <span>{formatDate(item.createdAt, language)}</span>
                    <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      {!item.isSeen && !item.isArchived ? <span>{t('misc.ni_new')}</span> : null}
                      {item.isArchived ? <span>{t('misc.ni_archived')}</span> : null}
                    </span>
                  </div>
                </button>

                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                  {!item.isRead && !item.isArchived ? (
                    <span
                      style={{
                        padding: '5px 8px',
                        borderRadius: 999,
                        border: '1px solid color-mix(in srgb, var(--mac-accent-blue), transparent 80%)',
                        background: 'color-mix(in srgb, var(--mac-accent-blue), transparent 88%)',
                        color: 'var(--mac-accent-blue-hover)',
                        fontSize: 11
                      }}
                    >
                      {t('misc.ni_unread_badge')}
                    </span>
                  ) : null}

                  {!item.isRead && !item.isArchived ? (
                    <button
                      type="button"
                      onClick={(event: React.MouseEvent<HTMLElement>) => {
                        event.stopPropagation();
                        void handleMarkRead(item);
                      }}
                      style={{
                        border: 'none',
                        borderRadius: 999,
                        padding: '6px 10px',
                        background: 'color-mix(in srgb, var(--mac-accent-blue), transparent 88%)',
                        color: 'var(--mac-accent-blue-hover)',
                        cursor: 'pointer'
                      }}
                    >
                      {t('misc.ni_read')}
                    </button>
                  ) : null}

                  {!item.isArchived ? (
                    <button
                      type="button"
                      onClick={(event: React.MouseEvent<HTMLElement>) => void handleArchive(item, event)}
                      style={{
                        border: 'none',
                        borderRadius: 999,
                        padding: '6px 10px',
                        background: 'var(--mac-bg-tertiary)',
                        color: 'var(--mac-text-secondary)',
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6
                      }}
                    >
                      <Archive size={14} />
                      {t('misc.ni_archive')}
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })
        )}
        {(cursor || failedPage) && (
          <button
            type="button"
            disabled={isLoading}
            onClick={() => void loadPage(failedPage ? failedPage.cursor : cursor)}
            style={{ width: '100%', padding: 10, borderRadius: 10, color: 'var(--mac-text-primary)', background: 'var(--mac-bg-secondary)' }}
          >
            {failedPage ? t('misc.btn_retry') : t('misc.ni_load_more')}
          </button>
        )}
      </div>
    </div>
  );
}

