import { useCallback, useEffect, useState, useRef } from 'react';
import NotificationInbox from './NotificationInbox';
import { useNotificationCenter } from '../../contexts/NotificationCenterContext';
import { api, getAuthSessionGeneration, type AuthSessionRequestConfig } from '../../api/client';
import { subscribe } from '../../stores/auth';
import type { AuthState, UserProfile } from '../../types/domain/auth';
import type { HttpApiError } from '../../types/errors';
import logger from '../../utils/logger';

interface RecipientScope {
  recipientId: string | number;
  userRole: string;
  sessionGeneration: number;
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
  const { inboxOpen, setInboxOpen, loadNotifications, canonicalInboxRole } = useNotificationCenter();
  const [recipientScope, setRecipientScope] = useState<RecipientScope | null>(null);
  const retryProfileRef = useRef<(() => void) | null>(null);
  const lastLoadRef = useRef<{
    key: string;
    sessionGeneration: number;
    startedAt: number;
    pending: boolean;
  } | null>(null);

  const runLoadNotifications = useCallback(async (source: string) => {
    if (!recipientScope?.recipientId || recipientScope.sessionGeneration !== getAuthSessionGeneration()) return [];

    const loadKey = `${recipientScope.userRole || 'unknown'}:${recipientScope.recipientId}`;
    const now = Date.now();
    const last = lastLoadRef.current;
    if (last?.key === loadKey && last.sessionGeneration === recipientScope.sessionGeneration &&
        (last.pending || now - last.startedAt < 15_000)) {
      logger.info('[GlobalNotificationCenter] skipping duplicate load', { source, loadKey, ageMs: now - last.startedAt });
      return [];
    }

    const attempt = { key: loadKey, sessionGeneration: recipientScope.sessionGeneration, startedAt: now, pending: true };
    lastLoadRef.current = attempt;
    try {
      return await loadNotifications({
        // No role filter: the server resolves the canonical notification role.
        recipient_id: recipientScope.recipientId,
        status: 'all',
        limit: 50
      });
    } catch (error) {
      // A failed prefetch is not a successful refresh. Allow the next explicit
      // opening to retry, but never clear a replacement session's cooldown or
      // defeat the provider's rate-limit backoff.
      if (lastLoadRef.current === attempt && attempt.sessionGeneration === getAuthSessionGeneration() &&
          (error as HttpApiError)?.response?.status !== 429) lastLoadRef.current = null;
      throw error;
    } finally {
      attempt.pending = false;
    }
  }, [loadNotifications, recipientScope]);

  // The shell may stay mounted across logout and a new login.
  useEffect(() => {
    let previous: AuthState | null = null;
    let session = getAuthSessionGeneration();
    let revision = 0;
    let profileRead: 'idle' | 'pending' | 'failed' | 'confirmed' = 'idle';

    const confirmRecipient = (started: number, current: number) => {
      profileRead = 'pending';
      // Use the same session-bound API and its existing rate-limit policy.
      // Never use the stored profile in place of server confirmation.
      const config: AuthSessionRequestConfig = { expectedAuthSessionGeneration: current };
      void api.get<UserProfile>('/auth/me', config).then(({ data: profile }) => {
        if (revision !== started || getAuthSessionGeneration() !== current) return;
        // TypeScript's generic is not runtime validation.
        if (typeof profile?.id !== 'number' || !Number.isSafeInteger(profile.id) || profile.id <= 0 ||
            typeof profile.role !== 'string' || !profile.role.trim()) {
          profileRead = 'failed';
          return;
        }
        profileRead = 'confirmed';
        setRecipientScope({
          recipientId: profile.id,
          userRole: profile.role.trim().toLowerCase(),
          sessionGeneration: current,
        });
      }).catch(() => {
        if (revision === started && getAuthSessionGeneration() === current) {
          profileRead = 'failed';
          logger.warn('[GlobalNotificationCenter] failed to resolve recipient scope');
        }
      });
    };

    retryProfileRef.current = () => {
      // A new explicit opening can retry a failed read, but cannot start a
      // second pending confirmation or resuscitate a previous login.
      if (profileRead === 'failed' && previous?.token && getAuthSessionGeneration() === session) {
        confirmRecipient(revision, session);
      }
    };

    const unsubscribe = subscribe(next => {
      const current = getAuthSessionGeneration();
      const changed = previous === null ||
        previous.token !== next.token ||
        previous.profile?.id !== next.profile?.id ||
        previous.profile?.role !== next.profile?.role ||
        previous.profile?.role_name !== next.profile?.role_name ||
        previous.profile?.is_superuser !== next.profile?.is_superuser ||
        previous.profile?.specialty !== next.profile?.specialty ||
        previous.profile?.doctor_id !== next.profile?.doctor_id ||
        previous.profile?.clinic_id !== next.profile?.clinic_id ||
        current !== session;
      previous = next;
      session = current;
      if (!changed) return;

      const started = ++revision;
      lastLoadRef.current = null;
      setRecipientScope(null);
      profileRead = 'idle';
      if (!next.token) return;

      // Stored profile and token may be installed separately; even the initial
      // mount must confirm the current recipient with the server.
      confirmRecipient(started, current);
    });

    return () => {
      revision += 1;
      retryProfileRef.current = null;
      unsubscribe();
    };
  }, []);

  // Depend on the open transition only, not on scope/result changes. A failed
  // confirmation while a bell is already open must not spin an automatic retry.
  useEffect(() => {
    if (inboxOpen) retryProfileRef.current?.();
  }, [inboxOpen]);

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

  if (!inboxOpen || !recipientScope || !canonicalInboxRole ||
      recipientScope.sessionGeneration !== getAuthSessionGeneration()) return null;

  return (
    <NotificationInbox
      userRole={recipientScope.userRole}
      notificationRole={canonicalInboxRole}
      onClose={() => setInboxOpen(false)}
    />
  );
}
