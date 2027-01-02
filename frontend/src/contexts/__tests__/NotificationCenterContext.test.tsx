import { act, render, renderHook, screen, fireEvent } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isValidElement, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { clearNotificationQueryCache, notificationsService } from '../../api/services';
import { applyUnreadSnapshot, NotificationCenterProvider, useNotificationCenter } from '../NotificationCenterContext';
import GlobalNotificationCenter from '../../components/notifications/GlobalNotificationCenter';
import { NotificationWebSocketProvider } from '../NotificationWebSocketContext';
import { tokenManager } from '../../utils/tokenManager';
import notify from '../../services/notify';

vi.mock('../../components/notifications/NotificationInbox', () => ({
  default: ({ userRole, notificationRole }: { userRole: string; notificationRole: string }) =>
    <div data-testid="drawer" data-user-role={userRole} data-notification-role={notificationRole} />,
}));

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
    readProfile: vi.fn(async (): Promise<{ data: unknown }> => ({ data: state.profile })),
    getState: () => state,
    subscribe(fn: (value: typeof state) => void) {
      listeners.add(fn);
      fn(state);
      return () => { listeners.delete(fn); };
    },
    change(id: number | null, marker = 'synthetic') {
      state = snapshot(id);
      if (id || marker !== 'synthetic') state.token = marker;
      listeners.forEach(fn => fn(state));
    },
  };
});

vi.mock('../../api/client', () => ({
  apiRequest: mock.request,
  api: { get: mock.readProfile },
  getAuthSessionGeneration: () => mock.getState().token === 'next' ? 2 : 1,
}));
vi.mock('../../stores/auth', () => ({ subscribe: mock.subscribe, getState: mock.getState, getProfile: async () => mock.getState().profile }));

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
    mock.readProfile.mockReset();
    mock.readProfile.mockImplementation(async () => ({ data: mock.getState().profile }));
    mock.change(1);
  });

  it('reloads the mounted bell for the next user, never the previous profile under a new session', async () => {
    const oldRows = pending();
    const newRows = pending();
    const newCount = pending();
    function Bell() {
      const { setInboxOpen, inbox, unreadSnapshot } = useNotificationCenter();
      return <button onClick={() => setInboxOpen(true)}>
        {inbox.map(item => item.id).join(',')}:{unreadSnapshot.total}
      </button>;
    }
    const view = render(<NotificationCenterProvider><Bell /><GlobalNotificationCenter /></NotificationCenterProvider>);
    await act(async () => {});
    expect(mock.request).toHaveBeenCalledTimes(1);
    mock.readProfile.mockImplementationOnce(() => new Promise(() => {}));
    await act(async () => mock.change(1, 'next'));
    expect(mock.request).toHaveBeenCalledTimes(1);
    await act(async () => mock.change(2, 'next'));
    expect(mock.request).toHaveBeenCalledTimes(2);
    expect(mock.request.mock.calls[1][1]).toContain('recipient_id=2');
    await act(async () => {
      newRows({ items: [{ id: 'B' }], role: 'cardiologist' });
      newCount({ total: 1 });
    });
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByTestId('drawer')).toHaveAttribute('data-notification-role', 'cardiologist');
    await act(async () => {
      oldRows({ items: [{ id: 'A' }], role: 'admin' });

    });
    expect(screen.getByRole('button')).toHaveTextContent('B:1');
    expect(screen.getByTestId('drawer')).toHaveAttribute('data-notification-role', 'cardiologist');
    expect(mock.request).toHaveBeenCalledTimes(3);
    act(() => mock.change(null));
    fireEvent.click(screen.getByRole('button'));
    expect(screen.queryByTestId('drawer')).not.toBeInTheDocument();
    expect(screen.getByRole('button')).toHaveTextContent(/^:0$/);
    view.unmount();
  });

  it('refreshes a renewed session and confirms the same-ID replacement', async () => {
    mock.request.mockImplementation(async (_method: string, url: string) =>
      url.includes('unread-count') ? { total: 0 } : { items: [] });
    const view = render(<NotificationCenterProvider><GlobalNotificationCenter /></NotificationCenterProvider>);
    await act(async () => {});
    expect(mock.request).toHaveBeenCalledTimes(2);
    await act(async () => mock.change(1, 'renewed'));
    expect(mock.request).toHaveBeenCalledTimes(4);
    await act(async () => mock.change(1, 'next'));
    expect(mock.request).toHaveBeenCalledTimes(6);
    expect(mock.readProfile).toHaveBeenLastCalledWith('/auth/me', { expectedAuthSessionGeneration: 2 });
    await act(async () => mock.change(1, 'next'));
    expect(mock.request).toHaveBeenCalledTimes(6);
    view.unmount();
  });

  it('confirms the current session on remount before requesting notifications', async () => {
    mock.request.mockImplementation(async (_method: string, url: string) =>
      url.includes('unread-count') ? { total: 0 } : { items: [] });
    let confirm!: (value: { data: { id: number; role: string } }) => void;
    mock.readProfile.mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
    mock.change(1, 'next');
    const view = render(<NotificationCenterProvider><GlobalNotificationCenter /></NotificationCenterProvider>);
    await act(async () => {});
    expect(mock.request).not.toHaveBeenCalled();
    expect(mock.readProfile).toHaveBeenLastCalledWith('/auth/me', { expectedAuthSessionGeneration: 2 });
    await act(async () => confirm({ data: { id: 2, role: 'admin' } }));
    expect(mock.request).toHaveBeenCalledTimes(2);
    expect(mock.request.mock.calls[0][1]).toContain('recipient_id=2');
    view.unmount();
  });

  it.each([true, false])('ignores obsolete profile completion after logout (reject=%s)', async reject => {
    mock.request.mockImplementation(async (_method: string, url: string) =>
      url.includes('unread-count') ? { total: 0 } : { items: [] });
    let settle!: () => void;
    mock.readProfile.mockImplementationOnce(() => new Promise((resolve, fail) => {
      settle = () => reject ? fail(new Error('synthetic failure')) : resolve({ data: { id: 1, role: 'admin' } });
    }));
    const view = render(<NotificationCenterProvider><GlobalNotificationCenter /></NotificationCenterProvider>);
    await act(async () => {});
    await act(async () => mock.change(null));
    await act(async () => settle());
    expect(mock.request).not.toHaveBeenCalled();
    await act(async () => mock.change(2, 'next'));
    expect(mock.request).toHaveBeenCalledTimes(2);
    expect(mock.request.mock.calls[0][1]).toContain('recipient_id=2');
    view.unmount();
  });

  it('ignores a late profile after the new session is confirmed', async () => {
    mock.request.mockImplementation(async (_method: string, url: string) =>
      url.includes('unread-count') ? { total: 0 } : { items: [] });
    let resolveOld!: (v: { data: { id: number; role: string } }) => void;
    mock.readProfile.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    const view = render(<NotificationCenterProvider><GlobalNotificationCenter /></NotificationCenterProvider>);
    await act(async () => {});
    await act(async () => mock.change(2, 'next'));
    expect(mock.request).toHaveBeenCalledTimes(2);
    expect(mock.request.mock.calls[0][1]).toContain('recipient_id=2');
    await act(async () => resolveOld({ data: { id: 1, role: 'admin' } }));
    expect(mock.request).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('bootstraps a token-only session from the confirmed profile', async () => {
    mock.request.mockImplementation(async (_method: string, url: string) =>
      url.includes('unread-count') ? { total: 0 } : { items: [] });
    mock.change(null, 'next');
    mock.readProfile.mockResolvedValueOnce({ data: { id: 2, role: 'admin' } });
    const view = render(<NotificationCenterProvider><GlobalNotificationCenter /></NotificationCenterProvider>);
    await act(async () => {});
    expect(mock.request).toHaveBeenCalledTimes(2);
    expect(mock.request.mock.calls[0][1]).toContain('recipient_id=2');
    view.unmount();
  });

  it('keeps scope empty on a failed profile read and retries after a profile arrives', async () => {
    mock.request.mockImplementation(async (_method: string, url: string) =>
      url.includes('unread-count') ? { total: 0 } : { items: [] });
    mock.change(null, 'next');
    mock.readProfile.mockRejectedValueOnce(new Error('synthetic failure'));
    const view = render(<NotificationCenterProvider><GlobalNotificationCenter /></NotificationCenterProvider>);
    await act(async () => {});
    expect(mock.request).not.toHaveBeenCalled();
    await act(async () => mock.change(2, 'next'));
    expect(mock.request).toHaveBeenCalledTimes(2);
    expect(mock.request.mock.calls[0][1]).toContain('recipient_id=2');
    view.unmount();
  });

  it.each([
    ['null body', null],
    ['missing id', { role: 'Doctor' }],
    ['zero id', { id: 0, role: 'Doctor' }],
    ['negative id', { id: -1, role: 'Doctor' }],
    ['fractional id', { id: 1.5, role: 'Doctor' }],
    ['unsafe integer id', { id: Number.MAX_SAFE_INTEGER + 1, role: 'Doctor' }],
    ['string id', { id: '1', role: 'Doctor' }],
    ['missing role', { id: 1 }],
    ['null role', { id: 1, role: null }],
    ['blank role', { id: 1, role: '   ' }],
    ['nonstring role', { id: 1, role: {} }],
  ])('does not load notifications for a malformed authenticated profile: %s', async (_label, profile) => {
    mock.readProfile.mockResolvedValueOnce({ data: profile });
    const view = render(<NotificationCenterProvider><GlobalNotificationCenter /></NotificationCenterProvider>);
    await act(async () => {});
    expect(mock.readProfile).toHaveBeenCalledWith('/auth/me', { expectedAuthSessionGeneration: 1 });
    expect(mock.request).not.toHaveBeenCalled();
    view.unmount();
  });

  it.each([
    ['Admin', 'admin', 'admin'], [' Doctor ', 'doctor', 'cardiologist'],
    ['Registrar', 'registrar', 'registrar'], ['Cashier', 'cashier', 'cashier'],
    ['Lab', 'lab', 'lab'], ['Patient', 'patient', 'patient'],
    ['cardio', 'cardio', 'cardiologist'], ['derma', 'derma', 'dermatologist'],
    ['dentist', 'dentist', 'dentist'], ['nurse', 'nurse', 'nurse'],
    ['Doctor', 'doctor', 'admin'],
  ])('uses authoritative notification role for API profile role %s (%s -> %s)', async (role, navigationRole, canonicalRole) => {
    mock.request.mockImplementation(async (_method: string, url: string) =>
      url.includes('unread-count') ? { total: 0 } : { items: [], role: canonicalRole });
    mock.readProfile.mockResolvedValueOnce({ data: { id: 2, role } });
    function OpenBell() {
      const { setInboxOpen } = useNotificationCenter();
      return <button onClick={() => setInboxOpen(true)}>Open</button>;
    }
    const view = render(<NotificationCenterProvider><OpenBell /><GlobalNotificationCenter /></NotificationCenterProvider>);
    await act(async () => {});
    expect(mock.request).toHaveBeenCalledTimes(2);
    expect(mock.request.mock.calls[0][1]).toContain('recipient_id=2');
    expect(mock.request.mock.calls[0][1]).not.toContain('role=');
    expect(mock.request.mock.calls[1][1]).not.toContain('role=');
    fireEvent.click(screen.getByRole('button'));
    const drawer = screen.getByTestId('drawer');
    expect(drawer).toHaveAttribute('data-user-role', navigationRole);
    expect(drawer).toHaveAttribute('data-notification-role', canonicalRole);
    view.unmount();
  });

  it('learns canonical role from an empty page and ignores an explicit role response', async () => {
    mock.request.mockImplementation(async (_method: string, url: string) =>
      url.includes('unread-count') ? { total: 0 } :
        { items: [], role: url.includes('role=doctor') ? 'doctor' : 'cardiologist' });
    const { result, unmount } = renderHook(() => useNotificationCenter(), { wrapper: NotificationCenterProvider });
    expect(result.current.canonicalInboxRole).toBeNull();
    await act(async () => { await result.current.loadNotifications(); });
    expect(result.current.inbox).toEqual([]);
    expect(result.current.canonicalInboxRole).toBe('cardiologist');
    await act(async () => { await result.current.loadNotifications({ role: 'doctor' }); });
    expect(result.current.canonicalInboxRole).toBe('cardiologist');
    act(() => mock.change(2, 'next'));
    expect(result.current.canonicalInboxRole).toBeNull();
    unmount();
  });

  it('does not repeat profile confirmation for equivalent auth or canonical inbox updates', async () => {
    mock.request.mockImplementation(async (_method: string, url: string) =>
      url.includes('unread-count') ? { total: 0 } : { items: [], role: 'cardiologist' });
    function OpenBell() {
      const { setInboxOpen } = useNotificationCenter();
      return <button onClick={() => setInboxOpen(true)}>Open</button>;
    }
    const view = render(<NotificationCenterProvider><OpenBell /><GlobalNotificationCenter /></NotificationCenterProvider>);
    await act(async () => {});
    expect(mock.readProfile).toHaveBeenCalledTimes(1);
    await act(async () => { for (let i = 0; i < 20; i++) mock.change(1); });
    fireEvent.click(screen.getByRole('button'));
    expect(mock.readProfile).toHaveBeenCalledTimes(1);
    expect(mock.request).toHaveBeenCalledTimes(2);
    await act(async () => mock.change(1, 'renewed'));
    await act(async () => { for (let i = 0; i < 20; i++) mock.change(1, 'renewed'); });
    fireEvent.click(screen.getByRole('button'));
    expect(mock.readProfile).toHaveBeenCalledTimes(2);
    expect(mock.request).toHaveBeenCalledTimes(4);
    view.unmount();
  });

  it.each([
    ['markAsSeen', false], ['markAsSeen', true],
    ['markAsRead', false], ['markAsRead', true],
    ['archiveNotification', false], ['archiveNotification', true],
    ['markAllAsRead', false], ['markAllAsRead', true],
  ] as const)('does not follow up an obsolete %s mutation (reject=%s)', async (operation, reject) => {
    let settle!: () => void;
    const post = new Promise((resolve, fail) => {
      settle = () => reject ? fail(new Error('synthetic failure')) : resolve(
        operation === 'archiveNotification'
          ? { success: true, id: 'admin', delivery_status: 'archived', unread_count: 0 }
          : { success: true }
      );
    });
    mock.request.mockImplementation(async (method: string, url: string) => {
      if (method === 'POST') return post;
      const role = mock.getState().profile?.id === 1 || url.includes('role=admin') ? 'admin' : 'cardiologist';
      return url.includes('unread-count') ? { total: 1, by_role: { [role]: 1 } } :
        { items: [{ id: role, role }], role };
    });
    const { result, unmount } = renderHook(() => useNotificationCenter(), { wrapper: NotificationCenterProvider });
    await act(async () => { await result.current.loadNotifications({ recipient_id: 1 }); });
    expect(result.current.canonicalInboxRole).toBe('admin');
    let completion!: Promise<string>;
    act(() => {
      const mutation = operation === 'markAllAsRead' ? result.current.markAllAsRead('admin') :
        result.current[operation]('admin');
      completion = mutation.then(() => 'success', () => 'failed');
    });
    expect(mock.request).toHaveBeenCalledTimes(3);
    act(() => mock.change(2, 'next'));
    expect(result.current.canonicalInboxRole).toBeNull();
    await act(async () => {
      settle();
      expect(await completion).toBe(reject ? 'failed' : 'success');
    });
    expect(mock.request).toHaveBeenCalledTimes(3);
    expect(result.current.canonicalInboxRole).toBeNull();
    expect(result.current.inbox).toEqual([]);
    await act(async () => { await result.current.loadNotifications({ recipient_id: 2 }); });
    expect(mock.request).toHaveBeenCalledTimes(5);
    expect(mock.request.mock.calls[3][1]).toContain('recipient_id=2');
    expect(mock.request.mock.calls[3][1]).not.toContain('role=');
    expect(result.current.canonicalInboxRole).toBe('cardiologist');
    expect(result.current.inbox.map(item => item.id)).toEqual(['cardiologist']);
    expect(result.current.getUnreadCount(result.current.canonicalInboxRole)).toBe(1);
    unmount();
  });

  it('does not retain a canonical role after a malformed roleless response', async () => {
    mock.request.mockImplementation(async (_method: string, url: string) =>
      url.includes('unread-count') ? { total: 0 } :
        { items: [], role: url.includes('limit=51') ? {} : 'cardiologist' });
    const { result, unmount } = renderHook(() => useNotificationCenter(), { wrapper: NotificationCenterProvider });
    await act(async () => { await result.current.loadNotifications({ limit: 50 }); });
    expect(result.current.canonicalInboxRole).toBe('cardiologist');
    await act(async () => { await result.current.loadNotifications({ limit: 51 }); });
    expect(result.current.canonicalInboxRole).toBeNull();
    unmount();
  });

  it('uses the canonical role for unread counts and marks only that role', async () => {
    mock.request.mockImplementation(async (method: string, url: string) =>
      method === 'POST' ? { success: true } :
        url.includes('unread-count') ? { total: 1, by_role: { cardiologist: 1, doctor: 1 } } :
          { role: 'cardiologist', items: [{ id: 'C', role: 'cardiologist' }, { id: 'D', role: 'doctor' }] });
    const { result, unmount } = renderHook(() => useNotificationCenter(), { wrapper: NotificationCenterProvider });
    await act(async () => { await result.current.loadNotifications(); });
    expect(result.current.canonicalInboxRole).toBe('cardiologist');
    expect(result.current.getUnreadCount(result.current.canonicalInboxRole)).toBe(1);
    expect(result.current.getNotificationsByRole(result.current.canonicalInboxRole).map(item => item.id)).toEqual(['C']);
    await act(async () => { await result.current.markAllAsRead(result.current.canonicalInboxRole); });
    expect(mock.request.mock.calls.some(([method, url]) =>
      method === 'POST' && url.includes('/notifications/mark-all-read?role=cardiologist'))).toBe(true);
    expect(result.current.inbox.find(item => item.id === 'C')?.isRead).toBe(true);
    expect(result.current.inbox.find(item => item.id === 'D')?.isRead).toBe(false);
    unmount();
  });

  it('keeps the committed canonical unread count when a pre-mark-all count resolves last', async () => {
    const role = 'cardiologist';
    const delivery = { id: 'synthetic-c', role, delivery_status: 'delivered', is_read: false, is_seen: false };
    const oldSnapshot = { total: 1, by_role: { cardiologist: 1, registrar: 1 } };
    const newSnapshot = { total: 0, by_role: { cardiologist: 0, registrar: 1 } };
    let resolveStale!: (value: typeof oldSnapshot) => void;
    const staleCount = new Promise<typeof oldSnapshot>(resolve => { resolveStale = resolve; });
    let holdNextCount = false;
    let committed = false;
    mock.request.mockImplementation(async (method: string, url: string) => {
      if (method === 'POST') {
        expect(url).toContain('/notifications/mark-all-read?role=cardiologist');
        committed = true;
        return { success: true, id: 'mark-all-read', delivery_status: 'read', unread_count: 0 };
      }
      if (url.includes('unread-count')) {
        if (holdNextCount && !committed) {
          holdNextCount = false;
          return staleCount;
        }
        return committed ? newSnapshot : oldSnapshot;
      }
      if (url.includes('/notifications/inbox')) {
        return { role, items: [{ ...delivery, is_read: committed, is_seen: committed,
          delivery_status: committed ? 'read' : 'delivered' }], unread_count: committed ? 0 : 1 };
      }
      throw new Error('Unexpected synthetic request');
    });
    const { result, unmount } = renderHook(() => useNotificationCenter(), { wrapper: NotificationCenterProvider });
    await act(async () => { await result.current.loadNotifications({ recipient_id: 1 }); });
    expect(result.current.canonicalInboxRole).toBe(role);
    expect(result.current.getUnreadCount(role)).toBe(1);
    act(() => {
      result.current.replaceNotifications([delivery, { id: 'synthetic-d', role: 'registrar', is_read: false }]);
    });

    holdNextCount = true;
    let oldRead!: Promise<unknown>;
    act(() => { oldRead = result.current.refreshUnreadCounts({ role }); });
    expect(holdNextCount).toBe(false);
    expect(mock.request.mock.calls.filter(([method, url]) => method === 'GET' && url.includes('unread-count'))).toHaveLength(1);

    let markAll!: Promise<unknown>;
    // Do not await the mutation yet: the broken implementation may await
    // the already-pending GET. The POST itself acknowledges immediately.
    await act(async () => { markAll = result.current.markAllAsRead(role); });
    expect(committed).toBe(true);
    expect(mock.request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(1);
    await act(async () => {
      resolveStale(oldSnapshot);
      await Promise.all([oldRead, markAll]);
    });

    expect(result.current.getUnreadCount(role)).toBe(0);
    expect(result.current.unreadSnapshot.total).toBe(0);
    expect(result.current.getUnreadCount('registrar')).toBe(1);
    expect(result.current.inbox.find(item => item.id === delivery.id)?.isRead).toBe(true);
    expect(result.current.inbox.find(item => item.id === 'synthetic-d')?.isRead).toBe(false);
    expect(mock.request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(1);
    unmount();
  });

  it('preserves server-unread rows after the current owner mark-all request is rejected', async () => {
    const role = 'cardiologist';
    const delivery = { id: 'synthetic-unread', role, delivery_status: 'delivered',
      is_read: false, is_seen: false, read_at: null, seen_at: null };
    const unread = { total: 1, by_role: { cardiologist: 1 } };
    const refusal = Object.assign(new Error('synthetic forbidden'), { response: { status: 403 } });
    mock.request.mockImplementation(async (method: string, url: string) => {
      if (method === 'POST') {
        expect(url).toContain('/notifications/mark-all-read?role=cardiologist');
        throw refusal;
      }
      if (url.includes('unread-count')) return unread;
      if (url.includes('/notifications/inbox')) return { role, items: [delivery], unread_count: 1 };
      throw new Error('Unexpected synthetic request');
    });
    const { result, unmount } = renderHook(() => useNotificationCenter(), { wrapper: NotificationCenterProvider });
    await act(async () => { await result.current.loadNotifications({ recipient_id: 1 }); });
    expect(result.current.canonicalInboxRole).toBe(role);
    const before = result.current.getNotificationsByRole(role);
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ id: delivery.id, isRead: false, isSeen: false, deliveryStatus: 'delivered' });
    expect(result.current.getUnreadCount(role)).toBe(1);

    await act(async () => {
      await expect(result.current.markAllAsRead(role)).rejects.toBe(refusal);
    });

    // The rejection is real, same owner. The successful reconciliation
    // returns the same unread delivery; it must not inherit optimistic flags.
    const inboxReads = mock.request.mock.calls.filter(([method, url]) => method === 'GET' && url.includes('/notifications/inbox'));
    expect(inboxReads.length).toBeGreaterThanOrEqual(2);
    const after = result.current.getNotificationsByRole(role);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: delivery.id, isRead: false, isSeen: false,
      readAt: null, seenAt: null, deliveryStatus: 'delivered' });
    expect(result.current.getUnreadCount(role)).toBe(1);
    expect(mock.request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(1);
    unmount();
  });

  it.each([
    ['cardiologist', 'dept_a', ['scope-a']],
    [null, 'dept_a', ['scope-a']],
    [null, null, ['scope-a', 'scope-b', 'scope-without-department']],
  ] as const)('matches server mark-all filters (role=%s, department=%s)', async (role, department, targetIds) => {
    const canonicalRole = 'cardiologist';
    const timestamp = '2026-12-31T09:00:00Z';
    const knownRows = [
      { id: 'scope-a', role: canonicalRole, department_key: 'dept_a' },
      { id: 'scope-b', role: canonicalRole, department_key: 'dept_b' },
      { id: 'scope-without-department', role: canonicalRole, department_key: null },
    ].map(row => ({ ...row, delivery_status: 'delivered', is_read: false, is_seen: false }));
    const otherRole = { id: 'scope-other-role', role: 'registrar', department_key: 'dept_a',
      delivery_status: 'delivered', is_read: false, is_seen: false };
    // A cached/WS item lacking role is not proof of a delivery with the
    // canonical server role. This type intentionally has no role inference.
    const unknownRole = { id: 'scope-unknown-role', type: 'synthetic_scope_unknown',
      department_key: 'dept_a', delivery_status: 'delivered', is_read: false, is_seen: false };
    // Legacy recipientType can produce a display role, but is not
    // NotificationDelivery.role and must not authorize a local read change.
    const displayOnlyRole = { id: 'scope-display-only-role', recipientType: canonicalRole, department_key: 'dept_a',
      delivery_status: 'delivered', is_read: false, is_seen: false };
    const archived = { id: 'scope-archived', role: canonicalRole, department_key: 'dept_a',
      delivery_status: 'archived', is_archived: true, archived_at: timestamp,
      is_read: true, is_seen: true, read_at: timestamp, seen_at: timestamp };
    const partialCachedArchive = { id: 'scope-partial-archive', role: canonicalRole, department_key: 'dept_a',
      delivery_status: 'archived', is_archived: true, archived_at: timestamp,
      is_read: false, is_seen: false };
    // Only this canonical, non-archived set comes from the real /inbox
    // contract. Other role and archive controls are pre-existing local rows.
    const read = new Set<string>();
    mock.request.mockImplementation(async (method: string, url: string) => {
      const parsed = new URL(url, 'http://local.test');
      if (method === 'POST') {
        expect(parsed.pathname).toContain('/notifications/mark-all-read');
        expect(parsed.searchParams.get('role')).toBe(role);
        expect(parsed.searchParams.get('department_key')).toBe(department);
        // Backend _rest resolves omitted role to canonical; repository
        // requires exact role/department and excludes archived and read rows.
        const serverRole = parsed.searchParams.get('role') ?? canonicalRole;
        const serverDepartment = parsed.searchParams.get('department_key');
        for (const item of knownRows) {
          if (item.role === serverRole && (!serverDepartment || item.department_key === serverDepartment)) {
            read.add(item.id);
          }
        }
        return { success: true, id: 'mark-all-read', delivery_status: 'read', unread_count: knownRows.length - read.size };
      }
      if (parsed.pathname.includes('/notifications/unread-count')) {
        const scopeDepartment = parsed.searchParams.get('department_key');
        return { total: knownRows.filter(item => !read.has(item.id) &&
          (!scopeDepartment || item.department_key === scopeDepartment)).length,
          by_role: { cardiologist: knownRows.length - read.size, registrar: 1 } };
      }
      if (parsed.pathname.includes('/notifications/inbox')) {
        return { role: canonicalRole, items: knownRows.map(item => read.has(item.id) ?
          { ...item, is_read: true, is_seen: true, delivery_status: 'read' } : item) };
      }
      throw new Error('Unexpected synthetic request');
    });

    const { result, unmount } = renderHook(() => useNotificationCenter(), { wrapper: NotificationCenterProvider });
    await act(async () => { await result.current.loadNotifications({ recipient_id: 1 }); });
    expect(result.current.canonicalInboxRole).toBe(canonicalRole);
    act(() => {
      result.current.replaceNotifications([...knownRows, otherRole, unknownRole, displayOnlyRole, archived, partialCachedArchive]);
    });
    expect(result.current.inbox.find(item => item.id === unknownRole.id)?.role).toBeNull();
    expect(result.current.inbox.find(item => item.id === displayOnlyRole.id)?.role).toBe(canonicalRole);
    const before = new Map(result.current.inbox.map(item => [item.id, item]));
    expect(before.size).toBe(6);
    expect(before.has(archived.id)).toBe(false);
    expect(before.has(partialCachedArchive.id)).toBe(false);

    await act(async () => { await result.current.markAllAsRead(role, department); });

    expect([...read].sort()).toEqual([...targetIds].sort());
    const after = new Map(result.current.inbox.map(item => [item.id, item]));
    expect(after.size).toBe(before.size);
    const targets = new Set<string>(targetIds);
    for (const [id, previous] of before) {
      if (targets.has(id)) {
        expect(after.get(id)).toMatchObject({ isRead: true, isSeen: true, deliveryStatus: 'read' });
      } else {
        expect(after.get(id), 'Out-of-scope cached row: ' + id).toEqual(previous);
      }
    }
    expect(result.current.getUnreadCount(canonicalRole)).toBe(knownRows.length - targetIds.length);
    expect(result.current.getUnreadCount('registrar')).toBe(1);
    expect(mock.request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(1);
    unmount();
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
    act(() => { a = Promise.all([result.current.loadNotifications(), result.current.refreshUnreadCounts()]); });
    act(() => mock.change(2));
    act(() => { b = Promise.all([result.current.loadNotifications(), result.current.refreshUnreadCounts()]); });
    expect(mock.request).toHaveBeenCalledTimes(4);
    const finishOld = () => act(async () => {
      oldRows({ items: [{ id: 'A' }], role: 'admin' });
      oldCount({ total: 7 });
      await a;
    });
    if (oldFirst) {
      await finishOld();
      expect(result.current.isLoading).toBe(true);
      expect(result.current.inbox).toEqual([]);
      expect(result.current.canonicalInboxRole).toBeNull();
    }
    await act(async () => {
      newRows({ items: [{ id: 'B' }], role: 'cardiologist', unread_count: 1 });
      newCount({ total: 1 });
      await b;
    });
    if (!oldFirst) await finishOld();
    expect(result.current.inbox.map(row => row.id)).toEqual(['B']);
    expect(result.current.canonicalInboxRole).toBe('cardiologist');
    expect(result.current.unreadSnapshot.total).toBe(1);
    expect(result.current.isLoading).toBe(false);
    expect(await notificationsService.getInbox({ status: 'all', limit: 50 })).toEqual({ items: [{ id: 'B' }], role: 'cardiologist', unread_count: 1 });
    expect(mock.request).toHaveBeenCalledTimes(4);
    act(() => mock.change(null));
    expect(result.current.inbox).toEqual([]);
    expect(result.current.canonicalInboxRole).toBeNull();
    expect(result.current.unreadSnapshot.total).toBe(0);
    unmount();
  });

  it('resets both pages on same-ID login and ignores late archive and rate-limit responses', async () => {
    const { result, unmount } = renderHook(() => useNotificationCenter(), { wrapper: NotificationCenterProvider });
    mock.request.mockResolvedValueOnce({ role: 'lab', items: [{ id: 'active' }], unread_count: 1, next_cursor: 'active-2' })
      .mockResolvedValueOnce({ items: [{ id: 'history', is_archived: true }], next_cursor: 'history-2' });
    await act(async () => {
      await result.current.loadNotifications({ recipient_id: 1 });
      await result.current.loadNotifications({ status: 'archived' });
    });
    expect(result.current.nextCursor).toBe('active-2');
    expect(result.current.nextArchiveCursor).toBe('history-2');
    expect(result.current.getNotificationsByRole(null, true)).toHaveLength(1);

    const finishArchive = pending();
    let failPage!: (error: unknown) => void;
    mock.request.mockReturnValueOnce(new Promise((_, reject) => { failPage = reject; }));
    let stale!: Promise<unknown>;
    act(() => {
      stale = Promise.all([
        result.current.loadNotifications({ status: 'archived', cursor: 'history-2' }),
        result.current.loadNotifications({ cursor: 'active-2' }),
      ]);
    });
    act(() => mock.change(1, 'next'));
    expect(result.current.nextCursor).toBeNull();
    expect(result.current.nextArchiveCursor).toBeNull();
    expect(result.current.isLoading).toBe(false);
    await act(async () => {
      finishArchive({ items: [{ id: 'late', is_archived: true }], next_cursor: 'history-3' });
      failPage({ response: { status: 429 } });
      await stale;
    });
    expect(result.current.getNotificationsByRole(null, true)).toEqual([]);
    expect(result.current.nextArchiveCursor).toBeNull();
    mock.request.mockResolvedValueOnce({ role: 'admin', items: [{ id: 'new' }], unread_count: 1 });
    await act(async () => { await result.current.loadNotifications({ recipient_id: 1 }); });
    expect(result.current.inbox.map(row => row.id)).toEqual(['new']);
    expect(result.current.isLoading).toBe(false);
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
    for (const method of ['getInbox', 'getUnreadCount', 'markSeen', 'markAsRead', 'archiveNotification', 'markAllAsRead'] as const) {
      vi.spyOn(notificationsService, method).mockResolvedValue({});
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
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

  it.each([true, false])('deduplicates a critical toast across REST, live delivery and archive (REST first=%s)', async restFirst => {
    const row = {
      ...delivery(91, 'admin'), event_type: 'lab_critical_result',
      severity: 'critical', priority: 'urgent',
      title: 'Synthetic critical notice', message: 'Synthetic message',
    };
    const archivedRow = { ...row, is_archived: true, is_read: true, is_seen: true, delivery_status: 'archived',
      archived_at: '2027-01-01T00:00:00Z' };
    let finishInbox!: (value: { role: string; items: typeof row[]; unread_count: number }) => void;
    service.getInbox.mockReturnValueOnce(new Promise(resolve => { finishInbox = resolve; }));
    service.getInbox.mockResolvedValueOnce({ role: 'admin', items: [archivedRow], unread_count: 0 });
    service.getUnreadCount.mockResolvedValue({ total: 1 });
    service.archiveNotification.mockResolvedValue({ success: true, id: row.delivery_id, delivery_status: 'archived', unread_count: 0 });
    const error = vi.spyOn(notify, 'error').mockReturnValue('synthetic');
    const info = vi.spyOn(notify, 'info').mockReturnValue('synthetic');
    const warning = vi.spyOn(notify, 'warning').mockReturnValue('synthetic');
    const success = vi.spyOn(notify, 'success').mockReturnValue('synthetic');
    vi.spyOn(tokenManager, 'getAccessToken').mockReturnValue('synthetic');
    vi.spyOn(tokenManager, 'isTokenValid').mockReturnValue(true);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);

    class SyntheticSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSED = 3;
      static instances: SyntheticSocket[] = [];
      readyState = SyntheticSocket.OPEN;
      onmessage: ((event: MessageEvent) => void) | null = null;
      close() { this.readyState = SyntheticSocket.CLOSED; }
      send = vi.fn();
      constructor() { SyntheticSocket.instances.push(this); }
      deliver() {
        expect(this.onmessage).not.toBeNull();
        this.onmessage?.(new MessageEvent('message', { data: JSON.stringify({
          type: 'notification', delivery_id: row.delivery_id, notification: row,
        }) }));
      }
    }

    vi.stubGlobal('WebSocket', SyntheticSocket);
    vi.useFakeTimers();
    let unmount = () => {};
    try {
      const wrapper = ({ children }: { children: ReactNode }) => (
        <MemoryRouter initialEntries={['/admin']}>
          <NotificationCenterProvider><NotificationWebSocketProvider>{children}</NotificationWebSocketProvider></NotificationCenterProvider>
        </MemoryRouter>
      );
      const view = renderHook(useNotificationCenter, { wrapper });
      unmount = view.unmount;
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(SyntheticSocket.instances).toHaveLength(1);
      const socket = SyntheticSocket.instances[0];
      let loading!: ReturnType<typeof view.result.current.loadNotifications>;
      act(() => { loading = view.result.current.loadNotifications({ recipient_id: 1 }); });
      expect(service.getInbox).toHaveBeenCalledTimes(1);
      const expectCriticalToast = () => {
        expect(error).toHaveBeenCalledTimes(restFirst ? 0 : 1);
        if (!restFirst) {
          expect(error.mock.calls[0]).toHaveLength(1);
          const content = error.mock.calls[0][0];
          expect(isValidElement(content)).toBe(true);
          if (!isValidElement(content)) throw new Error('Expected a session notification element');
          const rendered = render(content);
          try {
            expect(rendered.getByText(`${row.title}: ${row.message}`)).toBeTruthy();
          } finally {
            rendered.unmount();
          }
        }
      };
      if (!restFirst) {
        act(() => socket.deliver());
        // Prove the first live delivery actually produces the critical toast
        // before the delayed REST response can mask a missed notification.
        expectCriticalToast();
        expect(view.result.current.inbox.map(item => item.id)).toEqual([row.delivery_id]);
        expect(view.result.current.getUnreadCount('admin')).toBe(1);
      }
      await act(async () => {
        finishInbox({ role: 'admin', items: [row], unread_count: 1 });
        await loading;
      });
      expectCriticalToast();
      expect(view.result.current.inbox.map(item => item.id)).toEqual([row.delivery_id]);
      expect(view.result.current.getUnreadCount('admin')).toBe(1);
      act(() => socket.deliver());
      expect(view.result.current.inbox.map(item => item.id)).toEqual([row.delivery_id]);
      expect(view.result.current.getUnreadCount('admin')).toBe(1);
      expectCriticalToast();

      await act(async () => { await view.result.current.archiveNotification(row.delivery_id); });
      expect(service.archiveNotification).toHaveBeenCalledExactlyOnceWith(row.delivery_id);
      expect(view.result.current.inbox).toEqual([]);
      expect(view.result.current.getUnreadCount('admin')).toBe(0);
      await act(async () => { await view.result.current.loadNotifications({ status: 'archived' }); });
      expect(view.result.current.getNotificationsByRole('admin', true)).toMatchObject([
        { id: row.delivery_id, isArchived: true },
      ]);
      act(() => socket.deliver());
      expect(view.result.current.inbox).toEqual([]);
      expect(view.result.current.getNotificationsByRole('admin', true)).toHaveLength(1);
      expect(view.result.current.getUnreadCount('admin')).toBe(0);
      expect(service.getInbox).toHaveBeenCalledTimes(2);
      expect(service.getInbox).toHaveBeenNthCalledWith(2, expect.objectContaining({ status: 'archived' }));
      expectCriticalToast();
      expect(info).not.toHaveBeenCalled();
      expect(warning).not.toHaveBeenCalled();
      expect(success).not.toHaveBeenCalled();
    } finally {
      unmount();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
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
