import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { isValidElement } from 'react';
import { NotificationWebSocketProvider } from '../NotificationWebSocketContext';

const {
  notificationCenterMock,
  tokenManagerMock,
  loggerMock,
  runtimeMock,
  notifyMock,
  cacheMock,
  authGenerationMock,
} = vi.hoisted(() => {
  const notificationCenterMock = {
    appendNotification: vi.fn((notification: unknown) => notification),
    replaceNotifications: vi.fn(),
    updateUnreadSnapshot: vi.fn(),
  };

  const tokenManagerMock = {
    getAccessToken: vi.fn(() => 'token-1'),
    isTokenValid: vi.fn(() => true),
  };

  const loggerMock = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };

  const runtimeMock = {
    buildWsUrl: vi.fn((path: string) => `ws://localhost:18000${path}`),
  };

  const notifyMock = {
    onRemoval: vi.fn(() => () => {}),
    dismiss: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  };

  const cacheMock = {
    clearNotificationQueryCache: vi.fn(),
  };

  const authGenerationMock = vi.fn(() => 1);

  return {
    notificationCenterMock,
    tokenManagerMock,
    loggerMock,
    runtimeMock,
    notifyMock,
    cacheMock,
    authGenerationMock,
  };
});

vi.mock('../NotificationCenterContext', () => ({
  useNotificationCenter: () => notificationCenterMock,
}));

vi.mock('../../api/client', () => ({
  getAuthSessionGeneration: authGenerationMock,
}));

vi.mock('../../utils/tokenManager', () => ({
  tokenManager: tokenManagerMock,
}));

vi.mock('../../utils/logger', () => ({
  default: loggerMock,
}));

vi.mock('../../api/runtime', () => ({
  buildWsUrl: runtimeMock.buildWsUrl,
}));

vi.mock('../../services/notify', () => ({
  default: notifyMock,
}));

vi.mock('../../api/services', () => ({
  clearNotificationQueryCache: cacheMock.clearNotificationQueryCache,
}));

// The provider now passes a session-bound element. Assert its actual rendered
// text (not its implementation props), preserving the original display checks.
function expectNotificationText(content: unknown, text: string) {
  expect(isValidElement(content)).toBe(true);
  if (!isValidElement(content)) throw new Error('Expected a session notification element');
  const rendered = render(content);
  try {
    expect(rendered.getByText(text)).toBeTruthy();
  } finally {
    rendered.unmount();
  }
}

// Cast the notification center mock through unknown so we can read
// mock.calls without fighting the original signature.
const notificationCenterMockTyped = notificationCenterMock as unknown as {
  appendNotification: ReturnType<typeof vi.fn>;
  replaceNotifications: ReturnType<typeof vi.fn>;
  updateUnreadSnapshot: ReturnType<typeof vi.fn>;
};
const tokenManagerMockTyped = tokenManagerMock as unknown as {
  getAccessToken: ReturnType<typeof vi.fn>;
  isTokenValid: ReturnType<typeof vi.fn>;
};

interface MockWsEvent {
  code?: number;
  reason?: string;
  data?: string;
}

interface MockWebSocketInstance {
  url: string;
  readyState: number;
  onopen: ((e?: MockWsEvent) => void) | null;
  onmessage: ((e: MockWsEvent) => void) | null;
  onclose: ((e: MockWsEvent) => void) | null;
  onerror: ((e?: unknown) => void) | null;
  close: () => void;
  send: ReturnType<typeof vi.fn>;
  triggerOpen: () => void;
  triggerMessage: (payload: unknown) => void;
}

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: MockWebSocketInstance[] = [];

  url: string;
  readyState: number;
  onopen: ((e?: MockWsEvent) => void) | null;
  onmessage: ((e: MockWsEvent) => void) | null;
  onclose: ((e: MockWsEvent) => void) | null;
  onerror: ((e?: unknown) => void) | null;
  close: () => void;
  send: ReturnType<typeof vi.fn>;

  constructor(url: string) {
    this.url = url;
    this.readyState = MockWebSocket.CONNECTING;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    this.send = vi.fn();
    this.close = vi.fn(() => {
      this.readyState = MockWebSocket.CLOSED;
      this.onclose?.({ code: 1000, reason: 'Unmount' });
    });
    MockWebSocket.instances.push(this as unknown as MockWebSocketInstance);
  }

  triggerOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  triggerMessage(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

function Harness() {
  return <div data-testid="ws-harness" />;
}


function renderProvider(pathname: string) {
  return render(
    <MemoryRouter initialEntries={[pathname]}>
      <NotificationWebSocketProvider>
        <Harness />
      </NotificationWebSocketProvider>
    </MemoryRouter>,
  );
}

describe('NotificationWebSocketContext', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.clearAllMocks();
    authGenerationMock.mockReturnValue(1);
    tokenManagerMockTyped.getAccessToken.mockReturnValue('token-1');
    tokenManagerMockTyped.isTokenValid.mockReturnValue(true);
    vi.useFakeTimers();
    global.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    Object.defineProperty(window, 'WebSocket', {
      writable: true,
      value: MockWebSocket,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('defers socket creation until after the mount cycle on protected routes', async () => {
    renderProvider('/doctor/cardiology');

    expect(MockWebSocket.instances).toHaveLength(0);

    await act(async () => {
      vi.runAllTimers();
    });

    expect(MockWebSocket.instances).toHaveLength(1);
    // P1-6: token now sent via subprotocol, not URL query param
    expect(MockWebSocket.instances[0].url).toBe(
      'ws://localhost:18000/api/v1/ws/notifications/connect',
    );
  });

  it('does not connect on public routes even after pending timers flush', async () => {
    renderProvider('/login');

    await act(async () => {
      vi.runAllTimers();
    });

    expect(MockWebSocket.instances).toHaveLength(0);
    expect(tokenManagerMockTyped.isTokenValid).not.toHaveBeenCalled();
  });

  it('keeps a healthy notification connection when one synthetic user navigates between two protected pages', async () => {
    function NavigateHarness() {
      const navigate = useNavigate();
      const location = useLocation();
      return <>
        <span data-testid="route">{location.pathname}</span>
        <button onClick={() => navigate('/admin/settings')}>Open settings</button>
      </>;
    }
    render(
      <MemoryRouter initialEntries={['/admin/users']}>
        <NotificationWebSocketProvider>
          <NavigateHarness />
        </NotificationWebSocketProvider>
      </MemoryRouter>
    );
    await act(async () => { vi.runAllTimers(); });
    const first = MockWebSocket.instances[0];
    await act(async () => {
      first.triggerOpen();
      first.triggerMessage({ type: 'connection_established', user_id: 41, unread_count: 2 });
    });
    expect(first.send).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('route')).toHaveTextContent('/admin/users');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open settings' }));
    });
    await act(async () => { vi.runAllTimers(); });
    expect(screen.getByTestId('route')).toHaveTextContent('/admin/settings');
    expect(first.close).not.toHaveBeenCalled();
    expect(first.readyState).toBe(MockWebSocket.OPEN);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(first.send).toHaveBeenCalledTimes(1);
  });

  it('keeps a connecting socket during protected navigation and still closes it when the provider unmounts', async () => {
    function NavigateHarness() {
      const navigate = useNavigate();
      return <button onClick={() => navigate('/admin/settings')}>Open settings</button>;
    }
    const view = render(
      <MemoryRouter initialEntries={['/admin/users']}>
        <NotificationWebSocketProvider>
          <NavigateHarness />
        </NotificationWebSocketProvider>
      </MemoryRouter>
    );
    await act(async () => { vi.runAllTimers(); });
    const first = MockWebSocket.instances[0];
    expect(first.readyState).toBe(MockWebSocket.CONNECTING);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open settings' }));
    });
    await act(async () => { vi.runAllTimers(); });
    await act(async () => { first.triggerOpen(); });
    expect(first.close).not.toHaveBeenCalled();
    expect(MockWebSocket.instances).toHaveLength(1);
    view.unmount();
    expect(first.close).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(6000); });
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('closes the notification socket when navigating from protected to public and does not reconnect there', async () => {
    function NavigateHarness() {
      const navigate = useNavigate();
      return <button onClick={() => navigate('/login')}>Open login</button>;
    }
    render(
      <MemoryRouter initialEntries={['/admin/users']}>
        <NotificationWebSocketProvider>
          <NavigateHarness />
        </NotificationWebSocketProvider>
      </MemoryRouter>
    );
    await act(async () => { vi.runAllTimers(); });
    const first = MockWebSocket.instances[0];
    await act(async () => { first.triggerOpen(); });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open login' }));
    });
    expect(first.close).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(6000); });
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('does not postpone a current reconnect when a previous public-route close arrives late', async () => {
    function NavigateHarness() {
      const navigate = useNavigate();
      const location = useLocation();
      return <>
        <span data-testid="route">{location.pathname}</span>
        <button onClick={() => navigate('/login')}>Open login</button>
        <button onClick={() => navigate('/admin/settings')}>Open settings</button>
      </>;
    }
    render(
      <MemoryRouter initialEntries={['/admin/users']}>
        <NotificationWebSocketProvider><NavigateHarness /></NotificationWebSocketProvider>
      </MemoryRouter>
    );
    await act(async () => { vi.runAllTimers(); });
    const first = MockWebSocket.instances[0];
    await act(async () => { first.triggerOpen(); });
    vi.mocked(first.close).mockImplementation(() => { first.readyState = MockWebSocket.CLOSING; });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Open login' })); });
    expect(screen.getByTestId('route')).toHaveTextContent('/login');
    expect(first.readyState).toBe(MockWebSocket.CLOSING);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Open settings' })); });
    await act(async () => { vi.advanceTimersByTime(0); });
    expect(screen.getByTestId('route')).toHaveTextContent('/admin/settings');
    expect(MockWebSocket.instances).toHaveLength(2);
    const current = MockWebSocket.instances[1];
    await act(async () => {
      current.triggerOpen();
      current.triggerMessage(systemNotice('synthetic-current'));
    });
    expect(notificationCenterMockTyped.appendNotification).toHaveBeenCalledTimes(1);
    expect(notifyMock.warning).toHaveBeenCalledTimes(1);
    await act(async () => {
      current.readyState = MockWebSocket.CLOSED;
      current.onclose?.({ code: 1006, reason: 'Synthetic current transport failure' });
      vi.advanceTimersByTime(1000);
    });
    // A's actual close event can arrive after B already scheduled its own
    // retry. It must not replace B's 3-second timer with a new deadline.
    await act(async () => {
      first.readyState = MockWebSocket.CLOSED;
      first.onclose?.({ code: 1000, reason: 'Synthetic delayed close' });
      vi.advanceTimersByTime(1999);
    });
    expect(MockWebSocket.instances).toHaveLength(2);
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(MockWebSocket.instances).toHaveLength(3);
    await act(async () => { MockWebSocket.instances[2].triggerOpen(); });
    await act(async () => { vi.advanceTimersByTime(6000); });
    expect(MockWebSocket.instances).toHaveLength(3);
  });

  it('leaves the socket alone for a same-login auth state refresh', async () => {
    renderProvider('/admin/users');
    await act(async () => { vi.runAllTimers(); });
    const first = MockWebSocket.instances[0];
    await act(async () => {
      first.triggerOpen();
      window.dispatchEvent(new Event('authStateChanged'));
    });
    await act(async () => { vi.runAllTimers(); });
    expect(first.close).not.toHaveBeenCalled();
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('replaces the socket for another login on the same protected route', async () => {
    renderProvider('/admin/users');
    await act(async () => { vi.runAllTimers(); });
    const first = MockWebSocket.instances[0];
    await act(async () => { first.triggerOpen(); });
    await act(async () => {
      authGenerationMock.mockReturnValue(2);
      tokenManagerMockTyped.getAccessToken.mockReturnValue('token-2');
      window.dispatchEvent(new Event('authStateChanged'));
    });
    await act(async () => { vi.advanceTimersByTime(6000); });
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(MockWebSocket.instances[1]).not.toBe(first);
    await act(async () => {
      first.triggerMessage(systemNotice('synthetic-old-socket'));
    });
    expect(notificationCenterMockTyped.appendNotification).not.toHaveBeenCalled();
  });

  it.each(['replacement', 'logout'] as const)(
    'discards an obsolete mock callback during the %s lifecycle boundary before passive cleanup',
    async (transition) => {
      renderProvider('/admin/users');
      await act(async () => { vi.runAllTimers(); });
      const first = MockWebSocket.instances[0];
      await act(async () => {
        first.triggerOpen();
        first.triggerMessage(systemNotice('synthetic-in-session'));
      });
      expect(notificationCenterMockTyped.appendNotification).toHaveBeenCalledTimes(1);
      expect(notifyMock.warning).toHaveBeenCalledTimes(1);
      await act(async () => {
        authGenerationMock.mockReturnValue(2);
        tokenManagerMockTyped.getAccessToken.mockReturnValue(transition === 'logout' ? null : 'token-2');
        window.dispatchEvent(new Event('authStateChanged'));
        // A callback already queued by the former connection must be inert,
        // even before React runs its passive cleanup. Only mock notices here.
        first.triggerMessage(systemNotice('synthetic-obsolete-callback'));
      });
      expect(notificationCenterMockTyped.appendNotification).toHaveBeenCalledTimes(1);
      expect(cacheMock.clearNotificationQueryCache).toHaveBeenCalledTimes(1);
      expect(notifyMock.warning).toHaveBeenCalledTimes(1);
      await act(async () => { vi.advanceTimersByTime(6000); });
      expect(first.close).toHaveBeenCalledTimes(1);
      if (transition === 'replacement') {
        expect(MockWebSocket.instances).toHaveLength(2);
        await act(async () => {
          MockWebSocket.instances[1].triggerOpen();
          MockWebSocket.instances[1].triggerMessage(systemNotice('synthetic-new-session'));
        });
        expect(notifyMock.warning).toHaveBeenCalledTimes(2);
      } else {
        expect(MockWebSocket.instances).toHaveLength(1);
      }
    },
  );

  it('disconnects on logout before route change and reconnects only after a new login', async () => {
    renderProvider('/admin/users');
    await act(async () => { vi.runAllTimers(); });
    const first = MockWebSocket.instances[0];
    await act(async () => { first.triggerOpen(); });
    await act(async () => {
      authGenerationMock.mockReturnValue(2);
      tokenManagerMockTyped.getAccessToken.mockReturnValue(null);
      window.dispatchEvent(new Event('authStateChanged'));
    });
    expect(first.close).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(6000); });
    expect(MockWebSocket.instances).toHaveLength(1);
    await act(async () => {
      authGenerationMock.mockReturnValue(3);
      tokenManagerMockTyped.getAccessToken.mockReturnValue('token-3');
      window.dispatchEvent(new Event('authStateChanged'));
    });
    await act(async () => { vi.advanceTimersByTime(6000); });
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it('retires a connecting socket after logout without opening another anonymous connection', async () => {
    renderProvider('/admin/users');
    await act(async () => { vi.runAllTimers(); });
    const first = MockWebSocket.instances[0];
    expect(first.readyState).toBe(MockWebSocket.CONNECTING);
    await act(async () => {
      authGenerationMock.mockReturnValue(2);
      tokenManagerMockTyped.getAccessToken.mockReturnValue(null);
      window.dispatchEvent(new Event('authStateChanged'));
    });
    await act(async () => { first.triggerOpen(); });
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(first.readyState).toBe(MockWebSocket.CLOSED);
    await act(async () => { vi.advanceTimersByTime(6000); });
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('normalizes legacy queue_changed websocket events to queue_update', async () => {
    renderProvider('/doctor/cardiology');

    await act(async () => {
      vi.runAllTimers();
    });

    const socket = MockWebSocket.instances[0];
    await act(async () => {
      // Fixture contract: parseWsEvent (zod WsMessageSchema) requires a top-level
      // `type: string`. The event_type alias lives in the nested `notification`
      // payload and is resolved to 'queue_update' by normalizePayload() via
      // TYPE_ALIASES. This matches the production WS event contract.
      socket.triggerMessage({
        type: 'notification',
        notification: {
          event_type: 'queue_changed',
          message: 'Пациент вызван',
        },
      });
    });

    expect(notificationCenterMockTyped.appendNotification).toHaveBeenCalledTimes(1);
    const [notification, source] = notificationCenterMockTyped.appendNotification.mock.calls[0] as [
      { type: string; title: string },
      string
    ];
    expect(notification.type).toBe('queue_update');
    expect(notification.title).toBe('Обновление очереди');
    expect(source).toBe('ws');
  });

  it('normalizes diagnostics_return websocket events to diagnostics_return_needed', async () => {
    renderProvider('/doctor/cardiology');

    await act(async () => {
      vi.runAllTimers();
    });

    const socket = MockWebSocket.instances[0];
    await act(async () => {
      // Fixture contract: parseWsEvent (zod WsMessageSchema) requires a top-level
      // `type: string`. The event_type alias lives in the nested `notification`
      // payload and is resolved to 'diagnostics_return_needed' by normalizePayload()
      // via TYPE_ALIASES. This matches the production WS event contract.
      socket.triggerMessage({
        type: 'notification',
        notification: {
          event_type: 'diagnostics_return',
          title: 'Повторная диагностика',
          message: 'Нужно вернуться на диагностику',
        },
      });
    });

    expect(notificationCenterMockTyped.appendNotification).toHaveBeenCalledTimes(1);
    const [notification, source] = notificationCenterMockTyped.appendNotification.mock.calls[0] as [
      { type: string; title: string },
      string
    ];
    expect(notification.type).toBe('diagnostics_return_needed');
    expect(notification.title).toBe('Повторная диагностика');
    expect(source).toBe('ws');
  });

  it.each([
    ['lab_results', 'Результат анализа', 'info'],
    ['new_appointment', 'Новая запись', 'info'],
    ['message_received', 'Новое сообщение', 'info'],
    ['security_alert', 'Системная безопасность', 'warning'],
  ] as const)(
    'accepts canonical notification transport carrying %s event without an event-type allowlist',
    async (eventType, title, toastLevel) => {
      renderProvider('/doctor/cardiology');

      await act(async () => {
        vi.runAllTimers();
      });

      const socket = MockWebSocket.instances[0];
      const deliveryId = `synthetic-${eventType}-1`;

      await act(async () => {
        socket.triggerMessage({
          type: 'notification',
          event_type: eventType,
          delivery_id: deliveryId,
          notification: {
            delivery_id: deliveryId,
            event_type: eventType,
            title,
            message: 'Синтетическое уведомление',
            severity: 'info',
            role: 'doctor',
          },
        });
      });

      expect(notificationCenterMockTyped.appendNotification).toHaveBeenCalledTimes(1);
      const [notification, source] =
        notificationCenterMockTyped.appendNotification.mock.calls[0] as [
          { type: string; title: string; message: string; delivery_id: string },
          string,
        ];
      expect(source).toBe('ws');
      expect(notification).toMatchObject({
        type: eventType,
        title,
        message: 'Синтетическое уведомление',
        delivery_id: deliveryId,
      });
      expect(cacheMock.clearNotificationQueryCache).toHaveBeenCalledTimes(1);
      expect(notifyMock[toastLevel]).toHaveBeenCalledTimes(1);
      expectNotificationText(notifyMock[toastLevel].mock.calls[0][0], `${title}: Синтетическое уведомление`);
    },
  );

  it.each(['lab_critical_result', 'lab_results'])(
    'presents a synthetic canonical critical %s notification as an error-class toast',
    async (eventType) => {
      renderProvider('/doctor/cardiology');
      await act(async () => {
        vi.runAllTimers();
      });

      const deliveryId = 'synthetic-critical-toast-1';
      const title = 'Synthetic critical notice';
      const message = 'Synthetic presentation-only fixture';
      await act(async () => {
        MockWebSocket.instances[0].triggerMessage({
          type: 'notification',
          event_type: eventType,
          delivery_id: deliveryId,
          notification: {
            delivery_id: deliveryId,
            event_type: eventType,
            severity: 'critical',
            priority: 'urgent',
            role: 'cardiologist',
            title,
            message,
          },
        });
      });

      expect(notificationCenterMockTyped.appendNotification).toHaveBeenCalledTimes(1);
      expect(notificationCenterMockTyped.appendNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          type: eventType,
          delivery_id: deliveryId,
          severity: 'critical',
          priority: 'urgent',
        }),
        'ws',
      );
      expect(notifyMock.error).toHaveBeenCalledTimes(1);
      expect(notifyMock.error.mock.calls[0]).toHaveLength(1);
      expectNotificationText(notifyMock.error.mock.calls[0][0], `${title}: ${message}`);
      expect(notifyMock.warning).not.toHaveBeenCalled();
      expect(notifyMock.info).not.toHaveBeenCalled();
      expect(notifyMock.success).not.toHaveBeenCalled();
    },
  );

  const systemNotice = (deliveryId?: string) => ({
    type: 'notification',
    event_type: 'system_alert',
    ...(deliveryId !== undefined ? { delivery_id: deliveryId } : {}),
    notification: {
      ...(deliveryId !== undefined ? { delivery_id: deliveryId } : {}),
      event_type: 'system_alert',
      title: 'SYNTHETIC system notice',
      message: 'Routine synthetic notice',
      role: 'doctor',
    },
  });

  it.each([
    { type: 'connection_established', unread_count: 2 },
    { type: 'notification_read_ack', delivery_id: 'synthetic-1', unread_count: 1 },
    { type: 'notification_sync_response', items: [], unread_count: 0 },
    { type: 'ping' },
    { type: 'unknown', notification: { event_type: 'lab_results', title: 'Not a canonical transport' } },
  ])('does not append a delivery for a non-notification transport %#', async (payload) => {
    renderProvider('/doctor/cardiology');

    await act(async () => {
      vi.runAllTimers();
    });

    await act(async () => {
      MockWebSocket.instances[0].triggerMessage(payload);
    });

    expect(notificationCenterMockTyped.appendNotification).not.toHaveBeenCalled();
    expect(notifyMock.info).not.toHaveBeenCalled();
    expect(notifyMock.warning).not.toHaveBeenCalled();
  });

  it('requests bounded inbox replay only after handshake, once per connection', async () => {
    renderProvider('/doctor/cardiology');
    await act(async () => {
      vi.runAllTimers();
    });

    const socket = MockWebSocket.instances[0];
    await act(async () => {
      socket.triggerOpen();
    });
    expect(socket.send).not.toHaveBeenCalled();

    await act(async () => {
      socket.triggerMessage({
        type: 'connection_established',
        user_id: 41,
        unread_count: 3,
      });
      socket.triggerMessage({
        type: 'connection_established',
        user_id: 41,
        unread_count: 3,
      });
    });

    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(socket.send.mock.calls[0][0] as string)).toEqual({
      type: 'notification_sync',
      limit: 50,
    });
    expect(notificationCenterMockTyped.updateUnreadSnapshot).toHaveBeenCalled();
    expect(notifyMock.info).not.toHaveBeenCalled();
    expect(notificationCenterMockTyped.appendNotification).not.toHaveBeenCalled();
  });

  it('refreshes inbox state for mutation frames without creating a toast or new notification', async () => {
    renderProvider('/doctor/cardiology');
    await act(async () => {
      vi.runAllTimers();
    });

    const socket = MockWebSocket.instances[0];
    await act(async () => {
      socket.triggerOpen();
      socket.triggerMessage({
        type: 'notification_update',
        event_type: 'lab_results',
        delivery_id: 'synthetic-update-1',
        status: 'read',
        unread_count: 0,
      });
    });

    expect(notificationCenterMockTyped.appendNotification).not.toHaveBeenCalled();
    expect(notificationCenterMockTyped.replaceNotifications).not.toHaveBeenCalled();
    expect(cacheMock.clearNotificationQueryCache).toHaveBeenCalledTimes(1);
    expect(notificationCenterMockTyped.updateUnreadSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ total: 0 }),
      { replace: false },
    );
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({
      type: 'notification_sync',
      limit: 50,
    }));
    expect(notifyMock.info).not.toHaveBeenCalled();
    expect(notifyMock.warning).not.toHaveBeenCalled();
    expect(notifyMock.error).not.toHaveBeenCalled();
    expect(notifyMock.success).not.toHaveBeenCalled();
  });

  it('reconciles replayed persisted delivery without a second toast', async () => {
    renderProvider('/doctor/cardiology');
    await act(async () => {
      vi.runAllTimers();
    });

    const socket = MockWebSocket.instances[0];
    await act(async () => {
      socket.triggerOpen();
      socket.triggerMessage({ type: 'connection_established', unread_count: 2 });
      socket.triggerMessage({
        type: 'notification_sync_response',
        role: 'cardiologist',
        next_cursor: '-994000000000000001',
        unread_count: 2,
        items: [{
          delivery_id: 'synthetic-offline-1',
          sequence_id: 77,
          event_type: 'lab_results',
          title: 'Synthetic result',
          message: 'Persisted offline',
        }],
      });
    });

    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(notificationCenterMockTyped.replaceNotifications).toHaveBeenCalledTimes(1);
    const [items, meta] =
      notificationCenterMockTyped.replaceNotifications.mock.calls[0] as [
        Array<{ delivery_id: string; event_type: string }>,
        { source: string; unreadSnapshot: { total: number }; lastSyncAt: string },
      ];
    expect(items).toEqual([expect.objectContaining({
      delivery_id: 'synthetic-offline-1',
      event_type: 'lab_results',
    })]);
    expect(meta).toMatchObject({ source: 'ws', role: 'cardiologist', nextCursor: '-994000000000000001' });
    expect(meta.unreadSnapshot.total).toBe(2);
    expect(meta.lastSyncAt).toEqual(expect.any(String));
    expect(notificationCenterMockTyped.appendNotification).not.toHaveBeenCalled();
    expect(notifyMock.info).not.toHaveBeenCalled();
    expect(notifyMock.warning).not.toHaveBeenCalled();
  });

  it('suppresses toasts when the center detects a duplicate or a read delivery', async () => {
    renderProvider('/doctor/cardiology');
    await act(async () => { vi.runAllTimers(); });
    const socket = MockWebSocket.instances[0];
    const frame = { type: 'notification', notification: {
      event_type: 'lab_results', delivery_id: 'test-new', title: 'Synthetic', message: 'Ready'
    } };
    await act(async () => {
      socket.triggerMessage(frame);
      notificationCenterMockTyped.appendNotification.mockReturnValueOnce(null);
      socket.triggerMessage(frame);
      notificationCenterMockTyped.appendNotification.mockReturnValueOnce({ ...frame.notification, isRead: true });
      socket.triggerMessage(frame);
    });
    expect(notifyMock.info).toHaveBeenCalledTimes(1);
    expectNotificationText(notifyMock.info.mock.calls[0][0], 'Synthetic: Ready');
  });

  it('leaves message desktop alerts to chat and omits clinical text in other OS notifications', async () => {
    const show = vi.fn();
    vi.stubGlobal('Notification', class {
      static permission = 'granted';
      close() {}
      constructor(title: string, options?: NotificationOptions) { show(title, options); }
    });
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      const { pushNotifications } = await import('../../services/pushNotifications');
      renderProvider('/doctor/cardiology');
      await act(async () => { vi.runAllTimers(); });
      const socket = MockWebSocket.instances[0];
      await act(async () => {
        // The dedicated chat transport already invokes this service.
        pushNotifications.showMessageNotification({ id: 42, sender_id: 3, content: 'Synthetic' }, 'Test');
        socket.triggerMessage({ type: 'notification', notification: {
          event_type: 'message_received', delivery_id: 'test-msg', title: 'Message', message: 'Synthetic'
        } });
      });
      expect(show).toHaveBeenCalledTimes(1);
      expect(show.mock.calls[0][1]).toMatchObject({ tag: 'message-42' });

      await act(async () => {
        socket.triggerMessage({ type: 'notification', notification: {
          event_type: 'lab_results', id: 'lab-1', title: 'SYNTHETIC TITLE', message: 'SYNTHETIC BODY'
        } });
      });
      expect(show).toHaveBeenCalledTimes(2);
      expect(show.mock.calls[1][1]).toEqual({ tag: 'lab-1' });
      expect(show.mock.calls[1][0]).not.toContain('SYNTHETIC');
    } finally {
      hidden.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('replays again on a fresh reconnect but never responds to stale socket messages', async () => {
    renderProvider('/doctor/cardiology');
    await act(async () => {
      vi.runAllTimers();
    });
    const first = MockWebSocket.instances[0];

    await act(async () => {
      first.triggerOpen();
      first.triggerMessage({ type: 'connection_established', unread_count: 1 });
    });
    expect(first.send).toHaveBeenCalledTimes(1);

    await act(async () => {
      first.close();
      vi.advanceTimersByTime(3000);
    });
    expect(MockWebSocket.instances).toHaveLength(2);
    const second = MockWebSocket.instances[1];

    await act(async () => {
      second.triggerOpen();
      first.triggerMessage({ type: 'connection_established', unread_count: 7 });
      second.triggerMessage({ type: 'connection_established', unread_count: 2 });
    });
    expect(first.send).toHaveBeenCalledTimes(1);
    expect(second.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(second.send.mock.calls[0][0] as string)).toEqual({
      type: 'notification_sync',
      limit: 50,
    });
  });


});
