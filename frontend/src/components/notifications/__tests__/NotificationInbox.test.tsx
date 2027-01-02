import { useEffect, useState, type ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import NotificationInbox from '../NotificationInbox';
import { LabDirtyGuardProvider, useLabDirtyGuard } from '../../laboratory/LabDirtyGuardContext';
import { ThemeProvider } from '@/contexts/ThemeContext';
import i18n from '@/i18n';
import { getCanonicalRoutes, hasRouteAccess } from '@/routing/routeSelectors';

// PR 3351 (review round 3, P1): центр уведомлений переведён на единый
// guarded navigator — тесты гоняют переходы через реальный роутер
// (LocationProbe), а не через шпион window.history.pushState, которого
// MemoryRouter не использует.

const {
  store,
  loadNotifications,
  getNotificationsByRole,
  getUnreadCount,
  markAsRead,
  markAsSeen,
  archiveNotification,
  markAllAsRead,
} = vi.hoisted(() => {
  const store = { panelRole: '', nextCursor: '', nextArchiveCursor: '', notifications: [] as Array<ReturnType<typeof createNotification>> };
  return {
    store,
    loadNotifications: vi.fn(async () => []),
    getNotificationsByRole: vi.fn(() => store.notifications),
    getUnreadCount: vi.fn((_role?: string | null) => store.notifications.filter(item => !item.isRead && !item.isArchived).length),
    markAsRead: vi.fn(async () => {}),
    markAsSeen: vi.fn(async () => {}),
    archiveNotification: vi.fn(async () => {}),
    markAllAsRead: vi.fn(async () => {}),
  };
});

const authSession = vi.hoisted(() => ({ generation: 1 }));
vi.mock('../../../api/client', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../api/client')>();
  return {
    ...actual,
    getAuthSessionGeneration: () => authSession.generation,
  };
});

vi.mock('../../../contexts/NotificationCenterContext', async importOriginal => ({
  ...await importOriginal<typeof import('../../../contexts/NotificationCenterContext')>(),
  useNotificationCenter: () => ({
    loadNotifications,
    panelRole: store.panelRole,
    nextCursor: store.nextCursor,
    nextArchiveCursor: store.nextArchiveCursor,
    getNotificationsByRole,
    getUnreadCount,
    markAsRead,
    markAsSeen,
    archiveNotification,
    markAllAsRead,
  }),
}));

vi.mock('../../../utils/logger', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

function createNotification(overrides = {}) {
  return {
    id: 'notification-1',
    title: 'Тестовое уведомление',
    message: 'Тестовое сообщение',
    type: 'system_alert',
    eventType: 'system_alert',
    createdAt: '2026-04-17T08:00:00Z',
    sequenceId: 1,
    isRead: false,
    isSeen: false,
    isArchived: false,
    ...overrides,
  };
}

/** Постоянный индикатор текущего пути: guarded navigate виден через роутер. */
function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname + location.search}</div>;
}

/** Держит ссылку на регистрацию dirty-источника (паттерн LabDirtyGuardContext.test). */
function DirtySourceBridge({
  registration,
}: {
  registration: { current?: ReturnType<typeof useLabDirtyGuard>['registerDirtySource'] };
}) {
  const guard = useLabDirtyGuard();
  // Рендер-присваивание: тест читает registration.current после render().
  registration.current = (source) => (
    guard.registerDirtySource({ ...source, discard: () => { source.discard?.(); } })
  );
  return null;
}

function ControlledInboxMount({ control, children }: {
  control: { current?: () => void }; children: ReactNode;
}) {
  const [mounted, setMounted] = useState(true);
  control.current = () => setMounted(false);
  return mounted ? children : null;
}

type RenderOptions = {
  onClose?: () => void;
  userRole?: string;
  notificationRole?: string;
  mountControl?: { current?: () => void };
  initialEntries?: string[];
  registration?: { current?: ReturnType<typeof useLabDirtyGuard>['registerDirtySource'] };
};

function renderInbox({
  onClose = () => {},
  userRole = 'admin',
  notificationRole,
  mountControl,
  initialEntries = ['/'],
  registration,
}: RenderOptions = {}) {
  const inbox = (
    <NotificationInbox userRole={userRole} notificationRole={notificationRole} onClose={onClose} />
  );
  return render(
    <ThemeProvider>
      <MemoryRouter initialEntries={initialEntries}>
        <LabDirtyGuardProvider>
          {registration ? (
            <DirtySourceBridge registration={registration} />
          ) : null}
          <LocationProbe />
          <Routes>
            {getCanonicalRoutes().map(({ id, path }) => (
              <Route key={id} path={path} element={<div>page</div>} />
            ))}
            <Route path="*" element={<div>fallback</div>} />
          </Routes>
          {mountControl ? <ControlledInboxMount control={mountControl}>{inbox}</ControlledInboxMount> : inbox}
        </LabDirtyGuardProvider>
      </MemoryRouter>
    </ThemeProvider>,
  );
}

// A click awaits the read mutation before guarded navigation. Flush both
// in React's act scope before inspecting the route or chat overlay.
async function openNotification() {
  await act(async () => {
    fireEvent.click(screen.getByLabelText(/Открыть уведомление:/i));
  });
}

describe('NotificationInbox routing', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    authSession.generation = 1;
    store.notifications = [];
    store.panelRole = '';
    store.nextCursor = '';
    store.nextArchiveCursor = '';
    getUnreadCount.mockImplementation(() => store.notifications.filter(item => !item.isRead && !item.isArchived).length);
    await act(async () => {
      await i18n.changeLanguage('ru');
    });
  });

  afterEach(async () => {
    await act(async () => {
      await i18n.changeLanguage('ru');
    });
  });

  it.each(['button', 'Escape'])('returns focus to the inbox trigger on close by %s', method => {
    const trigger = document.createElement('button');
    trigger.setAttribute('data-inbox-trigger', 'true');
    document.body.appendChild(trigger);
    try {
      trigger.focus();
      renderInbox();
      const close = screen.getByRole('button', { name: 'Закрыть центр уведомлений' });
      expect(close).toHaveFocus();
      if (method === 'button') fireEvent.click(close);
      else fireEvent.keyDown(close, { key: 'Escape' });
      expect(trigger).toHaveFocus();
    } finally {
      trigger.remove();
    }
  });

  it('retains the existing inbox severity palette for non-error badges', () => {
    const severities = ['critical', 'danger', 'warning', 'info', 'success'];
    store.notifications = severities.map((severity, index) => createNotification({
      id: `synthetic-${index}`, title: `SYNTHETIC ${severity} message`, severity,
    }));
    renderInbox();
    const color = (severity: string) => screen.getByText(severity, { exact: true }).style.getPropertyValue('color');
    expect(color('critical')).toBe('var(--mac-error)');
    expect(color('danger')).toBe(color('critical'));
    expect(color('warning')).toContain('--mac-warning');
    expect(color('info')).toBe('var(--mac-accent-blue-hover)');
    expect(color('success')).toContain('--mac-success');
  });

  it('uses the existing danger palette for a canonical error severity badge without relabeling it', () => {
    const severities = ['error', 'critical', 'info'];
    store.notifications = severities.map((severity, index) => createNotification({
      id: `synthetic-${index}`, title: `SYNTHETIC ${severity} message`, severity,
    }));
    renderInbox();
    const error = screen.getByText('error', { exact: true });
    const critical = screen.getByText('critical', { exact: true });
    const info = screen.getByText('info', { exact: true });
    expect(error).toHaveTextContent('error');
    expect(critical.style.getPropertyValue('color')).toBe('var(--mac-error)');
    expect(error.style.getPropertyValue('color')).toBe(critical.style.getPropertyValue('color'));
    expect(error.style.getPropertyValue('background')).toBe(critical.style.getPropertyValue('background'));
    expect(error.style.getPropertyValue('color')).not.toBe(info.style.getPropertyValue('color'));
  });

  it('keeps the scoped unread total independent of search, status and the cached page', async () => {
    const user = userEvent.setup();
    store.notifications = [
      createNotification({ title: 'SYNTHETIC-NEW' }),
      createNotification({ id: 'archived', title: 'SYNTHETIC-ARCHIVE', isArchived: true }),
    ];
    getUnreadCount.mockReturnValue(7);
    renderInbox({ userRole: 'doctor' });

    expect(getUnreadCount).toHaveBeenCalledWith('doctor');
    expect(screen.getByText('Непрочитанных 7')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'missing' } });
    expect(screen.queryByText('SYNTHETIC-NEW')).not.toBeInTheDocument();
    expect(screen.getByText('Непрочитанных 7')).toBeInTheDocument();

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });
    await user.click(screen.getByRole('button', { name: 'Фильтр по статусу' }));
    await user.click(screen.getByRole('option', { name: 'Архив' }));
    expect(screen.getByText('SYNTHETIC-ARCHIVE')).toBeInTheDocument();
    expect(screen.queryByText('SYNTHETIC-NEW')).not.toBeInTheDocument();
    expect(screen.getByText('Непрочитанных 7')).toBeInTheDocument();
  });

  it('uses the canonical notification role for list, count and mark-all', async () => {
    getUnreadCount.mockReturnValue(4);
    renderInbox({ userRole: 'doctor', notificationRole: 'cardiologist' });
    expect(getNotificationsByRole).toHaveBeenCalledWith('cardiologist', false);
    expect(getUnreadCount).toHaveBeenCalledWith('cardiologist');
    expect(screen.getByText('Непрочитанных 4')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Прочитать все' }));
    expect(markAllAsRead).toHaveBeenCalledWith('cardiologist');
  });

  it('preserves navigation role when the notification role differs', async () => {
    store.notifications = [createNotification({ type: 'system_alert', eventType: 'system_alert' })];
    renderInbox({ userRole: 'admin', notificationRole: 'cardiologist' });
    expect(getNotificationsByRole).toHaveBeenCalledWith('cardiologist', false);
    fireEvent.click(screen.getByLabelText(/Открыть уведомление:/i));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/admin'));
  });

  it('preserves a zero scoped unread count even if cached rows are stale', () => {
    store.notifications = [createNotification()];
    getUnreadCount.mockReturnValue(0);
    renderInbox();
    expect(screen.getByText('Непрочитанных 0')).toBeInTheDocument();
  });

  it('treats only the owned status popup as inside and applies its scalar value', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    store.notifications = [
      createNotification({ title: 'SYNTHETIC-NEW' }),
      createNotification({ id: 'read', isRead: true, isSeen: true, title: 'SYNTHETIC-READ' }),
    ];
    renderInbox({ onClose });
    expect(screen.getByText('SYNTHETIC-READ')).toBeInTheDocument();
    const trigger = screen.getByRole('button', { name: 'Фильтр по статусу' });
    await user.click(trigger);
    await user.click(screen.getByRole('option', { name: 'Непрочитанные' }));
    expect(onClose).not.toHaveBeenCalled();
    expect(trigger).toHaveTextContent('Непрочитанные');
    expect(screen.getByText('SYNTHETIC-NEW')).toBeInTheDocument();
    expect(screen.queryByText('SYNTHETIC-READ')).toBeNull();
    await user.click(trigger);
    const other = document.createElement('div');
    other.setAttribute('role', 'listbox');
    document.body.appendChild(other);
    try {
      fireEvent.pointerDown(other);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      other.remove();
    }
  });

  it('supports keyboard selection and closes just the status popup on first Escape', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderInbox({ onClose });
    const trigger = screen.getByRole('button', { name: 'Фильтр по статусу' });
    trigger.focus();
    await user.keyboard('{Enter}{ArrowDown}{Enter}');
    expect(trigger).toHaveTextContent('Непрочитанные');
    expect(trigger).toHaveFocus();
    await user.keyboard('{Enter}{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(trigger).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('localizes notification controls and the empty state', async () => {
    await act(async () => { await i18n.changeLanguage('en'); });
    renderInbox();
    expect(screen.getByRole('dialog', { name: 'Notification center' })).toBeTruthy();
    expect(screen.getByText('No notifications match these filters.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Mark all as read' })).toBeTruthy();
  });

  it('loads active and archived pages separately using the corresponding opaque cursor', async () => {
    const user = userEvent.setup();
    store.nextCursor = '12';
    store.nextArchiveCursor = '-999999999999999999991';
    store.notifications = [
      createNotification({ id: 'archived', title: 'ARCHIVE', isArchived: true, isRead: true }),
      createNotification({ id: 'active', title: 'ACTIVE' }),
    ];
    renderInbox();
    expect(screen.queryByText('ARCHIVE')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Загрузить ещё' }));
    expect(loadNotifications).toHaveBeenLastCalledWith({ status: 'all', limit: 50, cursor: '12' });
    await user.click(screen.getByRole('button', { name: 'Фильтр по статусу' }));
    await user.click(screen.getByRole('option', { name: 'Архив' }));
    expect(loadNotifications).toHaveBeenLastCalledWith({ status: 'archived', limit: 50 });
    expect(screen.getByText('ARCHIVE')).toBeVisible();
    expect(screen.queryByText('ACTIVE')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Загрузить ещё' }));
    expect(loadNotifications).toHaveBeenLastCalledWith({
      status: 'archived', limit: 50, cursor: store.nextArchiveCursor
    });
  });

  const notificationRoutes: Array<{
    role: string;
    panelRole?: string;
    type: string;
    expectedTarget: string;
    deepLink?: string;
    payloadSnapshot?: unknown;
  }> = [
    { role: 'admin', type: 'all_free_requested', deepLink: '/admin/all-free-requests', expectedTarget: '/admin/all-free' },
    { role: 'registrar', type: 'all_free_approved', deepLink: '/admin/all-free', expectedTarget: '/registrar' },
    { role: 'doctor', type: 'lab_critical_result', expectedTarget: '/clinical/search' },
    { role: 'doctor', type: 'lab_critical_result', deepLink: '/doctor', expectedTarget: '/doctor' },
    { role: 'lab', type: 'lab_critical_result', deepLink: '/lab?tab=operations&communication_id=12',
      expectedTarget: '/lab?tab=operations&communication_id=12' },
    { role: 'doctor', type: 'lab_results', deepLink: '/lab/results?critical=1',
      payloadSnapshot: { metadata: { patient_id: 8, order_id: 15 } },
      expectedTarget: '/clinical/pickup/8?tab=lab&orderId=15' },
    { role: 'doctor', type: 'lab_results', payloadSnapshot: { metadata: { patient_id: 8 } }, expectedTarget: '/clinical/pickup/8?tab=lab' },
    { role: 'lab', type: 'lab_results', payloadSnapshot: { metadata: { report_instance_id: 13 } }, expectedTarget: '/lab?tab=reports&instance=13' },
    { role: 'lab', type: 'lab_results', expectedTarget: '/lab?tab=reports' },
    { role: 'patient', type: 'lab_results', deepLink: '/lab/results', expectedTarget: '/patient' },
    { role: 'registrar', type: 'patient_registered', deepLink: '/registrar/patients', expectedTarget: '/clinical/search' },
    { role: 'admin', type: 'patient_registered', expectedTarget: '/admin/patients' },
    { role: 'doctor', type: 'queue_position', expectedTarget: '/doctor' },
    { role: 'doctor', panelRole: 'cardiologist', type: 'queue_position', deepLink: '/queue', expectedTarget: '/doctor/cardiology' },
    { role: 'registrar', type: 'queue_update', expectedTarget: '/registrar/queue' },
    { role: 'patient', type: 'queue_update', deepLink: '/queue', expectedTarget: '/patient' },
    { role: 'admin', type: 'security_alert', expectedTarget: '/admin' },
    { role: 'admin', type: 'payment_notification', deepLink: '/patient', expectedTarget: '/patient' },
    { role: 'admin', type: 'system_alert', expectedTarget: '/admin' },
    { role: 'registrar', type: 'system_alert', expectedTarget: '/registrar' },
  ];

  it.each(notificationRoutes)(
    'navigates $type to $expectedTarget via the guarded navigator',
    async ({ role, panelRole, type, expectedTarget, payloadSnapshot, deepLink }) => {
      store.panelRole = panelRole || role;
      store.notifications = [
        createNotification({
          id: `notification-${type}`,
          type,
          eventType: type,
          payloadSnapshot,
          deepLink,
        }),
      ];

      renderInbox({ userRole: role });
      await openNotification();

      expect(screen.getByTestId('location').textContent).toBe(expectedTarget);
      expect(hasRouteAccess({ role }, expectedTarget.split('?')[0])).toBe(true);
      expect(screen.queryByText('fallback')).toBeNull();

      expect(markAsSeen).not.toHaveBeenCalled();
      expect(markAsRead).toHaveBeenCalledTimes(1);
    },
  );

  it('marks an unread notification as read without opening its route', async () => {
    store.notifications = [createNotification({ deepLink: '/queue' })];
    renderInbox({ initialEntries: ['/start-page'] });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Прочитать$/ }));
    });

    expect(markAsRead).toHaveBeenCalledWith('notification-1');
    expect(markAsRead).toHaveBeenCalledTimes(1);
    expect(markAsSeen).not.toHaveBeenCalled();
    expect(screen.getByTestId('location')).toHaveTextContent('/start-page');
  });

  it('marks as read without engaging the dirty lab leave guard', async () => {
    const registration: { current?: ReturnType<typeof useLabDirtyGuard>['registerDirtySource'] } = {};
    const discard = vi.fn();
    store.notifications = [createNotification({ deepLink: '/queue' })];
    renderInbox({ initialEntries: ['/lab'], registration });
    await act(async () => {
      registration.current?.({ id: 'report', isDirty: () => true, save: vi.fn(), discard });
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Прочитать$/ }));
    });
    expect(markAsRead).toHaveBeenCalledTimes(1);
    expect(markAsSeen).not.toHaveBeenCalled();
    expect(screen.getByTestId('location')).toHaveTextContent('/lab');
    expect(screen.queryByRole('button', { name: 'Выйти без сохранения' })).toBeNull();
    expect(discard).not.toHaveBeenCalled();
  });

  it('marks a message as read without opening chat or closing the inbox', async () => {
    const onOpenChat = vi.fn();
    const onClose = vi.fn();
    window.addEventListener('openChat', onOpenChat);
    try {
      store.notifications = [createNotification({ type: 'message_received', eventType: 'message_received' })];
      renderInbox({ initialEntries: ['/start-page'], onClose });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Прочитать$/ }));
      });

      expect(markAsRead).toHaveBeenCalledWith('notification-1');
      expect(markAsRead).toHaveBeenCalledTimes(1);
      expect(markAsSeen).not.toHaveBeenCalled();
      expect(onOpenChat).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByTestId('location')).toHaveTextContent('/start-page');
    } finally {
      window.removeEventListener('openChat', onOpenChat);
    }
  });

  it.each([
    { isSeen: true, isRead: false, isArchived: false, expectedRead: 1 },
    { isSeen: true, isRead: true, isArchived: false, expectedRead: 0 },
    { isSeen: true, isRead: true, isArchived: true, expectedRead: 0 },
  ])('opens existing state ($isSeen/$isRead/$isArchived) with $expectedRead read requests', async (state) => {
    store.notifications = [createNotification({ ...state, deepLink: '/queue' })];
    renderInbox({ initialEntries: ['/start-page'] });
    if (state.isArchived) {
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Фильтр по статусу' }));
      await user.click(screen.getByRole('option', { name: 'Архив' }));
    }
    await openNotification();

    expect(screen.getByTestId('location')).toHaveTextContent('/registrar/queue');
    expect(markAsRead).toHaveBeenCalledTimes(state.expectedRead);
    expect(markAsSeen).not.toHaveBeenCalled();
  });

  it.each([
    ['route', 'replacement'], ['chat', 'replacement'],
    ['route', 'unmount'], ['chat', 'unmount'],
    ['route', 'same-session'], ['chat', 'same-session'],
  ] as const)('handles a delayed %s open only while current (%s)', async (kind, transition) => {
    const onOpenChat = vi.fn();
    const onClose = vi.fn();
    const mountControl: { current?: () => void } = {};
    let finishRead!: () => void;
    markAsRead.mockImplementationOnce(() => new Promise<void>(resolve => { finishRead = resolve; }));
    store.notifications = [createNotification(kind === 'chat' ? {
      type: 'message_received', eventType: 'message_received',
      payloadSnapshot: { metadata: { sender_id: 42 } },
    } : { deepLink: '/admin/users' })];
    window.addEventListener('openChat', onOpenChat);
    try {
      renderInbox({ initialEntries: ['/start-page'], mountControl, onClose });
      fireEvent.click(screen.getByLabelText(/Открыть уведомление:/i));
      expect(markAsRead).toHaveBeenCalledTimes(1);
      expect(onOpenChat).not.toHaveBeenCalled();
      expect(screen.getByTestId('location')).toHaveTextContent('/start-page');
      if (transition === 'replacement') authSession.generation += 1;
      if (transition === 'unmount') {
        act(() => mountControl.current?.());
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      }
      await act(async () => finishRead());
      if (transition === 'same-session' && kind === 'chat') {
        expect(onOpenChat).toHaveBeenCalledTimes(1);
        expect((onOpenChat.mock.calls[0][0] as CustomEvent).detail).toEqual({ userId: 42 });
      } else {
        expect(onOpenChat).not.toHaveBeenCalled();
      }
      expect(onClose).toHaveBeenCalledTimes(transition === 'same-session' ? 1 : 0);
      const expectedPath = transition === 'same-session' && kind === 'route' ? '/admin/users' : '/start-page';
      expect(screen.getByTestId('location')).toHaveTextContent(expectedPath);
    } finally {
      window.removeEventListener('openChat', onOpenChat);
    }
  });

  it.each([
    'A then B', 'B then A', 'B rejects then A', 'A then B rejects', 'session replacement',
  ] as const)('keeps the latest notification click with delayed reads (%s)', async order => {
    const first = '/registrar?invitation=00000000-0000-4000-8000-000000000001';
    const second = '/registrar?invitation=00000000-0000-4000-8000-000000000002';
    let finishFirst!: () => void;
    let finishSecond!: (reject?: boolean) => void;
    markAsRead
      .mockImplementationOnce(() => new Promise<void>(resolve => { finishFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<void>((resolve, fail) => {
        finishSecond = reject => reject ? fail(new Error('SYNTHETIC read failure')) : resolve();
      }));
    store.notifications = [
      createNotification({ id: 'SYNTHETIC-A', title: 'SYNTHETIC-A', type: 'appointment_confirmation_task', deepLink: first }),
      createNotification({ id: 'SYNTHETIC-B', title: 'SYNTHETIC-B', type: 'appointment_confirmation_task', deepLink: second }),
    ];
    renderInbox({ userRole: 'registrar', initialEntries: ['/registrar'] });
    fireEvent.click(screen.getByLabelText(/Открыть уведомление: SYNTHETIC-A/i));
    fireEvent.click(screen.getByLabelText(/Открыть уведомление: SYNTHETIC-B/i));
    expect(markAsRead).toHaveBeenNthCalledWith(1, 'SYNTHETIC-A');
    expect(markAsRead).toHaveBeenNthCalledWith(2, 'SYNTHETIC-B');
    expect(screen.getByTestId('location').textContent).toBe('/registrar');
    if (order === 'session replacement') authSession.generation += 1;
    if (order === 'A then B' || order === 'A then B rejects') {
      await act(async () => finishFirst());
      expect(screen.getByTestId('location').textContent).toBe('/registrar');
      await act(async () => finishSecond(order === 'A then B rejects'));
    } else {
      await act(async () => finishSecond(order === 'B rejects then A'));
      expect(screen.getByTestId('location').textContent).toBe(order === 'B then A' ? second : '/registrar');
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      await act(async () => finishFirst());
    }
    const target = order === 'A then B' || order === 'B then A' ? second : '/registrar';
    expect(screen.getByTestId('location').textContent).toBe(target);
  });

  it('does not let a superseded message read open chat after the latest route opens', async () => {
    const onOpenChat = vi.fn();
    const onClose = vi.fn();
    let finishFirst!: () => void;
    let finishSecond!: () => void;
    markAsRead
      .mockImplementationOnce(() => new Promise<void>(resolve => { finishFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<void>(resolve => { finishSecond = resolve; }));
    store.notifications = [
      createNotification({ id: 'SYNTHETIC-A', title: 'SYNTHETIC-A', type: 'message_received', eventType: 'message_received',
        payloadSnapshot: { metadata: { sender_id: 42 } } }),
      createNotification({ id: 'SYNTHETIC-B', title: 'SYNTHETIC-B', deepLink: '/admin/users' }),
    ];
    window.addEventListener('openChat', onOpenChat);
    try {
      renderInbox({ initialEntries: ['/start-page'], onClose });
      fireEvent.click(screen.getByLabelText(/Открыть уведомление: SYNTHETIC-A/i));
      fireEvent.click(screen.getByLabelText(/Открыть уведомление: SYNTHETIC-B/i));
      await act(async () => finishSecond());
      expect(screen.getByTestId('location').textContent).toBe('/admin/users');
      await act(async () => finishFirst());
      expect(screen.getByTestId('location').textContent).toBe('/admin/users');
      expect(onOpenChat).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('openChat', onOpenChat);
    }
  });

  it('ignores an obsolete read failure after a login change', async () => {
    let rejectRead!: (error: Error) => void;
    markAsRead.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectRead = reject; }));
    store.notifications = [createNotification({ deepLink: '/admin/users' })];
    renderInbox({ initialEntries: ['/start-page'] });
    fireEvent.click(screen.getByLabelText(/Открыть уведомление:/i));
    authSession.generation += 1;
    await act(async () => rejectRead(new Error('obsolete read')));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/start-page');
  });

  it('does not navigate on a rejected read mutation', async () => {
    store.notifications = [createNotification({ deepLink: '/queue' })];
    markAsRead.mockRejectedValueOnce(new Error('SYNTHETIC read failure'));
    renderInbox({ initialEntries: ['/start-page'] });

    await openNotification();
    expect(markAsRead).toHaveBeenCalledTimes(1);
    expect(markAsSeen).not.toHaveBeenCalled();
    expect(screen.getByTestId('location')).toHaveTextContent('/start-page');
  });

  it('uses explicit deep link over type-based routing', async () => {
    store.notifications = [
      createNotification({
        id: 'notification-explicit-deep-link',
        type: 'all_free_requested',
        eventType: 'all_free_requested',
        deepLink: '/admin/users',
      }),
    ];

    renderInbox();
    await openNotification();

    expect(screen.getByTestId('location')).toHaveTextContent('/admin/users');
  });

  it('does not navigate when notification type is unknown and no deep link exists', async () => {
    store.notifications = [
      createNotification({
        id: 'notification-unknown-type',
        type: 'unknown_runtime_event',
        eventType: 'unknown_runtime_event',
        deepLink: '',
      }),
    ];

    renderInbox({ initialEntries: ['/start-page'] });
    await openNotification();

    expect(markAsSeen).not.toHaveBeenCalled();
    expect(markAsRead).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('location')).toHaveTextContent('/start-page');
  });

  it('opens the chat overlay for message notifications without navigating to an unmounted route', async () => {
    const onOpenChat = vi.fn();
    window.addEventListener('openChat', onOpenChat, { once: true });
    store.notifications = [
      createNotification({
        id: 'notification-message',
        type: 'message_received',
        eventType: 'message_received',
        payloadSnapshot: { metadata: { sender_id: 42, conversation_id: 'conv-42' } },
      }),
    ];

    renderInbox({ initialEntries: ['/start-page'] });
    await openNotification();

    expect(onOpenChat).toHaveBeenCalledTimes(1);
    expect((onOpenChat.mock.calls[0][0] as CustomEvent).detail).toEqual({ userId: 42 });
    expect(screen.getByTestId('location')).toHaveTextContent('/start-page');
    expect(markAsRead).toHaveBeenCalledTimes(1);
    expect(markAsSeen).not.toHaveBeenCalled();
    window.removeEventListener('openChat', onOpenChat);
  });

  // PR 3351 (review round 3, P1): центр уведомлений больше не обходит
  // route-level leave guard прямым pushState — клик по уведомлению при
  // dirty-черновике лаборатории открывает guard-диалог, а не молча
  // размонтирует LabPanel.
  it('keeps a dirty lab draft behind the guard dialog instead of silently leaving /lab', async () => {
    let reportDirty = true;
    const registration: { current?: ReturnType<typeof useLabDirtyGuard>['registerDirtySource'] } = {};
    store.notifications = [
      createNotification({
        id: 'notification-guarded',
        type: 'queue_update',
        eventType: 'queue_update',
        deepLink: '/queue',
      }),
    ];

    renderInbox({
      initialEntries: ['/lab'],
      registration,
    });
    await act(async () => {
      registration.current?.({
        id: 'report',
        isDirty: () => reportDirty,
        save: vi.fn().mockResolvedValue(undefined),
        discard: () => { reportDirty = false; },
      });
    });

    const openGuard = async () => {
      await openNotification();
      return screen.findByRole('button', { name: 'Выйти без сохранения' }, { timeout: 5_000 });
    };

    // Guard-диалог открыт (кнопка «Выйти без сохранения» уникальна для него;
    // сам inbox-дропдаун тоже role=dialog, но без этих кнопок), переход НЕ
    // выполнен.
    const discardButton = await openGuard();
    expect(discardButton).toBeVisible();
    expect(screen.getByTestId('location')).toHaveTextContent('/lab');

    // Отмена: пользователь остаётся на /lab.
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    await waitFor(() => {
      expect(discardButton).not.toBeInTheDocument();
    }, { timeout: 5_000 });
    expect(screen.getByTestId('location')).toHaveTextContent('/lab');

    // Подтверждённый уход (discard) выполняет переход по цели уведомления.
    const confirmedDiscard = await openGuard();
    fireEvent.click(confirmedDiscard);
    await waitFor(() => {
      expect(screen.getByTestId('location')).toHaveTextContent('/registrar/queue');
    }, { timeout: 5_000 });
    expect(screen.queryByRole('button', { name: 'Выйти без сохранения' })).not.toBeInTheDocument();
  });

  it.each(['button', 'Escape'] as const)('keeps the stateful inbox usable after cancelling a dirty leave with modal focus (%s)', async cancelMethod => {
    const user = userEvent.setup();
    const saveDraft = vi.fn().mockResolvedValue(undefined);
    const discardDraft = vi.fn();
    store.notifications = [createNotification({
      id: 'notification-guarded-parent',
      type: 'queue_update',
      eventType: 'queue_update',
      deepLink: '/queue',
    })];

    function SyntheticDraft() {
      const [draft, setDraft] = useState('');
      const { registerDirtySource } = useLabDirtyGuard();
      useEffect(() => registerDirtySource({
        id: 'synthetic-report',
        isDirty: () => draft !== '',
        save: saveDraft,
        discard: () => { discardDraft(); setDraft(''); },
      }), [draft, registerDirtySource]);
      return <input aria-label="Synthetic draft" value={draft} onChange={event => setDraft(event.target.value)} />;
    }

    // Same actual mount/unmount semantics as GlobalNotificationCenter's
    // inboxOpen + onClose: unlike a bare spy, closing removes the opener DOM.
    function StatefulInboxHost() {
      const [open, setOpen] = useState(false);
      return <>
        <button data-inbox-trigger="true" aria-expanded={open} onClick={() => setOpen(value => !value)}>Inbox trigger</button>
        {open && <NotificationInbox userRole="admin" onClose={() => setOpen(false)} />}
      </>;
    }

    render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/lab']}>
          <LabDirtyGuardProvider>
            <LocationProbe />
            <Routes>
              <Route path="/lab" element={<SyntheticDraft />} />
              <Route path="/registrar/queue" element={<div>Queue destination</div>} />
            </Routes>
            <StatefulInboxHost />
          </LabDirtyGuardProvider>
        </MemoryRouter>
      </ThemeProvider>,
    );

    const draft = screen.getByRole('textbox', { name: 'Synthetic draft' });
    fireEvent.change(draft, { target: { value: 'synthetic unsaved value' } });
    const trigger = screen.getByRole('button', { name: 'Inbox trigger' });
    await user.click(trigger);
    const inbox = screen.getByRole('dialog', { name: 'Центр уведомлений' });
    const opener = within(inbox).getByRole('button', { name: /Открыть уведомление:/i });
    await user.click(opener);
    const cancel = await screen.findByRole('button', { name: 'Отмена' });
    const modal = cancel.closest('[aria-modal="true"]');
    expect(modal).not.toBeNull();
    // Respect the Modal primitive's focus transfer. Do not dictate which
    // control is initially selected (its backdrop is also focusable).
    await waitFor(() => expect(modal).toContainElement(document.activeElement as HTMLElement));
    act(() => cancel.focus());
    expect(cancel).toHaveFocus();
    expect(screen.getByTestId('location')).toHaveTextContent('/lab');
    if (cancelMethod === 'Escape') await user.keyboard('{Escape}');
    else await user.click(cancel);
    await waitFor(() => expect(cancel).not.toBeInTheDocument());
    expect(screen.getByTestId('location')).toHaveTextContent('/lab');
    expect(draft).toHaveValue('synthetic unsaved value');
    expect(saveDraft).not.toHaveBeenCalled();
    expect(discardDraft).not.toHaveBeenCalled();
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(inbox).toBeVisible();
    await waitFor(() => expect(opener).toHaveFocus());

    if (cancelMethod === 'Escape') {
      // First Escape belonged only to the dirty guard. Once it is gone, a
      // second Escape belongs to the still-open inbox, not the draft.
      await user.keyboard('{Escape}');
      expect(inbox).not.toBeInTheDocument();
      expect(trigger).toHaveAttribute('aria-expanded', 'false');
      expect(trigger).toHaveFocus();
      expect(screen.getByTestId('location')).toHaveTextContent('/lab');
      expect(draft).toHaveValue('synthetic unsaved value');
      expect(saveDraft).not.toHaveBeenCalled();
      expect(discardDraft).not.toHaveBeenCalled();
      return;
    }

    // A second activation needs no reopening of the inbox; only confirmed
    // navigation is allowed to close it and unmount the synthetic draft.
    await user.click(opener);
    const discard = await screen.findByRole('button', { name: 'Выйти без сохранения' });
    await user.click(discard);
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/registrar/queue'));
    expect(screen.getByText('Queue destination')).toBeVisible();
    expect(inbox).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(draft).not.toBeInTheDocument();
    expect(saveDraft).not.toHaveBeenCalled();
    expect(discardDraft).toHaveBeenCalledTimes(1);
  });

  it('keeps the inbox opener after Escape during pending save and a rejected dirty leave', async () => {
    const user = userEvent.setup();
    let rejectSave!: (error: Error) => void;
    const pendingSave = new Promise<void>((_, reject) => { rejectSave = reject; });
    const saveDraft = vi.fn(() => pendingSave);
    const discardDraft = vi.fn();
    store.notifications = [createNotification({
      id: 'notification-guarded-busy-save',
      type: 'queue_update',
      eventType: 'queue_update',
      deepLink: '/queue',
    })];

    function SyntheticDraft() {
      const [draft, setDraft] = useState('');
      const { registerDirtySource } = useLabDirtyGuard();
      useEffect(() => registerDirtySource({
        id: 'synthetic-report',
        isDirty: () => draft !== '',
        save: saveDraft,
        discard: () => { discardDraft(); setDraft(''); },
      }), [draft, registerDirtySource]);
      return <input aria-label="Synthetic draft" value={draft} onChange={event => setDraft(event.target.value)} />;
    }

    function StatefulInboxHost() {
      const [open, setOpen] = useState(false);
      return <>
        <button data-inbox-trigger="true" aria-expanded={open} onClick={() => setOpen(value => !value)}>Inbox trigger</button>
        {open && <NotificationInbox userRole="admin" onClose={() => setOpen(false)} />}
      </>;
    }

    render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/lab']}>
          <LabDirtyGuardProvider>
            <LocationProbe />
            <Routes>
              <Route path="/lab" element={<SyntheticDraft />} />
              <Route path="/registrar/queue" element={<div>Queue destination</div>} />
            </Routes>
            <StatefulInboxHost />
          </LabDirtyGuardProvider>
        </MemoryRouter>
      </ThemeProvider>,
    );

    const draft = screen.getByRole('textbox', { name: 'Synthetic draft' });
    fireEvent.change(draft, { target: { value: 'synthetic unsaved value' } });
    const trigger = screen.getByRole('button', { name: 'Inbox trigger' });
    await user.click(trigger);
    const inbox = screen.getByRole('dialog', { name: 'Центр уведомлений' });
    const opener = within(inbox).getByRole('button', { name: /Открыть уведомление:/i });
    await user.click(opener);

    const save = await screen.findByRole('button', { name: 'Сохранить и перейти' });
    const cancel = screen.getByRole('button', { name: 'Отмена' });
    const modal = save.closest('[aria-modal="true"]');
    expect(modal).not.toBeNull();
    await waitFor(() => expect(modal).toContainElement(document.activeElement as HTMLElement));
    await user.click(save);
    await waitFor(() => expect(saveDraft).toHaveBeenCalledTimes(1));
    expect(save).toBeDisabled();
    expect(cancel).toBeDisabled();

    // The shared guard does not cancel a save already in progress. The
    // inbox also must not interpret this Escape as its own dismissal.
    await user.keyboard('{Escape}');
    expect(cancel).toBeVisible();
    expect(cancel).toBeDisabled();
    expect(screen.getByTestId('location')).toHaveTextContent('/lab');
    expect(draft).toHaveValue('synthetic unsaved value');
    const openDuringSave = trigger.getAttribute('aria-expanded') === 'true' && inbox.isConnected;
    const focusStolenDuringSave = trigger === document.activeElement;

    // A rejected save is still a pending guard decision. Cancellation
    // afterwards must keep the draft and restore the actual connected opener.
    await act(async () => {
      rejectSave(new Error('SYNTHETIC save failed'));
      await pendingSave.catch(() => undefined);
    });
    await waitFor(() => expect(cancel).toBeEnabled());
    expect(cancel).toBeVisible();
    expect(saveDraft).toHaveBeenCalledTimes(1);
    expect(discardDraft).not.toHaveBeenCalled();
    await user.click(cancel);
    await waitFor(() => expect(cancel).not.toBeInTheDocument());
    expect(screen.getByTestId('location')).toHaveTextContent('/lab');
    expect(draft).toHaveValue('synthetic unsaved value');
    if (opener.isConnected) await waitFor(() => expect(opener).toHaveFocus());
    expect({
      openDuringSave,
      focusStolenDuringSave,
      openAfterCancel: trigger.getAttribute('aria-expanded') === 'true' && inbox.isConnected,
      openerRestored: opener.isConnected && opener === document.activeElement,
    }).toEqual({ openDuringSave: true, focusStolenDuringSave: false, openAfterCancel: true, openerRestored: true });

    // Escape after the guard is finally gone is again the inbox's action.
    await user.keyboard('{Escape}');
    expect(inbox).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(draft).toHaveValue('synthetic unsaved value');
    expect(saveDraft).toHaveBeenCalledTimes(1);
    expect(discardDraft).not.toHaveBeenCalled();
  });
});
