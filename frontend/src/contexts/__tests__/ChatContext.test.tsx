import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEffect } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { ChatProvider, getChatMessageAttachmentGeneration, useChat } from '../ChatContext';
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

function AttachmentHarness() {
  const { messages, attachmentSessionGeneration, loadMessages, loadMoreMessages } = useChat();
  return <>
    <output data-testid="attachment-session">{String(attachmentSessionGeneration)}</output>
    <output data-testid="attachment-rows">{JSON.stringify(messages.map(row => ({
      id: row.id, generation: getChatMessageAttachmentGeneration(row),
    })))}</output>
    <output data-testid="attachment-message-state">{JSON.stringify(messages.map(row => ({
      id: row.id, is_read: row.is_read, reactions: row.reactions ?? [],
    })))}</output>
    <button onClick={() => void loadMessages(2)}>Synthetic load history</button>
    <button onClick={() => void loadMoreMessages()}>Synthetic next history page</button>
  </>;
}

function renderAttachmentChat() {
  return render(<MemoryRouter initialEntries={['/admin']}><ChatProvider><AttachmentHarness /></ChatProvider></MemoryRouter>);
}

const syntheticAttachment = (id: number) => ({
  id, sender_id: 2, recipient_id: 1, content: '/api/v1/messages/download/' + id + '/20270102_090000_synthetic.png',
  message_type: 'image', is_read: false, created_at: '2027-01-02T09:00:00Z',
});

function deferredHistory() {
  type History = { messages: ReturnType<typeof syntheticAttachment>[]; has_more: boolean };
  let resolve!: (value: History) => void;
  const promise = new Promise<History>((done) => { resolve = done; });
  return { promise, resolve };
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

  it('does not relabel retained rows after authSessionEnded and recovers only after fresh history for the replacement login', async () => {
    messagesApiMockTyped.getConversation.mockResolvedValueOnce({ messages: [syntheticAttachment(42)], has_more: true });
    const view = renderAttachmentChat();
    fireEvent.click(screen.getByRole('button', { name: 'Synthetic load history' }));
    await waitFor(() => expect(screen.getByTestId('attachment-rows')).toHaveTextContent('[{"id":42,"generation":1}]'));
    expect(screen.getByTestId('attachment-session')).toHaveTextContent('1');

    const delayed = deferredHistory();
    messagesApiMockTyped.getConversation.mockReturnValueOnce(delayed.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Synthetic load history' }));
    act(() => window.dispatchEvent(new Event('authSessionEnded')));
    expect(screen.getByTestId('attachment-session')).toHaveTextContent('null');
    expect(screen.getByTestId('attachment-rows')).toHaveTextContent('[{"id":42,"generation":1}]');
    // Same-generation notification does not revive the ended session.
    act(() => window.dispatchEvent(new Event('authStateChanged')));
    expect(screen.getByTestId('attachment-session')).toHaveTextContent('null');

    const publish = authMock.subscribe.mock.calls[0]?.[0];
    expect(publish).toBeTypeOf('function');
    act(() => {
      generationMock.mockReturnValue(2);
      tokenManagerMock.getAccessToken.mockReturnValue('synthetic-login-b');
      publish?.({ profile: { id: 1, username: 'alice', full_name: 'Alice Demo' }, token: 'synthetic-login-b' });
    });
    expect(screen.getByTestId('attachment-session')).toHaveTextContent('2');
    expect(screen.getByTestId('attachment-rows')).toHaveTextContent('[{"id":42,"generation":1}]');
    messagesApiMockTyped.getConversation.mockResolvedValueOnce({ messages: [syntheticAttachment(42)], has_more: true });
    fireEvent.click(screen.getByRole('button', { name: 'Synthetic load history' }));
    await waitFor(() => expect(screen.getByTestId('attachment-rows')).toHaveTextContent('[{"id":42,"generation":2}]'));
    await act(async () => { delayed.resolve({ messages: [syntheticAttachment(99)], has_more: false }); });
    expect(screen.getByTestId('attachment-rows')).toHaveTextContent('[{"id":42,"generation":2}]');
    view.unmount();
  });

  it('does not attach a late old socket event to the new login; current socket uses captured owner and read copies preserve it', async () => {
    messagesApiMockTyped.getConversation.mockResolvedValueOnce({ messages: [syntheticAttachment(42)], has_more: false });
    const view = renderAttachmentChat();
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const old = MockWebSocket.instances[0];
    const lateMessage = old.onmessage;
    await act(async () => old.triggerOpen());
    fireEvent.click(screen.getByRole('button', { name: 'Synthetic load history' }));
    await waitFor(() => expect(screen.getByTestId('attachment-rows')).toHaveTextContent('[{"id":42,"generation":1}]'));
    const publish = authMock.subscribe.mock.calls[0]?.[0];
    act(() => {
      generationMock.mockReturnValue(2);
      tokenManagerMock.getAccessToken.mockReturnValue('synthetic-login-b');
      publish?.({ profile: { id: 1, username: 'alice', full_name: 'Alice Demo' }, token: 'synthetic-login-b' });
    });
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    const current = MockWebSocket.instances[1];
    await act(async () => current.triggerOpen());
    await act(async () => lateMessage?.({ data: JSON.stringify({
      type: MESSAGE_EVENT_TYPES.NEW_MESSAGE, message: syntheticAttachment(99),
    }) }));
    expect(screen.getByTestId('attachment-rows')).toHaveTextContent('[{"id":42,"generation":1}]');
    await act(async () => current.triggerMessage({
      type: MESSAGE_EVENT_TYPES.NEW_MESSAGE, message: syntheticAttachment(43),
    }));
    expect(screen.getByTestId('attachment-rows')).toHaveTextContent('[{"id":43,"generation":2},{"id":42,"generation":1}]');
    await act(async () => current.triggerMessage({ type: MESSAGE_EVENT_TYPES.MESSAGE_READ, message_id: 43 }));
    expect(screen.getByTestId('attachment-rows')).toHaveTextContent('[{"id":43,"generation":2},{"id":42,"generation":1}]');
    view.unmount();
  });

  it('rejects stale socket read, reaction, delete and heartbeat callbacks while accepting current events after token renewal', async () => {
    const rows = [syntheticAttachment(42), syntheticAttachment(43)];
    const unread = JSON.stringify(rows.map(row => ({ id: row.id, is_read: false, reactions: [] })));
    const state = () => screen.getByTestId('attachment-message-state').textContent;
    messagesApiMockTyped.getConversation.mockResolvedValueOnce({ messages: rows, has_more: false });
    const view = renderAttachmentChat();
    try {
      await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
      const old = MockWebSocket.instances[0];
      const archived = old.onmessage;
      expect(archived).toBeTypeOf('function');
      await act(async () => old.triggerOpen());
      fireEvent.click(screen.getByRole('button', { name: 'Synthetic load history' }));
      await waitFor(() => expect(state()).toBe(unread));
      const read = { type: MESSAGE_EVENT_TYPES.MESSAGE_READ, message_id: 42 };
      const readMany = { type: MESSAGE_EVENT_TYPES.MESSAGES_READ, message_ids: [43] };
      const reaction = { type: MESSAGE_EVENT_TYPES.REACTION_UPDATE, message_id: 42, reactions: [{ user_id: 2, reaction: '👍' }] };
      const deleted = { type: MESSAGE_EVENT_TYPES.MESSAGE_DELETED, message_id: 42 };
      const ping = { type: MESSAGE_EVENT_TYPES.PING };
      const dispatchStale = async () => {
        const sent = old.sent.length;
        for (const event of [read, readMany, reaction, deleted, ping]) {
          await act(async () => archived?.({ data: JSON.stringify(event) }));
          expect(state()).toBe(unread);
        }
        expect(old.sent).toHaveLength(sent);
      };
      // Retirement must take effect even before the old socket is replaced.
      act(() => window.dispatchEvent(new Event('authSessionEnded')));
      await dispatchStale();
      const publish = authMock.subscribe.mock.calls[0]?.[0];
      act(() => {
        generationMock.mockReturnValue(2);
        tokenManagerMock.getAccessToken.mockReturnValue('synthetic-login-b');
        publish?.({ profile: { id: 1, username: 'alice', full_name: 'Alice Demo' }, token: 'synthetic-login-b' });
      });
      await waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
      const current = MockWebSocket.instances[1];
      await act(async () => current.triggerOpen());
      messagesApiMockTyped.getConversation.mockResolvedValueOnce({ messages: rows, has_more: false });
      fireEvent.click(screen.getByRole('button', { name: 'Synthetic load history' }));
      await waitFor(() => expect(screen.getByTestId('attachment-rows')).toHaveTextContent('[{"id":42,"generation":2},{"id":43,"generation":2}]'));
      await dispatchStale();
      // Real in-login refresh keeps the generation; no token equality check
      // against the old handshake should block the current socket's events.
      tokenManagerMock.getAccessToken.mockReturnValue('synthetic-renewed-b');
      await act(async () => current.triggerMessage(read));
      expect(JSON.parse(state() ?? '[]')).toEqual([
        { id: 42, is_read: true, reactions: [] }, { id: 43, is_read: false, reactions: [] },
      ]);
      await act(async () => current.triggerMessage(readMany));
      expect(JSON.parse(state() ?? '[]').map((row: { is_read: boolean }) => row.is_read)).toEqual([true, true]);
      await act(async () => current.triggerMessage(reaction));
      expect(JSON.parse(state() ?? '[]')[0].reactions).toEqual(reaction.reactions);
      expect(screen.getByTestId('attachment-rows')).toHaveTextContent('[{"id":42,"generation":2},{"id":43,"generation":2}]');
      await act(async () => current.triggerMessage(ping));
      expect(current.sent.map(payload => JSON.parse(payload))).toContainEqual(expect.objectContaining({ type: MESSAGE_EVENT_TYPES.PONG }));
      await act(async () => current.triggerMessage(deleted));
      expect(JSON.parse(state() ?? '[]')).toEqual([{ id: 43, is_read: true, reactions: [] }]);
    } finally {
      view.unmount();
    }
  });

  it('keeps pagination provenance separate and discards a delayed page from the previous login', async () => {
    messagesApiMockTyped.getConversation.mockResolvedValueOnce({ messages: [syntheticAttachment(42)], has_more: true });
    const view = renderAttachmentChat();
    fireEvent.click(screen.getByRole('button', { name: 'Synthetic load history' }));
    await waitFor(() => expect(screen.getByTestId('attachment-rows')).toHaveTextContent('[{"id":42,"generation":1}]'));
    const delayed = deferredHistory();
    messagesApiMockTyped.getConversation.mockReturnValueOnce(delayed.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Synthetic next history page' }));
    expect(messagesApiMockTyped.getConversation).toHaveBeenLastCalledWith(2, 1);
    const publish = authMock.subscribe.mock.calls[0]?.[0];
    act(() => {
      generationMock.mockReturnValue(2);
      tokenManagerMock.getAccessToken.mockReturnValue('synthetic-login-b');
      publish?.({ profile: { id: 1, username: 'alice', full_name: 'Alice Demo' }, token: 'synthetic-login-b' });
    });
    messagesApiMockTyped.getConversation.mockResolvedValueOnce({ messages: [syntheticAttachment(43)], has_more: true });
    fireEvent.click(screen.getByRole('button', { name: 'Synthetic load history' }));
    await waitFor(() => expect(screen.getByTestId('attachment-rows')).toHaveTextContent('[{"id":43,"generation":2}]'));
    messagesApiMockTyped.getConversation.mockResolvedValueOnce({ messages: [syntheticAttachment(44)], has_more: false });
    fireEvent.click(screen.getByRole('button', { name: 'Synthetic next history page' }));
    await waitFor(() => expect(screen.getByTestId('attachment-rows')).toHaveTextContent('[{"id":43,"generation":2},{"id":44,"generation":2}]'));
    await act(async () => { delayed.resolve({ messages: [syntheticAttachment(99)], has_more: false }); });
    expect(screen.getByTestId('attachment-rows')).toHaveTextContent('[{"id":43,"generation":2},{"id":44,"generation":2}]');
    view.unmount();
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
