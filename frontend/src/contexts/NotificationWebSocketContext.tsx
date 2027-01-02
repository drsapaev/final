import { createContext, useCallback, useContext, useEffect, useRef, useState, useMemo, useSyncExternalStore, type ReactNode, type MutableRefObject } from 'react';
import { useLocation } from 'react-router-dom';
import { buildWsUrl } from '../api/runtime';
import { getAuthSessionGeneration } from '../api/client';
import notify, { type ToastId } from '../services/notify';
import i18n from '../i18n';
import { tokenManager } from '../utils/tokenManager';
import logger from '../utils/logger';
import { parseWsEvent } from '../utils/ws-schemas';
import { useNotificationCenter } from './NotificationCenterContext';
import { clearNotificationQueryCache } from '../api/services';
import { isPublicRoutePath } from '../routing/routeSelectors';

// Inbound WS payloads are dynamic JSON — they share the wire shape of
// { type, title, message, ... } but the backend may extend fields. We
// model the canonical surface and stash the raw payload for debug.
interface WsPayload {
  notification?: WsPayload;
  payload?: WsPayload;
  data?: WsPayload;
  type?: unknown;
  event_type?: unknown;
  notification_type?: unknown;
  title?: unknown;
  subject?: unknown;
  message?: unknown;
  content?: unknown;
  user_id?: unknown;
  role?: unknown;
  unread_count?: unknown;
  unreadCount?: unknown;
  by_role?: Record<string, unknown> | null;
  by_channel?: Record<string, unknown> | null;
  by_severity?: Record<string, unknown> | null;
  items?: unknown[];
  [key: string]: unknown;
}

interface NormalizedNotification {
  type: string;
  title: string;
  message: string;
  raw: WsPayload;
  nested: WsPayload;
}

type ToastType = 'error' | 'warning' | 'success' | 'info';

interface NotificationWebSocketContextValue {
  ws: WebSocket | null;
}

const NotificationWebSocketContext = createContext<NotificationWebSocketContextValue | null>(null);

function subscribeAuthSession(onChange: () => void): () => void {
  window.addEventListener('authStateChanged', onChange);
  // A credential-only chat rejection must also re-read the existing
  // generation, without broadcasting a stale auth-store profile.
  window.addEventListener('authSessionEnded', onChange);
  return () => {
    window.removeEventListener('authStateChanged', onChange);
    window.removeEventListener('authSessionEnded', onChange);
  };
}

// Toastify can keep the dismissed shell mounted during its exit animation.
// The notification text itself must follow the login lifetime, not the shell.
function SessionNotificationText({ owner, message }: { owner: number; message: string }) {
  const generation = useSyncExternalStore(subscribeAuthSession, getAuthSessionGeneration, getAuthSessionGeneration);
  return generation === owner ? message : null;
}

const TYPE_ALIASES: Record<string, string> = {
  queue_changed: 'queue_update',
  diagnostics_return: 'diagnostics_return_needed'
};

function normalizePayload(payload: WsPayload = {}): NormalizedNotification {
  const nested = (payload.notification || payload.payload || payload.data || payload) as Record<string, unknown>;
  const rawType =
    nested.type ||
    nested.event_type ||
    nested.notification_type ||
    payload.type ||
    payload.event_type ||
    payload.notification_type ||
    'notification';
  const normalizedRawType = String(rawType).toLowerCase();
  const type = TYPE_ALIASES[normalizedRawType] || normalizedRawType;

  const title =
    (nested.title as string) ||
    (nested.subject as string) ||
    (type === 'queue_update' ? 'Обновление очереди' : 'Уведомление');
  const message =
    (nested.message as string) ||
    (nested.content as string) ||
    (payload.message as string) ||
    (payload.content as string) ||
    '';

  return { type, title, message, raw: payload, nested };
}

interface NotificationWebSocketProviderProps {
  children: ReactNode;
}

export function NotificationWebSocketProvider({ children }: NotificationWebSocketProviderProps) {
  // audit/phase-4, BS-20: keep `ws` in BOTH a ref (for synchronous access
  // inside callbacks) AND state (so consumers re-render when the socket
  // changes after a reconnect). Previously only a ref was used, which meant:
  //   - Provider value `{ ws: ws.current }` was a NEW object every render,
  //     forcing all consumers to re-render on every Provider render even
  //     when `ws.current` hadn't changed.
  //   - And conversely, when `ws.current` DID change (reconnect), consumers
  //     reading `ws` from context saw the stale socket because ref mutation
  //     doesn't trigger re-renders.
  // The state/setWs pair fixes both: setWs is called on connect/disconnect,
  // triggering re-render with the new socket; useMemo on value stabilizes
  // identity between socket changes.
  const ws = useRef<WebSocket | null>(null);
  const [wsState, setWsState] = useState<WebSocket | null>(null);
  const ownedToastIds = useRef(new Map<ToastId, number>());
  const handleMessageRef = useRef<(data: WsPayload) => void>(() => {});
  // One server-owned inbox catch-up per authenticated WebSocket session.
  const replayRequestedForRef = useRef<WebSocket | null>(null);
  const connectRef = useRef<(() => (() => void) | undefined) | null>(null);
  const connectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const disconnectRef = useRef<(() => void) | null>(null);
  const closeOnOpenRef = useRef<WebSocket | null>(null);
  const closeOnOpenReasonRef = useRef<string>('');
  const reconnectTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shouldReconnect = useRef<boolean>(true);
  const activeRouteGeneration = useRef<number | null>(null);
  const location = useLocation();
  const isPublicRoute = isPublicRoutePath(location.pathname);
  const authGeneration = useSyncExternalStore(subscribeAuthSession, getAuthSessionGeneration, getAuthSessionGeneration);
  const hasAccessToken = Boolean(tokenManager.getAccessToken());
  const { appendNotification, replaceNotifications, updateUnreadSnapshot } =
    useNotificationCenter();

  // These notifications use the stable application ToastContainer, which
  // survives navigation and logout. Retire only IDs issued by this provider
  // for a superseded login, independently of socket cleanup or navigation.
  useEffect(() => {
    const ids = ownedToastIds.current;
    const unsubscribeRemoved = notify.onRemoval(id => { ids.delete(id); });
    const retireOldToasts = () => {
      const generation = getAuthSessionGeneration();
      for (const [id, owner] of ids) {
        if (owner !== generation) {
          ids.delete(id);
          notify.dismiss(id);
        }
      }
    };
    const unsubscribeAuth = subscribeAuthSession(retireOldToasts);
    retireOldToasts();
    return () => {
      unsubscribeAuth();
      unsubscribeRemoved();
      for (const id of ids.keys()) notify.dismiss(id);
      ids.clear();
    };
  }, []);

  const closeSocketSafely = useCallback((socket: WebSocket | null, reason: string) => {
    if (!socket) {
      return;
    }

    if (socket.readyState === WebSocket.OPEN) {
      try {
        socket.close(1000, reason);
      } catch (error) {
        logger.warn('[NotificationWS] failed to close socket', error);
      }
      return;
    }

    if (socket.readyState === WebSocket.CONNECTING) {
      closeOnOpenRef.current = socket;
      closeOnOpenReasonRef.current = reason;
    }
  }, []);

  const scheduleReconnect = useCallback(() => {
    if (!shouldReconnect.current) {
      return;
    }

    if (reconnectTimeout.current) {
      clearTimeout(reconnectTimeout.current);
    }

    reconnectTimeout.current = setTimeout(() => {
      connectRef.current?.();
    }, 3000);
  }, []);

  const applyUnreadSnapshot = useCallback((data: WsPayload) => {
    if (
      typeof data?.unread_count === 'number' ||
      typeof data?.unreadCount === 'number' ||
      data?.by_role ||
      data?.by_channel ||
      data?.by_severity
    ) {
      const snapshot = {
        total: Number(data?.unread_count ?? data?.unreadCount ?? 0),
        by_role: data?.by_role ?? null,
        by_channel: data?.by_channel ?? null,
        by_severity: data?.by_severity ?? null
      };
      updateUnreadSnapshot(snapshot, {
        replace: false,
        ...(typeof data.role === 'string' ? { role: data.role } : {})
      });
    }
  }, [updateUnreadSnapshot]);

  useEffect(() => {
    handleMessageRef.current = (data: WsPayload) => {
      const normalized = normalizePayload(data);
      // Transport and domain event are independent: the backend sends a
      // top-level "notification" envelope with the concrete event type
      // (lab_results, message_received, etc.) in its nested delivery.
      const transportType = typeof data.type === 'string' ? data.type.toLowerCase() : '';

      const invalidateNotificationCache = () => {
        clearNotificationQueryCache();
      };

      if (normalized.type === 'connection_established') {
        logger.info('[NotificationWS] handshake confirmed', {
          userId: data.user_id,
          role: data.role,
          unreadCount: data.unread_count
        });
        applyUnreadSnapshot(data);
        const currentSocket = ws.current;
        if (
          currentSocket &&
          currentSocket.readyState === WebSocket.OPEN &&
          replayRequestedForRef.current !== currentSocket
        ) {
          try {
            // Restore persisted deliveries missed during disconnect. The
            // server owns recipient scope, ordering and the bounded page.
            currentSocket.send(JSON.stringify({ type: 'notification_sync', limit: 50 }));
            replayRequestedForRef.current = currentSocket;
          } catch (error) {
            logger.warn('[NotificationWS] inbox catch-up request failed', error);
          }
        }
        return;
      }

      if (normalized.type === 'notification_sync_response') {
        invalidateNotificationCache();
        const items = Array.isArray(data.items) ? data.items : [];
        replaceNotifications(items, {
          source: 'ws',
          role: typeof data.role === 'string' ? data.role : null,
          nextCursor: typeof data.next_cursor === 'string' ? data.next_cursor : null,
          unreadSnapshot: {
            total: Number(data.unread_count ?? data.unreadCount ?? 0),
            by_role: data.by_role || {},
            by_channel: data.by_channel || {},
            by_severity: data.by_severity || {}
          },
          lastSyncAt: new Date().toISOString()
        });
        return;
      }

      if (
        normalized.type === 'notification_seen_ack' ||
        normalized.type === 'notification_read_ack' ||
        normalized.type === 'notification_archive_ack' ||
        normalized.type === 'notification_mark_all_read_ack'
      ) {
        invalidateNotificationCache();
        applyUnreadSnapshot(data);
        return;
      }

      if (transportType === 'notification_update') {
        invalidateNotificationCache();
        applyUnreadSnapshot(data);
        const currentSocket = ws.current;
        if (currentSocket && currentSocket.readyState === WebSocket.OPEN) {
          try {
            currentSocket.send(JSON.stringify({ type: 'notification_sync', limit: 50 }));
          } catch (error) {
            logger.warn('[NotificationWS] notification state refresh failed', error);
          }
        }
        return;
      }

      if (
        transportType === 'notification' ||
        normalized.type === 'notification' ||
        normalized.type === 'queue_update' ||
        normalized.type === 'diagnostics_return_needed' ||
        normalized.type === 'system_alert'
      ) {
        invalidateNotificationCache();
        const notification = appendNotification(
          {
            ...data,
            ...normalized.nested,
            type: normalized.type,
            title: normalized.title,
            message: normalized.message
          },
          'ws'
        );
        if (!notification || notification.isRead || notification.isSeen || notification.isArchived) return;

        const toastMessage = notification.message
          ? `${notification.title}: ${notification.message}`
          : (notification.title ?? '');
        const toastType: ToastType = String(notification.severity ?? '').toLowerCase() === 'critical' ||
          (notification.type ?? '').includes('error')
          ? 'error'
          : (notification.type ?? '').includes('warning') || (notification.type ?? '').includes('alert')
            ? 'warning'
            : (notification.type ?? '').includes('success')
              ? 'success'
              : 'info';

        const owner = getAuthSessionGeneration();
        const toastId = notify[toastType](<SessionNotificationText owner={owner} message={toastMessage} />);
        if (toastId !== undefined) ownedToastIds.current.set(toastId, owner);

        if (
          // ChatContext owns desktop alerts for incoming chat messages.
          notification.type !== 'message_received' &&
          typeof Notification !== 'undefined' &&
          document.hidden &&
          Notification.permission === 'granted'
        ) {
          // Keep clinical text off the OS notification surface.
          new Notification(i18n.t('misc.ni_tsentr_uvedomleniy'), { tag: notification.id });
        }
      }
    };
  }, [appendNotification, applyUnreadSnapshot, replaceNotifications]);

  const connect = useCallback((): (() => void) | undefined => {
    if (reconnectTimeout.current) {
      clearTimeout(reconnectTimeout.current);
      reconnectTimeout.current = null;
    }

    if (ws.current && (
      ws.current.readyState === WebSocket.OPEN ||
      ws.current.readyState === WebSocket.CONNECTING
    )) {
      return () => {};
    }

    const token = tokenManager.getAccessToken();
    if (!token || !tokenManager.isTokenValid()) {
      scheduleReconnect();
      return () => {};
    }

    // Bind each existing connection callback to its login generation.
    const generation = getAuthSessionGeneration();
    if (!shouldReconnect.current || activeRouteGeneration.current !== generation) return;
    const wsUrl = `${buildWsUrl('/api/v1/ws/notifications/connect')}`;
    const socket = new WebSocket(wsUrl, [`bearer.${token}`]);  // P1-6: token via subprotocol;
    ws.current = socket;
    // audit/phase-4, BS-20: sync state so consumers re-render with the new
    // socket reference and useMemo below can produce a stable value.
    setWsState(socket);

    socket.onopen = () => {
      if (closeOnOpenRef.current === socket) {
        closeOnOpenRef.current = null;
        const reason = closeOnOpenReasonRef.current || 'Public route';
        closeOnOpenReasonRef.current = '';
        try {
          socket.close(1000, reason);
        } catch (error) {
          logger.warn('[NotificationWS] failed to close socket after connect', error);
        }
        return;
      }

      logger.info('[NotificationWS] connected');
    };

    socket.onmessage = (event: MessageEvent) => {
      // Reject a replaced connection or login before processing, even while
      // React is still committing the previous connection's cleanup.
      if (ws.current !== socket || getAuthSessionGeneration() !== generation) return;
      try {
        const parsed = parseWsEvent(event.data as string);
        if (!parsed) return;
        const data = parsed as Record<string, unknown>;
        if (!data) return;
        handleMessageRef.current(data);
      } catch (error) {
        logger.error('[NotificationWS] failed to parse message', error);
      }
    };

    socket.onclose = (event: CloseEvent) => {
      const ownsCurrentSocket = ws.current === socket;
      if (replayRequestedForRef.current === socket) {
        replayRequestedForRef.current = null;
      }
      if (ownsCurrentSocket) {
        ws.current = null;
        // audit/phase-4, BS-20: clear state so consumers see the disconnect.
        setWsState(null);
      }
      if (closeOnOpenRef.current === socket) {
        closeOnOpenRef.current = null;
        closeOnOpenReasonRef.current = '';
      }
      logger.info('[NotificationWS] closed', { code: event.code, reason: event.reason });
      // A delayed close of a retired socket must not replace the current
      // connection's reconnect timer or schedule another retry.
      if (ownsCurrentSocket && shouldReconnect.current) {
        scheduleReconnect();
      }
    };

    socket.onerror = () => {
      logger.warn('[NotificationWS] socket error, reconnecting');
      try {
        socket.close();
      } catch (error) {
        logger.warn('[NotificationWS] failed to close errored socket', error);
      }
    };

    return () => {
      shouldReconnect.current = false;
      closeSocketSafely(socket, 'Unmount');
    };
  }, [closeSocketSafely, scheduleReconnect]);

  (connectRef as MutableRefObject<typeof connect | null>).current = connect;

  // Keep one connection for a protected login; retire it at public-route or session boundaries.
  useEffect(() => {
    activeRouteGeneration.current = authGeneration;
    shouldReconnect.current = !isPublicRoute && hasAccessToken;

    if (connectTimerRef.current) {
      clearTimeout(connectTimerRef.current);
      connectTimerRef.current = null;
    }

    if (reconnectTimeout.current) {
      clearTimeout(reconnectTimeout.current);
      reconnectTimeout.current = null;
    }

    if (!shouldReconnect.current) {
      if (disconnectRef.current) {
        disconnectRef.current();
        disconnectRef.current = null;
      }
      const socket = ws.current;
      closeSocketSafely(socket, isPublicRoute ? 'Public route' : 'Session ended');
      return () => {};
    }

    connectTimerRef.current = setTimeout(() => {
      disconnectRef.current = connectRef.current?.() || null;
    }, 0);

    return () => {
      activeRouteGeneration.current = null;
      shouldReconnect.current = false;
      if (connectTimerRef.current) {
        clearTimeout(connectTimerRef.current);
        connectTimerRef.current = null;
      }
      if (disconnectRef.current) {
        disconnectRef.current();
        disconnectRef.current = null;
      }
      if (reconnectTimeout.current) {
        clearTimeout(reconnectTimeout.current);
      }
      closeSocketSafely(ws.current, 'Unmount');
    };
  }, [closeSocketSafely, connect, isPublicRoute, hasAccessToken, authGeneration]);

  // audit/phase-4, BS-20: memoize the value so its identity is stable
  // between socket changes. Consumers re-render only when wsState actually
  // changes (connect / disconnect / reconnect), not on every Provider
  // render triggered by unrelated state in parent components.
  const value = useMemo<{ ws: WebSocket | null }>(() => ({ ws: wsState }), [wsState]);

  return (
    <NotificationWebSocketContext.Provider value={value}>
      {children}
    </NotificationWebSocketContext.Provider>
  );
}


export function useNotificationWebSocket(): NotificationWebSocketContextValue | null {
  return useContext(NotificationWebSocketContext);
}
