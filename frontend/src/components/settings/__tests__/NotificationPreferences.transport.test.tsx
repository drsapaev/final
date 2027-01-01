import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, type AxiosAdapter, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';
import { api, getAuthSessionGeneration, setToken } from '../../../api/client';
import { notificationsService } from '../../../api/services';
import { clearToken, setProfile } from '../../../stores/auth';
import { ThemeProvider } from '../../../contexts/ThemeContext';
import NotificationPreferences, {
  __resetNotificationSettingsCacheForTests,
} from '../NotificationPreferences';

const USER_ID = 20;
const SETTINGS = '/notifications/settings/20';
const POLICY = '/notifications/settings/20/policy';
const baseSettings = {
  email_appointment_reminder: true,
  email_appointment_confirmation: true,
  email_appointment_cancellation: false,
  email_payment_receipt: true,
  email_system_updates: false,
  email_security_alerts: true,
  sms_appointment_reminder: false,
  sms_emergency: true,
  push_appointment_reminder: true,
  push_appointment_confirmation: true,
  push_payment_receipt: false,
  reminder_time_before: 30,
  quiet_hours_start: '22:00',
  quiet_hours_end: '07:00',
};
const originalAdapter = api.defaults.adapter;

function sessionToken(userId = USER_ID, nonce = 'first') {
  return `${btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${btoa(JSON.stringify({
    sub: String(userId), exp: Math.floor(Date.now() / 1000) + 3600, jti: nonce,
  }))}.synthetic`;
}
function ok(config: InternalAxiosRequestConfig, data: unknown): AxiosResponse {
  return { status: 200, statusText: 'OK', headers: {}, config, data };
}
function unavailable(config: InternalAxiosRequestConfig) {
  return new AxiosError('Synthetic service unavailable', AxiosError.ERR_BAD_RESPONSE, config, undefined, {
    status: 503, statusText: 'Service Unavailable', headers: {}, config,
    data: { detail: 'Synthetic service unavailable' },
  });
}

let requests: Array<{ method: string | undefined; url: string | undefined }>;
let settingsUnavailable: boolean;
let policyUnavailable: boolean;
let failureKind: '503' | '400' | 'network';
function syntheticFailure(config: InternalAxiosRequestConfig) {
  if (failureKind === 'network') return new AxiosError('Synthetic network unavailable', AxiosError.ERR_NETWORK, config);
  if (failureKind === '400') return new AxiosError('Synthetic bad request', AxiosError.ERR_BAD_REQUEST, config, undefined, {
    status: 400, statusText: 'Bad Request', headers: {}, config,
    data: { detail: 'Synthetic bad request' },
  });
  return unavailable(config);
}
const requestCount = (url: string) => requests.filter(item => item.method === 'get' && item.url === url).length;

// Defer only the explicitly chosen former-owner response. The real client
// must reject its late completion against the new session generation.
function deferFormerSettingsRead() {
  const fallback = api.defaults.adapter as AxiosAdapter;
  let deliver: (() => void) | null = null;
  let paused = false;
  api.defaults.adapter = config => {
    if (config.method === 'get' && config.url === SETTINGS && !paused) {
      paused = true;
      requests.push({ method: config.method, url: config.url });
      return new Promise<AxiosResponse>(resolve => {
        deliver = () => resolve(ok(config, baseSettings));
      });
    }
    if (config.method === 'get' && config.url === '/notifications/settings/21') {
      requests.push({ method: config.method, url: config.url });
      return Promise.resolve(ok(config, { ...baseSettings, email_appointment_reminder: false }));
    }
    return fallback(config);
  };
  return {
    async finish() {
      if (!deliver) throw new Error('Former mock response was not requested');
      await act(async () => { deliver?.(); });
    },
  };
}
function replaceOwner() {
  setToken(sessionToken(21));
  setProfile({ id: 21, role: 'Lab' });
}
const reminderLabel = 'Email уведомления: Напоминания о записи';

function reloginSameOwner() {
  const previousGeneration = getAuthSessionGeneration();
  clearToken();
  setToken(sessionToken(USER_ID, 'replacement'));
  setProfile({ id: USER_ID, role: 'Lab' });
  expect(getAuthSessionGeneration()).not.toBe(previousGeneration);
}

function holdFirstSettingsRead(nextSettings: typeof baseSettings) {
  const fallback = api.defaults.adapter as AxiosAdapter;
  let complete: (() => void) | null = null;
  let held = false;
  api.defaults.adapter = config => {
    if (config.method !== 'get' || config.url !== SETTINGS) return fallback(config);
    requests.push({ method: config.method, url: config.url });
    if (held) return Promise.resolve(ok(config, nextSettings));
    held = true;
    return new Promise<AxiosResponse>(resolve => {
      complete = () => resolve(ok(config, baseSettings));
    });
  };
  return {
    async finish() {
      if (!complete) throw new Error('Expected the first local mock GET');
      await act(async () => { complete?.(); });
    },
  };
}



function renderPreferences(strict = false) {
  const component = <ThemeProvider><NotificationPreferences /></ThemeProvider>;
  render(strict ? <StrictMode>{component}</StrictMode> : component);
}

beforeEach(() => {
  sessionStorage.clear();
  __resetNotificationSettingsCacheForTests();
  setToken(sessionToken());
  setProfile({ id: USER_ID, role: 'Lab' });
  requests = [];
  settingsUnavailable = false;
  policyUnavailable = false;
  failureKind = '503';
  // Keep the real services.ts -> apiRequest -> axios interceptor contract.
  // The adapter replaces all HTTP: nothing is sent to a live endpoint.
  api.defaults.adapter = async config => {
    requests.push({ method: config.method, url: config.url });
    if (config.method !== 'get') throw new Error('Unexpected synthetic mutation');
    if (config.url === SETTINGS) {
      if (settingsUnavailable) throw syntheticFailure(config);
      return ok(config, baseSettings);
    }
    if (config.url === POLICY) {
      if (policyUnavailable) throw syntheticFailure(config);
      return ok(config, { user_id: USER_ID, policy: {}, updated_at: null });
    }
    if (config.url === '/users/me/preferences') return ok(config, { theme: 'auto' });
    throw new Error('Unexpected synthetic endpoint: ' + config.url);
  };
});
afterEach(() => {
  cleanup();
  api.defaults.adapter = originalAdapter;
  sessionStorage.clear();
  __resetNotificationSettingsCacheForTests();
  vi.restoreAllMocks();
});

describe('notification settings — real service/client HTTP-error normalization (mock transport only)', () => {
  it('coalesces successful initial settings reads under StrictMode and keeps policy lazy', async () => {
    renderPreferences(true);
    await screen.findByText('Каналы уведомлений');
    expect(requestCount(SETTINGS)).toBe(1);
    expect(requestCount(POLICY)).toBe(0);
    expect(requests.every(item => item.method === 'get')).toBe(true);
  });

  it('does not automatically repeat a 503 settings GET, and permits one explicit retry', async () => {
    settingsUnavailable = true;
    renderPreferences();
    const retry = await screen.findByRole('button', { name: 'Повторить загрузку' });
    await act(async () => {});
    const beforeRetry = requestCount(SETTINGS);
    expect(screen.queryAllByRole('switch')).toHaveLength(0);
    settingsUnavailable = false;
    fireEvent.click(retry);
    await screen.findByText('Каналы уведомлений');

    // Record both counts after driving the whole recovery path. A second
    // automatic GET after a 503 is a regression even if the manual retry works.
    expect({ beforeRetry, afterRetry: requestCount(SETTINGS) }).toEqual({
      beforeRetry: 1, afterRetry: 2,
    });
    expect(requestCount(POLICY)).toBe(0);
    expect(requests.every(item => item.method === 'get')).toBe(true);
  });

  it('does not automatically repeat a 503 policy GET, and permits one explicit retry', async () => {
    policyUnavailable = true;
    renderPreferences();
    await screen.findByText('Каналы уведомлений');
    expect(requestCount(POLICY)).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'Загрузить anti-noise policy' }));
    await screen.findByText('Synthetic service unavailable');
    const beforeRetry = requestCount(POLICY);
    policyUnavailable = false;
    fireEvent.click(screen.getByRole('button', { name: 'Загрузить anti-noise policy' }));
    await screen.findByRole('switch', { name: 'Do Not Disturb' });
    expect({ beforeRetry, afterRetry: requestCount(POLICY) }).toEqual({
      beforeRetry: 1, afterRetry: 2,
    });
    expect(requestCount(SETTINGS)).toBe(1);
    expect(requests.every(item => item.method === 'get')).toBe(true);
  });

  it('does not repeat a late canceled former-owner GET or affect the fresh replacement mount', async () => {
    const former = deferFormerSettingsRead();
    renderPreferences();
    await waitFor(() => expect(requestCount(SETTINGS)).toBe(1));
    cleanup();
    act(replaceOwner);
    renderPreferences();
    const currentReminder = await screen.findByRole('switch', { name: reminderLabel });
    expect(currentReminder).not.toBeChecked();
    expect(requestCount('/notifications/settings/21')).toBe(1);

    await former.finish();
    expect(requestCount(SETTINGS)).toBe(1);
    expect(requestCount('/notifications/settings/21')).toBe(1);
    expect(screen.getByRole('switch', { name: reminderLabel })).not.toBeChecked();
    expect(requests.every(item => item.method === 'get')).toBe(true);
  });

  it('does not re-expose the former owner draft after cancellation of an explicit refresh while mounted', async () => {
    renderPreferences();
    expect(await screen.findByRole('switch', { name: reminderLabel })).toBeChecked();
    const former = deferFormerSettingsRead();
    fireEvent.click(screen.getByRole('button', { name: /^Обновить$/ }));
    await waitFor(() => expect(requestCount(SETTINGS)).toBe(2));
    act(replaceOwner);
    await former.finish();

    await screen.findByRole('button', { name: 'Повторить загрузку' });
    // Capture visibility before any explicit recovery, so a later successful
    // read cannot conceal a previous-owner render. No extra former-owner GET
    // may be dispatched by the rejected request.
    const oldDraftVisible = (screen.queryByRole('switch', { name: reminderLabel }) as HTMLInputElement | null)
      ?.checked === true;
    const oldRequestsBeforeRecovery = requestCount(SETTINGS);
    const retry = screen.queryByRole('button', { name: 'Повторить загрузку' })
      ?? screen.getByRole('button', { name: /^Обновить$/ });
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByRole('switch', { name: reminderLabel })).not.toBeChecked());
    expect({
      oldDraftVisible,
      oldRequestsBeforeRecovery,
      oldRequestsAfterRecovery: requestCount(SETTINGS),
      currentRequests: requestCount('/notifications/settings/21'),
    }).toEqual({
      oldDraftVisible: false,
      oldRequestsBeforeRecovery: 2,
      oldRequestsAfterRecovery: 2,
      currentRequests: 1,
    });
    expect(requests.every(item => item.method === 'get')).toBe(true);
  });

  it('keeps the replacement settings when the former refresh resolves after the new read', async () => {
    renderPreferences();
    expect(await screen.findByRole('switch', { name: reminderLabel })).toBeChecked();
    const former = deferFormerSettingsRead();
    fireEvent.click(screen.getByRole('button', { name: /^Обновить$/ }));
    await waitFor(() => expect(requestCount(SETTINGS)).toBe(2));

    act(replaceOwner);
    // The owner change itself hides all previous controls, without waiting
    // for the former pending read. Load the new owner explicitly while that
    // previous read is still outstanding.
    const retry = await screen.findByRole('button', { name: 'Повторить загрузку' });
    expect(screen.queryByRole('switch', { name: reminderLabel })).not.toBeInTheDocument();
    fireEvent.click(retry);
    expect(await screen.findByRole('switch', { name: reminderLabel })).not.toBeChecked();
    expect(requestCount('/notifications/settings/21')).toBe(1);

    await former.finish();
    expect(screen.getByRole('switch', { name: reminderLabel })).not.toBeChecked();
    expect(screen.queryByRole('button', { name: 'Повторить загрузку' })).not.toBeInTheDocument();
    expect(requestCount(SETTINGS)).toBe(2);
    expect(requestCount('/notifications/settings/21')).toBe(1);
    expect(requests.every(item => item.method === 'get')).toBe(true);
  });

  it('keeps the replacement policy when a former pending policy read finishes late', async () => {
    renderPreferences();
    await screen.findByText('Каналы уведомлений');
    const fallback = api.defaults.adapter as AxiosAdapter;
    let finishPolicy: (() => void) | null = null;
    const currentSettings = '/notifications/settings/21';
    const currentPolicy = '/notifications/settings/21/policy';
    api.defaults.adapter = config => {
      if (config.method === 'get' && config.url === POLICY) {
        requests.push({ method: config.method, url: config.url });
        return new Promise<AxiosResponse>(resolve => {
          finishPolicy = () => resolve(ok(config, { user_id: USER_ID, policy: { dnd: { enabled: true } } }));
        });
      }
      if (config.method === 'get' && config.url === currentSettings) {
        requests.push({ method: config.method, url: config.url });
        return Promise.resolve(ok(config, baseSettings));
      }
      if (config.method === 'get' && config.url === currentPolicy) {
        requests.push({ method: config.method, url: config.url });
        return Promise.resolve(ok(config, { user_id: 21, policy: { dnd: { enabled: false } } }));
      }
      return fallback(config);
    };
    fireEvent.click(screen.getByRole('button', { name: 'Загрузить anti-noise policy' }));
    await waitFor(() => expect(requestCount(POLICY)).toBe(1));

    act(replaceOwner);
    fireEvent.click(await screen.findByRole('button', { name: 'Повторить загрузку' }));
    await screen.findByText('Каналы уведомлений');
    fireEvent.click(screen.getByRole('button', { name: 'Загрузить anti-noise policy' }));
    expect(await screen.findByRole('switch', { name: 'Do Not Disturb' })).not.toBeChecked();
    expect(requestCount(currentPolicy)).toBe(1);

    await act(async () => { finishPolicy?.(); });
    expect(screen.getByRole('switch', { name: 'Do Not Disturb' })).not.toBeChecked();
    expect(requestCount(POLICY)).toBe(1);
    expect(requestCount(currentPolicy)).toBe(1);
    expect(requests.every(item => item.method === 'get')).toBe(true);
  });

  it('reuses completed settings in the same session within the cache TTL', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    renderPreferences();
    expect(await screen.findByRole('switch', { name: reminderLabel })).toBeChecked();
    cleanup();
    renderPreferences();
    expect(await screen.findByRole('switch', { name: reminderLabel })).toBeChecked();
    expect(requestCount(SETTINGS)).toBe(1);
  });

  it('joins a pending settings read on same-session remount without dispatching another GET', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const pending = holdFirstSettingsRead({ ...baseSettings, email_appointment_reminder: false });
    renderPreferences();
    await waitFor(() => expect(requestCount(SETTINGS)).toBe(1));
    cleanup();
    renderPreferences();
    await act(async () => {});
    expect(requestCount(SETTINGS)).toBe(1);
    await pending.finish();
    expect(await screen.findByRole('switch', { name: reminderLabel })).toBeChecked();
    expect(requestCount(SETTINGS)).toBe(1);
  });

  it('does not reuse a completed cached snapshot after the same user logs in again before the TTL', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    renderPreferences();
    expect(await screen.findByRole('switch', { name: reminderLabel })).toBeChecked();
    expect(requestCount(SETTINGS)).toBe(1);
    cleanup();

    // A new synthetic session of the same profile has a changed server
    // snapshot. No new key in local storage or a real account is involved.
    act(reloginSameOwner);
    const fallback = api.defaults.adapter as AxiosAdapter;
    api.defaults.adapter = config => {
      if (config.method !== 'get' || config.url !== SETTINGS) return fallback(config);
      requests.push({ method: config.method, url: config.url });
      return Promise.resolve(ok(config, { ...baseSettings, email_appointment_reminder: false }));
    };
    renderPreferences();
    const visible = await screen.findByRole('switch', { name: reminderLabel }) as HTMLInputElement;
    expect({ requests: requestCount(SETTINGS), checked: visible.checked }).toEqual({
      requests: 2, checked: false,
    });
  });

  it('does not join a former pending GET after the same user logs in again', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const former = holdFirstSettingsRead({ ...baseSettings, email_appointment_reminder: false });
    renderPreferences();
    await waitFor(() => expect(requestCount(SETTINGS)).toBe(1));
    cleanup();

    act(reloginSameOwner);
    renderPreferences();
    await act(async () => {});
    const requestsBeforeOldCompletion = requestCount(SETTINGS);
    // Release the old mock response even when the new session accidentally
    // joined it; measure the observed new state rather than a timeout.
    await former.finish();
    const visible = screen.queryByRole('switch', { name: reminderLabel }) as HTMLInputElement | null;
    expect({
      requestsBeforeOldCompletion,
      requestsAfterOldCompletion: requestCount(SETTINGS),
      checked: visible?.checked ?? null,
    }).toEqual({
      requestsBeforeOldCompletion: 2,
      requestsAfterOldCompletion: 2,
      checked: false,
    });
  });

  it.each(['400', 'network'] as const)('surfaces %s channel error without automatic retry and recovers on explicit retry', async kind => {
    failureKind = kind;
    settingsUnavailable = true;
    renderPreferences();
    const retry = await screen.findByRole('button', { name: 'Повторить загрузку' });
    expect(requestCount(SETTINGS)).toBe(1);
    expect(screen.queryAllByRole('switch')).toHaveLength(0);
    settingsUnavailable = false;
    fireEvent.click(retry);
    await screen.findByText('Каналы уведомлений');
    expect(requestCount(SETTINGS)).toBe(2);
    expect(requestCount(POLICY)).toBe(0);
  });

  it.each(['400', 'network'] as const)('surfaces %s policy error without automatic retry and recovers on explicit retry', async kind => {
    failureKind = kind;
    policyUnavailable = true;
    renderPreferences();
    await screen.findByText('Каналы уведомлений');
    fireEvent.click(screen.getByRole('button', { name: 'Загрузить anti-noise policy' }));
    // The alert is the policy error; successful channel settings remain visible.
    await screen.findByText(kind === '400' ? 'Synthetic bad request' : 'Synthetic network unavailable');
    expect(requestCount(POLICY)).toBe(1);
    expect(screen.getByText('Каналы уведомлений')).toBeInTheDocument();
    policyUnavailable = false;
    fireEvent.click(screen.getByRole('button', { name: 'Загрузить anti-noise policy' }));
    await screen.findByRole('switch', { name: 'Do Not Disturb' });
    expect(requestCount(POLICY)).toBe(2);
    expect(requestCount(SETTINGS)).toBe(1);
  });
});

// Save characterization is separate from the read/session correction.
// Use a single unchanged synthetic profile and a closed/reopened panel only.
const settingsPutCount = () => requests.filter(item => item.method === 'put' && item.url === SETTINGS).length;
const saveSettingsButton = () => screen.getByRole('button', { name: 'Сохранить настройки' });
const savedSettingsMessage = 'Настройки уведомлений сохранены.';
const unavailableMessage = 'Synthetic service unavailable';

function observeSettingsSaveCompletion(userId = USER_ID) {
  let completion: Promise<void> | null = null;
  const originalUpdate = notificationsService.updateSettings.bind(notificationsService);
  vi.spyOn(notificationsService, 'updateSettings').mockImplementation((owner, payload) => {
    const result = originalUpdate(owner, payload);
    if (owner === userId) completion = result.then(() => undefined, () => undefined);
    return result;
  });
  return async () => {
    if (!completion) throw new Error('Expected observed mock save');
    await completion;
  };
}

function holdFirstSettingsSave(outcome: '503' | 'success') {
  const settleSave = observeSettingsSaveCompletion();
  const fallback = api.defaults.adapter as AxiosAdapter;
  let complete: (() => void) | null = null;
  let held = false;
  api.defaults.adapter = config => {
    if (config.method !== 'put' || config.url !== SETTINGS) return fallback(config);
    requests.push({ method: config.method, url: config.url });
    if (held) return Promise.reject(unavailable(config));
    held = true;
    return new Promise<AxiosResponse>((resolve, reject) => {
      complete = () => {
        if (outcome === '503') reject(unavailable(config));
        else resolve(ok(config, { ...baseSettings, email_appointment_reminder: false }));
      };
    });
  };
  return {
    async finish() {
      if (!complete) throw new Error('Expected local mock PUT');
      await act(async () => { complete?.(); await settleSave(); });
      await act(async () => {});
    },
  };
}

describe('notification settings save lifecycle — mock transport only', () => {
  it('does not repeat an ordinary 503 PUT and permits a deliberate save retry', async () => {
    const fallback = api.defaults.adapter as AxiosAdapter;
    let failSave = true;
    api.defaults.adapter = config => {
      if (config.method !== 'put' || config.url !== SETTINGS) return fallback(config);
      requests.push({ method: config.method, url: config.url });
      if (failSave) return Promise.reject(unavailable(config));
      return Promise.resolve(ok(config, { ...baseSettings, email_appointment_reminder: false }));
    };
    renderPreferences();
    const reminder = await screen.findByRole('switch', { name: reminderLabel });
    expect(reminder).toBeChecked();
    fireEvent.click(reminder);
    fireEvent.click(saveSettingsButton());
    await screen.findByText(unavailableMessage);
    const beforeRetry = settingsPutCount();
    expect(screen.getByRole('switch', { name: reminderLabel })).not.toBeChecked();
    expect(screen.getByText('Есть несохранённые изменения')).toBeInTheDocument();
    failSave = false;
    fireEvent.click(saveSettingsButton());
    await screen.findByText(savedSettingsMessage);
    expect(screen.getByRole('switch', { name: reminderLabel })).not.toBeChecked();
    expect(saveSettingsButton()).toBeDisabled();
    expect({ beforeRetry, afterRetry: settingsPutCount() }).toEqual({ beforeRetry: 1, afterRetry: 2 });
    // A normal successful retry still refreshes the cache for same-session reentry.
    cleanup();
    renderPreferences();
    expect(await screen.findByRole('switch', { name: reminderLabel })).not.toBeChecked();
    expect(requestCount(SETTINGS)).toBe(1);
    expect(settingsPutCount()).toBe(2);
  });

  it('does not repeat a deferred failed PUT after closing the panel or alter the reopened UI', async () => {
    const former = holdFirstSettingsSave('503');
    renderPreferences();
    fireEvent.click(await screen.findByRole('switch', { name: reminderLabel }));
    fireEvent.click(saveSettingsButton());
    await waitFor(() => expect(settingsPutCount()).toBe(1));
    cleanup();
    renderPreferences();
    await screen.findByRole('switch', { name: reminderLabel });
    fireEvent.click(screen.getByRole('button', { name: /^Обновить$/ }));
    await waitFor(() => expect(requestCount(SETTINGS)).toBe(2));
    expect(await screen.findByRole('switch', { name: reminderLabel })).toBeChecked();
    await former.finish();
    expect(screen.getByRole('switch', { name: reminderLabel })).toBeChecked();
    expect(screen.queryByText(unavailableMessage)).not.toBeInTheDocument();
    expect(screen.queryByText(savedSettingsMessage)).not.toBeInTheDocument();
    expect(saveSettingsButton()).toBeDisabled();
    expect(settingsPutCount()).toBe(1);
  });

  it('keeps the newer explicit server snapshot on reopening after an obsolete successful save response', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const former = holdFirstSettingsSave('success');
    // The mock HTTP promises settle locally. Flush React work explicitly and
    // keep queries scoped to the same labelled switch and actual buttons.
    const reminder = () => screen.getByLabelText(reminderLabel, { selector: 'input[role="switch"]' });
    const labelledButton = (label: string) => {
      const button = screen.getByText(label).closest('button');
      if (!button) throw new Error(`Expected button labelled ${label}`);
      return button;
    };
    const saveButton = () => labelledButton('Сохранить настройки');
    const mountPreferences = async () => {
      await act(async () => { renderPreferences(); });
      await waitFor(() => expect(reminder()).toBeInTheDocument());
    };
    await mountPreferences();
    await act(async () => { fireEvent.click(reminder()); });
    await act(async () => { fireEvent.click(saveButton()); });
    await waitFor(() => expect(settingsPutCount()).toBe(1));
    cleanup();
    await mountPreferences();
    // The adapter holds only an earlier save response. An explicitly fetched
    // later snapshot represents the current server value after that write.
    await act(async () => { fireEvent.click(labelledButton('Обновить')); });
    await waitFor(() => expect(requestCount(SETTINGS)).toBe(2));
    await waitFor(() => expect(reminder()).toBeChecked());
    await former.finish();
    expect(reminder()).toBeChecked();
    expect(screen.queryByText(savedSettingsMessage)).not.toBeInTheDocument();
    cleanup();
    await mountPreferences();
    expect(reminder()).toBeChecked();
    expect(saveButton()).toBeDisabled();
    // Dispatch order alone does not establish server freshness. After both
    // overlapping operations finish, the next mount must fetch a fresh snapshot.
    expect(requestCount(SETTINGS)).toBe(3);
    expect(settingsPutCount()).toBe(1);
  });

  it.each(['read-first', 'save-first'] as const)(
    'revalidates after an overlapping read captured before save commit (%s delivery)',
    async deliveryOrder => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.now());
      const settleSave = observeSettingsSaveCompletion();
      const fallback = api.defaults.adapter as AxiosAdapter;
      let commitSave: (() => void) | null = null;
      let deliverOldRead: (() => void) | null = null;
      let committed = false;
      api.defaults.adapter = config => {
        if (config.method === 'put' && config.url === SETTINGS) {
          requests.push({ method: config.method, url: config.url });
          return new Promise<AxiosResponse>(resolve => {
            commitSave = () => {
              committed = true;
              resolve(ok(config, { ...baseSettings, email_appointment_reminder: false }));
            };
          });
        }
        if (config.method === 'get' && config.url === SETTINGS) {
          requests.push({ method: config.method, url: config.url });
          // Capture the server state at read time, not at delivery time.
          const snapshot = { ...baseSettings, email_appointment_reminder: !committed };
          if (requestCount(SETTINGS) === 2) {
            return new Promise<AxiosResponse>(resolve => {
              deliverOldRead = () => resolve(ok(config, snapshot));
            });
          }
          return Promise.resolve(ok(config, snapshot));
        }
        return fallback(config);
      };

      renderPreferences();
      fireEvent.click(await screen.findByRole('switch', { name: reminderLabel }));
      fireEvent.click(saveSettingsButton());
      await waitFor(() => expect(settingsPutCount()).toBe(1));
      cleanup();
      renderPreferences();
      await screen.findByRole('switch', { name: reminderLabel });
      fireEvent.click(screen.getByRole('button', { name: /^Обновить$/ }));
      await waitFor(() => expect(requestCount(SETTINGS)).toBe(2));
      expect(committed).toBe(false);
      expect(commitSave).not.toBeNull();
      expect(deliverOldRead).not.toBeNull();

      const finishSave = async () => {
        await act(async () => { commitSave?.(); await settleSave(); });
        await act(async () => {});
      };
      const finishRead = async () => {
        await act(async () => { deliverOldRead?.(); });
        expect(await screen.findByRole('switch', { name: reminderLabel })).toBeChecked();
      };
      if (deliveryOrder === 'read-first') {
        await finishRead();
        await finishSave();
      } else {
        await finishSave();
        await finishRead();
      }
      // Both operations are settled. The delayed read was captured before
      // commit even when its delivery followed the successful ACK.
      cleanup();
      renderPreferences();
      const current = await screen.findByRole('switch', { name: reminderLabel }) as HTMLInputElement;
      expect({ checked: current.checked, reads: requestCount(SETTINGS), writes: settingsPutCount() }).toEqual({
        checked: false,
        reads: 3,
        writes: 1,
      });
    },
  );
});

// Separate characterization: the same mounted component changes its synthetic
// profile while an earlier save is pending. Real service/client code runs on
// the local mock adapter; no real credentials or HTTP requests are involved.
function holdSaveAcrossOwnerChange(outcome: '503' | 'success') {
  const replacementSettings = '/notifications/settings/21';
  const fallback = api.defaults.adapter as AxiosAdapter;
  let releaseFormer: (() => void) | null = null;
  let releaseReplacement: (() => void) | null = null;
  let formerSettlement: Promise<void> | null = null;
  let replacementSettlement: Promise<void> | null = null;
  const originalUpdate = notificationsService.updateSettings.bind(notificationsService);
  vi.spyOn(notificationsService, 'updateSettings').mockImplementation((userId, payload) => {
    const result = originalUpdate(userId, payload);
    // Observe actual service completion without replacing its result or
    // requiring an obsolete callback to log errors in a correct implementation.
    const settlement = result.then(() => undefined, () => undefined);
    if (userId === USER_ID) formerSettlement = settlement;
    if (userId === 21) replacementSettlement = settlement;
    return result;
  });
  api.defaults.adapter = config => {
    if (config.method === 'put' && config.url === SETTINGS) {
      requests.push({ method: config.method, url: config.url });
      return new Promise<AxiosResponse>((resolve, reject) => {
        releaseFormer = () => {
          if (outcome === '503') reject(unavailable(config));
          else resolve(ok(config, { ...baseSettings, email_appointment_reminder: false }));
        };
      });
    }
    if (config.method === 'get' && config.url === replacementSettings) {
      requests.push({ method: config.method, url: config.url });
      return Promise.resolve(ok(config, { ...baseSettings, email_appointment_reminder: false }));
    }
    if (config.method === 'put' && config.url === replacementSettings) {
      requests.push({ method: config.method, url: config.url });
      return new Promise<AxiosResponse>(resolve => {
        releaseReplacement = () => resolve(ok(config, { ...baseSettings, email_appointment_reminder: true }));
      });
    }
    return fallback(config);
  };
  return {
    replacementReads: () => requestCount(replacementSettings),
    replacementWrites: () => requests.filter(item => item.method === 'put' && item.url === replacementSettings).length,
    async finishFormer() {
      if (!releaseFormer || !formerSettlement) throw new Error('Expected former mock save to be dispatched');
      await act(async () => { releaseFormer?.(); await formerSettlement; });
      await act(async () => {});
    },
    async finishReplacement() {
      if (!releaseReplacement || !replacementSettlement) throw new Error('Expected replacement mock save to be dispatched');
      await act(async () => { releaseReplacement?.(); await replacementSettlement; });
      await act(async () => {});
    },
  };
}

const currentReminderInput = () => screen.getByLabelText(reminderLabel, { selector: 'input[role="switch"]' }) as HTMLInputElement;
const buttonByLabel = (label: string) => {
  const button = screen.getByText(label).closest('button');
  if (!button) throw new Error(`Expected button labelled ${label}`);
  return button;
};
const visibleAlertTexts = () => Array.from(document.querySelectorAll('[role="alert"]'), alert => alert.textContent?.trim() ?? '');

async function startFormerSaveAndLoadReplacement(mock: ReturnType<typeof holdSaveAcrossOwnerChange>) {
  await act(async () => { renderPreferences(); });
  await waitFor(() => expect(currentReminderInput()).toBeChecked());
  await act(async () => { fireEvent.click(currentReminderInput()); });
  await act(async () => { fireEvent.click(buttonByLabel('Сохранить настройки')); });
  await waitFor(() => expect(settingsPutCount()).toBe(1));
  // Keep NotificationPreferences mounted; only the synthetic profile changes.
  act(replaceOwner);
  await act(async () => { fireEvent.click(buttonByLabel('Повторить загрузку')); });
  await waitFor(() => expect(currentReminderInput()).not.toBeChecked());
  expect(mock.replacementReads()).toBe(1);
}

describe('notification settings former save owner — mock transport only', () => {
  it.each(['503', 'success'] as const)(
    'ignores a former save completion (%s) after replacement settings are loaded',
    async outcome => {
      const mock = holdSaveAcrossOwnerChange(outcome);
      await startFormerSaveAndLoadReplacement(mock);
      const alertsBefore = visibleAlertTexts();
      await mock.finishFormer();
      // Actual client may convert either late response to cancellation. Do
      // not display that obsolete result as a replacement user's save error.
      expect(currentReminderInput()).not.toBeChecked();
      expect(visibleAlertTexts()).toEqual(alertsBefore);
      expect(screen.queryByText(savedSettingsMessage)).not.toBeInTheDocument();
      expect(mock.replacementReads()).toBe(1);
      expect(mock.replacementWrites()).toBe(0);
      expect(settingsPutCount()).toBe(1);
    },
  );

  it('allows a replacement save while the former save is pending and does not clear its busy state', async () => {
    const mock = holdSaveAcrossOwnerChange('success');
    await startFormerSaveAndLoadReplacement(mock);
    const replacementControlsReady = !currentReminderInput().disabled && !buttonByLabel('Обновить').disabled;
    if (!replacementControlsReady) {
      // Release the pending promise before failing. Never force a disabled
      // control to create an artificial second mutation in the broken UI.
      await mock.finishFormer();
      expect(replacementControlsReady).toBe(true);
      return;
    }
    await act(async () => { fireEvent.click(currentReminderInput()); });
    await act(async () => { fireEvent.click(buttonByLabel('Сохранить настройки')); });
    await waitFor(() => expect(mock.replacementWrites()).toBe(1));
    expect(buttonByLabel('Сохранить настройки').getAttribute('aria-busy')).toBe('true');
    const alertsBefore = visibleAlertTexts();
    await mock.finishFormer();
    const afterFormer = {
      busy: buttonByLabel('Сохранить настройки').getAttribute('aria-busy'),
      disabled: currentReminderInput().disabled,
      alerts: visibleAlertTexts(),
      checked: currentReminderInput().checked,
      formerWrites: settingsPutCount(),
      replacementWrites: mock.replacementWrites(),
    };
    await mock.finishReplacement();
    expect(afterFormer).toEqual({ busy: 'true', disabled: true, alerts: alertsBefore, checked: true, formerWrites: 1, replacementWrites: 1 });
    expect(await screen.findByText(savedSettingsMessage)).toBeInTheDocument();
    expect(currentReminderInput()).toBeChecked();
    expect(buttonByLabel('Сохранить настройки')).toBeDisabled();
    expect(mock.replacementWrites()).toBe(1);
    expect(settingsPutCount()).toBe(1);
  });
});
