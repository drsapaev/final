import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyUnreadSnapshot, NotificationCenterProvider, useNotificationCenter } from '../NotificationCenterContext';
import { notificationsService } from '../../api/services';

describe('NotificationCenterContext unread snapshot helpers', () => {
  it('merges websocket unread totals without discarding existing breakdowns', () => {
    const current = {
      total: 3,
      by_role: { doctor: 2 },
      by_channel: { inbox: 3 },
      by_severity: { info: 3 }
    };

    const next = applyUnreadSnapshot(current, { unread_count: 5 });

    expect(next).toEqual({
      total: 5,
      by_role: { doctor: 2 },
      by_channel: { inbox: 3 },
      by_severity: { info: 3 }
    });
  });

  it('replaces the snapshot when the backend sends a full unread payload', () => {
    const current = {
      total: 7,
      by_role: { doctor: 4 },
      by_channel: { inbox: 7 },
      by_severity: { info: 7 }
    };

    const next = applyUnreadSnapshot(
      current,
      {
        total: 2,
        by_role: { doctor: 1, registrar: 1 },
        by_channel: { inbox: 2 },
        by_severity: { warning: 1, info: 1 }
      },
      true
    );

    expect(next).toEqual({
      total: 2,
      by_role: { doctor: 1, registrar: 1 },
      by_channel: { inbox: 2 },
      by_severity: { warning: 1, info: 1 }
    });
  });
});

vi.mock('../../api/services', () => ({
  clearNotificationQueryCache: vi.fn(),
  notificationsService: {
    getInbox: vi.fn(),
    getUnreadCount: vi.fn(),
    markSeen: vi.fn(),
    markAsRead: vi.fn(),
    archiveNotification: vi.fn(),
    markAllAsRead: vi.fn()
  }
}));

const service = vi.mocked(notificationsService);
const delivery = (sequence: number, role = 'doctor') => ({
  delivery_id: 'test-' + sequence,
  sequence_id: sequence,
  event_type: 'lab_results',
  role,
  is_read: false,
  is_seen: false,
  is_archived: false
});

function renderCenter() {
  return renderHook(useNotificationCenter, { wrapper: NotificationCenterProvider }).result;
}

describe('NotificationCenterProvider', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each(['cardiologist', 'dermatologist', 'dentist', 'doctor'])(
    'uses the server panel role %s for a Doctor profile, including after socket replay',
    async role => {
      const center = renderCenter();
      service.getInbox.mockResolvedValueOnce({ role, items: [delivery(1, role)], unread_count: 51 });
      await act(async () => { await center.current.loadNotifications({ role: 'doctor', recipient_id: 7 }); });
      expect(service.getInbox.mock.calls[0][0]).not.toHaveProperty('role');
      expect(center.current.getNotificationsByRole('doctor').map(item => item.id)).toEqual(['test-1']);
      expect(center.current.getUnreadCount('doctor')).toBe(51);
      service.getUnreadCount.mockResolvedValueOnce({ total: 52, by_role: { [role]: 52 } });
      await act(async () => { await center.current.refreshUnreadCounts({ role: 'doctor' }); });
      expect(service.getUnreadCount.mock.calls[0][0]).not.toHaveProperty('role');
      expect(center.current.getUnreadCount('doctor')).toBe(52);
      act(() => {
        center.current.replaceNotifications([delivery(2, role)], {
          source: 'ws', role, nextCursor: '2', unreadSnapshot: { total: 53 }
        });
      });
      expect(center.current.nextCursor).toBe('2');
      expect(center.current.getUnreadCount('doctor')).toBe(53);
      expect(center.current.getNotificationsByRole('doctor').map(item => item.id)).toEqual(['test-2']);
      service.markAllAsRead.mockResolvedValueOnce({ unread_count: 0 });
      await act(async () => { await center.current.markAllAsRead('doctor'); });
      expect(service.markAllAsRead).toHaveBeenCalledWith({ role, department_key: null });
      expect(center.current.getUnreadCount('doctor')).toBe(0);
      expect(center.current.getNotificationsByRole('doctor')[0].isRead).toBe(true);
    }
  );

  it('keeps active and archive page cursors independent and replaces stale snapshots', async () => {
    const center = renderCenter();
    const cursor = '-9223372036854775808983';
    service.getInbox.mockResolvedValueOnce({
      role: 'doctor',
      items: Array.from({ length: 50 }, (_, i) => delivery(51 - i)),
      next_cursor: cursor, unread_count: 51
    }).mockResolvedValueOnce({ role: 'doctor', items: [delivery(1)], unread_count: 51 })
      .mockResolvedValueOnce({ role: 'doctor', items: [{ ...delivery(53), is_archived: true }], next_cursor: '53' })
      .mockResolvedValueOnce({ role: 'doctor', items: [{ ...delivery(52), is_archived: true }] });
    await act(async () => { await center.current.loadNotifications({ role: 'doctor', recipient_id: 7 }); });
    await act(async () => { await center.current.loadNotifications({ cursor: center.current.nextCursor }); });
    expect(service.getInbox).toHaveBeenLastCalledWith({ recipient_id: 7, status: 'all', cursor, limit: 50 });
    expect(center.current.inbox).toHaveLength(51);
    expect(center.current.nextCursor).toBeNull();
    await act(async () => { await center.current.loadNotifications({ status: 'archived' }); });
    await act(async () => {
      await center.current.loadNotifications({ status: 'archived', cursor: center.current.nextArchiveCursor });
    });
    expect(service.getInbox).toHaveBeenLastCalledWith({ recipient_id: 7, status: 'archived', cursor: '53', limit: 50 });
    expect(center.current.getNotificationsByRole('doctor', true).map(item => item.id)).toEqual(['test-53', 'test-52']);
    expect(center.current.inbox).toHaveLength(51);
    expect(center.current.getUnreadCount('doctor')).toBe(51);
    act(() => { center.current.replaceNotifications([], { role: 'doctor', unreadSnapshot: { total: 0 } }); });
    expect(center.current.inbox).toHaveLength(0);
    expect(center.current.getUnreadCount('doctor')).toBe(0);
  });

  it.each(['markAsRead', 'markAsSeen', 'archiveNotification', 'markAllAsRead'] as const)(
    'does not keep rejected %s flags after resynchronization', async method => {
      const center = renderCenter();
      act(() => { center.current.replaceNotifications([delivery(1)], { role: 'doctor', unreadSnapshot: { total: 1 } }); });
      service.getInbox.mockResolvedValueOnce({ role: 'doctor', items: [delivery(1)], unread_count: 1 });
      service[method === 'markAsSeen' ? 'markSeen' : method].mockRejectedValueOnce(new Error('rejected'));
      await act(async () => {
        await expect(center.current[method](method === 'markAllAsRead' ? 'doctor' : 'test-1')).rejects.toThrow('rejected');
      });
      expect(service.getInbox).toHaveBeenCalledTimes(1);
      expect(center.current.inbox[0]).toMatchObject({ isRead: false, isSeen: false, isArchived: false });
      expect(center.current.getUnreadCount('doctor')).toBe(1);
    }
  );

  it('keeps a newer archive when an older read fails later', async () => {
    const center = renderCenter();
    act(() => { center.current.replaceNotifications([delivery(1)], { role: 'doctor', unreadSnapshot: { total: 1 } }); });
    let rejectRead!: (error: Error) => void;
    service.markAsRead.mockReturnValueOnce(new Promise((_, reject) => { rejectRead = reject; }));
    service.archiveNotification.mockResolvedValueOnce({ unread_count: 0 });
    await act(async () => {
      const read = center.current.markAsRead('test-1');
      await center.current.archiveNotification('test-1');
      rejectRead(new Error('late failure'));
      await expect(read).rejects.toThrow('late failure');
    });
    expect(service.getInbox).not.toHaveBeenCalled();
    expect(center.current.inbox).toEqual([]);
    expect(center.current.getUnreadCount('doctor')).toBe(0);
  });

  it('ignores a stale cursor response after a newer socket snapshot', async () => {
    const center = renderCenter();
    act(() => { center.current.replaceNotifications([delivery(2)], { role: 'doctor', nextCursor: '2' }); });
    let resolvePage!: (payload: unknown) => void;
    service.getInbox.mockReturnValueOnce(new Promise(resolve => { resolvePage = resolve; }));
    await act(async () => {
      const stale = center.current.loadNotifications({ cursor: '2' });
      center.current.replaceNotifications([delivery(3)], { role: 'doctor', unreadSnapshot: { total: 1 } });
      resolvePage({ items: [delivery(1)], role: 'doctor', next_cursor: '1' });
      await stale;
    });
    expect(center.current.inbox.map(item => item.id)).toEqual(['test-3']);
    expect(center.current.nextCursor).toBeNull();
  });

  it('keeps a live delivery unread when a previous mark-all finishes', async () => {
    const center = renderCenter();
    act(() => { center.current.replaceNotifications([delivery(1)], { role: 'doctor', unreadSnapshot: { total: 1 } }); });
    let finish!: (response: unknown) => void;
    service.markAllAsRead.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    service.getUnreadCount.mockResolvedValueOnce({ total: 1 });
    await act(async () => {
      const pending = center.current.markAllAsRead('doctor');
      center.current.appendNotification(delivery(2));
      finish({ unread_count: 0 });
      await pending;
    });
    expect(center.current.inbox.map(item => item.isRead)).toEqual([false, true]);
    expect(center.current.getUnreadCount('doctor')).toBe(1);
  });

  it('returns a toastable item only once per delivery, even within one React batch or following replay', () => {
    const center = renderCenter();
    act(() => {
      center.current.replaceNotifications([delivery(1)], { role: 'doctor', unreadSnapshot: { total: 1 } });
      expect(center.current.appendNotification(delivery(1))).toBeNull();
      expect(center.current.appendNotification(delivery(2))).toMatchObject({ id: 'test-2' });
      expect(center.current.appendNotification({ ...delivery(2), id: 'outer-id' })).toBeNull();
    });
    expect(center.current.inbox).toHaveLength(2);
    expect(center.current.getUnreadCount('doctor')).toBe(2);
  });
});
