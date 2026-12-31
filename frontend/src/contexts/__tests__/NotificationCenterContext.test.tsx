import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearNotificationQueryCache, notificationsService } from '../../api/services';
import { applyUnreadSnapshot, NotificationCenterProvider, useNotificationCenter } from '../NotificationCenterContext';

const mock = vi.hoisted(() => {
  const snapshot = (id: number | null) => ({
    token: id ? 'synthetic' : null,
    profile: id ? { id, role: 'admin' } : null,
    expiredPrincipalWasPatient: false,
  });
  let state = snapshot(1);
  const listeners = new Set<(value: typeof state) => void>();
  return {
    request: vi.fn(),
    getState: () => state,
    subscribe(fn: (value: typeof state) => void) {
      listeners.add(fn);
      fn(state);
      return () => { listeners.delete(fn); };
    },
    change(id: number | null) {
      state = snapshot(id);
      listeners.forEach(fn => fn(state));
    },
  };
});

vi.mock('../../api/client', () => ({ apiRequest: mock.request }));
vi.mock('../../stores/auth', () => ({ subscribe: mock.subscribe, getState: mock.getState }));

function pending() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>(done => { resolve = done; });
  mock.request.mockReturnValueOnce(promise);
  return resolve;
}

describe('notification owner changes', () => {
  afterEach(() => {
    clearNotificationQueryCache();
    mock.request.mockReset();
    mock.change(1);
  });

  it.each([true, false])('discards old results, old resolves first: %s', async oldFirst => {
    const oldRows = pending();
    const oldCount = pending();
    const newRows = pending();
    const newCount = pending();
    const { result, unmount } = renderHook(() => useNotificationCenter(), {
      wrapper: NotificationCenterProvider,
    });
    let a!: Promise<unknown>;
    let b!: Promise<unknown>;
    act(() => { a = result.current.loadNotifications(); });
    act(() => mock.change(2));
    act(() => { b = result.current.loadNotifications(); });
    expect(mock.request).toHaveBeenCalledTimes(4);
    const finishOld = () => act(async () => {
      oldRows({ items: [{ id: 'A' }] });
      oldCount({ total: 7 });
      await a;
    });
    if (oldFirst) {
      await finishOld();
      expect(result.current.isLoading).toBe(true);
      expect(result.current.inbox).toEqual([]);
    }
    await act(async () => {
      newRows({ items: [{ id: 'B' }] });
      newCount({ total: 1 });
      await b;
    });
    if (!oldFirst) await finishOld();
    expect(result.current.inbox.map(row => row.id)).toEqual(['B']);
    expect(result.current.unreadSnapshot.total).toBe(1);
    expect(result.current.isLoading).toBe(false);
    expect(await notificationsService.getInbox()).toEqual({ items: [{ id: 'B' }] });
    expect(mock.request).toHaveBeenCalledTimes(4);
    act(() => mock.change(null));
    expect(result.current.inbox).toEqual([]);
    expect(result.current.unreadSnapshot.total).toBe(0);
    unmount();
  });

  it('does not evict a newer pending query when an old request settles', async () => {
    const a = pending();
    const b = pending();
    const first = notificationsService.getInbox();
    clearNotificationQueryCache();
    const second = notificationsService.getInbox();
    a({ items: [{ id: 'A' }] });
    await first;
    const third = notificationsService.getInbox();
    b({ items: [{ id: 'B' }] });
    expect(await third).toEqual(await second);
    expect(mock.request).toHaveBeenCalledTimes(2);
  });
});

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
