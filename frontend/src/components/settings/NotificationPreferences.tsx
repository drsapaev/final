import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode, ChangeEvent } from "react";
import {
  Bell,
  Clock3,
  Mail,
  MessageSquareText,
  Moon,
  RefreshCw,
  RotateCcw,
  Save,
  Smartphone,
} from 'lucide-react';

import { api, getAuthSessionGeneration, me } from '../../api/client';
// ADR-0015: use useServicesApi hook instead of importing api/services directly.
import { useServicesApi } from '../../hooks/useServicesApi';
// Module-level access to notificationsService for utility functions
// (requestNotificationSettings, etc.) that run outside React component lifecycle.
import { notificationsService as notificationsServiceModule } from '../../api/services';
import {
  Alert,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Button,
  Input,
  Switch,
} from '../ui/macos';
import { getState as getAuthState } from '../../stores/auth';
import { useTranslation } from '../../i18n/useTranslation';
import logger from '../../utils/logger';
import { getErrorMessage } from '../../utils/type-guards';
import { safeJsonParse } from '../../utils/safeJsonParse';
import type { HttpApiError } from '../../types/errors';

interface PolicyControl {
  desktop: boolean;
}

// The server supports Boolean controls and the following normalized object
// fields even for events/families that this editor does not display.
type StoredPolicyControl = boolean | {
  enabled?: boolean;
  realtime_enabled?: boolean;
  desktop?: boolean;
  channels?: Partial<Record<'desktop' | 'push' | 'email' | 'sms', boolean>>;
};

interface PolicyDnd {
  enabled: boolean;
  always_on: boolean;
  start: string;
  end: string;
}

interface PolicyDraft {
  muted_until: string | null;
  snooze_until: string | null;
  dnd: PolicyDnd;
  channel_controls: PolicyControl;
  family_controls: Record<string, PolicyControl>;
  event_controls: Record<string, PolicyControl>;
  unlistedFamilyControls: Record<string, StoredPolicyControl>;
  unlistedEventControls: Record<string, StoredPolicyControl>;
}

interface NotificationChannelCardProps {
  accent: string;
  description: string;
  icon: React.ComponentType<{ size?: number }>;
  title: string;
  note?: string;
  children?: ReactNode;
}

interface PreferenceRowProps {
  accessibleLabel?: string;
  checked?: boolean;
  description: string;
  disabled?: boolean;
  label: string;
  onChange: (checked: boolean, event: ChangeEvent<HTMLInputElement>) => void;
}

const accentGradients = {
  info: 'linear-gradient(135deg, var(--mac-accent), color-mix(in srgb, var(--mac-accent), white 18%))',
  success: 'linear-gradient(135deg, var(--mac-success), color-mix(in srgb, var(--mac-success), white 18%))',
  warning: 'linear-gradient(135deg, var(--mac-warning), color-mix(in srgb, var(--mac-warning), white 18%))',
  purple: 'linear-gradient(135deg, var(--mac-accent-purple), color-mix(in srgb, var(--mac-accent), white 12%))',
};

const notificationSections = [
  {
    key: 'email',
    titleKey: 'misc.np_email_title',
    descriptionKey: 'misc.np_email_desc',
    icon: Mail,
    accent: accentGradients.info,
    fields: [
      {
        key: 'email_appointment_reminder',
        labelKey: 'misc.np_email_appointment_reminder_label',
        hintKey: 'misc.np_email_appointment_reminder_hint',
      },
      {
        key: 'email_appointment_confirmation',
        labelKey: 'misc.np_email_appointment_confirmation_label',
        hintKey: 'misc.np_email_appointment_confirmation_hint',
      },
      {
        key: 'email_appointment_cancellation',
        labelKey: 'misc.np_email_appointment_cancellation_label',
        hintKey: 'misc.np_email_appointment_cancellation_hint',
      },
      {
        key: 'email_payment_receipt',
        labelKey: 'misc.np_email_payment_receipt_label',
        hintKey: 'misc.np_email_payment_receipt_hint',
      },
      {
        key: 'email_system_updates',
        labelKey: 'misc.np_email_system_updates_label',
        hintKey: 'misc.np_email_system_updates_hint',
      },
      {
        key: 'email_security_alerts',
        labelKey: 'misc.np_email_security_alerts_label',
        hintKey: 'misc.np_email_security_alerts_hint',
      },
    ],
  },
  {
    key: 'sms',
    titleKey: 'misc.np_sms_title',
    descriptionKey: 'misc.np_sms_desc',
    noteKey: 'misc.np_sms_note',
    icon: MessageSquareText,
    accent: accentGradients.success,
    fields: [
      {
        key: 'sms_appointment_reminder',
        labelKey: 'misc.np_sms_appointment_reminder_label',
        hintKey: 'misc.np_sms_appointment_reminder_hint',
      },
      {
        key: 'sms_emergency',
        labelKey: 'misc.np_sms_emergency_label',
        hintKey: 'misc.np_sms_emergency_hint',
      },
    ],
  },
  {
    key: 'push',
    titleKey: 'misc.np_push_title',
    descriptionKey: 'misc.np_push_desc',
    noteKey: 'misc.np_push_note',
    icon: Smartphone,
    accent: accentGradients.purple,
    fields: [
      {
        key: 'push_appointment_reminder',
        labelKey: 'misc.np_push_appointment_reminder_label',
        hintKey: 'misc.np_push_appointment_reminder_hint',
      },
      {
        key: 'push_appointment_confirmation',
        labelKey: 'misc.np_push_appointment_confirmation_label',
        hintKey: 'misc.np_push_appointment_confirmation_hint',
      },
      {
        key: 'push_payment_receipt',
        labelKey: 'misc.np_push_payment_receipt_label',
        hintKey: 'misc.np_push_payment_receipt_hint',
      },
    ],
  },
];

const generalFields = [
  {
    key: 'reminder_time_before',
    labelKey: 'misc.np_reminder_time_before_label',
    descriptionKey: 'misc.np_reminder_time_before_desc',
    suffixKey: 'misc.np_reminder_time_before_suffix',
    type: 'number',
    min: 15,
    step: 15,
  },
  {
    key: 'quiet_hours_start',
    labelKey: 'misc.np_quiet_hours_start_label',
    descriptionKey: 'misc.np_quiet_hours_start_desc',
    type: 'time',
  },
  {
    key: 'quiet_hours_end',
    labelKey: 'misc.np_quiet_hours_end_label',
    descriptionKey: 'misc.np_quiet_hours_end_desc',
    type: 'time',
  },
];

const policyFamilyFields = [
  {
    key: 'queue',
    labelKey: 'misc.np_family_queue_label',
    hintKey: 'misc.np_family_queue_hint',
  },
  {
    key: 'lab',
    labelKey: 'misc.np_family_lab_label',
    hintKey: 'misc.np_family_lab_hint',
  },
  {
    key: 'all_free',
    labelKey: 'misc.np_family_all_free_label',
    hintKey: 'misc.np_family_all_free_hint',
  },
  {
    key: 'message',
    labelKey: 'misc.np_family_message_label',
    hintKey: 'misc.np_family_message_hint',
  },
  {
    key: 'system',
    labelKey: 'misc.np_family_system_label',
    hintKey: 'misc.np_family_system_hint',
  },
];

const policyEventFields = [
  {
    key: 'lab_critical_result',
    labelKey: 'misc.np_event_lab_critical_result_label',
    hintKey: 'misc.np_event_lab_critical_result_hint',
  },
  {
    key: 'security_alert',
    labelKey: 'misc.np_event_security_alert_label',
    hintKey: 'misc.np_event_security_alert_hint',
  },
  {
    key: 'billing_alert',
    labelKey: 'misc.np_event_billing_alert_label',
    hintKey: 'misc.np_event_billing_alert_hint',
  },
];

const defaultPolicyFamilies: Record<string, PolicyControl> = policyFamilyFields.reduce<Record<string, PolicyControl>>((acc, item) => {
  acc[item.key] = { desktop: true };
  return acc;
}, {});

const defaultPolicyEvents: Record<string, PolicyControl> = policyEventFields.reduce<Record<string, PolicyControl>>((acc, item) => {
  acc[item.key] = { desktop: true };
  return acc;
}, {});

// audit/phase-6, BS-62: use structuredClone with JSON fallback for older
// environments. structuredClone preserves Date objects (JSON roundtrip
// converts them to ISO strings), is faster, and is the platform-standard API.
function cloneValue<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    return structuredClone(value);
  }
  return safeJsonParse(JSON.stringify(value)) as T;
}

function toDateTimeLocalValue(value: string | Date | null | undefined): string {
  if (!value) {
    return '';
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return '';
  }

  const pad = (part: number) => String(part).padStart(2, '0');
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}T${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

function normalizePolicyControl(control: unknown, fallback = true): PolicyControl {
  if (typeof control === 'boolean') {
    return { desktop: control };
  }

  if (!control || typeof control !== 'object') {
    return { desktop: fallback };
  }

  const ctrl = control as { desktop?: unknown; realtime_enabled?: unknown; enabled?: unknown; channels?: { desktop?: unknown } };
  if (typeof ctrl.desktop === 'boolean') {
    return { desktop: ctrl.desktop };
  }

  if (typeof ctrl.realtime_enabled === 'boolean') {
    return { desktop: ctrl.realtime_enabled };
  }

  if (typeof ctrl.enabled === 'boolean') {
    return { desktop: ctrl.enabled };
  }

  const channelDesktop = ctrl.channels?.desktop;
  if (typeof channelDesktop === 'boolean') {
    return { desktop: channelDesktop };
  }

  return { desktop: fallback };
}

function preserveStoredPolicyControl(control: unknown): StoredPolicyControl | undefined {
  if (typeof control === 'boolean') {
    return control;
  }
  if (!control || typeof control !== 'object' || Array.isArray(control)) {
    return undefined;
  }

  const source = control as Record<string, unknown>;
  const normalized: Exclude<StoredPolicyControl, boolean> = {};
  for (const key of ['enabled', 'realtime_enabled', 'desktop'] as const) {
    if (typeof source[key] === 'boolean') {
      normalized[key] = source[key];
    }
  }

  if (source.channels && typeof source.channels === 'object' && !Array.isArray(source.channels)) {
    const sourceChannels = source.channels as Record<string, unknown>;
    const channels: NonNullable<Exclude<StoredPolicyControl, boolean>['channels']> = {};
    for (const key of ['desktop', 'push', 'email', 'sms'] as const) {
      if (typeof sourceChannels[key] === 'boolean') {
        channels[key] = sourceChannels[key];
      }
    }
    if (Object.keys(channels).length) {
      normalized.channels = channels;
    }
  }

  return Object.keys(normalized).length ? normalized : undefined;
}

function createDefaultPolicyDraft(): PolicyDraft {
  return {
    muted_until: null,
    snooze_until: null,
    dnd: {
      enabled: false,
      always_on: false,
      start: '22:00',
      end: '07:00',
    },
    channel_controls: { desktop: true },
    family_controls: cloneValue(defaultPolicyFamilies),
    event_controls: cloneValue(defaultPolicyEvents),
    unlistedFamilyControls: {},
    unlistedEventControls: {},
  };
}

function normalizePolicyDraft(policy: unknown): PolicyDraft {
  const next = createDefaultPolicyDraft();
  if (!policy || typeof policy !== 'object') {
    return next;
  }

  const p = policy as {
    muted_until?: unknown;
    snooze_until?: unknown;
    dnd?: { enabled?: unknown; always_on?: unknown; start?: unknown; end?: unknown };
    channel_controls?: unknown;
    family_controls?: Record<string, unknown>;
    event_controls?: Record<string, unknown>;
  };
  if (typeof p.muted_until === 'string' && p.muted_until.trim()) {
    next.muted_until = p.muted_until;
  }
  if (typeof p.snooze_until === 'string' && p.snooze_until.trim()) {
    next.snooze_until = p.snooze_until;
  }

  if (p.dnd && typeof p.dnd === 'object') {
    if (typeof p.dnd.enabled === 'boolean') {
      next.dnd.enabled = p.dnd.enabled;
    }
    if (typeof p.dnd.always_on === 'boolean') {
      next.dnd.always_on = p.dnd.always_on;
    }
    if (typeof p.dnd.start === 'string' && p.dnd.start) {
      next.dnd.start = p.dnd.start;
    }
    if (typeof p.dnd.end === 'string' && p.dnd.end) {
      next.dnd.end = p.dnd.end;
    }
  }

  next.channel_controls = normalizePolicyControl(p.channel_controls, true);

  const policyFamilyControls = p.family_controls;
  if (policyFamilyControls && typeof policyFamilyControls === 'object') {
    for (const [familyKey, familyControl] of Object.entries(policyFamilyControls)) {
      if (!Object.prototype.hasOwnProperty.call(defaultPolicyFamilies, familyKey)) {
        const retained = preserveStoredPolicyControl(familyControl);
        if (retained !== undefined) {
          next.unlistedFamilyControls = { ...next.unlistedFamilyControls, [familyKey]: retained };
        }
        continue;
      }
      next.family_controls[familyKey] = normalizePolicyControl(
        familyControl,
        next.family_controls[familyKey]?.desktop ?? true
      );
    }
  }

  const policyEventControls = p.event_controls;
  if (policyEventControls && typeof policyEventControls === 'object') {
    for (const [eventKey, eventControl] of Object.entries(policyEventControls)) {
      if (!Object.prototype.hasOwnProperty.call(defaultPolicyEvents, eventKey)) {
        const retained = preserveStoredPolicyControl(eventControl);
        if (retained !== undefined) {
          next.unlistedEventControls = { ...next.unlistedEventControls, [eventKey]: retained };
        }
        continue;
      }
      next.event_controls[eventKey] = normalizePolicyControl(
        eventControl,
        next.event_controls[eventKey]?.desktop ?? true
      );
    }
  }

  return next;
}

function normalizeExistingPolicyDraft(policyDraft: PolicyDraft): PolicyDraft {
  // Only the internal, already split draft supplies these sidecars. API
  // responses are always normalized from the real server control maps.
  return normalizePolicyDraft({
    ...policyDraft,
    family_controls: { ...policyDraft.unlistedFamilyControls, ...policyDraft.family_controls },
    event_controls: { ...policyDraft.unlistedEventControls, ...policyDraft.event_controls },
  });
}

function buildPolicyPayload(policyDraft: PolicyDraft) {
  const normalized = normalizeExistingPolicyDraft(policyDraft);
  return {
    muted_until: normalized.muted_until,
    snooze_until: normalized.snooze_until,
    dnd: {
      enabled: Boolean(normalized.dnd.enabled),
      always_on: Boolean(normalized.dnd.always_on),
      start: normalized.dnd.start || '22:00',
      end: normalized.dnd.end || '07:00',
    },
    channel_controls: {
      desktop: Boolean(normalized.channel_controls?.desktop ?? true),
    },
    family_controls: {
      ...normalized.unlistedFamilyControls,
      ...Object.fromEntries(
        Object.entries(normalized.family_controls || {}).map(([familyKey, familyControl]) => [
          familyKey,
          { desktop: Boolean((familyControl as PolicyControl)?.desktop ?? true) },
        ])
      ),
    },
    event_controls: {
      ...normalized.unlistedEventControls,
      ...Object.fromEntries(
        Object.entries(normalized.event_controls || {}).map(([eventKey, eventControl]) => [
          eventKey,
          { desktop: Boolean((eventControl as PolicyControl)?.desktop ?? true) },
        ])
      ),
    },
  };
}


const NOTIFICATION_SETTINGS_CACHE_MS = 30_000;
let notificationSettingsCacheGeneration: number | null = null;
interface NotificationSettingsActivity {
  readEpoch: number;
  writeEpoch: number;
  activeReads: number;
  activeWrites: number;
}
const notificationSettingsActivity = new Map<string | number, NotificationSettingsActivity>();
const notificationSettingsCache = new Map<string | number, { data: Record<string, unknown>; cachedAt: number }>();
const notificationSettingsRequests = new Map<string | number, Promise<Record<string, unknown>>>();

function resolveCurrentUserId(): string | number | null {
  const authState = getAuthState();
  return authState?.profile?.id || null;
}

interface PreferencesReadOwner {
  generation: number;
  userId: string | number | null;
}

function readPreferencesOwner(): PreferencesReadOwner {
  return { generation: getAuthSessionGeneration(), userId: resolveCurrentUserId() };
}

function samePreferencesOwner(left: PreferencesReadOwner, right: PreferencesReadOwner) {
  return left.generation === right.generation && left.userId === right.userId;
}


// Cache and in-flight reads belong to a login lifecycle, even when the
// preferences component was unmounted during logout and login.
function syncNotificationSettingsCache(generation: number): boolean {
  if (getAuthSessionGeneration() !== generation) return false;
  if (notificationSettingsCacheGeneration !== generation) {
    notificationSettingsCache.clear();
    notificationSettingsRequests.clear();
    notificationSettingsActivity.clear();
    notificationSettingsCacheGeneration = generation;
  }
  return true;
}

function beginNotificationSettingsSnapshot(userId: string | number, generation: number, kind: 'read' | 'write') {
  if (!syncNotificationSettingsCache(generation)) return (_settings?: Record<string, unknown>) => {};
  let activity = notificationSettingsActivity.get(userId);
  if (!activity) {
    activity = { readEpoch: 0, writeEpoch: 0, activeReads: 0, activeWrites: 0 };
    notificationSettingsActivity.set(userId, activity);
  }
  const currentActivity = activity;
  const overlapsAtStart = currentActivity.activeWrites > 0 || (kind === 'write' && currentActivity.activeReads > 0);
  if (kind === 'read') {
    currentActivity.activeReads += 1;
    currentActivity.readEpoch += 1;
  } else {
    currentActivity.activeWrites += 1;
    currentActivity.writeEpoch += 1;
  }
  const { readEpoch, writeEpoch } = currentActivity;
  if (overlapsAtStart) notificationSettingsCache.delete(userId);

  return (settings?: Record<string, unknown>) => {
    if (kind === 'read') currentActivity.activeReads -= 1;
    else currentActivity.activeWrites -= 1;
    if (!syncNotificationSettingsCache(generation) || notificationSettingsActivity.get(userId) !== currentActivity) return;

    // Client dispatch/response order does not establish when a server read
    // captured its snapshot relative to a write's commit. Cache neither
    // overlapping result; the next non-overlapping GET must revalidate it.
    const overlapped = overlapsAtStart || currentActivity.writeEpoch !== writeEpoch
      || (kind === 'write' && currentActivity.readEpoch !== readEpoch);
    if (overlapped || (kind === 'write' && !settings)) {
      notificationSettingsCache.delete(userId);
      return;
    }
    if (settings) notificationSettingsCache.set(userId, { data: settings, cachedAt: Date.now() });
  };
}

function getFreshNotificationSettings(userId: string | number): Record<string, unknown> | null {
  const cached = notificationSettingsCache.get(userId);
  if (!cached) {
    return null;
  }

  if (Date.now() - cached.cachedAt > NOTIFICATION_SETTINGS_CACHE_MS) {
    notificationSettingsCache.delete(userId);
    return null;
  }

  return cached.data;
}

function shouldFallbackToDirectApi(error: unknown): boolean {
  const err = error as HttpApiError;
  return !err?.response;
}

async function requestNotificationSettings(userId: string | number): Promise<Record<string, unknown>> {
  // The service wrapper and the direct Axios call use the same endpoint and
  // transport. Its normalized errors do not retain response metadata; a
  // fallback cannot distinguish HTTP failure from a missing API. Surface the
  // error instead of repeating the read before the user's explicit retry.
  return (await notificationsServiceModule.getSettings(userId)) as Record<string, unknown>;
}

async function persistNotificationSettings(userId: string | number, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  // Both paths used the same PUT. A normalized transport failure is not
  // proof that the first write failed; surface it for explicit user retry.
  return (await notificationsServiceModule.updateSettings(userId, payload)) as Record<string, unknown>;
}

async function requestNotificationPolicy(userId: string | number) {
  // Keep the same single-request error/retry contract as channel settings.
  const payload = (await notificationsServiceModule.getPolicy(userId)) as Record<string, unknown>;
  return payload?.policy || {};
}

async function persistNotificationPolicy(userId: string | number, payload: Record<string, unknown>) {
  try {
    const response = (await notificationsServiceModule.updatePolicy(userId, payload)) as Record<string, unknown>;
    return response?.policy || payload;
  } catch (error) {
    if (!shouldFallbackToDirectApi(error)) {
      throw error;
    }
    const response = (await api.put(`/notifications/settings/${userId}/policy`, payload)) as import('axios').AxiosResponse<Record<string, unknown>>;
    return response?.data?.policy || payload;
  }
}

async function fetchNotificationSettings(userId: string | number, { force = false }: { force?: boolean } = {}): Promise<Record<string, unknown>> {
  const generation = getAuthSessionGeneration();
  syncNotificationSettingsCache(generation);
  if (!force) {
    const cached = getFreshNotificationSettings(userId);
    if (cached) {
      logger.info('[FIX:PROFILE] Using cached notification preferences', { userId });
      return cached;
    }
  }

  if (notificationSettingsRequests.has(userId)) {
    const pending = notificationSettingsRequests.get(userId);
    if (pending) {
      return pending;
    }
  }

  const settleSnapshot = beginNotificationSettingsSnapshot(userId, generation, 'read');
  const request = requestNotificationSettings(userId)
    .then((response) => {
      settleSnapshot(response);
      return response;
    }, (error: unknown) => {
      settleSnapshot();
      throw error;
    })
    .finally(() => {
      if (notificationSettingsCacheGeneration === generation && notificationSettingsRequests.get(userId) === request) {
        notificationSettingsRequests.delete(userId);
      }
    });

  notificationSettingsRequests.set(userId, request);
  return request;
}

function getInitialDraft(settings: Record<string, unknown> | null): Record<string, unknown> | null {
  return settings ? { ...settings } : null;
}

function formatSavedAt(value: Date | null, t: (key: string, options?: Record<string, unknown>) => string): string {
  if (!value) {
    return t('misc.np_not_saved_yet');
  }

  const time = value.toLocaleTimeString('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
  });
  return t('misc.np_saved_at', { time });
}

function NotificationChannelCard({ accent, description, icon: Icon, title, note, children }: NotificationChannelCardProps) {
  return (
    <Card shadow="default">
      <CardHeader style={{ paddingBottom: 12 }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 14 }}>
          <div
            style={{
              width: 42,
              height: 42,
              borderRadius: 14,
              background: accent,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'white',
              boxShadow: 'var(--mac-shadow-md)',
              flexShrink: 0,
            }}
          >
            <Icon size={18} />
          </div>
          <div style={{ minWidth: 0 }}>
            <CardTitle>{title}</CardTitle>
            <div style={{ marginTop: 6, fontSize: 13, color: 'var(--mac-text-secondary)' }}>
              {description}
            </div>
            {note && (
              <div style={{ marginTop: 8, fontSize: 12, color: 'var(--mac-text-secondary)' }}>
                {note}
              </div>
            )}
          </div>
        </div>
      </CardHeader>
      <CardContent style={{ display: 'grid', gap: 12 }}>
        {children}
      </CardContent>
    </Card>
  );
}


function PreferenceRow({ accessibleLabel, checked, description, disabled, label, onChange }: PreferenceRowProps) {
  return (
    <div
      className="theme-soft-surface"
      style={{
        display: 'grid',
        gridTemplateColumns: '1fr auto',
        gap: 16,
        alignItems: 'center',
        padding: '14px 16px',
      }}
    >
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 14, fontWeight: 'var(--mac-font-weight-semibold)', color: 'var(--mac-text-primary)' }}>
          {label}
        </div>
        <div style={{ marginTop: 4, fontSize: 12, color: 'var(--mac-text-secondary)' }}>
          {description}
        </div>
      </div>
      <Switch aria-label={accessibleLabel ?? label} checked={checked} disabled={disabled} onChange={onChange} />
    </div>
  );
}


export function __resetNotificationSettingsCacheForTests() {
  notificationSettingsCacheGeneration = null;
  notificationSettingsCache.clear();
  notificationSettingsRequests.clear();
  notificationSettingsActivity.clear();
}

export default function NotificationPreferences() {
  const { t: rawT } = useTranslation();
  const t = rawT as unknown as (key: string, options?: Record<string, unknown>) => string;
  // ADR-0015: services API accessed via hook.
  const { notificationsService } = useServicesApi();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);
  const [userId, setUserId] = useState<string | number | null>(null);
  const [settings, setSettings] = useState<Record<string, unknown> | null>(null);
  const [draft, setDraft] = useState<Record<string, unknown> | null>(null);
  const [policyLoading, setPolicyLoading] = useState(false);
  const [policyError, setPolicyError] = useState('');
  const [policyLoaded, setPolicyLoaded] = useState(false);
  const [policySettings, setPolicySettings] = useState<PolicyDraft | null>(null);
  const [policyDraft, setPolicyDraft] = useState<PolicyDraft | null>(null);
  const readOwner = useRef(readPreferencesOwner());
  const settingsReadVersion = useRef(0);
  const policyReadVersion = useRef(0);
  const saveVersion = useRef(0);

  useEffect(() => {
    const onAuthChange = () => { syncReadOwner(); };
    window.addEventListener('authStateChanged', onAuthChange);
    void loadSettings();
    return () => {
      window.removeEventListener('authStateChanged', onAuthChange);
      settingsReadVersion.current += 1;
      policyReadVersion.current += 1;
      saveVersion.current += 1;
    };
  }, []);

  const hasSettingsChanges = Boolean(
    settings &&
    draft &&
    JSON.stringify(settings) !== JSON.stringify(draft)
  );
  const hasPolicyChanges = Boolean(
    policyLoaded &&
    policySettings &&
    policyDraft &&
    JSON.stringify(policySettings) !== JSON.stringify(policyDraft)
  );
  const hasChanges = hasSettingsChanges || hasPolicyChanges;

  function clearIdentityDrafts() {
    setUserId(null);
    setSettings(null);
    setDraft(null);
    setPolicyError('');
    setPolicyLoaded(false);
    setPolicySettings(null);
    setPolicyDraft(null);
  }

  function syncReadOwner(): PreferencesReadOwner {
    const current = readPreferencesOwner();
    if (!samePreferencesOwner(readOwner.current, current)) {
      // Invalidate both local read flows and reveal only the existing manual
      // retry surface. An old request must not clear a new owner's draft.
      readOwner.current = current;
      settingsReadVersion.current += 1;
      policyReadVersion.current += 1;
      saveVersion.current += 1;
      clearIdentityDrafts();
      setLoading(false);
      setSaving(false);
      setPolicyLoading(false);
      setLastSavedAt(null);
      setError('');
      setSuccess('');
    }
    return readOwner.current;
  }

  function isCurrentOwnerOperation(owner: PreferencesReadOwner, version: { current: number }, started: number): boolean {
    if (version.current !== started || readOwner.current !== owner) return false;
    // Also observe a changed session when it has not emitted a store event yet.
    return syncReadOwner() === owner && version.current === started;
  }

  async function loadSettings({ force = false }: { force?: boolean } = {}) {
    const owner = syncReadOwner();
    const started = ++settingsReadVersion.current;
    const current = () => isCurrentOwnerOperation(owner, settingsReadVersion, started);
    let resolvedUserId: string | number | null = null;
    try {
      setLoading(true);
      setError('');
      setSuccess('');

      resolvedUserId = resolveCurrentUserId();
      if (!resolvedUserId) {
        const user = await me();
        if (!current()) return;
        resolvedUserId = user.id;
      }

      // Channel refresh is independent of the loaded policy. Preserve its
      // draft only after confirming the same identity; never carry edits
      // across an account change or an unresolved identity lookup.
      if (resolvedUserId !== userId) {
        clearIdentityDrafts();
      }
      if (!resolvedUserId) {
        throw new Error(t('misc.np_load_error'));
      }
      setUserId(resolvedUserId);
      const nextSettings = await fetchNotificationSettings(resolvedUserId, { force });
      if (!current()) return;
      setSettings(nextSettings);
      setDraft(getInitialDraft(nextSettings));
      setLastSavedAt(new Date());
      logger.info('[FIX:PROFILE] Loaded notification preferences', { userId: resolvedUserId });
    } catch (err: unknown) {
      if (!current()) return;
      if (!resolvedUserId || resolvedUserId !== userId) {
        clearIdentityDrafts();
      }
      logger.error('Failed to load notification settings:', err);
      setError(getErrorMessage(err) || t('misc.np_load_error'));
    } finally {
      if (current()) setLoading(false);
    }
  }

  function updateDraft(key: string, value: unknown) {
    setDraft((prev) => ({
      ...(prev || {}),
      [key]: value,
    }));
    setSuccess('');
  }

  function updatePolicyDraft(updater: (prev: PolicyDraft) => PolicyDraft) {
    setPolicyDraft((prev) => {
      const base = normalizeExistingPolicyDraft(prev || policySettings || createDefaultPolicyDraft());
      return updater(base);
    });
    setSuccess('');
    setPolicyError('');
  }

  async function loadPolicy({ force = false }: { force?: boolean } = {}) {
    const owner = readOwner.current;
    if (syncReadOwner() !== owner || !userId) {
      return;
    }

    if (policyLoading) {
      return;
    }

    if (!force && policyLoaded && policyDraft) {
      return;
    }

    const started = ++policyReadVersion.current;
    const current = () => isCurrentOwnerOperation(owner, policyReadVersion, started);
    try {
      setPolicyLoading(true);
      setPolicyError('');

      const policy = await requestNotificationPolicy(userId);
      if (!current()) return;
      const normalizedPolicy = normalizePolicyDraft(policy || {});
      setPolicySettings(cloneValue(normalizedPolicy));
      setPolicyDraft(cloneValue(normalizedPolicy));
      setPolicyLoaded(true);
      logger.info('[FIX:PROFILE] Loaded notification runtime policy', { userId });
    } catch (err: unknown) {
      if (!current()) return;
      logger.warn('[FIX:PROFILE] Failed to load notification runtime policy', err);
      setPolicyError(getErrorMessage(err) || t('misc.np_load_policy_error'));
    } finally {
      if (current()) setPolicyLoading(false);
    }
  }

  function handleReset() {
    if (!settings) {
      return;
    }
    setDraft(getInitialDraft(settings));
    if (policyLoaded && policySettings) {
      setPolicyDraft(cloneValue(policySettings));
    }
    setSuccess('');
    setError('');
    setPolicyError('');
  }

  async function handleSave() {
    const owner = readOwner.current;
    if (syncReadOwner() !== owner || !draft || !userId) {
      return;
    }

    if (!hasChanges) {
      return;
    }

    const started = ++saveVersion.current;
    const current = () => isCurrentOwnerOperation(owner, saveVersion, started);
    const savedParts: string[] = [];
    const cacheGeneration = owner.generation;

    try {
      setSaving(true);
      setError('');
      setSuccess('');
      setPolicyError('');

      if (hasSettingsChanges) {
        const settleSnapshot = beginNotificationSettingsSnapshot(userId, cacheGeneration, 'write');
        const nextSettings = await persistNotificationSettings(userId, draft).then((response) => {
          const updated = response || draft;
          settleSnapshot(updated);
          return updated;
        }, (error: unknown) => {
          settleSnapshot();
          throw error;
        });
        if (current()) {
          setSettings(nextSettings);
          setDraft(getInitialDraft(nextSettings));
        }
        // Preserve a deliberate same-owner multi-part save even if its panel
        // closed; never begin a remaining part for a different owner.
        if (!samePreferencesOwner(owner, readPreferencesOwner())) return;
        savedParts.push(t('misc.np_saved_part_channels'));
      }

      if (policyLoaded && policyDraft && hasPolicyChanges) {
        const policyPayload = buildPolicyPayload(policyDraft);
        const updatedPolicy = await persistNotificationPolicy(userId, policyPayload);
        if (current()) {
          const nextPolicy = normalizePolicyDraft(updatedPolicy || policyPayload);
          setPolicySettings(cloneValue(nextPolicy));
          setPolicyDraft(cloneValue(nextPolicy));
        }
        savedParts.push(t('misc.np_saved_part_policy'));
      }

      if (!current()) return;
      setLastSavedAt(new Date());
      setSuccess(
        savedParts.length > 1
          ? t('misc.np_saved_combined', { parts: savedParts.join(' + ') })
          : t('misc.np_saved_default')
      );
      logger.info('[FIX:PROFILE] Saved notification preferences', { userId });
    } catch (err: unknown) {
      if (!current()) return;
      logger.error('Failed to save settings:', err);
      if (savedParts.length > 0) {
        setError(
          t('misc.np_partial_save_error', { parts: savedParts.join(' + ') })
        );
      } else {
        setError(getErrorMessage(err) || t('misc.np_save_error'));
      }
    } finally {
      if (current()) setSaving(false);
    }
  }

  if (loading) {
    return <div style={{ opacity: 0.7 }} aria-busy="true">{t('misc.np_loading')}</div>;
  }

  if (!draft) {
    return (
      <div style={{ display: 'grid', gap: 16 }}>
        <Alert severity="error">
          {error || t('misc.np_load_error')}
        </Alert>
        <div>
          <Button
            variant="outline"
            onClick={() => loadSettings({ force: true })}
            startIcon={<RefreshCw size={16} />}
          >
            {t('misc.np_retry_load')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'grid', gap: 20 }}>
      <Card shadow="default">
        <CardHeader style={{ paddingBottom: 12 }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'flex-start',
              gap: 16,
              flexWrap: 'wrap',
            }}
          >
            <div>
              <CardTitle>{t('misc.np_channels_title')}</CardTitle>
              <div style={{ marginTop: 6, fontSize: 13, color: 'var(--mac-text-secondary)' }}>
                {t('misc.np_channels_desc')}
              </div>
              <div style={{ marginTop: 8, fontSize: 12, color: 'var(--mac-text-secondary)' }}>
                {hasChanges ? t('misc.np_unsaved_changes') : formatSavedAt(lastSavedAt, t)}
              </div>
            </div>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <Button
                variant="outline"
                onClick={() => loadSettings({ force: true })}
                disabled={saving || policyLoading}
                startIcon={<RefreshCw size={16} />}
              >
                {t('misc.np_refresh')}
              </Button>
              <Button
                variant="ghost"
                onClick={handleReset}
                disabled={!hasChanges || saving}
                startIcon={<RotateCcw size={16} />}
              >
                {t('misc.np_reset')}
              </Button>
              <Button
                variant="primary"
                onClick={handleSave}
                disabled={!hasChanges}
                loading={saving}
                startIcon={<Save size={16} />}
              >
                {t('misc.np_save_settings')}
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent style={{ display: 'grid', gap: 12 }}>
          {error && <Alert severity="error">{error}</Alert>}
          {success && <Alert severity="success">{success}</Alert>}
          {!error && !success && hasChanges && (
            <Alert severity="info">
              {t('misc.np_apply_hint')}
            </Alert>
          )}
        </CardContent>
      </Card>

      {notificationSections.map((section) => (
        <NotificationChannelCard
          key={section.key}
          accent={section.accent}
          description={t(section.descriptionKey)}
          icon={section.icon}
          note={section.noteKey ? t(section.noteKey) : undefined}
          title={t(section.titleKey)}
        >
          {section.fields.map((field) => (
            <PreferenceRow
              key={field.key}
              accessibleLabel={`${t(section.titleKey)}: ${t(field.labelKey)}`}
              checked={Boolean(draft[field.key])}
              description={t(field.hintKey)}
              disabled={saving}
              label={t(field.labelKey)}
              onChange={(nextValue: boolean) => updateDraft(field.key, nextValue)}
            />
          ))}
        </NotificationChannelCard>
      ))}

      <Card shadow="default">
        <CardHeader style={{ paddingBottom: 12 }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 14 }}>
            <div
              style={{
                width: 42,
                height: 42,
                borderRadius: 14,
                background: accentGradients.warning,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'white',
                flexShrink: 0,
                boxShadow: '0 14px 28px color-mix(in srgb, var(--mac-warning), transparent 76%)',
              }}
            >
              <Clock3 size={18} />
            </div>
            <div>
              <CardTitle>{t('misc.np_time_rules_title')}</CardTitle>
              <div style={{ marginTop: 6, fontSize: 13, color: 'var(--mac-text-secondary)' }}>
                {t('misc.np_time_rules_desc')}
              </div>
            </div>
          </div>
        </CardHeader>
        <CardContent style={{ display: 'grid', gap: 16 }}>
          {generalFields.map((field) => (
            <div
              key={field.key}
              className="theme-soft-surface"
              style={{
                display: 'grid',
                gridTemplateColumns: '1fr minmax(120px, 180px)',
                gap: 16,
                alignItems: 'center',
                padding: '14px 16px',
              }}
            >
              <div>
                <div style={{ fontSize: 14, fontWeight: 'var(--mac-font-weight-semibold)', color: 'var(--mac-text-primary)' }}>
                  {t(field.labelKey)}
                </div>
                <div style={{ marginTop: 4, fontSize: 12, color: 'var(--mac-text-secondary)' }}>
                  {t(field.descriptionKey)}
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Input
                  type={field.type}
                  min={field.min}
                  step={field.step}
                  value={String(draft[field.key] ?? '')}
                  disabled={saving}
                  onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
                    if (field.type === 'number') {
                      const parsedValue = Number.parseInt(event.target.value, 10);
                      updateDraft(field.key, Number.isNaN(parsedValue) ? null : parsedValue);
                      return;
                    }
                    updateDraft(field.key, event.target.value || null);
                  }}
                />
                {field.suffixKey && (
                  <span style={{ fontSize: 12, color: 'var(--mac-text-secondary)' }}>
                    {t(field.suffixKey)}
                  </span>
                )}
              </div>
            </div>
          ))}

          <PreferenceRow
            checked={Boolean(draft.weekend_notifications)}
            description={t('misc.np_weekend_hint')}
            disabled={saving}
            label={t('misc.np_weekend_label')}
            onChange={(nextValue: boolean) => updateDraft('weekend_notifications', nextValue)}
          />
        </CardContent>
      </Card>

      <Card shadow="default">
        <CardHeader style={{ paddingBottom: 12 }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'flex-start',
              gap: 16,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 14 }}>
              <div
                style={{
                  width: 42,
                  height: 42,
                  borderRadius: 14,
                  background: accentGradients.purple,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: 'white',
                  flexShrink: 0,
                  boxShadow: 'var(--mac-shadow-md)',
                }}
              >
                <Moon size={18} />
              </div>
              <div>
                <CardTitle>Anti-noise policy</CardTitle>
                <div style={{ marginTop: 6, fontSize: 13, color: 'var(--mac-text-secondary)' }}>
                  {t('misc.np_policy_desc')}
                </div>
              </div>
            </div>

            <Button
              variant="outline"
              onClick={() => loadPolicy({ force: true })}
              disabled={saving || policyLoading || !userId}
              startIcon={<RefreshCw size={16} />}
            >
              {policyLoading
                ? t('misc.np_policy_loading')
                : policyLoaded
                  ? t('misc.np_policy_refresh')
                  : t('misc.np_policy_load')}
            </Button>
          </div>
        </CardHeader>
        <CardContent style={{ display: 'grid', gap: 16 }}>
          {policyError && <Alert severity="warning">{policyError}</Alert>}

          {!policyLoaded && (
            <Alert severity="info">
              {t('misc.np_policy_block_hint')}
            </Alert>
          )}

          {policyLoaded && policyDraft && (
            <>
              <div
                className="theme-soft-surface"
                style={{
                  display: 'grid',
                  gridTemplateColumns: '1fr minmax(180px, 240px)',
                  gap: 16,
                  alignItems: 'center',
                  padding: '14px 16px',
                }}
              >
                <div>
                  <div style={{ fontSize: 14, fontWeight: 'var(--mac-font-weight-semibold)', color: 'var(--mac-text-primary)' }}>
                    {t('misc.np_muted_until_label')}
                  </div>
                  <div style={{ marginTop: 4, fontSize: 12, color: 'var(--mac-text-secondary)' }}>
                    {t('misc.np_muted_until_hint')}
                  </div>
                </div>
                <Input
                  type="datetime-local"
                  value={toDateTimeLocalValue(policyDraft.muted_until)}
                  disabled={saving}
                  onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
                    const rawValue = event.target.value;
                    updatePolicyDraft((prev) => ({
                      ...prev,
                      muted_until: rawValue ? new Date(rawValue).toISOString() : null,
                    }));
                  }}
                />
              </div>

              <div
                className="theme-soft-surface"
                style={{
                  display: 'grid',
                  gridTemplateColumns: '1fr minmax(180px, 240px)',
                  gap: 16,
                  alignItems: 'center',
                  padding: '14px 16px',
                }}
              >
                <div>
                  <div style={{ fontSize: 14, fontWeight: 'var(--mac-font-weight-semibold)', color: 'var(--mac-text-primary)' }}>
                    {t('misc.np_snooze_until_label')}
                  </div>
                  <div style={{ marginTop: 4, fontSize: 12, color: 'var(--mac-text-secondary)' }}>
                    {t('misc.np_snooze_until_hint')}
                  </div>
                </div>
                <Input
                  type="datetime-local"
                  value={toDateTimeLocalValue(policyDraft.snooze_until)}
                  disabled={saving}
                  onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
                    const rawValue = event.target.value;
                    updatePolicyDraft((prev) => ({
                      ...prev,
                      snooze_until: rawValue ? new Date(rawValue).toISOString() : null,
                    }));
                  }}
                />
              </div>

              <PreferenceRow
                checked={Boolean(policyDraft.channel_controls?.desktop ?? true)}
                description={t('misc.np_realtime_desktop_hint')}
                disabled={saving}
                label={t('misc.np_realtime_desktop_label')}
                onChange={(nextValue: boolean) =>
                  updatePolicyDraft((prev) => ({
                    ...prev,
                    channel_controls: {
                      ...(prev.channel_controls || {}),
                      desktop: nextValue,
                    },
                  }))
                }
              />

              <PreferenceRow
                checked={Boolean(policyDraft.dnd?.enabled)}
                description={t('misc.np_dnd_hint')}
                disabled={saving}
                label="Do Not Disturb"
                onChange={(nextValue: boolean) =>
                  updatePolicyDraft((prev) => ({
                    ...prev,
                    dnd: {
                      ...prev.dnd,
                      enabled: nextValue,
                    },
                  }))
                }
              />

              <PreferenceRow
                checked={Boolean(policyDraft.dnd?.always_on)}
                description={t('misc.np_dnd_always_on_hint')}
                disabled={saving || !policyDraft.dnd?.enabled}
                label={t('misc.np_dnd_always_on_label')}
                onChange={(nextValue: boolean) =>
                  updatePolicyDraft((prev) => ({
                    ...prev,
                    dnd: {
                      ...prev.dnd,
                      always_on: nextValue,
                    },
                  }))
                }
              />

              <div
                className="theme-soft-surface"
                style={{
                  display: 'grid',
                  gridTemplateColumns: '1fr minmax(180px, 240px)',
                  gap: 16,
                  alignItems: 'center',
                  padding: '14px 16px',
                }}
              >
                <div>
                  <div style={{ fontSize: 14, fontWeight: 'var(--mac-font-weight-semibold)', color: 'var(--mac-text-primary)' }}>
                    {t('misc.np_dnd_window_label')}
                  </div>
                  <div style={{ marginTop: 4, fontSize: 12, color: 'var(--mac-text-secondary)' }}>
                    {t('misc.np_dnd_window_hint')}
                  </div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                  <Input
                    type="time"
                    value={policyDraft.dnd?.start || '22:00'}
                    disabled={saving || !policyDraft.dnd?.enabled || policyDraft.dnd?.always_on}
                    onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
                      updatePolicyDraft((prev) => ({
                        ...prev,
                        dnd: {
                          ...prev.dnd,
                          start: event.target.value || '22:00',
                        },
                      }))
                    }
                  />
                  <Input
                    type="time"
                    value={policyDraft.dnd?.end || '07:00'}
                    disabled={saving || !policyDraft.dnd?.enabled || policyDraft.dnd?.always_on}
                    onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
                      updatePolicyDraft((prev) => ({
                        ...prev,
                        dnd: {
                          ...prev.dnd,
                          end: event.target.value || '07:00',
                        },
                      }))
                    }
                  />
                </div>
              </div>

              {policyFamilyFields.map((family) => (
                <PreferenceRow
                  key={family.key}
                  checked={Boolean(policyDraft.family_controls?.[family.key]?.desktop ?? true)}
                  description={t(family.hintKey)}
                  disabled={saving}
                  label={`Realtime: ${t(family.labelKey)}`}
                  onChange={(nextValue: boolean) =>
                    updatePolicyDraft((prev) => ({
                      ...prev,
                      family_controls: {
                        ...(prev.family_controls || {}),
                        [family.key]: {
                          ...(prev.family_controls?.[family.key] || {}),
                          desktop: nextValue,
                        },
                      },
                    }))
                  }
                />
              ))}

              {policyEventFields.map((eventField) => (
                <PreferenceRow
                  key={eventField.key}
                  checked={Boolean(policyDraft.event_controls?.[eventField.key]?.desktop ?? true)}
                  description={t(eventField.hintKey)}
                  disabled={saving}
                  label={`Realtime: ${t(eventField.labelKey)}`}
                  onChange={(nextValue: boolean) =>
                    updatePolicyDraft((prev) => ({
                      ...prev,
                      event_controls: {
                        ...(prev.event_controls || {}),
                        [eventField.key]: {
                          ...(prev.event_controls?.[eventField.key] || {}),
                          desktop: nextValue,
                        },
                      },
                    }))
                  }
                />
              ))}
            </>
          )}
        </CardContent>
      </Card>

      <Card shadow="default">
        <CardContent
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 16,
            flexWrap: 'wrap',
          }}
        >
          <div>
            <div style={{ fontSize: 14, fontWeight: 'var(--mac-font-weight-semibold)', color: 'var(--mac-text-primary)' }}>
              {t('misc.np_summary_title')}
            </div>
            <div style={{ marginTop: 4, fontSize: 12, color: 'var(--mac-text-secondary)' }}>
              {hasChanges
                ? t('misc.np_summary_unsaved')
                : formatSavedAt(lastSavedAt, t)}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <Button
              variant="ghost"
              onClick={handleReset}
              disabled={!hasChanges || saving}
              startIcon={<RotateCcw size={16} />}
            >
              {t('misc.np_reset_changes')}
            </Button>
            <Button
              variant="primary"
              onClick={handleSave}
              disabled={!hasChanges}
              loading={saving}
              startIcon={<Bell size={16} />}
            >
              {t('misc.np_apply_settings')}
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
