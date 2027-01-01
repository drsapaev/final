import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { getState, subscribe } from '../stores/auth';
import { clearNotificationQueryCache, notificationsService } from '../api/services';
import logger from '../utils/logger';
import type { HttpApiError } from '../types/errors';

// ---- Domain types ----
// The notification protocol is dynamic JSON from both WS push and REST
// poll. We model the canonical surface and let extra fields ride via the
// index signature.

type NotificationRole = 'doctor' | 'registrar' | 'lab' | 'patient' | 'dentist' | 'admin' | 'unknown' | string;
type NotificationSeverity = 'info' | 'warning' | 'error' | 'critical' | string;
type NotificationPriority = 'normal' | 'high' | 'low' | string;
type DeliveryStatus = 'pending' | 'seen' | 'read' | 'archived' | 'failed' | string | null;

type ByGroup = Record<string, number>;

interface UnreadSnapshot {
  total: number;
  by_role: ByGroup;
  by_channel: ByGroup;
  by_severity: ByGroup;
}

interface NormalizedNotification {
  id: string;
  deliveryId: string | number | null;
  eventId: string | number | null;
  sequenceId: number;
  type: string;
  notificationType: string;
  eventType: string;
  title: string;
  message: string;
  severity: NotificationSeverity;
  priority: NotificationPriority;
  recipientType: string | null;
  recipientId: string | number | null;
  role: NotificationRole | null;
  departmentKey: string | null;
  channel: string;
  status: DeliveryStatus;
  deliveryStatus: DeliveryStatus;
  isRead: boolean;
  isSeen: boolean;
  isArchived: boolean;
  correlationId: string | null;
  dedupKey: string | null;
  deepLink: string | null;
  payloadSnapshot: unknown;
  createdAt: string;
  dispatchedAt: string | null;
  firstDeliveredAt: string | null;
  seenAt: string | null;
  readAt: string | null;
  archivedAt: string | null;
  raw: unknown;
}

interface RawNotification {
  id?: string | number;
  delivery_id?: string | number;
  deliveryId?: string | number;
  notification_id?: string | number;
  event_id?: string | number;
  eventId?: string | number;
  sequence_id?: string | number;
  sequenceId?: string | number;
  type?: string;
  event_type?: string;
  notification_type?: string;
  eventType?: string;
  role?: string;
  target_role?: string;
  recipient_role?: string;
  recipientType?: string;
  recipient_type?: string;
  recipient_id?: string | number;
  recipientId?: string | number;
  department_key?: string;
  departmentKey?: string;
  department?: string;
  title?: string;
  subject?: string;
  message?: string;
  body?: string;
  content?: string;
  severity?: string;
  priority?: string;
  channel?: string;
  delivery_status?: string;
  deliveryStatus?: string;
  status?: string;
  is_read?: boolean;
  isRead?: boolean;
  read_at?: string;
  readAt?: string;
  is_seen?: boolean;
  isSeen?: boolean;
  seen_at?: string;
  seenAt?: string;
  is_archived?: boolean;
  isArchived?: boolean;
  archived_at?: string;
  archivedAt?: string;
  correlation_id?: string;
  correlationId?: string;
  dedup_key?: string;
  dedupKey?: string;
  deep_link?: string;
  deepLink?: string;
  payload_snapshot?: unknown;
  payloadSnapshot?: unknown;
  created_at?: string;
  createdAt?: string;
  dispatched_at?: string;
  dispatchedAt?: string;
  first_delivered_at?: string;
  firstDeliveredAt?: string;
  [key: string]: unknown;
}

interface InboxResponse {
  role?: string;
  next_cursor?: string | null;
  items?: RawNotification[];
  results?: RawNotification[];
  data?: RawNotification[];
  notifications?: RawNotification[];
  unread_count?: number;
  total?: number;
  by_role?: ByGroup;
  by_channel?: ByGroup;
  by_severity?: ByGroup;
  [key: string]: unknown;
}

interface UnreadCountResponse {
  total?: number;
  unread_count?: number;
  unreadCount?: number;
  by_role?: ByGroup;
  by_channel?: ByGroup;
  by_severity?: ByGroup;
  [key: string]: unknown;
}

interface SyncParams {
  status?: string;
  cursor?: string | null;
  replace?: boolean;
  role?: string | null;
  department_key?: string | null;
  [key: string]: unknown;
}

interface ReplaceNotificationsMeta {
  role?: string | null;
  nextCursor?: string | null;
  source?: string;
  unreadSnapshot?: UnreadSnapshot | Record<string, unknown>;
  lastSyncAt?: string;
}

interface UpdateUnreadSnapshotOptions {
  role?: string | null;
  replace?: boolean;
}

interface NotificationCenterContextValue {
  canonicalInboxRole: string | null;
  panelRole: string | null;
  nextCursor: string | null;
  nextArchiveCursor: string | null;
  inbox: NormalizedNotification[];
  unreadSnapshot: UnreadSnapshot;
  lastSyncAt: string | null;
  isLoading: boolean;
  inboxOpen: boolean;
  setInboxOpen: Dispatch<SetStateAction<boolean>>;
  replaceNotifications: (items: RawNotification[] | unknown[], meta?: ReplaceNotificationsMeta) => NormalizedNotification[];
  updateUnreadSnapshot: (snapshot: UnreadSnapshot | Record<string, unknown>, options?: UpdateUnreadSnapshotOptions) => void;
  appendNotification: (event: RawNotification | Record<string, unknown>, source?: string) => NormalizedNotification | null;
  loadNotifications: (params?: SyncParams) => Promise<NormalizedNotification[]>;
  syncNotifications: (params?: SyncParams) => Promise<NormalizedNotification[]>;
  refreshUnreadCounts: (params?: SyncParams) => Promise<UnreadSnapshot>;
  markAsSeen: (notificationId: string | number) => Promise<unknown>;
  markAsRead: (notificationId: string | number) => Promise<unknown>;
  archiveNotification: (notificationId: string | number) => Promise<unknown>;
  markAllAsRead: (role?: string | null, departmentKey?: string | null) => Promise<unknown>;
  getNotificationsByRole: (role: string | null, archived?: boolean) => NormalizedNotification[];
  getUnreadCount: (role?: string | null) => number;
}

interface NotificationCenterProviderProps {
  children: ReactNode;
}

const NotificationCenterContext = createContext<NotificationCenterContextValue | null>(null);

export const ROLE_NOTIFICATION_TYPES: Record<string, string[]> = {
  doctor: [
    'message_received',
    'appointment_reminder',
    'appointment_confirmation',
    'visit_confirmation',
    'queue_update',
    'queue_call',
    'queue_position',
    'queue_reminder',
    'diagnostics_return_needed',
    'schedule_change',
    'lab_results',
    'lab_critical_result',
    'lab_result_sent_confirmation',
    'security_alert',
    'system_alert'
  ],
  registrar: [
    'new_appointment',
    'all_free_requested',
    'all_free_approved',
    'all_free_rejected',
    'message_received',
    'appointment_reminder',
    'appointment_confirmation',
    'visit_confirmation',
    'queue_update',
    'queue_call',
    'queue_position',
    'queue_reminder',
    'queue_status_changed',
    'price_change',
    'patient_registered',
    'registrar_system_alert',
    'billing_alert',
    'security_alert',
    'system_alert'
  ],
  lab: [
    'lab_new_study',
    'diagnostics_return_needed',
    'lab_critical_finding',
    'lab_critical_result',
    'lab_result_sent_confirmation',
    'lab_results',
    'prescription_ready',
    'system_alert'
  ],
  patient: [
    'message_received',
    'all_free_approved',
    'all_free_rejected',
    'appointment_reminder',
    'schedule_change',
    'appointment_confirmation',
    'visit_confirmation',
    'payment_notification',
    'lab_results',
    'queue_update',
    'queue_call',
    'queue_position',
    'queue_reminder',
    'diagnostics_return_needed'
  ],
  cardiologist: [
    'message_received',
    'appointment_reminder',
    'appointment_confirmation',
    'visit_confirmation',
    'queue_update',
    'queue_call',
    'queue_position',
    'queue_reminder',
    'diagnostics_return_needed',
    'schedule_change',
    'lab_results',
    'lab_critical_result',
    'lab_result_sent_confirmation',
    'system_alert'
  ],
  dermatologist: [
    'message_received',
    'appointment_reminder',
    'appointment_confirmation',
    'visit_confirmation',
    'queue_update',
    'queue_call',
    'queue_position',
    'queue_reminder',
    'diagnostics_return_needed',
    'schedule_change',
    'lab_results',
    'lab_critical_result',
    'lab_result_sent_confirmation',
    'system_alert'
  ],
  dentist: [
    'message_received',
    'appointment_reminder',
    'appointment_confirmation',
    'visit_confirmation',
    'queue_update',
    'queue_call',
    'queue_position',
    'queue_reminder',
    'diagnostics_return_needed',
    'schedule_change',
    'lab_results',
    'lab_critical_result',
    'lab_result_sent_confirmation',
    'system_alert'
  ],
  admin: [
    'all_free_requested',
    'all_free_approved',
    'all_free_rejected',
    'message_received',
    'new_appointment',
    'price_change',
    'queue_status_changed',
    'patient_registered',
    'registrar_system_alert',
    'system_alert',
    'security_alert',
    'billing_alert',
    'queue_update',
    'queue_call',
    'queue_position',
    'queue_reminder'
  ]
};

const TYPE_ALIASES: Record<string, string> = {
  queue_changed: 'queue_update',
  diagnostics_return: 'diagnostics_return_needed',
  queue_status: 'queue_status_changed',
  payment_update: 'payment_notification',
  payment_success: 'payment_notification',
  result_ready: 'lab_results',
  appointment_rescheduled: 'schedule_change',
  appointment_cancelled: 'schedule_change',
  all_free_pending: 'all_free_requested',
  all_free_declined: 'all_free_rejected',
  allfree_requested: 'all_free_requested',
  allfree_approved: 'all_free_approved',
  allfree_rejected: 'all_free_rejected',
  notification_message_received: 'message_received',
  lab_result_ready: 'lab_results',
  lab_critical: 'lab_critical_result',
  lab_new_assignment: 'lab_new_study',
  lab_result_sent: 'lab_result_sent_confirmation',
  registrar_alert: 'registrar_system_alert',
  security_warning: 'security_alert',
  billing_warning: 'billing_alert',
  patient_create: 'patient_registered',
  payment_notification: 'payment_notification',
  queue_update: 'queue_update',
  queue_call: 'queue_call',
  queue_position: 'queue_position',
  queue_reminder: 'queue_reminder',
  diagnostics_return_needed: 'diagnostics_return_needed',
  all_free_requested: 'all_free_requested',
  all_free_approved: 'all_free_approved',
  all_free_rejected: 'all_free_rejected',
  message_received: 'message_received',
  new_appointment: 'new_appointment',
  price_change: 'price_change',
  queue_status_changed: 'queue_status_changed',
  patient_registered: 'patient_registered',
  appointment_confirmation: 'appointment_confirmation',
  appointment_reminder: 'appointment_reminder',
  schedule_change: 'schedule_change',
  visit_confirmation: 'visit_confirmation',
  lab_results: 'lab_results',
  lab_critical_result: 'lab_critical_result',
  lab_new_study: 'lab_new_study',
  lab_critical_finding: 'lab_critical_finding',
  lab_result_sent_confirmation: 'lab_result_sent_confirmation',
  prescription_ready: 'prescription_ready',
  registrar_system_alert: 'registrar_system_alert',
  security_alert: 'security_alert',
  billing_alert: 'billing_alert',
  system_alert: 'system_alert'
};

const EMPTY_UNREAD_SNAPSHOT = {
  total: 0,
  by_role: {},
  by_channel: {},
  by_severity: {}
};

const RECENT_DELIVERIES_LIMIT = 500;

function normalizeSlug(value: unknown): string {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
}

function normalizeRole(role: unknown): string | null {
  const normalized = normalizeSlug(role);
  return normalized || null;
}

function normalizeDepartmentKey(departmentKey: unknown): string | null {
  const normalized = normalizeSlug(departmentKey);
  return normalized || null;
}

function normalizeNotificationType(type: unknown): string {
  const normalized = normalizeSlug(type || 'notification');
  return TYPE_ALIASES[normalized as keyof typeof TYPE_ALIASES] || normalized;
}

function extractItems(payload: unknown): RawNotification[] {
  if (Array.isArray(payload)) {
    return payload as RawNotification[];
  }

  const p = (payload || {}) as InboxResponse;
  return (
    p.items ||
    p.results ||
    p.data ||
    p.notifications ||
    []
  );
}

function normalizeNotification(input: RawNotification | Record<string, unknown>, source = 'api'): NormalizedNotification {
  // Normalize the input shape: callers can pass either a typed
  // RawNotification or an arbitrary Record<string, unknown> (e.g. when
  // forwarding raw WS payloads). Cast to a unified accessor so property
  // reads resolve to concrete types instead of `unknown` from the
  // RawNotification index signature.
  const raw = input as RawNotification & Record<string, unknown>;
  const createdAt =
    raw.created_at ||
    raw.createdAt ||
    raw.dispatched_at ||
    raw.dispatchedAt ||
    raw.first_delivered_at ||
    raw.firstDeliveredAt ||
    new Date().toISOString();

  const type = normalizeNotificationType(
    raw.type || raw.event_type || raw.notification_type || raw.eventType
  );
  const status = raw.delivery_status || raw.deliveryStatus || raw.status || null;
  const role = normalizeRole(
    raw.role || raw.target_role || raw.recipient_role || raw.recipientType
  );

  return {
    id: String(
      raw.delivery_id ||
        raw.deliveryId ||
        raw.id ||
        raw.notification_id ||
        raw.event_id ||
        `${source}-${Date.now()}-${Math.random()}`
    ),
    deliveryId: raw.delivery_id ?? raw.deliveryId ?? raw.id ?? null,
    eventId: raw.event_id ?? raw.eventId ?? null,
    sequenceId: Number(raw.sequence_id ?? raw.sequenceId ?? 0),
    type,
    notificationType: type,
    eventType: type,
    title: (raw.title as string) || (raw.subject as string) || 'Уведомление',
    message: (raw.message as string) || (raw.body as string) || (raw.content as string) || '',
    severity: (raw.severity as string) || 'info',
    priority: (raw.priority as string) || 'normal',
    recipientType: (raw.recipient_type as string) || (raw.recipientType as string) || null,
    recipientId: (raw.recipient_id as string | number) || (raw.recipientId as string | number) || null,
    role,
    departmentKey: normalizeDepartmentKey(
      (raw.department_key as string) || (raw.departmentKey as string) || (raw.department as string)
    ),
    channel: (raw.channel as string) || 'in_app_inbox',
    status,
    deliveryStatus: status,
    isRead: Boolean(
      raw.is_read ?? raw.isRead ?? raw.read_at ?? raw.readAt ?? (status === 'read' || status === 'archived')
    ),
    isSeen: Boolean(
      raw.is_seen ?? raw.isSeen ?? raw.seen_at ?? raw.seenAt ?? (status === 'seen' || status === 'read' || status === 'archived')
    ),
    isArchived: Boolean(
      raw.is_archived ?? raw.isArchived ?? raw.archived_at ?? raw.archivedAt ?? (status === 'archived')
    ),
    correlationId: (raw.correlation_id as string) || (raw.correlationId as string) || null,
    dedupKey: (raw.dedup_key as string) || (raw.dedupKey as string) || null,
    deepLink: (raw.deep_link as string) || (raw.deepLink as string) || null,
    payloadSnapshot: raw.payload_snapshot ?? raw.payloadSnapshot ?? null,
    createdAt,
    dispatchedAt: (raw.dispatched_at as string) || (raw.dispatchedAt as string) || null,
    firstDeliveredAt: (raw.first_delivered_at as string) || (raw.firstDeliveredAt as string) || null,
    seenAt: (raw.seen_at as string) || (raw.seenAt as string) || null,
    readAt: (raw.read_at as string) || (raw.readAt as string) || null,
    archivedAt: (raw.archived_at as string) || (raw.archivedAt as string) || null,
    raw: input
  };
}

function mergeInboxItems(current: NormalizedNotification[], incoming: NormalizedNotification[]): NormalizedNotification[] {
  const byId = new Map<string, NormalizedNotification>();

  for (const item of current) {
    byId.set(String(item.id), item);
  }

  for (const item of incoming) {
    byId.set(item.id, item);
  }

  return Array.from(byId.values()).sort((a, b) => {
    const sequenceDiff = (Number(b.sequenceId) || 0) - (Number(a.sequenceId) || 0);
    if (sequenceDiff !== 0) {
      return sequenceDiff;
    }

    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });
}

function isUnread(item: NormalizedNotification): boolean {
  return !item.isRead && !item.isArchived;
}

function getUnreadSnapshotFromResponse(payload: unknown): UnreadSnapshot {
  const p = (payload || {}) as UnreadCountResponse;
  const total =
    p?.total ??
    p?.unread_count ??
    p?.unreadCount ??
    0;

  return {
    total: Number(total),
    by_role: p?.by_role || {},
    by_channel: p?.by_channel || {},
    by_severity: p?.by_severity || {}
  };
}

export function applyUnreadSnapshot(
  currentSnapshot: UnreadSnapshot = EMPTY_UNREAD_SNAPSHOT,
  payload: Record<string, unknown> | UnreadSnapshot = {},
  replace = false
): UnreadSnapshot {
  const normalized = getUnreadSnapshotFromResponse(payload);
  const p = payload as UnreadCountResponse;
  const hasExplicitTotal =
    p?.total !== undefined ||
    p?.unread_count !== undefined ||
    p?.unreadCount !== undefined;

  if (replace) {
    return normalized;
  }

  return {
    total: hasExplicitTotal ? normalized.total : currentSnapshot.total,
    by_role: p?.by_role === undefined ? currentSnapshot.by_role : normalized.by_role,
    by_channel: p?.by_channel === undefined ? currentSnapshot.by_channel : normalized.by_channel,
    by_severity: p?.by_severity === undefined ? currentSnapshot.by_severity : normalized.by_severity
  };
}

// The profile can say Doctor while deliveries belong to a specialty. Let
// the server infer this scope on reads, and use the returned role in the UI.
function requestScope(params: SyncParams) {
  const scope = { ...params };
  delete scope.replace;
  if (!scope.role || normalizeRole(scope.role) === 'doctor') delete scope.role;
  return scope;
}

export function NotificationCenterProvider({ children }: NotificationCenterProviderProps) {
  const [inbox, setInbox] = useState<NormalizedNotification[]>([]);
  const [archive, setArchive] = useState<NormalizedNotification[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [nextArchiveCursor, setNextArchiveCursor] = useState<string | null>(null);
  const [canonicalInboxRole, setCanonicalInboxRole] = useState<string | null>(null);
  const [panelRole, setPanelRole] = useState<string | null>(null);
  const [unreadSnapshot, setUnreadSnapshot] = useState<UnreadSnapshot>(EMPTY_UNREAD_SNAPSHOT);
  const [lastSyncAt, setLastSyncAt] = useState<string | null>(null);
  const [pendingLoads, setPendingLoads] = useState(0);
  const isLoading = pendingLoads > 0;
  const [inboxOpen, setInboxOpen] = useState<boolean>(false);
  const inboxRef = useRef<NormalizedNotification[]>(inbox);
  const unreadSnapshotRef = useRef<UnreadSnapshot>(unreadSnapshot);
  const scopeRef = useRef<SyncParams>({});
  // Replace the entire revision object on an owner change, including same-ID logins.
  const version = useRef({ all: 0, archived: 0, unread: 0 });
  const recentIds = useRef(new Set<string>());
  const unreadCooldownUntilRef = useRef(0);
  const inboxCooldownUntilRef = useRef(0);

  useLayoutEffect(() => {
    let previous = getState();
    const unsubscribe = subscribe(next => {
      const changed = previous.token !== next.token ||
        previous.profile?.id !== next.profile?.id ||
        previous.profile?.role !== next.profile?.role ||
        previous.profile?.role_name !== next.profile?.role_name ||
        previous.profile?.is_superuser !== next.profile?.is_superuser ||
        previous.profile?.specialty !== next.profile?.specialty ||
        previous.profile?.doctor_id !== next.profile?.doctor_id ||
        previous.profile?.clinic_id !== next.profile?.clinic_id;
      previous = next;
      if (!changed) return;

      // Invalidate both layers before a new user's first request.
      version.current = { all: 0, archived: 0, unread: 0 };
      clearNotificationQueryCache();
      scopeRef.current = {};
      recentIds.current.clear();
      setArchive([]);
      setNextArchiveCursor(null);
      setNextCursor(null);
      setPanelRole(null);
      unreadCooldownUntilRef.current = 0;
      inboxCooldownUntilRef.current = 0;
      inboxRef.current = [];
      unreadSnapshotRef.current = EMPTY_UNREAD_SNAPSHOT;
      setInbox([]);
      setCanonicalInboxRole(null);
      setUnreadSnapshot(EMPTY_UNREAD_SNAPSHOT);
      setInboxOpen(false);
      setPendingLoads(0);
      setLastSyncAt(null);
    });
    return unsubscribe;
  }, []);

  // Ref updates are synchronous, even when React batches several socket
  // messages. React state updaters must not have side effects in StrictMode.
  const commitInbox = useCallback((items: NormalizedNotification[]) => {
    inboxRef.current = items;
    setInbox(items);
  }, []);

  const remember = useCallback((items: NormalizedNotification[]) => {
    const ids = recentIds.current;
    for (const item of items) {
      ids.delete(item.id);
      ids.add(item.id);
      if (ids.size > RECENT_DELIVERIES_LIMIT) ids.delete(ids.values().next().value!);
    }
  }, []);

  const updateUnreadSnapshot = useCallback((snapshot: UnreadSnapshot | Record<string, unknown>, options: UpdateUnreadSnapshotOptions = {}) => {
    ++version.current.unread;
    if (options.role) setPanelRole(normalizeRole(options.role));
    unreadSnapshotRef.current = applyUnreadSnapshot(unreadSnapshotRef.current, snapshot, options.replace);
    setUnreadSnapshot(unreadSnapshotRef.current);
  }, []);

  const replaceNotifications = useCallback((items: unknown[], meta: ReplaceNotificationsMeta = {}) => {
    ++version.current.all;
    const normalized = items.map((item) => normalizeNotification(item as RawNotification, meta.source));
    // This is an authoritative first page. Rows omitted after a remote
    // archive or expiration must disappear, even if cached locally.
    remember(normalized);
    commitInbox(mergeInboxItems([], normalized.filter(item => !item.isArchived)));
    setNextCursor(meta.nextCursor ?? null);
    if (meta.role) {
      const role = normalizeRole(meta.role);
      setPanelRole(role);
      if (meta.source === 'ws') setCanonicalInboxRole(role);
    }
    updateUnreadSnapshot(meta.unreadSnapshot ?? { total: normalized.filter(isUnread).length }, { replace: true });
    setLastSyncAt(meta.lastSyncAt || new Date().toISOString());
    return normalized;
  }, [commitInbox, remember, updateUnreadSnapshot]);

  const refreshUnreadCounts = useCallback(async (params: SyncParams = {}) => {
    if (Date.now() < unreadCooldownUntilRef.current) return unreadSnapshotRef.current;
    const owner = version.current;
    const revision = ++owner.unread;
    try {
      const payload = await notificationsService.getUnreadCount(requestScope({ ...scopeRef.current, ...params }));
      if (owner === version.current && revision === owner.unread) {
        updateUnreadSnapshot(getUnreadSnapshotFromResponse(payload), { replace: true });
      }
    } catch (error) {
      if (owner !== version.current || revision !== owner.unread) return EMPTY_UNREAD_SNAPSHOT;
      if ((error as HttpApiError)?.response?.status === 429) unreadCooldownUntilRef.current = Date.now() + 60_000;
      logger.warn('[NotificationCenter] unread count refresh failed');
    }
    return owner === version.current ? unreadSnapshotRef.current : EMPTY_UNREAD_SNAPSHOT;
  }, [updateUnreadSnapshot]);

  const syncNotifications = useCallback(async (params: SyncParams = {}) => {
    const status = params.status === 'archived' ? 'archived' : 'all';
    if (params.recipient_id != null) {
      if (scopeRef.current.recipient_id != null && scopeRef.current.recipient_id !== params.recipient_id) {
        version.current = { all: 0, archived: 0, unread: 0 };
        setPendingLoads(0);
        clearNotificationQueryCache();
        setCanonicalInboxRole(null);
        inboxCooldownUntilRef.current = 0;
        unreadCooldownUntilRef.current = 0;
        setInboxOpen(false);
        recentIds.current.clear();
        setArchive([]);
        setNextArchiveCursor(null);
        setPanelRole(null);
        replaceNotifications([], { unreadSnapshot: EMPTY_UNREAD_SNAPSHOT });
      }
      scopeRef.current = requestScope({
        recipient_id: params.recipient_id,
        recipient_type: params.recipient_type,
        role: params.role,
      });
    }
    if (Date.now() < inboxCooldownUntilRef.current) throw new Error('Notification requests temporarily rate limited');
    const query = requestScope({ ...scopeRef.current, status, limit: 50, ...params });
    const owner = version.current;
    const revision = ++owner[status];
    const before = status === 'all' && !params.cursor ? new Set(inboxRef.current.map(item => item.id)) : null;
    setPendingLoads(count => count + 1);
    try {
      const payload = await notificationsService.getInbox(query) as InboxResponse;
      if (owner !== version.current) return [];
      if (revision !== owner[status]) return inboxRef.current;
      const items = extractItems(payload);
      const cursor = payload.next_cursor ?? null;
      if (before) {
        // Only the unfiltered first page identifies the global notification role.
        if (query.role == null) {
          const role = typeof payload.role === 'string' ? normalizeRole(payload.role) : null;
          setCanonicalInboxRole(role);
          setPanelRole(role);
        }
        // A live delivery can arrive while REST is in flight.
        const arrivals = inboxRef.current.filter(item => !before.has(item.id));
        const normalized = replaceNotifications(items, {
          role: payload.role || query.role,
          nextCursor: cursor,
          unreadSnapshot: payload.unread_count == null ? undefined : { total: payload.unread_count }
        });
        if (arrivals.length) commitInbox(mergeInboxItems(arrivals, inboxRef.current));
        if (arrivals.length || payload.unread_count == null) await refreshUnreadCounts();
        return owner === version.current ? normalized : [];
      }
      const normalized = items.map(item => normalizeNotification(item));
      remember(normalized);
      if (status === 'archived') {
        setArchive(current => mergeInboxItems(params.cursor ? current : [], normalized));
        setNextArchiveCursor(cursor);
      } else {
        commitInbox(mergeInboxItems(inboxRef.current, normalized.filter(item => !item.isArchived)));
        setNextCursor(cursor);
      }
      return normalized;
    } catch (error) {
      if (owner !== version.current) return [];
      if (revision !== owner[status]) return inboxRef.current;
      if ((error as HttpApiError)?.response?.status === 429) {
        inboxCooldownUntilRef.current = Date.now() + 60_000;
        unreadCooldownUntilRef.current = inboxCooldownUntilRef.current;
      }
      logger.warn('[NotificationCenter] inbox request failed');
      throw error;
    } finally {
      if (owner === version.current) setPendingLoads(count => count - 1);
    }
  }, [commitInbox, refreshUnreadCounts, remember, replaceNotifications]);

  const loadNotifications = syncNotifications;

  const appendNotification = useCallback((event: RawNotification | Record<string, unknown>, source = 'ws') => {
    const item = normalizeNotification(event, source);
    if (recentIds.current.has(item.id) || inboxRef.current.some(existing => existing.id === item.id)) return null;
    remember([item]);
    if (item.isArchived || (panelRole && item.role && panelRole !== item.role)) return null;
    commitInbox(mergeInboxItems(inboxRef.current, [item]));
    if (isUnread(item)) {
      const current = unreadSnapshotRef.current;
      const role = item.role || panelRole || 'unknown';
      updateUnreadSnapshot({
        total: current.total + 1,
        by_role: { ...current.by_role, [role]: (current.by_role[role] ?? current.total) + 1 }
      });
    }
    return item;
  }, [commitInbox, panelRole, remember, updateUnreadSnapshot]);

  // Only commit confirmed changes. A failed request cannot leave an
  // optimistic read/archive flag behind or roll back a newer user action.
  const mutate = useCallback(async (
    request: Promise<unknown>,
    applies: (item: NormalizedNotification) => boolean,
    action: 'seen' | 'read' | 'archived'
  ) => {
    const owner = version.current;
    const revision = version.current.all;
    const unreadRevision = version.current.unread;
    let response: unknown;
    try {
      response = await request;
    } catch (error) {
      if (owner === version.current && revision === owner.all) {
        clearNotificationQueryCache();
        // The server may have committed before the connection failed.
        await syncNotifications().catch(() => undefined);
      }
      throw error;
    }
    if (owner !== version.current) return response;
    ++version.current.all;
    const now = new Date().toISOString();
    commitInbox(inboxRef.current.flatMap(item => {
      if (!applies(item)) return [item];
      if (action === 'archived') return [];
      if (item.isRead) return [item];
      const read = action === 'read';
      return [{
        ...item, isSeen: true, seenAt: item.seenAt || now, isRead: read,
        readAt: read ? now : item.readAt, status: action, deliveryStatus: action
      }];
    }));
    const count = (response as UnreadCountResponse | undefined)?.unread_count;
    if (count == null || unreadRevision !== version.current.unread) await refreshUnreadCounts();
    else updateUnreadSnapshot({ total: count }, { replace: true });
    return response;
  }, [commitInbox, refreshUnreadCounts, syncNotifications, updateUnreadSnapshot]);

  const markAsSeen = useCallback((id: string | number) =>
    mutate(notificationsService.markSeen(id), item => item.id === String(id), 'seen'), [mutate]);

  const markAsRead = useCallback((id: string | number) =>
    mutate(notificationsService.markAsRead(id), item => item.id === String(id), 'read'), [mutate]);

  const archiveNotification = useCallback((id: string | number) =>
    mutate(notificationsService.archiveNotification(id), item => item.id === String(id), 'archived'), [mutate]);

  const resolveRole = useCallback((role: string | null) => {
    const normalized = normalizeRole(role);
    return normalized === 'doctor' ? panelRole : normalized;
  }, [panelRole]);

  const getNotificationsByRole = useCallback((role: string | null, archived = false) => {
    const resolved = resolveRole(role);
    const items = archived ? archive : inbox;
    return items.filter(item => !resolved || !item.role || item.role === resolved);
  }, [archive, inbox, resolveRole]);

  const markAllAsRead = useCallback((role: string | null = null, departmentKey: string | null = null) => {
    // Match the existing server request scope, not the display role inferred
    // from an event type. A roleless request resolves to the canonical panel
    // role; when we have not learned that role, leave cached rows unchanged.
    const requestedRole = resolveRole(role);
    const effectiveRole = requestedRole === 'labtechnician' || requestedRole === 'lab_technician'
      ? 'lab' : requestedRole ?? canonicalInboxRole ?? panelRole;
    const requestedDepartment = normalizeDepartmentKey(departmentKey);
    // Request aliases match notification platform normalization. Compare the
    // stored delivery fields as returned, not inferred display aliases.
    const departmentAliases = new Map<string, string>([
      ['cardiology', 'cardiologist'], ['dentistry', 'dentist'], ['dental', 'dentist'],
      ['dermatology', 'dermatologist'], ['laboratory', 'lab'], ['reception', 'registrar'],
      ['clinic', 'doctor'], ['general', 'doctor'],
    ]);
    const effectiveDepartment = requestedDepartment === null ? null :
      departmentAliases.get(requestedDepartment) ?? requestedDepartment;
    const matchesScope = (item: NormalizedNotification) => {
      if (!effectiveRole || !isUnread(item)) return false;
      const raw = item.raw as RawNotification | null;
      if (typeof raw?.role !== 'string' || raw.role.toLowerCase() !== effectiveRole) return false;
      return effectiveDepartment === null ||
        (typeof raw.department_key === 'string' && raw.department_key.toLowerCase() === effectiveDepartment);
    };
    // Snapshot existing matching deliveries; new arrivals are not known to have
    // participated. Also recheck scope when the acknowledgment arrives.
    const targetIds = new Set(inboxRef.current.filter(matchesScope).map(item => String(item.id)));

    return mutate(notificationsService.markAllAsRead({
      role: requestedRole,
      department_key: departmentKey
    }), item => targetIds.has(item.id) && matchesScope(item), 'read');
  }, [canonicalInboxRole, panelRole, mutate, resolveRole]);

  const getUnreadCount = useCallback((role: string | null = null) => {
    const resolved = resolveRole(role);
    if (!resolved || resolved === panelRole) return unreadSnapshot.total;
    return unreadSnapshot.by_role[resolved] ?? inbox.filter(item => item.role === resolved && isUnread(item)).length;
  }, [inbox, panelRole, resolveRole, unreadSnapshot]);

  const value = useMemo<NotificationCenterContextValue>(() => ({
    inbox,
    canonicalInboxRole,
    panelRole,
    nextCursor,
    nextArchiveCursor,
    unreadSnapshot,
    lastSyncAt,
    isLoading,
    inboxOpen,
    setInboxOpen,
    replaceNotifications,
    updateUnreadSnapshot,
    appendNotification,
    loadNotifications,
    syncNotifications,
    refreshUnreadCounts,
    markAsSeen,
    markAsRead,
    archiveNotification,
    markAllAsRead,
    getNotificationsByRole,
    getUnreadCount
  }), [
    canonicalInboxRole,
    inbox,
    panelRole,
    nextCursor,
    nextArchiveCursor,
    unreadSnapshot,
    lastSyncAt,
    isLoading,
    inboxOpen,
    setInboxOpen,
    replaceNotifications,
    updateUnreadSnapshot,
    appendNotification,
    loadNotifications,
    syncNotifications,
    refreshUnreadCounts,
    markAsSeen,
    markAsRead,
    archiveNotification,
    markAllAsRead,
    getNotificationsByRole,
    getUnreadCount
  ]);

  return (
    <NotificationCenterContext.Provider value={value}>
      {children}
    </NotificationCenterContext.Provider>
  );
}


export function useNotificationCenter(): NotificationCenterContextValue {
  const ctx = useContext(NotificationCenterContext);
  if (!ctx) {
    throw new Error('useNotificationCenter must be used within NotificationCenterProvider');
  }
  return ctx;
}
