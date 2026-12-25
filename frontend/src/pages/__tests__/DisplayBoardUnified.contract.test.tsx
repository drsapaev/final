import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const wsMock = vi.hoisted(() => ({
  openDisplayBoardWS: vi.fn(),
}));

const apiMock = vi.hoisted(() => ({
  api: {
    get: vi.fn(),
  },
}));

vi.mock('../../api/client', () => apiMock);
vi.mock('../../api/ws', () => wsMock);
vi.mock('../../contexts/ThemeContext', () => ({
  useTheme: () => ({ theme: 'light' }),
}));
vi.mock('../../utils/logger', () => ({
  default: {
    log: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import DisplayBoardUnified, { resolveBoardEntryKey } from '../DisplayBoardUnified';

// SYNTHETIC fixtures only (RQ-24.a.2): no real patient/staff identities.
describe('DisplayBoardUnified contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (window.localStorage.getItem as unknown as { mockReturnValue: (v: unknown) => void }).mockReturnValue(null);
    window.HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([true, false])('keeps REST counter polls silent, including a new ticket and clinic day (sound enabled %s)', async (soundInitial) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T12:00:00Z'));
    let snapshot = { date_str: '2026-12-21', last_ticket: 47, stats_available: true, sound_enabled: true, volume_level: 70, voice_announcements: true };
    const audioContext = vi.fn();
    const speak = vi.fn();
    vi.stubGlobal('AudioContext', audioContext);
    vi.stubGlobal('speechSynthesis', { getVoices: () => [{ lang: 'ru-RU' }], speak, cancel: vi.fn() });
    apiMock.api.get.mockImplementation(async (url: string) => ({
      data: url === '/board/state' ? snapshot : [],
    }));
    wsMock.openDisplayBoardWS.mockReturnValue(vi.fn());
    const play = vi.mocked(window.HTMLMediaElement.prototype.play);
    let view: ReturnType<typeof render> | undefined;
    try {
      await act(async () => {
        view = render(<DisplayBoardUnified department="Reg" boardId="main_board" soundInitial={soundInitial} />);
      });
      expect(play).not.toHaveBeenCalled();
      snapshot = { ...snapshot, date_str: '2026-12-22', last_ticket: 1 };
      await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
      expect(play).not.toHaveBeenCalled();
      snapshot = { ...snapshot, last_ticket: 2 };
      await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
      expect(play).not.toHaveBeenCalled();
      expect(audioContext).not.toHaveBeenCalled();
      expect(speak).not.toHaveBeenCalled();
      expect(apiMock.api.get.mock.calls.filter(([url]) => url === '/board/state').length).toBeGreaterThanOrEqual(3);
      expect(wsMock.openDisplayBoardWS).toHaveBeenCalledTimes(1);
    } finally {
      view?.unmount();
      vi.unstubAllGlobals();
    }
  });

  it('uses the admin timezone at midnight and applies a new setting on the next poll', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T19:59:59Z'));
    let timezone = 'Asia/Dubai';
    apiMock.api.get.mockImplementation(async (url: string) => ({
      data: url === '/board/state' ? { last_ticket: 0, clinic_timezone: timezone } : [],
    }));
    wsMock.openDisplayBoardWS.mockReturnValue(vi.fn());
    let view: ReturnType<typeof render> | undefined;

    try {
      await act(async () => {
        view = render(<DisplayBoardUnified department="Reg" dateStr="2026-12-21" boardId="main_board" refreshMs={15000} />);
      });
      const clock = view?.container.querySelector('.displayboard-clock');
      expect(clock?.textContent?.trim()).toBe('23:59:59');
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(clock?.textContent?.trim()).toBe('00:00:00');
      timezone = 'Europe/Moscow';
      await act(async () => { await vi.advanceTimersByTimeAsync(14000); });
      expect(clock?.textContent?.trim()).toBe('23:00:14');
      expect(wsMock.openDisplayBoardWS).toHaveBeenCalledTimes(1);
    } finally {
      view?.unmount();
    }
  });

  it('rolls the visible date with the clinic clock without an explicit date', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T19:59:59Z'));
    apiMock.api.get.mockResolvedValue({ data: { last_ticket: 0, clinic_timezone: 'Asia/Dubai' } });
    wsMock.openDisplayBoardWS.mockReturnValue(vi.fn());
    let view: ReturnType<typeof render> | undefined;
    try {
      await act(async () => {
        view = render(<DisplayBoardUnified department="Reg" boardId="main_board" />);
      });
      const date = view?.container.querySelector('.displayboard-brand-subtitle');
      expect(date?.textContent).toContain('2026-12-21');
      expect(apiMock.api.get).toHaveBeenCalledWith('/board/state', {
        params: { department: 'Reg', board: 'main_board' },
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(date?.textContent).toContain('2026-12-22');
      expect(wsMock.openDisplayBoardWS).toHaveBeenCalledTimes(1);
    } finally {
      view?.unmount();
    }
  });

  it('uses daylight saving time from the configured IANA zone', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-29T00:59:59Z'));
    apiMock.api.get.mockResolvedValue({ data: { last_ticket: 0, clinic_timezone: 'Europe/Berlin' } });
    wsMock.openDisplayBoardWS.mockReturnValue(vi.fn());
    let view: ReturnType<typeof render> | undefined;
    try {
      await act(async () => {
        view = render(<DisplayBoardUnified department="Reg" dateStr="2026-03-29" boardId="main_board" />);
      });
      const clock = view?.container.querySelector('.displayboard-clock');
      expect(clock?.textContent?.trim()).toBe('01:59:59');
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(clock?.textContent?.trim()).toBe('03:00:00');
    } finally {
      view?.unmount();
    }
  });

  it.each([undefined, 'Invalid/TimeZone'])('does not guess a device timezone when API sends %s', async (timezone) => {
    apiMock.api.get.mockResolvedValue({ data: { last_ticket: 0, clinic_timezone: timezone } });
    wsMock.openDisplayBoardWS.mockReturnValue(vi.fn());
    const { container } = render(<DisplayBoardUnified department="Reg" dateStr="2026-12-21" boardId="main_board" />);
    await waitFor(() => {
      expect(apiMock.api.get).toHaveBeenCalledWith('/board/state', {
        params: { department: 'Reg', date: '2026-12-21', board: 'main_board' },
      });
    });
    expect(container.querySelector('.displayboard-clock')?.textContent?.trim()).toBe('—');
  });

  it('treats /board/state as stats-only and uses websocket initial_state for live rows', async () => {
    let wsMessageHandler: ((data: unknown) => void) | null;
    apiMock.api.get.mockResolvedValueOnce({
      data: {
        department: 'Reg',
        date_str: '2026-05-23',
        is_open: true,
        show_patient_names: 'full',
        start_number: 1,
        last_ticket: 17,
        waiting: 4,
        serving: 2,
        done: 1,
        stats_available: true,
        queue_entries: [
          { number: 99, patient_name: 'REST Patient', status: 'waiting' },
        ],
        current_call: { queue_number: 99, patient_name: 'REST Call' },
        announcements: [{ text: 'REST Announcement', created_at: 'rest' }],
      },
    });
    wsMock.openDisplayBoardWS.mockImplementation((_boardId, onMessage, onConnect) => {
      wsMessageHandler = onMessage;
      onConnect?.();
      return vi.fn();
    });

    render(
      <DisplayBoardUnified
        department="Reg"
        dateStr="2026-05-23"
        boardId="main_board"
        refreshMs={60000}
      />
    );

    await waitFor(() => {
      // DISPLAYCONFIG-FE-001 (audit PR #3961): the settings snapshot is
      // requested for the CURRENT board (board=...) alongside the legacy
      // department/date axis.
      expect(apiMock.api.get).toHaveBeenCalledWith('/board/state', {
        params: { department: 'Reg', date: '2026-05-23', board: 'main_board' },
      });
    });
    expect(screen.queryByText('17')).not.toBeInTheDocument();
    expect(screen.queryByText('4')).not.toBeInTheDocument();
    expect(screen.queryByText('REST Patient')).not.toBeInTheDocument();
    expect(screen.queryByText('REST Call')).not.toBeInTheDocument();
    expect(screen.queryByText(/REST Announcement/)).not.toBeInTheDocument();

    act(() => {
      wsMessageHandler!({
        type: 'initial_state',
        data: {
          queue_entries: [
            { number: 5, patient_name: 'WS Patient', status: 'waiting', created_at: '2026-05-23T08:00:00' },
          ],
          current_call: {
            queue_number: 5,
            patient_name: 'WS Call',
            doctor_name: 'Dr. Socket',
          },
          announcements: [
            { text: 'WS Announcement', created_at: 'ws', announcement_type: 'info' },
          ],
        },
      });
    });

    expect(await screen.findByText('WS Call')).toBeInTheDocument();
    expect(screen.getByText(/WS Announcement/)).toBeInTheDocument();
    expect(screen.getByText('4')).toBeInTheDocument();
  });
});

// RQ-24.a.2: rows must be distinguishable across queues sharing one board
// (cabinet/owner/specialty from WS payload) and keyed stably (no duplicate
// React keys when two queues have equal ticket numbers).
describe('DisplayBoardUnified row distinctness (RQ-24.a.2)', () => {
  const renderBoard = async () => {
    apiMock.api.get.mockResolvedValueOnce({
      data: {
        department: 'Reg',
        date_str: '2026-05-23',
        is_open: true,
        show_patient_names: 'full',
        last_ticket: 0,
      },
    });
    let wsMessageHandler: ((data: unknown, reply?: undefined, requestSnapshot?: () => boolean) => void) | null = null;
    const requestSnapshot = vi.fn(() => true);
    wsMock.openDisplayBoardWS.mockImplementation((_boardId: string, onMessage: (data: unknown, reply?: undefined, requestSnapshot?: () => boolean) => void, onConnect?: () => void) => {
      wsMessageHandler = onMessage;
      onConnect?.();
      return vi.fn();
    });
    const view = render(
      <DisplayBoardUnified
        department="Reg"
        dateStr="2026-05-23"
        boardId="main_board"
        refreshMs={60000}
      />
    );
    // Flush the initial stats fetch inside act context (no act warning).
    await waitFor(() => {
      // DISPLAYCONFIG-FE-001 (audit PR #3961): the settings snapshot is
      // requested for the CURRENT board (board=...) alongside the legacy
      // department/date axis.
      expect(apiMock.api.get).toHaveBeenCalledWith('/board/state', {
        params: { department: 'Reg', date: '2026-05-23', board: 'main_board' },
      });
    });
    const push = (msg: unknown) => act(() => { wsMessageHandler!(msg, undefined, requestSnapshot); });
    const confirmRows = async (queue_entries: unknown[]) => {
      await waitFor(() => expect(requestSnapshot).toHaveBeenCalledTimes(1));
      push({ type: 'initial_state', data: { queue_entries, current_call: null } });
    };
    return { view, push, confirmRows };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    (window.localStorage.getItem as unknown as { mockReturnValue: (v: unknown) => void }).mockReturnValue(null);
    window.HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
  });

  it('shows owner/specialty/cabinet from the authoritative snapshot after queue_update', async () => {
    const { push, confirmRows } = await renderBoard();

    push({ type: 'initial_state', data: { queue_entries: [], current_call: null } });

    push({
      type: 'queue_update',
      data: {
        doctor_name: 'Synthetic Doctor A',
        specialty: 'cardiology',
        cabinet: '203',
        queue_entries: [
          { number: 7, patient_name: 'Synthetic Patient 1', status: 'waiting', created_at: '2026-05-23T08:00:00' },
        ],
      },
    });

    expect(screen.queryByText(/Synthetic Doctor A/)).not.toBeInTheDocument();
    await confirmRows([{ id: 7, queue_id: 1, number: 7, patient_name: 'Synthetic Patient 1', status: 'waiting',
      doctor_name: 'Synthetic Doctor A', specialty: 'cardiology', cabinet: '203' }]);
    // Owner and cabinet come from the authoritative board snapshot.
    expect(await screen.findByText(/Synthetic Doctor A/)).toBeInTheDocument();
    expect(screen.getByText(/203/)).toBeInTheDocument();
  });

  it('renders same numbers from different queues without duplicate React keys', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { push } = await renderBoard();

    // Two queues broadcast to one board: equal ticket numbers, different owners/ids.
    push({
      type: 'initial_state',
      data: {
        queue_entries: [
          { id: 11, number: 7, patient_name: 'Synthetic Patient 1', status: 'waiting', specialist_name: 'Synthetic Doctor A', created_at: '2026-05-23T08:00:00' },
          { id: 12, number: 7, patient_name: 'Synthetic Patient 2', status: 'waiting', specialist_name: 'Synthetic Doctor B', created_at: '2026-05-23T08:01:00' },
        ],
        current_call: null,
        announcements: [],
      },
    });

    expect(await screen.findByText('Synthetic Patient 1')).toBeInTheDocument();
    expect(screen.getByText('Synthetic Patient 2')).toBeInTheDocument();
    // Both owners visible in the rows (distinctness), not only in the current call.
    expect(screen.getByText(/Synthetic Doctor A/)).toBeInTheDocument();
    expect(screen.getByText(/Synthetic Doctor B/)).toBeInTheDocument();

    const dupKeyWarnings = errorSpy.mock.calls
      .map((call) => call.map(String).join(' '))
      .filter((text) => /same key/i.test(text));
    expect(dupKeyWarnings).toEqual([]);
    errorSpy.mockRestore();
  });

  it('resolveBoardEntryKey keeps scope-stable keys and separates equal numbers', () => {
    const base = { number: 7, status: 'waiting' };
    // Same fields → same key (stability across re-renders).
    expect(resolveBoardEntryKey({ ...base, id: 11 }, 0)).toBe(resolveBoardEntryKey({ ...base, id: 11 }, 1));
    // Equal numbers from different scopes → different keys.
    expect(resolveBoardEntryKey({ ...base, id: 11 }, 0)).not.toBe(resolveBoardEntryKey({ ...base, id: 12 }, 0));
    expect(resolveBoardEntryKey({ ...base, doctor_name: 'Synthetic Doctor A', cabinet: '203' }, 0))
      .not.toBe(resolveBoardEntryKey({ ...base, doctor_name: 'Synthetic Doctor B', cabinet: '204' }, 0));
    expect(resolveBoardEntryKey({ ...base, queue_id: 3 }, 0))
      .not.toBe(resolveBoardEntryKey({ ...base, queue_id: 4 }, 0));
    // No scope info at all → deterministic index fallback (no undefined keys).
    expect(resolveBoardEntryKey({ ...base }, 2)).toBe('board-entry-2-7');
  });
});

// QR-FE-008: a queue_update payload describes exactly ONE daily queue
// (backend display_websocket broadcasts a per-queue subset to every board).
// Without a comparable revision the payload invalidates the board; a full
// WS snapshot preserves backend-owned queue identity for all queues.
describe('DisplayBoardUnified queue-scoped reconciliation (QR-FE-008)', () => {
  const renderBoard = async () => {
    apiMock.api.get.mockResolvedValueOnce({
      data: {
        department: 'Reg',
        date_str: '2026-05-23',
        is_open: true,
        show_patient_names: 'full',
        last_ticket: 0,
      },
    });
    let wsMessageHandler: ((data: unknown, reply?: undefined, requestSnapshot?: () => boolean) => void) | null = null;
    const requestSnapshot = vi.fn(() => true);
    wsMock.openDisplayBoardWS.mockImplementation((_boardId: string, onMessage: (data: unknown, reply?: undefined, requestSnapshot?: () => boolean) => void, onConnect?: () => void) => {
      wsMessageHandler = onMessage;
      onConnect?.();
      return vi.fn();
    });
    const view = render(
      <DisplayBoardUnified
        department="Reg"
        dateStr="2026-05-23"
        boardId="main_board"
        refreshMs={60000}
      />
    );
    await waitFor(() => {
      // DISPLAYCONFIG-FE-001 (audit PR #3961): the settings snapshot is
      // requested for the CURRENT board (board=...) alongside the legacy
      // department/date axis.
      expect(apiMock.api.get).toHaveBeenCalledWith('/board/state', {
        params: { department: 'Reg', date: '2026-05-23', board: 'main_board' },
      });
    });
    const push = (msg: unknown) => act(() => { wsMessageHandler!(msg, undefined, requestSnapshot); });
    const confirmRows = async (queue_entries: unknown[]) => {
      await waitFor(() => expect(requestSnapshot).toHaveBeenCalledTimes(1));
      push({ type: 'initial_state', data: { queue_entries, current_call: null } });
    };
    return { view, push, confirmRows };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    (window.localStorage.getItem as unknown as { mockReturnValue: (v: unknown) => void }).mockReturnValue(null);
    window.HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
  });

  it('queue_update scoped to queue A keeps queue B rows visible after authoritative reconciliation', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { push, confirmRows } = await renderBoard();

    // Board-wide snapshot: queue A (queue_id 1) and queue B (queue_id 2),
    // both showing ticket №7 with distinct entry ids and owners.
    push({
      type: 'initial_state',
      data: {
        queue_entries: [
          { id: 11, queue_id: 1, number: 7, patient_name: 'Synthetic Patient A7', status: 'waiting', specialist_name: 'Synthetic Doctor A', created_at: '2026-05-23T08:00:00' },
          { id: 12, queue_id: 2, number: 7, patient_name: 'Synthetic Patient B7', status: 'waiting', specialist_name: 'Synthetic Doctor B', created_at: '2026-05-23T08:01:00' },
        ],
        current_call: null,
        announcements: [],
      },
    });
    expect(await screen.findByText('Synthetic Patient A7')).toBeInTheDocument();
    expect(screen.getByText('Synthetic Patient B7')).toBeInTheDocument();

    // Real-format scoped update: only queue A's subset arrives.
    push({
      type: 'queue_update',
      event_type: 'queue.updated',
      data: {
        queue_id: 1,
        doctor_name: 'Synthetic Doctor A',
        specialty: 'cardiology',
        cabinet: '203',
        queue_entries: [
          { id: 11, queue_id: 1, number: 7, patient_name: 'Synthetic Patient A7-called', status: 'called', called_at: '2026-05-23T08:05:00', created_at: '2026-05-23T08:00:00' },
        ],
        stats: { total: 1, waiting: 0, called: 1, served: 0 },
      },
    });

    expect(screen.queryByText('Synthetic Patient A7-called')).not.toBeInTheDocument();
    expect(screen.getByText('Synthetic Patient B7')).toBeInTheDocument();
    await confirmRows([
      { id: 11, queue_id: 1, number: 7, patient_name: 'Synthetic Patient A7-called', status: 'called', doctor_name: 'Synthetic Doctor A', cabinet: '203' },
      { id: 12, queue_id: 2, number: 7, patient_name: 'Synthetic Patient B7', status: 'waiting', doctor_name: 'Synthetic Doctor B' },
    ]);
    // A is updated in place…
    expect(await screen.findByText('Synthetic Patient A7-called')).toBeInTheDocument();
    // …and B survives the foreign queue's update (no cross-queue wipe).
    expect(screen.getByText('Synthetic Patient B7')).toBeInTheDocument();
    expect(screen.getByText(/Synthetic Doctor B/)).toBeInTheDocument();
    // Updated A row keeps its owner identity.
    expect(screen.getByText(/Synthetic Doctor A/)).toBeInTheDocument();

    const dupKeyWarnings = errorSpy.mock.calls
      .map((call) => call.map(String).join(' '))
      .filter((text) => /same key/i.test(text));
    expect(dupKeyWarnings).toEqual([]);
    errorSpy.mockRestore();
  });

  it('scoped update drops completed rows of its queue but keeps other queues', async () => {
    const { push, confirmRows } = await renderBoard();

    push({
      type: 'initial_state',
      data: {
        queue_entries: [
          { id: 21, queue_id: 1, number: 3, patient_name: 'Synthetic Patient A3', status: 'waiting', specialist_name: 'Synthetic Doctor A', created_at: '2026-05-23T08:00:00' },
          { id: 22, queue_id: 2, number: 4, patient_name: 'Synthetic Patient B4', status: 'waiting', specialist_name: 'Synthetic Doctor B', created_at: '2026-05-23T08:01:00' },
        ],
        current_call: null,
        announcements: [],
      },
    });
    expect(await screen.findByText('Synthetic Patient A3')).toBeInTheDocument();

    // Cancellation/no-show semantics: the full per-queue subset (including a
    // completed row) arrives; display read-model mirrors initial_state
    // (waiting/called only), so the finished row leaves the board while the
    // untouched queue stays intact.
    push({
      type: 'queue_update',
      event_type: 'queue.updated',
      data: {
        queue_id: 1,
        doctor_name: 'Synthetic Doctor A',
        queue_entries: [
          { id: 21, queue_id: 1, number: 3, patient_name: 'Synthetic Patient A3', status: 'completed', created_at: '2026-05-23T08:00:00' },
        ],
      },
    });

    expect(screen.getByText('Synthetic Patient A3')).toBeInTheDocument();
    await confirmRows([{ id: 22, queue_id: 2, number: 4, patient_name: 'Synthetic Patient B4', status: 'waiting', doctor_name: 'Synthetic Doctor B' }]);
    expect(screen.queryByText('Synthetic Patient A3')).not.toBeInTheDocument();
    expect(screen.getByText('Synthetic Patient B4')).toBeInTheDocument();
  });

  it('queue_update without queue_id does not guess scope and reconciles from the board snapshot', async () => {
    const { push, confirmRows } = await renderBoard();

    push({
      type: 'initial_state',
      data: {
        queue_entries: [
          { id: 31, queue_id: 1, number: 7, patient_name: 'Synthetic Patient A7', status: 'waiting', specialist_name: 'Synthetic Doctor A', created_at: '2026-05-23T08:00:00' },
          { id: 32, queue_id: 2, number: 8, patient_name: 'Synthetic Patient B8', status: 'waiting', specialist_name: 'Synthetic Doctor B', created_at: '2026-05-23T08:01:00' },
        ],
        current_call: null,
        announcements: [],
      },
    });
    expect(await screen.findByText('Synthetic Patient A7')).toBeInTheDocument();

    // Legacy unscoped payload must never be used to erase other queues.
    // Ownership is taken from the full authoritative state, not guessed.
    push({
      type: 'queue_update',
      data: {
        doctor_name: 'Synthetic Doctor A',
        queue_entries: [
          { id: 31, number: 7, patient_name: 'Synthetic Patient A7-v2', status: 'called', created_at: '2026-05-23T08:00:00' },
        ],
      },
    });

    expect(screen.queryByText('Synthetic Patient A7-v2')).not.toBeInTheDocument();
    expect(screen.getByText('Synthetic Patient B8')).toBeInTheDocument();
    await confirmRows([
      { id: 31, queue_id: 1, number: 7, patient_name: 'Synthetic Patient A7-v2', status: 'called', doctor_name: 'Synthetic Doctor A' },
      { id: 32, queue_id: 2, number: 8, patient_name: 'Synthetic Patient B8', status: 'waiting', doctor_name: 'Synthetic Doctor B' },
    ]);
    expect(await screen.findByText('Synthetic Patient A7-v2')).toBeInTheDocument();
    expect(screen.getByText('Synthetic Patient B8')).toBeInTheDocument();
  });
});

// QR-FE-009: after a successful WS session drops, the board must present a
// prominent stale-data indicator instead of silently presenting possibly
// outdated rows as live (REST /board/state is stats/settings-only by
// backend contract and never carries patient rows).
describe('DisplayBoardUnified stale-WS banner (QR-FE-009)', () => {
  const renderBoardWithLifecycle = async () => {
    apiMock.api.get.mockResolvedValue({
      data: {
        department: 'Reg',
        date_str: '2026-05-23',
        is_open: true,
        last_ticket: 0,
      },
    });
    let onConnectCb: (() => void) | null = null;
    let onDisconnectCb: (() => void) | null = null;
    let onMessageCb: ((data: unknown) => void) | null = null;
    wsMock.openDisplayBoardWS.mockImplementation((_boardId: string, onMessage: (data: unknown) => void, onConnect?: () => void, onDisconnect?: () => void) => {
      onMessageCb = onMessage;
      onConnectCb = onConnect ?? null;
      onDisconnectCb = onDisconnect ?? null;
      return vi.fn();
    });
    const view = render(
      <DisplayBoardUnified
        department="Reg"
        dateStr="2026-05-23"
        boardId="main_board"
        refreshMs={60000}
      />
    );
    await waitFor(() => {
      // DISPLAYCONFIG-FE-001 (audit PR #3961): the settings snapshot is
      // requested for the CURRENT board (board=...) alongside the legacy
      // department/date axis.
      expect(apiMock.api.get).toHaveBeenCalledWith('/board/state', {
        params: { department: 'Reg', date: '2026-05-23', board: 'main_board' },
      });
    });
    return {
      view,
      connect: () => act(() => { onConnectCb?.(); }),
      disconnect: () => act(() => { onDisconnectCb?.(); }),
      snapshot: () => act(() => { onMessageCb?.({ type: 'initial_state', data: { queue_entries: [] } }); }),
    };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    (window.localStorage.getItem as unknown as { mockReturnValue: (v: unknown) => void }).mockReturnValue(null);
    window.HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
  });

  it('shows the stale banner after a dropped WS session and hides it on reconnect', async () => {
    const { connect, disconnect, snapshot } = await renderBoardWithLifecycle();

    // Initial mount: not connected yet, never connected — no banner.
    expect(screen.queryByTestId('dbu-stale-banner')).not.toBeInTheDocument();

    connect();
    snapshot();
    expect(screen.queryByTestId('dbu-stale-banner')).not.toBeInTheDocument();

    disconnect();
    expect(screen.getByTestId('dbu-stale-banner')).toBeInTheDocument();

    // WS reconnects → server initial_state heals the board → banner hides.
    connect();
    expect(screen.getByTestId('dbu-stale-banner')).toBeInTheDocument();
    snapshot();
    expect(screen.queryByTestId('dbu-stale-banner')).not.toBeInTheDocument();
  });
});
