import { render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { useNotificationCenterMock, getProfileMock, loggerWarn } = vi.hoisted(() => ({
  useNotificationCenterMock: vi.fn(),
  getProfileMock: vi.fn(),
  loggerWarn: vi.fn()
}));

vi.mock('../../../contexts/NotificationCenterContext', () => ({
  useNotificationCenter: () => useNotificationCenterMock()
}));

vi.mock('../../../stores/auth', () => ({
  subscribe: (listener: (state: { token: string }) => void) => {
    listener({ token: 'synthetic' });
    return () => {};
  },
  getProfile: getProfileMock
}));

vi.mock('../../../api/client', () => ({
  api: { get: async () => ({ data: await getProfileMock() }) },
  getAuthSessionGeneration: () => 1
}));

vi.mock('../../../utils/logger', () => ({
  default: {
    info: vi.fn(),
    warn: loggerWarn,
    error: vi.fn()
  }
}));

vi.mock('../NotificationBell', () => ({
  default: ({ unreadCount, onClick }: { unreadCount?: number; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      Bell {unreadCount}
    </button>
  )
}));

vi.mock('../NotificationInbox', () => ({
  default: () => <div data-testid="notification-inbox" />
}));

import GlobalNotificationCenter from '../GlobalNotificationCenter';
import RoleNotificationCenter from '../RoleNotificationCenter';

describe('RoleNotificationCenter', () => {
  let loadNotifications: ReturnType<typeof vi.fn>;
  let getUnreadCount: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();

    loadNotifications = vi.fn().mockResolvedValue([]);
    getUnreadCount = vi.fn().mockReturnValue(3);

    useNotificationCenterMock.mockReturnValue({
      loadNotifications,
      getUnreadCount
    });
  });

  it('loads history for the current recipient scope', async () => {
    getProfileMock.mockResolvedValueOnce({ id: 77, role: 'lab' });

    const { rerender } = render(<RoleNotificationCenter userRole="lab" />);

    await waitFor(() => {
      expect(loadNotifications).toHaveBeenCalledWith(
        expect.objectContaining({
          role: 'lab',
          recipient_id: 77,
          recipient_type: 'lab',
          status: 'all',
          limit: 50
        })
      );
    });

    rerender(<RoleNotificationCenter userRole="lab" />);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(loadNotifications).toHaveBeenCalledTimes(1);
  });

  it.each(['role', 'global'])('lets the server infer specialty for the %s doctor panel', async (kind) => {
    getProfileMock.mockResolvedValueOnce({ id: 77, role: 'Doctor' });
    render(kind === 'role' ? <RoleNotificationCenter userRole="doctor" /> : <GlobalNotificationCenter />);
    await waitFor(() => expect(loadNotifications).toHaveBeenCalledTimes(1));
    expect(loadNotifications.mock.calls[0][0]).toEqual({
      recipient_id: 77, status: 'all', limit: 50,
      ...(kind === 'role' ? { recipient_type: 'doctor' } : {}),
    });
  });

  it('skips history load when the auth profile is unavailable', async () => {
    getProfileMock.mockResolvedValueOnce(null);

    render(<RoleNotificationCenter userRole="lab" />);

    await waitFor(() => {
      expect(getProfileMock).toHaveBeenCalled();
    });

    expect(loadNotifications).not.toHaveBeenCalled();
    expect(loggerWarn).toHaveBeenCalledWith(
      '[NotificationCenter] missing auth profile for role=lab'
    );
  });
});
