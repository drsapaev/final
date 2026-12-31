import { useCallback, useEffect, useState, useRef } from 'react';
import NotificationInbox from './NotificationInbox';
import { useNotificationCenter } from '../../contexts/NotificationCenterContext';
import { getAuthSessionGeneration } from '../../api/client';
import { getProfile, getState, subscribe } from '../../stores/auth';
import logger from '../../utils/logger';

interface RecipientScope {
  recipientId: string | number;
  recipientType: string;
}

/**
 * GlobalNotificationCenter — renders the notification inbox dropdown
 * when `inboxOpen` is true in NotificationCenterContext.
 *
 * Unlike RoleNotificationCenter (which was per-page with its own bell),
 * this component lives in AppShell and is controlled by the header bell
 * via the context's `setInboxOpen` function.
 *
 * The user's role is resolved from the auth store, not a prop, so this
 * component works on ALL pages without per-page configuration.
 */
export default function GlobalNotificationCenter() {
  const { inboxOpen, setInboxOpen, loadNotifications, getUnreadCount } = useNotificationCenter();
  const [recipientScope, setRecipientScope] = useState<RecipientScope | null>(null);
  const lastLoadKeyRef = useRef<string | null>(null);
  const lastLoadAtRef = useRef(0);

  const shouldSkipLoad = useCallback((scope: RecipientScope | null, source: string) => {
    if (!scope?.recipientId) {
      return true;
    }

    const loadKey = `${scope.recipientType || 'unknown'}:${scope.recipientId}`;
    const now = Date.now();
    const withinCooldown = lastLoadKeyRef.current === loadKey && (now - lastLoadAtRef.current) < 15_000;

    if (withinCooldown) {
      logger.info('[GlobalNotificationCenter] skipping duplicate load', { source, loadKey, ageMs: now - lastLoadAtRef.current });
      return true;
    }

    lastLoadKeyRef.current = loadKey;
    lastLoadAtRef.current = now;
    return false;
  }, []);

  const runLoadNotifications = useCallback((source: string) => {
    if (!recipientScope || shouldSkipLoad(recipientScope, source)) {
      return Promise.resolve([]);
    }

    return loadNotifications({
      role: recipientScope.recipientType,
      recipient_id: recipientScope.recipientId,
      recipient_type: recipientScope.recipientType,
      status: 'all',
      limit: 50
    });
  }, [loadNotifications, recipientScope, shouldSkipLoad]);

  // The shell may stay mounted across logout and a new login.
  useEffect(() => {
    let previous = getState();
    let session = getAuthSessionGeneration();
    let revision = 0;
    const unsubscribe = subscribe(next => {
      const current = getAuthSessionGeneration();
      const replaced = current !== session;
      const changed = previous.profile?.id !== next.profile?.id ||
        previous.profile?.role !== next.profile?.role ||
        previous.profile?.role_name !== next.profile?.role_name ||
        previous.profile?.clinic_id !== next.profile?.clinic_id;
      const reset = replaced || changed || previous.token !== next.token;
      previous = next;
      session = current;
      revision += 1;
      if (reset) {
        lastLoadKeyRef.current = null;
        lastLoadAtRef.current = 0;
      }

      // setToken may precede setProfile. Never reuse the previous recipient
      // during this transition. Ordinary token refresh keeps its generation.
      const profile = next.profile;
      if (!next.token || !profile?.id || (replaced && !changed)) {
        setRecipientScope(null);
        return;
      }
      const recipientId = profile.id;
      const recipientType = String(profile.role || profile.role_name || 'unknown').toLowerCase();
      setRecipientScope(old => !reset && old?.recipientId === recipientId &&
        old.recipientType === recipientType ? old : { recipientId, recipientType });
    });

    if (previous.token && !previous.profile?.id) {
      const started = revision;
      const initialSession = session;
      void getProfile().then(profile => {
        if (!profile?.id || revision !== started || getAuthSessionGeneration() !== initialSession) return;
        setRecipientScope({
          recipientId: profile.id,
          recipientType: String(profile.role || profile.role_name || 'unknown').toLowerCase(),
        });
      }).catch(error => {
        if (revision === started) logger.warn('[GlobalNotificationCenter] failed to resolve recipient scope', error);
      });
    }
    return () => {
      revision += 1;
      unsubscribe();
    };
  }, []);

  // Initial load when recipient scope is resolved
  useEffect(() => {
    if (!recipientScope) return;
    runLoadNotifications('initial').catch((error) => {
      logger.warn('[GlobalNotificationCenter] initial load failed', error);
    });
  }, [runLoadNotifications, recipientScope]);

  // Refresh when inbox opens
  useEffect(() => {
    if (!inboxOpen) return;
    runLoadNotifications('open').catch((error) => {
      logger.warn('[GlobalNotificationCenter] refresh load failed', error);
    });
  }, [inboxOpen, runLoadNotifications]);

  if (!inboxOpen || !recipientScope) return null;

  return (
    <NotificationInbox
      userRole={recipientScope.recipientType}
      onClose={() => setInboxOpen(false)}
    />
  );
}
