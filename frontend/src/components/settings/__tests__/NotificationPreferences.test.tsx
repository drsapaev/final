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
