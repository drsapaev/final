import React, { StrictMode } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@/contexts/ThemeContext';

const {
  apiGet,
  apiPut,
  me,
  getAuthState,
  notificationGetSettings,
  notificationUpdateSettings,
  notificationGetPolicy,
  notificationUpdatePolicy,
} = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPut: vi.fn(),
  me: vi.fn(),
  getAuthState: vi.fn(),
  notificationGetSettings: vi.fn(),
  notificationUpdateSettings: vi.fn(),
  notificationGetPolicy: vi.fn(),
  notificationUpdatePolicy: vi.fn(),
}));

vi.mock('../../../api/client', () => ({
  api: {
    get: apiGet,
    put: apiPut,
  },
  me,
  getAuthSessionGeneration: () => 1,
}));

vi.mock('../../../stores/auth', () => ({
  getState: getAuthState,
}));

// ADR-0015: NotificationPreferences calls useServicesApi(), which destructures
// ALL THREE exports from api/services (servicesService, notificationsService,
// clearNotificationQueryCache). The mock must export the complete interface —
// missing exports cause vitest to throw "No X export is defined on the mock"
// at render time. servicesService and clearNotificationQueryCache are not
// exercised by these tests, so they get no-op stubs.
vi.mock('../../../api/services', () => ({
  servicesService: {
    getCodeMappings: vi.fn().mockResolvedValue([]),
    getServiceHistory: vi.fn().mockResolvedValue([]),
  },
  notificationsService: {
    getSettings: notificationGetSettings,
    updateSettings: notificationUpdateSettings,
    getPolicy: notificationGetPolicy,
    updatePolicy: notificationUpdatePolicy,
  },
  clearNotificationQueryCache: vi.fn(),
}));

vi.mock('../../../utils/logger', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import NotificationPreferences, {
  __resetNotificationSettingsCacheForTests,
} from '../NotificationPreferences';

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
  push_system_updates: false,
  push_payment_receipt: false,
  reminder_time_before: 30,
  quiet_hours_start: '22:00',
  quiet_hours_end: '07:00',
};

function renderPreferences(ui: React.ReactNode) {
  return render(
          <ThemeProvider>{ui}</ThemeProvider>
  );
}

describe('NotificationPreferences', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetNotificationSettingsCacheForTests();
    getAuthState.mockReturnValue({ profile: { id: 20 } });
    me.mockResolvedValue({ id: 20 });
    apiGet.mockResolvedValue({ data: baseSettings });
    apiPut.mockResolvedValue({ data: baseSettings });
    notificationGetSettings.mockResolvedValue(baseSettings);
    notificationUpdateSettings.mockResolvedValue(baseSettings);
    notificationGetPolicy.mockResolvedValue({ policy: {} });
    notificationUpdatePolicy.mockResolvedValue({ policy: {} });
  });

  it('reuses one in-flight settings request across StrictMode remounts', async () => {
    let resolveRequest: ((value: typeof baseSettings | PromiseLike<typeof baseSettings>) => void) | undefined;
    notificationGetSettings.mockReturnValue(
      new Promise((resolve) => {
        resolveRequest = resolve;
      })
    );

    renderPreferences(
      <StrictMode>
        <NotificationPreferences />
      </StrictMode>
    );

    await waitFor(() => {
      expect(notificationGetSettings).toHaveBeenCalledTimes(1);
      expect(notificationGetSettings).toHaveBeenCalledWith(20);
    });

    resolveRequest?.(baseSettings);

    expect(await screen.findByText('Каналы уведомлений')).toBeInTheDocument();
  });

  it('gives every channel and runtime preference switch a distinct accessible name', async () => {
    renderPreferences(<NotificationPreferences />);

    await screen.findByText('Каналы уведомлений');

    const email = screen.getByRole('switch', { name: 'Email уведомления: Напоминания о записи' });
    const sms = screen.getByRole('switch', { name: 'SMS уведомления: Напоминания о записи' });
    const push = screen.getByRole('switch', { name: 'Push уведомления: Напоминания о записи' });

    expect(email).toBeChecked();
    expect(sms).not.toBeChecked();
    expect(push).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Уведомления в выходные' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Загрузить anti-noise policy' }));
    await screen.findByRole('switch', { name: 'Realtime desktop канал' });
    expect(screen.getByRole('switch', { name: 'Do Not Disturb' })).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'DND всегда включён' })).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'Realtime: Критический результат лаборатории' })).toBeInTheDocument();

    const switches = screen.getAllByRole('switch');
    const names = switches.map((control) => control.getAttribute('aria-label'));
    expect(names).not.toContain('Toggle setting');
    expect(names.every(Boolean)).toBe(true);
    expect(new Set(names).size).toBe(switches.length);

    fireEvent.click(sms);
    expect(sms).toBeChecked();
    expect(email).toBeChecked();
    expect(push).toBeChecked();
  });

  it('keeps mandatory events enabled and saves queue pushes independently of appointment confirmations', async () => {
    notificationGetPolicy.mockResolvedValueOnce({
      policy: { event_controls: { lab_critical_result: false, billing_alert: { desktop: false } } },
    });
    renderPreferences(<NotificationPreferences />);
    const queue = await screen.findByRole('switch', { name: 'Push уведомления: Очередь и системные обновления' });
    const confirmations = screen.getByRole('switch', { name: 'Push уведомления: Подтверждения записи' });
    expect(queue).not.toBeChecked();
    expect(confirmations).toBeChecked();
    fireEvent.click(queue);
    fireEvent.click(screen.getByRole('button', { name: 'Загрузить anti-noise policy' }));
    await screen.findByText(/Эти обязательные оповещения/);
    for (const name of ['Критический результат лаборатории', 'Security alert', 'Billing alert']) {
      const control = screen.getByRole('switch', { name: 'Realtime: ' + name });
      expect(control).toBeChecked();
      expect(control).toBeDisabled();
    }
    fireEvent.click(screen.getByRole('button', { name: /сохранить настройки/i }));
    await waitFor(() => expect(notificationUpdateSettings).toHaveBeenCalledWith(
      20, expect.objectContaining({ push_system_updates: true, push_appointment_confirmation: true })
    ));
    expect(notificationUpdatePolicy).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure'])('keeps an unsaved policy draft after same-user channel refresh %s', async (outcome) => {
    renderPreferences(<NotificationPreferences />);
    await screen.findByText('Каналы уведомлений');
    fireEvent.click(screen.getByRole('button', { name: 'Загрузить anti-noise policy' }));

    const dnd = await screen.findByRole('switch', { name: 'Do Not Disturb' });
    fireEvent.click(dnd);
    expect(dnd).toBeChecked();

    if (outcome === 'failure') {
      notificationGetSettings.mockRejectedValueOnce({ response: { status: 503 } });
    } else {
      notificationGetSettings.mockResolvedValueOnce({ ...baseSettings, sms_emergency: false });
    }
    fireEvent.click(screen.getByRole('button', { name: /^Обновить$/ }));

    expect(await screen.findByRole('switch', { name: 'Do Not Disturb' })).toBeChecked();
    expect(notificationGetPolicy).toHaveBeenCalledTimes(1);
    const save = screen.getByRole('button', { name: /сохранить настройки/i });
    expect(save).not.toBeDisabled();
    fireEvent.click(save);

    await waitFor(() => expect(notificationUpdatePolicy).toHaveBeenCalledWith(
      20, expect.objectContaining({ dnd: expect.objectContaining({ enabled: true }) })
    ));
    expect(notificationUpdateSettings).not.toHaveBeenCalled();
  });

  it('keeps the draft and retries an ambiguous policy write only on explicit save', async () => {
    notificationUpdatePolicy.mockRejectedValueOnce(new Error('Policy transport failed'));
    renderPreferences(<NotificationPreferences />);
    await screen.findByText('Каналы уведомлений');
    fireEvent.click(screen.getByRole('button', { name: 'Загрузить anti-noise policy' }));
    const dnd = await screen.findByRole('switch', { name: 'Do Not Disturb' });
    fireEvent.click(dnd);
    const save = screen.getByRole('button', { name: /сохранить настройки/i });
    fireEvent.click(save);
    await screen.findByText('Policy transport failed');
    expect(dnd).toBeChecked();
    expect(notificationUpdatePolicy).toHaveBeenCalledTimes(1);
    expect(apiPut).not.toHaveBeenCalled();
    fireEvent.click(save);
    await waitFor(() => expect(notificationUpdatePolicy).toHaveBeenCalledTimes(2));
    expect(notificationUpdatePolicy.mock.calls[1]).toEqual(notificationUpdatePolicy.mock.calls[0]);
  });

  it('does not carry a policy draft to a different user on channel refresh', async () => {
    renderPreferences(<NotificationPreferences />);
    await screen.findByText('Каналы уведомлений');
    fireEvent.click(screen.getByRole('button', { name: 'Загрузить anti-noise policy' }));
    fireEvent.click(await screen.findByRole('switch', { name: 'Do Not Disturb' }));
    getAuthState.mockReturnValue({ profile: { id: 21 } });

    fireEvent.click(screen.getByRole('button', { name: /^Обновить$/ }));
    await screen.findByRole('button', { name: 'Загрузить anti-noise policy' });
    expect(screen.queryByRole('switch', { name: 'Do Not Disturb' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /сохранить настройки/i })).toBeDisabled();
    expect(notificationUpdatePolicy).not.toHaveBeenCalled();
    expect(notificationGetSettings).toHaveBeenLastCalledWith(21);
  });

  it('does not expose previous settings if a new account channel load fails', async () => {
    renderPreferences(<NotificationPreferences />);
    await screen.findByText('Каналы уведомлений');
    fireEvent.click(screen.getByRole('button', { name: 'Загрузить anti-noise policy' }));
    fireEvent.click(await screen.findByRole('switch', { name: 'Do Not Disturb' }));
    getAuthState.mockReturnValue({ profile: { id: 21 } });
    notificationGetSettings.mockRejectedValueOnce({ response: { status: 503 } });

    fireEvent.click(screen.getByRole('button', { name: /^Обновить$/ }));
    await waitFor(() => expect(notificationGetSettings).toHaveBeenLastCalledWith(21));
    await screen.findByRole('button', { name: 'Повторить загрузку' });
    expect(screen.queryAllByRole('switch')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /сохранить настройки/i })).not.toBeInTheDocument();
    expect(notificationUpdatePolicy).not.toHaveBeenCalled();
  });

  it('clears policy draft when refreshed identity cannot be established', async () => {
    renderPreferences(<NotificationPreferences />);
    await screen.findByText('Каналы уведомлений');
    fireEvent.click(screen.getByRole('button', { name: 'Загрузить anti-noise policy' }));
    fireEvent.click(await screen.findByRole('switch', { name: 'Do Not Disturb' }));
    getAuthState.mockReturnValue({ profile: null });
    me.mockRejectedValueOnce(new Error('SYNTHETIC identity unavailable'));

    fireEvent.click(screen.getByRole('button', { name: /^Обновить$/ }));
    await screen.findByText('SYNTHETIC identity unavailable');
    expect(screen.queryByRole('switch', { name: 'Do Not Disturb' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /сохранить настройки/i })).not.toBeInTheDocument();
    expect(notificationUpdatePolicy).not.toHaveBeenCalled();
  });

  it('blocks channel refresh while a policy request is still loading', async () => {
    let resolvePolicy: (value: { policy: Record<string, unknown> }) => void = () => {};
    notificationGetPolicy.mockReturnValueOnce(new Promise((resolve) => { resolvePolicy = resolve; }));
    renderPreferences(<NotificationPreferences />);
    await screen.findByText('Каналы уведомлений');
    fireEvent.click(screen.getByRole('button', { name: 'Загрузить anti-noise policy' }));

    const refresh = screen.getByRole('button', { name: /^Обновить$/ });
    expect(refresh).toBeDisabled();

    resolvePolicy({ policy: {} });
    await screen.findByRole('switch', { name: 'Do Not Disturb' });
    expect(refresh).not.toBeDisabled();
  });

  it('preserves undisplayed server event and family controls through edits and repeated policy saves', async () => {
    const familyControls = {
      appointment: false,
      payment: { enabled: false, channels: { desktop: true, push: false } },
    };
    const eventControls = {
      appointment_reminder: { realtime_enabled: false, channels: { email: true, sms: false } },
      payment_notification: false,
      security_alert: { desktop: false, channels: { push: false } },
    };
    notificationGetPolicy.mockResolvedValue({
      policy: { family_controls: familyControls, event_controls: eventControls },
    });
    notificationUpdatePolicy.mockImplementation(async (_userId, payload) => ({ policy: payload }));

    renderPreferences(<NotificationPreferences />);
    await screen.findByText('Каналы уведомлений');
    fireEvent.click(screen.getByRole('button', { name: 'Загрузить anti-noise policy' }));
    const dnd = await screen.findByRole('switch', { name: 'Do Not Disturb' });
    fireEvent.click(dnd);
    fireEvent.click(screen.getByRole('switch', { name: 'Realtime: Очередь' }));
    const save = screen.getByRole('button', { name: /сохранить настройки/i });
    fireEvent.click(save);
    await waitFor(() => expect(notificationUpdatePolicy).toHaveBeenCalledTimes(1));
    expect(notificationUpdatePolicy).toHaveBeenLastCalledWith(20, expect.objectContaining({
      dnd: expect.objectContaining({ enabled: true }),
      family_controls: expect.objectContaining({ ...familyControls, queue: { desktop: false } }),
      event_controls: expect.objectContaining(eventControls),
    }));
    await waitFor(() => expect(save).toBeDisabled());

    fireEvent.click(screen.getByRole('switch', { name: 'Do Not Disturb' }));
    fireEvent.click(save);
    await waitFor(() => expect(notificationUpdatePolicy).toHaveBeenCalledTimes(2));
    expect(notificationUpdatePolicy).toHaveBeenLastCalledWith(20, expect.objectContaining({
      dnd: expect.objectContaining({ enabled: false }),
      family_controls: expect.objectContaining({ ...familyControls, queue: { desktop: false } }),
      event_controls: expect.objectContaining(eventControls),
    }));
  });

  it('does not invent controls or forward malformed unlisted setting values', async () => {
    notificationGetPolicy.mockResolvedValue({
      policy: {
        family_controls: { appointment: 'invalid', payment: { desktop: false } },
        event_controls: { appointment_reminder: { unsupported: true } },
        unlisted_event_controls: { new_appointment: false },
        unlistedEventControls: { visit_confirmation: false },
      },
    });
    renderPreferences(<NotificationPreferences />);
    await screen.findByText('Каналы уведомлений');
    fireEvent.click(screen.getByRole('button', { name: 'Загрузить anti-noise policy' }));
    fireEvent.click(await screen.findByRole('switch', { name: 'Do Not Disturb' }));
    fireEvent.click(screen.getByRole('button', { name: /сохранить настройки/i }));
    await waitFor(() => expect(notificationUpdatePolicy).toHaveBeenCalledTimes(1));
    const payload = notificationUpdatePolicy.mock.calls[0][1];
    expect(payload.family_controls).not.toHaveProperty('appointment');
    expect(payload.family_controls.payment).toEqual({ desktop: false });
    expect(payload.event_controls).not.toHaveProperty('appointment_reminder');
    expect(payload.event_controls).not.toHaveProperty('new_appointment');
    expect(payload.event_controls).not.toHaveProperty('visit_confirmation');
  });

  it('saves edited notification settings as a batch', async () => {
    notificationUpdateSettings.mockResolvedValue({
      ...baseSettings,
      email_appointment_reminder: false,
    });

    renderPreferences(<NotificationPreferences />);

    await screen.findByText('Каналы уведомлений');

    const switches = screen.getAllByRole('switch');
    fireEvent.click(switches[0]);

    const saveButton = screen.getByRole('button', { name: /сохранить настройки/i });
    expect(saveButton).not.toBeDisabled();
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(notificationUpdateSettings).toHaveBeenCalledWith(
        20,
        expect.objectContaining({
          email_appointment_reminder: false,
        })
      );
    });

    expect(await screen.findByText(/настройки уведомлений сохранены/i)).toBeInTheDocument();
  });
});
