import { act, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEffect } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { ChatProvider, useChat } from '../ChatContext';
import { MESSAGE_EVENT_TYPES } from '../../constants/messagingContract';

const {
  authMock,
  generationMock,
  messagesApiMock,
  pushNotificationsMock,
  loggerMock,
  tokenManagerMock,
  runtimeMock,
} = vi.hoisted(() => {
  const generationMock = vi.fn(() => 1);
  type SyntheticAuth = { profile: { id: number; username: string; full_name: string }; token: string };
  const authMock = {
    getState: vi.fn(() => ({
      profile: { id: 1, username: 'alice', full_name: 'Alice Demo' },
      token: 'token-1',
    })),
    subscribe: vi.fn((_listener: (state: SyntheticAuth) => void) => () => {}),
  };

  const messagesApiMock = {
    getConversations: vi.fn().mockResolvedValue({ conversations: [], total_unread: 0 }),
    getConversation: vi.fn().mockResolvedValue({ messages: [], has_more: false, total: 0 }),
    markAsRead: vi.fn().mockResolvedValue({ id: 99, is_read: true }),
    getUnreadCount: vi.fn().mockResolvedValue(0),
    sendMessage: vi.fn(),
    deleteMessage: vi.fn(),
    getAvailableUsers: vi.fn().mockResolvedValue([]),
    toggleReaction: vi.fn(),
    uploadFile: vi.fn(),
  };

  const pushNotificationsMock = {
    showMessageNotification: vi.fn(),
  };

  const loggerMock = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };

  const tokenManagerMock = {
    getAccessToken: vi.fn(() => 'token-1'),
    isTokenValid: vi.fn(() => true),
  };

  const runtimeMock = {
    getWsBaseUrl: vi.fn(() => 'ws://localhost:18000'),
  };

  return {
    authMock,
    generationMock,
    messagesApiMock,
    pushNotificationsMock,
    loggerMock,
    tokenManagerMock,
    runtimeMock,
  };
});

vi.mock('../../stores/auth', () => ({
  default: authMock,
}));

vi.mock('../../api/messages', () => messagesApiMock);

vi.mock('../../api/client', () => ({ getAuthSessionGeneration: generationMock }));

vi.mock('../../services/pushNotifications', () => ({
  pushNotifications: pushNotificationsMock,
}));

vi.mock('../../utils/logger', () => ({
  default: loggerMock,
}));

vi.mock('../../utils/tokenManager', () => ({
  default: tokenManagerMock,
}));

vi.mock('../../api/runtime', () => ({
  getWsBaseUrl: runtimeMock.getWsBaseUrl,
}));

class MockAudioContext {
  currentTime: number;
  destination: Record<string, unknown>;

  constructor() {
    this.currentTime = 0;
    this.destination = {};
  }

  createOscillator() {
    return {
      connect: vi.fn(),
      frequency: { value: 0 },
      type: 'sine',
      start: vi.fn(),
      stop: vi.fn(),
    };
  }

  createGain() {
    return {
      connect: vi.fn(),
      gain: {
        setValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
      },
    };
  }
}

interface MockWsEvent {
  code?: number;
  reason?: string;
  data?: string;
}

interface MockWebSocketInstance {
  url: string;
  readyState: number;
  sent: string[];
  onopen: ((e?: MockWsEvent) => void) | null;
  onmessage: ((e: MockWsEvent) => void) | null;
  onclose: ((e: MockWsEvent) => void) | null;
  onerror: ((e?: unknown) => void) | null;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  triggerOpen: () => void;
  triggerMessage: (data: unknown) => void;
}

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: MockWebSocketInstance[] = [];

  url: string;
  readyState: number;
  sent: string[];
  onopen: ((e?: MockWsEvent) => void) | null;
  onmessage: ((e: MockWsEvent) => void) | null;
  onclose: ((e: MockWsEvent) => void) | null;
  onerror: ((e?: unknown) => void) | null;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;

  constructor(url: string) {
    this.url = url;
    this.readyState = MockWebSocket.CONNECTING;
    this.sent = [];
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    this.send = vi.fn((payload: string) => {
      this.sent.push(payload);
    });
    this.close = vi.fn(() => {
      this.readyState = MockWebSocket.CLOSED;
      this.onclose?.({ code: 1000 });
    });
    MockWebSocket.instances.push(this as unknown as MockWebSocketInstance);
  }

  triggerOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  triggerMessage(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
}

// Cast the mocks through unknown to expose vitest mock methods.
const messagesApiMockTyped = messagesApiMock as Record<string, ReturnType<typeof vi.fn>>;
const loggerMockTyped = loggerMock as Record<string, ReturnType<typeof vi.fn>>;

interface ChatMessage {
  is_read?: boolean;
}

interface ChatContextValue {
  messages: ChatMessage[];
  unreadCount: number;
  activeConversation: number | null;
  isChatOpen: boolean;
  setActiveConversation: (id: number | null) => void;
  setIsChatOpen: (open: boolean) => void;
}

function useChatTyped(): ChatContextValue {
  return useChat() as unknown as ChatContextValue;
}

function ChatHarness({ openChat = true }: { openChat?: boolean }) {
  const { isConnected, typingUsers, onlineUsers } = useChat();
  const {
    messages,
    unreadCount,
    activeConversation,
    isChatOpen,
    setActiveConversation,
    setIsChatOpen,
  } = useChatTyped();

  useEffect(() => {
    setActiveConversation(2);
    setIsChatOpen(openChat);
  }, [openChat, setActiveConversation, setIsChatOpen]);

  const latestMessage = messages[0];

  return (
    <div>
      <div data-testid="active-conversation">{String(activeConversation ?? '')}</div>
      <div data-testid="chat-open">{String(isChatOpen)}</div>
      <div data-testid="chat-connected">{String(isConnected)}</div>
      <div data-testid="typing-count">{Object.keys(typingUsers).length}</div>
      <div data-testid="online-count">{Object.keys(onlineUsers).length}</div>
      <div data-testid="unread-count">{String(unreadCount)}</div>
      <div data-testid="message-count">{String(messages.length)}</div>
      <div data-testid="latest-message-read">{String(latestMessage?.is_read ?? false)}</div>
    </div>
  );
}


function renderChat(openChat = true) {
  return render(
    <MemoryRouter initialEntries={['/admin']}>
      <ChatProvider>
        <ChatHarness openChat={openChat} />
      </ChatProvider>
    </MemoryRouter>,
  );
}

describe('ChatContext', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.clearAllMocks();
    generationMock.mockReturnValue(1);
    tokenManagerMock.getAccessToken.mockReturnValue('token-1');
    global.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    Object.defineProperty(window, 'WebSocket', {
      writable: true,
      value: MockWebSocket,
    });
    Object.defineProperty(window, 'AudioContext', {
      writable: true,
      value: MockAudioContext,
    });
    Object.defineProperty(window, 'webkitAudioContext', {
      writable: true,
      value: MockAudioContext,
    });
    Object.defineProperty(document, 'hasFocus', {
      writable: true,
      value: vi.fn(() => true),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits out the chat limit even after open and cancels retries on unmount', async () => {
    const view = renderChat();
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    vi.useFakeTimers();
    const limited = async (socket: MockWebSocketInstance) => {
      await act(async () => {
        socket.triggerOpen();
        socket.readyState = MockWebSocket.CLOSED;
        socket.onclose?.({ code: 4008 });
      });
    };
    await limited(MockWebSocket.instances[0]);
    await act(async () => { await vi.advanceTimersByTimeAsync(59_999); });
    expect(MockWebSocket.instances).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_001); });
    expect(MockWebSocket.instances).toHaveLength(2);
    await limited(MockWebSocket.instances[1]);
    view.unmount();
    await vi.advanceTimersByTimeAsync(70_000);
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it('ignores a retired socket close without changing the current connection or its renewed retry', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const view = renderChat();
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    vi.useFakeTimers();
    const reject = async (socket: MockWebSocketInstance, code: number) => {
      await act(async () => {
        socket.readyState = MockWebSocket.CLOSED;
        socket.onclose?.({ code });
      });
    };
    const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      const old = MockWebSocket.instances[0];
      await act(async () => old.triggerOpen());
      const archivedClose = old.onclose;
      await reject(old, 1006);
      await advance(1_000);
      expect(MockWebSocket.instances).toHaveLength(2);
      const current = MockWebSocket.instances[1];
      await act(async () => current.triggerOpen());
      expect(screen.getByTestId('chat-connected')).toHaveTextContent('true');
      // Defensive replay of the obsolete callback. The original close has
      // already completed; native WebSocket normally emits just one event.
      await act(async () => archivedClose?.({ code: 4008 }));
      expect.soft(screen.getByTestId('chat-connected')).toHaveTextContent('true');
      tokenManagerMock.getAccessToken.mockReturnValue('synthetic-renewed');
      await reject(current, 4001);
      await reject(current, 4001);
      await advance(999);
      expect(MockWebSocket.instances).toHaveLength(2);
      await advance(1);
      expect(MockWebSocket.instances).toHaveLength(3);
      const renewed = MockWebSocket.instances[2];
      await act(async () => renewed.triggerOpen());
      expect(renewed.send).toHaveBeenCalledWith(expect.stringContaining('"token":"synthetic-renewed"'));
      expect(screen.getByTestId('chat-connected')).toHaveTextContent('true');
      await advance(70_000);
      expect(MockWebSocket.instances).toHaveLength(3);
    } finally {
      tokenManagerMock.getAccessToken.mockReturnValue('token-1');
      view.unmount();
      random.mockRestore();
    }
  });

  it('clears only connection state when switching accounts on the same private route before the new socket opens', async () => {
    const view = renderChat();
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    vi.useFakeTimers();
    try {
      const old = MockWebSocket.instances[0];
      const archivedClose = old.onclose;
      await act(async () => {
        old.triggerOpen();
        old.triggerMessage({ type: MESSAGE_EVENT_TYPES.TYPING, sender_id: 2, is_typing: true, contract_version: '2026-03' });
        old.triggerMessage({ type: MESSAGE_EVENT_TYPES.ONLINE_STATUS, users: { '2': true }, contract_version: '2026-03' });
      });
      expect(screen.getByTestId('chat-connected')).toHaveTextContent('true');
      expect(screen.getByTestId('typing-count')).toHaveTextContent('1');
      expect(screen.getByTestId('online-count')).toHaveTextContent('1');
      const publish = authMock.subscribe.mock.calls[0]?.[0];
      expect(publish).toBeTypeOf('function');
      await act(async () => {
        generationMock.mockReturnValue(2);
        tokenManagerMock.getAccessToken.mockReturnValue('synthetic-account-b');
        publish?.({ profile: { id: 3, username: 'bob', full_name: 'Bob Demo' }, token: 'synthetic-account-b' });
      });
      expect(MockWebSocket.instances).toHaveLength(2);
      const current = MockWebSocket.instances[1];
      expect(current.readyState).toBe(MockWebSocket.CONNECTING);
      expect.soft(screen.getByTestId('chat-connected')).toHaveTextContent('false');
      expect.soft(screen.getByTestId('typing-count')).toHaveTextContent('0');
      expect.soft(screen.getByTestId('online-count')).toHaveTextContent('0');
      expect(screen.getByTestId('active-conversation')).toHaveTextContent('2');
      expect(screen.getByTestId('chat-open')).toHaveTextContent('true');
      await act(async () => archivedClose?.({ code: 4008 }));
      expect.soft(screen.getByTestId('chat-connected')).toHaveTextContent('false');
      await act(async () => current.triggerOpen());
      expect(current.send).toHaveBeenCalledWith(expect.stringContaining('"token":"synthetic-account-b"'));
      expect(screen.getByTestId('chat-connected')).toHaveTextContent('true');
      await act(async () => archivedClose?.({ code: 4008 }));
      expect(screen.getByTestId('chat-connected')).toHaveTextContent('true');
      await act(async () => { await vi.advanceTimersByTimeAsync(70_000); });
      expect(MockWebSocket.instances).toHaveLength(2);
    } finally {
      view.unmount();
      generationMock.mockReturnValue(1);
      tokenManagerMock.getAccessToken.mockReturnValue('token-1');
    }
  });

  it('releases the previous CONNECTING socket when the account changes before its delayed open', async () => {
    const view = renderChat();
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    vi.useFakeTimers();
    try {
      const old = MockWebSocket.instances[0];
      expect(old.readyState).toBe(MockWebSocket.CONNECTING);
      expect(old.send).not.toHaveBeenCalled();
      const archivedClose = old.onclose;
      const publish = authMock.subscribe.mock.calls[0]?.[0];
      expect(publish).toBeTypeOf('function');
      await act(async () => {
        generationMock.mockReturnValue(2);
        tokenManagerMock.getAccessToken.mockReturnValue('synthetic-account-b');
        publish?.({ profile: { id: 3, username: 'bob', full_name: 'Bob Demo' }, token: 'synthetic-account-b' });
      });
      // No delayed open/close from A has happened. B must get its own socket now.
      expect(MockWebSocket.instances).toHaveLength(2);
      const current = MockWebSocket.instances[1];
      expect(current.readyState).toBe(MockWebSocket.CONNECTING);
      expect(screen.getByTestId('chat-connected')).toHaveTextContent('false');
      await act(async () => current.triggerOpen());
      expect(current.send).toHaveBeenCalledWith(expect.stringContaining('"token":"synthetic-account-b"'));
      expect(screen.getByTestId('chat-connected')).toHaveTextContent('true');
      // The cleanup-installed handler must close only A, without sending its
      // old auth frame or disrupting B. Replay the archived close defensively.
      await act(async () => old.triggerOpen());
      expect(old.close).toHaveBeenCalledTimes(1);
      expect(old.send).not.toHaveBeenCalled();
      expect(current.close).not.toHaveBeenCalled();
      await act(async () => archivedClose?.({ code: 4008 }));
      expect(screen.getByTestId('chat-connected')).toHaveTextContent('true');
      await act(async () => { await vi.advanceTimersByTimeAsync(70_000); });
      expect(MockWebSocket.instances).toHaveLength(2);
      expect(current.close).not.toHaveBeenCalled();
      expect(screen.getByTestId('chat-connected')).toHaveTextContent('true');
    } finally {
      view.unmount();
      generationMock.mockReturnValue(1);
      tokenManagerMock.getAccessToken.mockReturnValue('token-1');
    }
  });

  it('hydrates the inbox immediately after auth is available, before websocket open', async () => {
    renderChat(true);

    await waitFor(() => {
      expect(messagesApiMockTyped.getConversations).toHaveBeenCalled();
      expect(messagesApiMockTyped.getUnreadCount).toHaveBeenCalled();
    });

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    const socket = MockWebSocket.instances[0];
    await act(async () => {
      socket.triggerOpen();
    });

    await waitFor(() => {
      expect(messagesApiMockTyped.getConversations).toHaveBeenCalledTimes(1);
      expect(messagesApiMockTyped.getUnreadCount).toHaveBeenCalledTimes(1);
    });
  });

  it('does not load chat data on public routes', async () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <ChatProvider>
          <ChatHarness openChat />
        </ChatProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('message-count')).toHaveTextContent('0');
      expect(screen.getByTestId('unread-count')).toHaveTextContent('0');
    });

    expect(messagesApiMockTyped.getConversations).not.toHaveBeenCalled();
    expect(messagesApiMockTyped.getUnreadCount).not.toHaveBeenCalled();
  });

  it('auto-marks incoming messages as read when the active conversation is open and focused', async () => {
    renderChat(true);

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });
    await waitFor(() => {
      expect(screen.getByTestId('active-conversation')).toHaveTextContent('2');
      expect(screen.getByTestId('chat-open')).toHaveTextContent('true');
    });

    const socket = MockWebSocket.instances[0];
    await act(async () => {
      socket.triggerOpen();
    });

    await act(async () => {
      socket.triggerMessage({
        type: MESSAGE_EVENT_TYPES.NEW_MESSAGE,
        contract_version: '2026-03',
        message: {
          id: 99,
          sender_id: 2,
          recipient_id: 1,
          content: 'Привет из чата',
          is_read: false,
          created_at: '2026-03-29T10:00:00Z',
        },
      });
    });

    await waitFor(() => {
      expect(messagesApiMockTyped.markAsRead).toHaveBeenCalledWith(99);
      expect(screen.getByTestId('message-count')).toHaveTextContent('1');
      expect(screen.getByTestId('latest-message-read')).toHaveTextContent('true');
      expect(screen.getByTestId('unread-count')).toHaveTextContent('0');
    });
  });

  it('logs a contract version mismatch once without breaking message handling', async () => {
    renderChat(true);

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    const socket = MockWebSocket.instances[0];
    await act(async () => {
      socket.triggerOpen();
    });

    await act(async () => {
      socket.triggerMessage({
        type: MESSAGE_EVENT_TYPES.NEW_MESSAGE,
        contract_version: '2026-04',
        message: {
          id: 101,
          sender_id: 2,
          recipient_id: 1,
          content: 'Сообщение из будущей версии',
          is_read: false,
          created_at: '2026-03-29T10:02:00Z',
        },
      });
    });

    await waitFor(() => {
      expect(loggerMockTyped.warn).toHaveBeenCalledWith(
        '[FIX:WS] Messaging contract version mismatch',
        expect.objectContaining({
          expected: '2026-03',
          received: '2026-04',
          type: 'new_message',
        }),
      );
      expect(screen.getByTestId('message-count')).toHaveTextContent('1');
    });
  });

  it('does not auto-mark incoming messages when the chat is closed', async () => {
    messagesApiMockTyped.getConversations.mockResolvedValueOnce({
      conversations: [],
      total_unread: 1,
    });

    renderChat(false);

    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });
    await waitFor(() => {
      expect(screen.getByTestId('active-conversation')).toHaveTextContent('2');
      expect(screen.getByTestId('chat-open')).toHaveTextContent('false');
    });

    const socket = MockWebSocket.instances[0];
    await act(async () => {
      socket.triggerOpen();
    });

    await act(async () => {
      socket.triggerMessage({
        type: MESSAGE_EVENT_TYPES.NEW_MESSAGE,
        contract_version: '2026-03',
        message: {
          id: 100,
          sender_id: 2,
          recipient_id: 1,
          content: 'Непрочитанное сообщение',
          is_read: false,
          created_at: '2026-03-29T10:05:00Z',
        },
      });
    });

    await waitFor(() => {
      expect(messagesApiMockTyped.markAsRead).not.toHaveBeenCalled();
      expect(screen.getByTestId('message-count')).toHaveTextContent('1');
      expect(screen.getByTestId('latest-message-read')).toHaveTextContent('false');
      expect(screen.getByTestId('unread-count')).toHaveTextContent('1');
    });
  });
});
