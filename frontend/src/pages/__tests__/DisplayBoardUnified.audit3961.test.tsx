import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DisplayTestReply } from '../../api/ws';
import i18n from '../../i18n';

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

import DisplayBoardUnified from '../DisplayBoardUnified';

// SYNTHETIC fixtures only (audit PR #3961): no real patient/staff identities.
describe('DisplayBoardUnified audit-3961 frontend plane', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.clearAllMocks();
    (window.localStorage.getItem as unknown as { mockReturnValue: (v: unknown) => void }).mockReturnValue(null);
    window.HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, 'AudioContext', {
      writable: true,
      configurable: true,
      value: undefined,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const renderBoard = async (
    props: Record<string, unknown> = {},
    settings: Record<string, unknown> = {},
    initialSnapshot = true,
  ) => {
    apiMock.api.get.mockResolvedValue({
      data: {
        department: 'Reg',
        date_str: '2026-05-23',
        is_open: true,
        last_ticket: 0,
        ...settings,
      },
    });
    let wsMessageHandler: ((data: unknown, reply?: DisplayTestReply, requestSnapshot?: () => boolean) => void) | null = null;
    const requestSnapshot = vi.fn(() => true);
    wsMock.openDisplayBoardWS.mockImplementation(
      (_boardId: string, onMessage: (data: unknown, reply?: DisplayTestReply, requestSnapshot?: () => boolean) => void, onConnect?: () => void) => {
        wsMessageHandler = onMessage;
        onConnect?.();
        return vi.fn();
      }
    );
    const view = render(
      <DisplayBoardUnified
        department="Reg"
        dateStr="2026-05-23"
        boardId="main_board"
        refreshMs={60000}
        {...props}
      />
    );
    await waitFor(() => {
      expect(apiMock.api.get).toHaveBeenCalled();
    });
    const push = (msg: unknown, reply?: DisplayTestReply) => act(() => { wsMessageHandler!(msg, reply, requestSnapshot); });
    if (initialSnapshot) push({ type: 'initial_state', data: { queue_entries: [], current_call: null } });
    return {
      view,
      push,
      requestSnapshot,
    };
  };

  const refreshSnapshot = async (push: (msg: unknown) => void, current_call: unknown, queue_entries: unknown[] = []) => {
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    push({ type: 'initial_state', data: { current_call, queue_entries, last_update: new Date(Date.now()).toISOString() } });
  };

  const stubBoardAudio = (state: 'running' | 'suspended' = 'running') => {
    const start = vi.fn();
    const resume = vi.fn().mockResolvedValue(undefined);
    const speak = vi.fn((utterance: { onstart?: () => void }) => utterance.onstart?.());
    vi.stubGlobal('speechSynthesis', {
      getVoices: () => [{ lang: 'ru-RU' }, { lang: 'uz-UZ' }], speak, cancel: vi.fn(),
    });
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} });
    vi.stubGlobal('AudioContext', class {
      state = state;
      currentTime = 0;
      resume = resume;
      close = vi.fn().mockResolvedValue(undefined);
      createOscillator() {
        return { connect: vi.fn(), disconnect: vi.fn(), frequency: { setValueAtTime: vi.fn() }, start, stop: vi.fn() };
      }
      createGain() {
        return { connect: vi.fn(), disconnect: vi.fn(), gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() } };
      }
    });
    return { start, resume, speak };
  };

  it('keeps the TV ticket and room together and drops stale or private details on recovery', async () => {
    const { view, push } = await renderBoard({}, { show_patient_names: 'none' });
    const content = () => view.container.querySelector('.displayboard-current-call--active .displayboard-call-content');
    expect(content()).toBeNull();
    push({
      type: 'patient_call',
      data: { queue_number: 'A-012345', cabinet: '207-Б', doctor_name: 'SYNTHETIC-STAFF', patient_name: 'SYNTHETIC-HIDDEN' },
    });
    expect(content()?.querySelector('.displayboard-call-number')).toHaveTextContent('A-012345');
    expect(content()?.querySelector('.displayboard-call-cabinet')).toHaveTextContent('207-Б');
    expect(content()).toHaveTextContent('SYNTHETIC-STAFF');
    expect(content()).not.toHaveTextContent('SYNTHETIC-HIDDEN');

    push({ type: 'initial_state', data: { queue_entries: [], current_call: { queue_number: 'B-002' } } });
    expect(content()?.querySelector('.displayboard-call-number')).toHaveTextContent('B-002');
    expect(content()?.querySelector('.displayboard-call-cabinet')).toBeNull();
    expect(content()?.querySelector('.displayboard-call-doctor')).toBeNull();

    push({ type: 'initial_state', data: { queue_entries: [], current_call: null } });
    expect(content()).toBeNull();
  });

  // DISPLAYCALL-FE-001: the highlighted last call expires per the
  // backend-owned display_duration and clears on a real lifecycle update.
  it('clears the highlighted call after display_duration expires', async () => {
    const { push } = await renderBoard();

    push({
      type: 'patient_call',
      display_duration: 5,
      data: { queue_number: 11, queue_id: 1, queue_entry_id: 11 },
    });
    const callNumber = () => screen.getByText(/№\s*11/);
    expect(callNumber()).toBeInTheDocument();

    // Still highlighted before the window passes.
    act(() => { vi.advanceTimersByTime(4999); });
    expect(callNumber()).toBeInTheDocument();

    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByText(/№\s*11/)).not.toBeInTheDocument();
  });

  it.each([-60000, 60000])('uses server deadlines for tests and live calls with TV skew %i ms', async (skew) => {
    const { push } = await renderBoard({}, { sound_enabled: false }, false);
    const serverTime = (offset = 0) => new Date(Date.now() - skew + offset).toISOString();
    push({ type: 'initial_state', data: {
      server_time: serverTime(), last_update: serverTime(-3000), queue_entries: [], current_call: null,
    } });
    push({ type: 'display_test', data: {
      test_id: 'synthetic-clock', test_type: 'call', queue_number: 'T007', cabinet: '207', expires_at: serverTime(5000),
    } }, vi.fn());
    expect(screen.getByTestId('display-board-test')).toHaveTextContent('T007');
    act(() => { vi.advanceTimersByTime(4999); });
    expect(screen.getByTestId('display-board-test')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByTestId('display-board-test')).not.toBeInTheDocument();

    push({ type: 'patient_call', display_duration: 30, data: {
      event_id: 'synthetic-expired', queue_number: 17, issued_at: serverTime(-31000), expires_at: serverTime(-1000),
    } });
    expect(screen.queryByText(/№\s*17/)).not.toBeInTheDocument();
    push({ type: 'patient_call', display_duration: 30, data: {
      event_id: 'synthetic-live', queue_number: 18, issued_at: serverTime(), expires_at: serverTime(30000),
    } });
    expect(screen.getByText(/№\s*18/)).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(29999); });
    expect(screen.getByText(/№\s*18/)).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByText(/№\s*18/)).not.toBeInTheDocument();
  });

  it.each([-60000, 60000])('restores only the remaining call time with TV skew %i ms', async (skew) => {
    const { push } = await renderBoard({}, {}, false);
    const serverTime = (offset = 0) => new Date(Date.now() - skew + offset).toISOString();
    const call = {
      event_id: 'synthetic-recovery', queue_number: 19, issued_at: serverTime(-28000), expires_at: serverTime(2000),
    };
    const restore = () => push({ type: 'initial_state', data: {
      server_time: serverTime(), last_update: serverTime(-3000), queue_entries: [], current_call: call,
    } });
    restore();
    expect(screen.getByText(/№\s*19/)).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1999); });
    expect(screen.getByText(/№\s*19/)).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByText(/№\s*19/)).not.toBeInTheDocument();
    restore();
    expect(screen.queryByText(/№\s*19/)).not.toBeInTheDocument();
  });

  it('clears the highlighted call when the entry reaches a terminal status', async () => {
    const { push } = await renderBoard();

    const call = { queue_number: 11, queue_id: 1, queue_entry_id: 11, expires_at: new Date(Date.now() + 300000).toISOString() };
    push({ type: 'patient_call', data: call });
    expect(screen.getByText(/№\s*11/)).toBeInTheDocument();

    push({
      type: 'queue_update',
      event_type: 'queue.completed',
      data: { queue_id: 2, queue_entries: [{ id: 22, queue_id: 2, number: 11, status: 'served' }] },
    });
    await refreshSnapshot(push, call);
    expect(screen.getByText(/№\s*11/)).toBeInTheDocument();

    // Backend-formatted scoped update: entry 11 is now served.
    push({
      type: 'queue_update',
      event_type: 'queue.updated',
      data: {
        queue_id: 1,
        queue_entries: [
          { id: 11, queue_id: 1, number: 11, patient_name: 'Synthetic Patient 11', status: 'served', created_at: '2026-05-23T08:00:00' },
        ],
      },
    });

    await refreshSnapshot(push, null);
    expect(screen.queryByText(/№\s*11/)).not.toBeInTheDocument();
  });

  it('keeps the expiration timer when a different queue completes the same ticket number', async () => {
    const { push } = await renderBoard();
    const call = { queue_id: 1, queue_entry_id: 11, queue_number: 5, expires_at: new Date(Date.now() + 5000).toISOString() };
    push({ type: 'patient_call', data: call });
    push({
      type: 'queue_update',
      data: { queue_id: 2, queue_entries: [{ id: 22, queue_id: 2, number: 5, status: 'completed' }] },
    });
    await refreshSnapshot(push, call);
    expect(screen.getByText(/№\s*5/)).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(4500); });
    expect(screen.queryByText(/№\s*5/)).not.toBeInTheDocument();
  });

  it.each(['in_progress', 'in_service', 'waiting'])(
    'clears the call when its entry changes to %s', async (status) => {
      const { push } = await renderBoard();
      push({ type: 'patient_call', data: { queue_id: 1, queue_entry_id: 11, queue_number: 5 } });
      push({ type: 'queue_update', data: { queue_id: 1, queue_entries: [
        { id: 11, queue_id: 1, number: 5, status },
      ] } });
      await refreshSnapshot(push, null);
      expect(screen.queryByText(/№\s*5/)).not.toBeInTheDocument();
    },
  );

  it('announces a live call that arrives while the first snapshot is being built', async () => {
    const speak = vi.fn((utterance: { onstart?: () => void }) => utterance.onstart?.());
    vi.stubGlobal('speechSynthesis', { getVoices: () => [{ lang: 'ru-RU' }], speak, cancel: vi.fn() });
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} });
    const { push, requestSnapshot } = await renderBoard({}, {
      sound_enabled: true, voice_announcements: true, voice_language: 'ru', volume_level: 50,
    }, false);
    const snapshotStarted = new Date(Date.now() - 1000).toISOString();
    const call = {
      event_id: 'live-during-snapshot', issued_at: new Date().toISOString(),
      queue_number: 7, queue_id: 1, queue_entry_id: 7, cabinet: '505',
      expires_at: new Date(Date.now() + 5000).toISOString(),
    };
    push({ type: 'patient_call', data: call });
    expect(speak).not.toHaveBeenCalled();
    push({ type: 'initial_state', data: {
      queue_entries: [], current_call: null, last_update: snapshotStarted,
    } });
    expect(screen.queryByText(/№\s*7/)).not.toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(requestSnapshot).toHaveBeenCalledTimes(1);
    push({ type: 'initial_state', data: {
      queue_entries: [], current_call: call, last_update: new Date(Date.now()).toISOString(),
    } });
    expect(screen.getByText(/№\s*7/)).toBeInTheDocument();
    await waitFor(() => expect(speak).toHaveBeenCalledTimes(1));
    expect(speak).toHaveBeenCalledWith(expect.objectContaining({
      text: expect.stringMatching(/7.*505/), volume: 0.5,
    }));
  });

  it.each(['room-change', 'service-start'])('rechecks a snapshot racing a %s event before showing or voicing it', async (kind) => {
    const speak = vi.fn((utterance: { onstart?: () => void }) => utterance.onstart?.());
    vi.stubGlobal('speechSynthesis', { getVoices: () => [{ lang: 'ru-RU' }], speak, cancel: vi.fn() });
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} });
    const { push, requestSnapshot } = await renderBoard({}, {
      sound_enabled: true, voice_announcements: true, voice_language: 'ru', volume_level: 50,
    }, false);
    const now = Date.now();
    const call = { event_id: 'synthetic-race', issued_at: new Date(now - 2000).toISOString(),
      queue_id: 1, queue_entry_id: 8, queue_number: 8, cabinet: '506', expires_at: new Date(now + 10000).toISOString() };
    push({ type: 'patient_call', data: call });
    push({ type: 'queue_update', data: { queue_id: 1, cabinet: '507', queue_entries: [
      { id: 8, queue_id: 1, number: 8, status: kind === 'service-start' ? 'in_progress' : 'called', cabinet: '507' },
    ] } });
    push({ type: 'initial_state', data: { last_update: new Date(now - 1000).toISOString(), current_call: call,
      queue_entries: [{ id: 8, queue_id: 1, number: 8, status: 'called', cabinet: '506' }] } });
    expect(screen.queryByText(/№\s*8/)).not.toBeInTheDocument();
    expect(speak).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(requestSnapshot).toHaveBeenCalledTimes(1);
    push({ type: 'initial_state', data: {
      last_update: new Date(Date.now()).toISOString(),
      current_call: kind === 'room-change' ? { ...call, cabinet: '507' } : null,
      queue_entries: kind === 'room-change' ? [{ id: 8, queue_id: 1, number: 8, status: 'called', cabinet: '507' }] : [],
    } });
    if (kind === 'room-change') {
      expect(screen.getByText(/№\s*8/)).toBeInTheDocument();
      expect(screen.getAllByText('🚪 507')).not.toHaveLength(0);
      await waitFor(() => expect(speak).toHaveBeenCalledTimes(1));
      expect(speak).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringMatching(/8.*507/) }));
    } else {
      expect(screen.queryByText(/№\s*8/)).not.toBeInTheDocument();
      expect(speak).not.toHaveBeenCalled();
    }
  });

  it('does not regress a confirmed room or voice an older unordered queue update', async () => {
    const speak = vi.fn((utterance: { onstart?: () => void }) => utterance.onstart?.());
    vi.stubGlobal('speechSynthesis', { getVoices: () => [{ lang: 'ru-RU' }], speak, cancel: vi.fn() });
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} });
    const { push, requestSnapshot } = await renderBoard({}, {
      sound_enabled: true, voice_announcements: true, voice_language: 'ru', volume_level: 50,
    });
    const now = Date.now();
    const call = { event_id: 'confirmed-room', issued_at: new Date(now - 2000).toISOString(),
      queue_id: 1, queue_entry_id: 8, queue_number: 8, cabinet: '507', expires_at: new Date(now + 10000).toISOString() };
    push({ type: 'initial_state', data: { last_update: new Date(now).toISOString(),
      current_call: call, queue_entries: [{ id: 8, queue_id: 1, number: 8, status: 'called', cabinet: '507' }] } });
    expect(screen.getAllByText('🚪 507')).not.toHaveLength(0);
    expect(speak).not.toHaveBeenCalled();
    // The delayed payload was created before the snapshot, but has no comparable revision.
    push({ type: 'queue_update', data: { queue_id: 1, cabinet: '506', queue_entries: [
      { id: 8, queue_id: 1, number: 8, status: 'called', cabinet: '506' },
    ] } });
    expect(screen.queryAllByText('🚪 506')).toHaveLength(0);
    expect(speak).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(requestSnapshot).toHaveBeenCalledTimes(1);
    push({ type: 'initial_state', data: { last_update: new Date(Date.now()).toISOString(),
      current_call: call, queue_entries: [{ id: 8, queue_id: 1, number: 8, status: 'called', cabinet: '507' }] } });
    expect(screen.getAllByText('🚪 507')).not.toHaveLength(0);
    expect(speak).not.toHaveBeenCalled();
  });

  it('coalesces a burst after a confirmed snapshot, rejects an in-flight stale result, and keeps live notices', async () => {
    const { push, requestSnapshot } = await renderBoard();
    push({ type: 'initial_state', data: { current_call: null,
      queue_entries: [{ id: 8, queue_id: 1, number: 8, status: 'waiting', cabinet: '507' }] } });
    push({ type: 'announcement', data: { text: 'Synthetic notice', created_at: 'notice', display_duration: 5 } });
    const stale = { type: 'queue_update', data: { queue_id: 1, queue_entries: [
      { id: 8, queue_id: 1, number: 8, status: 'called', cabinet: '506' },
    ] } };
    push(stale);
    push(stale);
    // A normal invalidation hides the card, but the socket is still healthy.
    expect(screen.queryByTestId('dbu-stale-banner')).not.toBeInTheDocument();
    expect(document.querySelector('.displayboard-conn-status')).toHaveTextContent(i18n.t('misc.dbu_conn_connected'));
    expect(document.querySelector('.lucide-wifi-off')).not.toBeInTheDocument();
    expect(screen.queryByText('🚪 506')).not.toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(requestSnapshot).toHaveBeenCalledTimes(1);
    push(stale);
    push({ type: 'initial_state', data: { current_call: null,
      queue_entries: [{ id: 8, queue_id: 1, number: 8, status: 'called', cabinet: '506' }] } });
    expect(screen.queryByText('🚪 506')).not.toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(requestSnapshot).toHaveBeenCalledTimes(2);
    push({ type: 'initial_state', data: { current_call: null,
      queue_entries: [{ id: 8, queue_id: 1, number: 8, status: 'waiting', cabinet: '507' }], announcements: [] } });
    expect(screen.queryByTestId('dbu-stale-banner')).not.toBeInTheDocument();
    expect(screen.getByText('🚪 507')).toBeInTheDocument();
    expect(screen.getByText(/Synthetic notice/)).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(screen.queryByText(/Synthetic notice/)).not.toBeInTheDocument();
    expect(requestSnapshot).toHaveBeenCalledTimes(2);
  });

  it('does not lose an emergency announcement during a routine queue reconciliation', async () => {
    const speak = vi.fn((utterance: { onstart?: () => void }) => utterance.onstart?.());
    vi.stubGlobal('speechSynthesis', { getVoices: () => [{ lang: 'ru-RU' }], speak, cancel: vi.fn() });
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} });
    const { push } = await renderBoard({}, {
      sound_enabled: true, voice_announcements: true, voice_language: 'ru', volume_level: 50,
    });
    push({ type: 'queue_update', data: { queue_id: 1, queue_entries: [] } });
    push({ type: 'announcement', data: { created_at: 'synthetic-emergency', text: 'Synthetic emergency',
      announcement_type: 'emergency', display_duration: 10 }, voice_text: 'Synthetic emergency', sound_enabled: true });
    await refreshSnapshot(push, null);
    expect(screen.getByText(/Synthetic emergency/)).toBeInTheDocument();
    await waitFor(() => expect(speak).toHaveBeenCalledTimes(1));
    expect(speak).toHaveBeenCalledWith(expect.objectContaining({ text: 'Synthetic emergency' }));
  });

  it('immediately masks already-rendered full names when settings become stricter and rejects stale full names', async () => {
    const { push } = await renderBoard({}, { show_patient_names: 'full' });
    const call = { event_id: 'synthetic-privacy', issued_at: new Date(Date.now() - 1000).toISOString(),
      queue_id: 1, queue_entry_id: 11, queue_number: 11, patient_name: 'SYNTHETIC-A Call Name',
      expires_at: new Date(Date.now() + 180000).toISOString() };
    const row = { id: 12, queue_id: 1, number: 12, status: 'waiting', patient_name: 'SYNTHETIC-B Waiting Name' };
    push({ type: 'initial_state', data: { current_call: call, queue_entries: [row] } });
    expect(await screen.findByText(call.patient_name)).toBeInTheDocument();
    expect(screen.getByText(row.patient_name)).toBeInTheDocument();

    // Admin updates the privacy setting; WebSocket is otherwise idle.
    apiMock.api.get.mockResolvedValue({ data: { department: 'Reg', is_open: true, show_patient_names: 'initials' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    expect(screen.queryByText(call.patient_name)).not.toBeInTheDocument();
    expect(screen.queryByText(row.patient_name)).not.toBeInTheDocument();
    expect(screen.getByText('SYNTHETIC-A C.')).toBeInTheDocument();
    expect(screen.getByText('SYNTHETIC-B W.')).toBeInTheDocument();

    push({ type: 'initial_state', data: { current_call: { ...call, patient_name: 'SYNTHETIC-A C.' },
      queue_entries: [{ ...row, patient_name: 'SYNTHETIC-B W.' }] } });
    expect(screen.getByText('SYNTHETIC-A C.')).toBeInTheDocument();
    expect(screen.getByText('SYNTHETIC-B W.')).toBeInTheDocument();

    // A late payload from before the setting change must not reveal names.
    push({ type: 'queue_update', data: { queue_id: 1, queue_entries: [row] } });
    await refreshSnapshot(push, call, [row, { ...row, id: 13, number: 13, patient_name: 'SYNTHETIC-ONE' }]);
    expect(screen.queryByText(call.patient_name)).not.toBeInTheDocument();
    expect(screen.queryByText(row.patient_name)).not.toBeInTheDocument();
    expect(screen.queryByText('SYNTHETIC-ONE')).not.toBeInTheDocument();
    expect(screen.getByText('S.')).toBeInTheDocument();
    expect(screen.getByText('SYNTHETIC-A C.')).toBeInTheDocument();
    expect(screen.getByText('SYNTHETIC-B W.')).toBeInTheDocument();

    apiMock.api.get.mockResolvedValue({ data: { department: 'Reg', is_open: true, show_patient_names: 'none' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    expect(screen.queryByText('SYNTHETIC-A C.')).not.toBeInTheDocument();
    expect(screen.queryByText('SYNTHETIC-B W.')).not.toBeInTheDocument();
    expect(screen.queryByText('S.')).not.toBeInTheDocument();

    // An absent/read-degraded setting is not permission to loosen none mode.
    apiMock.api.get.mockResolvedValue({ data: { department: 'Reg', is_open: true } });
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    expect(screen.queryByText('SYNTHETIC-B W.')).not.toBeInTheDocument();
    expect(screen.queryByText('S.')).not.toBeInTheDocument();
  });

  it('backs off repeated ambiguous snapshots and shows no rows before the first confirmed snapshot', async () => {
    const { push, requestSnapshot, view } = await renderBoard({}, {}, false);
    const update = { type: 'queue_update', data: { queue_id: 1, queue_entries: [
      { id: 9, queue_id: 1, number: 9, status: 'waiting' },
    ] } };
    push(update);
    expect(view.container.querySelectorAll('.displayboard-queue-card')).toHaveLength(0);
    push({ type: 'initial_state', data: { queue_entries: [], current_call: null } });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(requestSnapshot).toHaveBeenCalledTimes(1);

    push(update);
    push({ type: 'initial_state', data: { queue_entries: [], current_call: null } });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(requestSnapshot).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(requestSnapshot).toHaveBeenCalledTimes(2);
    push({ type: 'initial_state', data: { current_call: null, queue_entries: [
      { id: 9, queue_id: 1, number: 9, status: 'waiting' },
    ] } });
    expect(view.container.querySelectorAll('.displayboard-queue-card')).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(requestSnapshot).toHaveBeenCalledTimes(2);
  });

  it('retries a failed snapshot request and cancels its timer on unmount', async () => {
    const { push, requestSnapshot, view } = await renderBoard({}, {}, false);
    requestSnapshot.mockReturnValueOnce(false).mockReturnValue(true);
    push({ type: 'queue_update', data: { queue_id: 1, queue_entries: [] } });
    push({ type: 'initial_state', data: { queue_entries: [], current_call: null } });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(requestSnapshot).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('dbu-snapshot-error')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(requestSnapshot).toHaveBeenCalledTimes(2);
    view.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    expect(requestSnapshot).toHaveBeenCalledTimes(2);
  });

  it('reconnects when the requested snapshot does not arrive and recovers after a clean response', async () => {
    const { push, requestSnapshot } = await renderBoard({}, {}, false);
    push({ type: 'queue_update', data: { queue_id: 1, queue_entries: [] } });
    push({ type: 'initial_state', data: { queue_entries: [], current_call: null } });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(requestSnapshot).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(screen.getByTestId('dbu-snapshot-error')).toBeInTheDocument();
    expect(wsMock.openDisplayBoardWS).toHaveBeenCalledTimes(2);
    push({ type: 'initial_state', data: { queue_entries: [], current_call: null } });
    expect(screen.queryByTestId('dbu-snapshot-error')).not.toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(requestSnapshot).toHaveBeenCalledTimes(1);
  });

  it('keeps failed snapshot retries capped rather than spinning', async () => {
    const { push, requestSnapshot } = await renderBoard({}, {}, false);
    requestSnapshot.mockReturnValue(false);
    push({ type: 'queue_update', data: { queue_id: 1, queue_entries: [] } });
    push({ type: 'initial_state', data: { queue_entries: [], current_call: null } });
    await act(async () => { await vi.advanceTimersByTimeAsync(25500); });
    expect(requestSnapshot).toHaveBeenCalledTimes(6);
    await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    expect(requestSnapshot).toHaveBeenCalledTimes(6);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(requestSnapshot).toHaveBeenCalledTimes(7);
  });

  it('announces a live call once the selected audio settings finish loading', async () => {
    const speak = vi.fn((utterance: { onstart?: () => void }) => utterance.onstart?.());
    vi.stubGlobal('speechSynthesis', { getVoices: () => [{ lang: 'ru-RU' }], speak, cancel: vi.fn() });
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} });
    let finishSettings!: (response: unknown) => void;
    apiMock.api.get.mockImplementation(() => new Promise((resolve) => { finishSettings = resolve; }));
    let onMessage!: (message: unknown) => void;
    wsMock.openDisplayBoardWS.mockImplementation((_id, handler, onConnect) => {
      onMessage = handler;
      onConnect();
      return vi.fn();
    });
    render(<DisplayBoardUnified department="Reg" dateStr="2026-05-23" />);
    await waitFor(() => expect(apiMock.api.get).toHaveBeenCalled());
    act(() => {
      onMessage({ type: 'initial_state', data: { queue_entries: [] } });
      onMessage({ type: 'patient_call', data: {
        event_id: 'live-before-profile', queue_number: 8, cabinet: '506',
      } });
    });
    expect(screen.getByText(/№\s*8/)).toBeInTheDocument();
    expect(speak).not.toHaveBeenCalled();
    await act(async () => finishSettings({ data: {
      sound_enabled: true, voice_announcements: true, voice_language: 'ru', volume_level: 50,
    } }));
    await waitFor(() => expect(speak).toHaveBeenCalledTimes(1));
    expect(speak).toHaveBeenCalledWith(expect.objectContaining({
      text: expect.stringMatching(/8.*506/), volume: 0.5,
    }));
  });

  it.each([true, false])('announces the updated room before audio settings are ready (event ID: %s)', async (hasEventId) => {
    const speak = vi.fn((utterance: { onstart?: () => void }) => utterance.onstart?.());
    vi.stubGlobal('speechSynthesis', { getVoices: () => [{ lang: 'ru-RU' }], speak, cancel: vi.fn() });
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} });
    let finishSettings!: (response: unknown) => void;
    apiMock.api.get.mockImplementation(() => new Promise((resolve) => { finishSettings = resolve; }));
    let onMessage!: (message: unknown) => void;
    const requestSnapshot = vi.fn(() => true);
    wsMock.openDisplayBoardWS.mockImplementation((_id, handler, onConnect) => {
      onMessage = (message) => handler(message, undefined, requestSnapshot);
      onConnect();
      return vi.fn();
    });
    render(<DisplayBoardUnified department="Reg" dateStr="2026-05-23" />);
    await waitFor(() => expect(apiMock.api.get).toHaveBeenCalled());
    act(() => {
      onMessage({ type: 'initial_state', data: { queue_entries: [] } });
      onMessage({ type: 'patient_call', data: {
        ...(hasEventId ? { event_id: 'room-change-before-audio' } : {}), queue_id: 1, queue_entry_id: 8,
        queue_number: 8, cabinet: '506',
      } });
      onMessage({ type: 'queue_update', data: { queue_id: 1, cabinet: '507', queue_entries: [
        { id: 8, queue_id: 1, number: 8, status: 'called', cabinet: '507' },
      ] } });
    });
    await refreshSnapshot((message) => act(() => onMessage(message)), {
      ...(hasEventId ? { event_id: 'room-change-before-audio' } : {}), queue_id: 1, queue_entry_id: 8, queue_number: 8, cabinet: '507',
    }, [{ id: 8, queue_id: 1, number: 8, status: 'called', cabinet: '507' }]);
    expect(screen.getAllByText('🚪 507')).not.toHaveLength(0);
    expect(speak).not.toHaveBeenCalled();
    await act(async () => finishSettings({ data: {
      sound_enabled: true, voice_announcements: true, voice_language: 'ru', volume_level: 50,
    } }));
    await waitFor(() => expect(speak).toHaveBeenCalledTimes(1));
    expect(speak).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringMatching(/8.*507/) }));
  });

  it('announces the updated room when it changes while the non-bundled voice locale is loading', async () => {
    const locale = 'en';
    const connector = i18n.services.backendConnector as unknown as {
      state: Record<string, number>;
      backend: { read: (language: string, namespace: string, callback: (error: Error | null, data: object | null) => void) => void };
    };
    const stateKey = `${locale}|translation`;
    const previousState = connector.state[stateKey];
    const previousBundle = i18n.getResourceBundle(locale, 'translation');
    i18n.removeResourceBundle(locale, 'translation');
    connector.state[stateKey] = -1;
    let finishLocale!: (error: Error | null, data: object | null) => void;
    const read = vi.spyOn(connector.backend, 'read').mockImplementation((_language, _namespace, callback) => {
      finishLocale = callback;
    });
    const speak = vi.fn((utterance: { onstart?: () => void }) => utterance.onstart?.());
    vi.stubGlobal('speechSynthesis', { getVoices: () => [{ lang: 'en-US' }], speak, cancel: vi.fn() });
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} });
    try {
      const { push } = await renderBoard({}, {
        sound_enabled: true, voice_announcements: true, voice_language: 'en', volume_level: 50,
      });
      await waitFor(() => expect(read).toHaveBeenCalled());
      push({ type: 'patient_call', data: {
        event_id: 'room-change-before-locale', queue_id: 1, queue_entry_id: 9,
        queue_number: 9, cabinet: '601',
      } });
      push({ type: 'queue_update', data: { queue_id: 1, cabinet: '602', queue_entries: [
        { id: 9, queue_id: 1, number: 9, status: 'called', cabinet: '602' },
      ] } });
      expect(speak).not.toHaveBeenCalled();
      await refreshSnapshot(push, { event_id: 'room-change-before-locale', queue_id: 1, queue_entry_id: 9, queue_number: 9, cabinet: '602' });
      await act(async () => finishLocale(null, { misc: { dbu_voice_patient_call: 'Ticket {number}, room {cabinet}' } }));
      await waitFor(() => expect(speak).toHaveBeenCalledTimes(1));
      expect(speak).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringMatching(/Ticket 9, room 602/) }));
    } finally {
      read.mockRestore();
      i18n.removeResourceBundle(locale, 'translation');
      if (previousBundle) i18n.addResourceBundle(locale, 'translation', previousBundle);
      if (previousState === undefined) delete connector.state[stateKey];
      else connector.state[stateKey] = previousState;
    }
  });

  it('announces a live Uzbek call when the browser voice list populates shortly after reload', async () => {
    const voices: Array<{ lang: string }> = [];
    const speak = vi.fn((utterance: { onstart?: () => void }) => utterance.onstart?.());
    vi.stubGlobal('speechSynthesis', { getVoices: () => voices, speak, cancel: vi.fn() });
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} });
    const { push } = await renderBoard({}, {
      sound_enabled: true, voice_announcements: true, voice_language: 'uz', volume_level: 50,
    });
    const call = { event_id: 'voice-list-delayed', queue_id: 1, queue_entry_id: 9,
      queue_number: 9, cabinet: '601', expires_at: new Date(Date.now() + 5000).toISOString() };
    push({ type: 'patient_call', data: call });
    expect(speak).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    voices.push({ lang: 'uz-UZ' });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(speak).toHaveBeenCalledTimes(1);
    expect(speak).toHaveBeenCalledWith(expect.objectContaining({
      text: expect.stringMatching(/9-raqamli talon.*601/), lang: 'uz-UZ', volume: 0.5,
    }));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(speak).toHaveBeenCalledTimes(1);
  });

  it('does not speak a completed call while waiting for the configured voice', async () => {
    const voices: Array<{ lang: string }> = [];
    const speak = vi.fn((utterance: { onstart?: () => void }) => utterance.onstart?.());
    vi.stubGlobal('speechSynthesis', { getVoices: () => voices, speak, cancel: vi.fn() });
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} });
    const { push } = await renderBoard({}, {
      sound_enabled: true, voice_announcements: true, voice_language: 'uz', volume_level: 50,
    });
    push({ type: 'patient_call', data: { event_id: 'voice-list-completed', queue_id: 1,
      queue_entry_id: 9, queue_number: 9, cabinet: '601' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    push({ type: 'call_completed', data: { queue_id: 1, queue_entry_id: 9 } });
    voices.push({ lang: 'uz-UZ' });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(speak).not.toHaveBeenCalled();
  });

  it('does not substitute a different language if the configured browser voice is unavailable', async () => {
    const speak = vi.fn((utterance: { onstart?: () => void }) => utterance.onstart?.());
    vi.stubGlobal('speechSynthesis', { getVoices: () => [{ lang: 'ru-RU' }], speak, cancel: vi.fn() });
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} });
    const { push } = await renderBoard({}, {
      sound_enabled: true, voice_announcements: true, voice_language: 'uz', volume_level: 50,
    });
    push({ type: 'patient_call', data: { event_id: 'voice-list-unavailable', queue_id: 1,
      queue_entry_id: 9, queue_number: 9, cabinet: '601' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(speak).not.toHaveBeenCalled();
  });

  it('speaks bundled Uzbek before the locale reload settles, without replay', async () => {
    const locale = 'uz-Latn';
    // Finish any real import started by a prior voice test before simulating
    // the delayed response. Otherwise that import can refill the removed bundle.
    await act(async () => { await i18n.reloadResources([locale], ['translation']); });
    const connector = i18n.services.backendConnector as unknown as {
      state: Record<string, number>;
      backend: { read: (language: string, namespace: string, callback: (error: Error | null, data: object | null) => void) => void };
    };
    const stateKey = `${locale}|translation`;
    const previousState = connector.state[stateKey];
    const previousBundle = i18n.getResourceBundle(locale, 'translation');
    i18n.removeResourceBundle(locale, 'translation');
    connector.state[stateKey] = -1;
    let finishLocale!: (error: Error | null, data: object | null) => void;
    const read = vi.spyOn(connector.backend, 'read').mockImplementation((_language, _namespace, callback) => {
      finishLocale = callback;
    });
    let settled = false;
    const speak = vi.fn((utterance: { onstart?: () => void }) => utterance.onstart?.());
    vi.stubGlobal('speechSynthesis', { getVoices: () => [{ lang: 'uz-UZ' }], speak, cancel: vi.fn() });
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} });
    try {
      const { push } = await renderBoard({}, {
        sound_enabled: true, voice_announcements: true, voice_language: 'uz', volume_level: 50,
      });
      await waitFor(() => expect(read).toHaveBeenCalled());
      push({ type: 'patient_call', data: {
        event_id: 'bundled-uzbek-before-locale', queue_id: 1, queue_entry_id: 9,
        queue_number: 9, cabinet: '601',
      } });
      await waitFor(() => expect(speak).toHaveBeenCalledTimes(1));
      expect(settled).toBe(false);
      expect(i18n.hasResourceBundle(locale, 'translation')).toBe(false);
      expect(speak).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringMatching(/9-raqamli talon.*601/), lang: 'uz-UZ' }));
      await act(async () => {
        settled = true;
        finishLocale(null, { misc: { dbu_voice_patient_call: 'Downloaded {number}, room {cabinet}' } });
      });
      expect(i18n.hasResourceBundle(locale, 'translation')).toBe(true);
      expect(speak).toHaveBeenCalledTimes(1);
    } finally {
      read.mockRestore();
      i18n.removeResourceBundle(locale, 'translation');
      if (previousBundle) i18n.addResourceBundle(locale, 'translation', previousBundle);
      if (previousState === undefined) delete connector.state[stateKey];
      else connector.state[stateKey] = previousState;
    }
  });

  it.each([false, true])('corrects a live room change without repeating unchanged updates (speech ended: %s)', async (speechEnded) => {
    const cancel = vi.fn();
    const speak = vi.fn((utterance: { onstart?: () => void; onend?: () => void }) => {
      utterance.onstart?.();
      if (speechEnded) utterance.onend?.();
    });
    vi.stubGlobal('speechSynthesis', { getVoices: () => [{ lang: 'ru-RU' }], speak, cancel });
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} });
    const { push } = await renderBoard({}, {
      sound_enabled: true, voice_announcements: true, voice_language: 'ru', volume_level: 50,
    });
    push({ type: 'patient_call', data: {
      event_id: 'live-room-correction', queue_id: 1, queue_entry_id: 8,
      queue_number: 8, cabinet: '506', expires_at: new Date(Date.now() + 10000).toISOString(),
    } });
    await waitFor(() => expect(speak).toHaveBeenCalledTimes(1));
    expect(speak).toHaveBeenNthCalledWith(1, expect.objectContaining({ text: expect.stringMatching(/8.*506/) }));
    const updated = { type: 'queue_update', data: { queue_id: 1, cabinet: '507', queue_entries: [
      { id: 8, queue_id: 1, number: 8, status: 'called', cabinet: '507' },
    ] } };
    const confirmed = { event_id: 'live-room-correction', queue_id: 1, queue_entry_id: 8, queue_number: 8, cabinet: '507', expires_at: new Date(Date.now() + 9000).toISOString() };
    push(updated);
    await refreshSnapshot(push, confirmed, [{ id: 8, queue_id: 1, number: 8, status: 'called', cabinet: '507' }]);
    await waitFor(() => expect(speak).toHaveBeenCalledTimes(2));
    if (!speechEnded) expect(cancel).toHaveBeenCalled();
    expect(screen.getAllByText('🚪 507')).not.toHaveLength(0);
    expect(speak).toHaveBeenNthCalledWith(2, expect.objectContaining({ text: expect.stringMatching(/8.*507/) }));
    push(updated);
    await refreshSnapshot(push, confirmed);
    expect(speak).toHaveBeenCalledTimes(2);
  });

  it('keeps a known room and does not reannounce when an update omits the destination', async () => {
    const speak = vi.fn((utterance: { onstart?: () => void }) => utterance.onstart?.());
    vi.stubGlobal('speechSynthesis', { getVoices: () => [{ lang: 'ru-RU' }], speak, cancel: vi.fn() });
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} });
    const { push } = await renderBoard({}, {
      sound_enabled: true, voice_announcements: true, voice_language: 'ru', volume_level: 50,
    });
    push({ type: 'patient_call', data: {
      event_id: 'live-room-omitted', queue_id: 1, queue_entry_id: 8,
      queue_number: 8, cabinet: '506', expires_at: new Date(Date.now() + 10000).toISOString(),
    } });
    await waitFor(() => expect(speak).toHaveBeenCalledTimes(1));
    push({ type: 'queue_update', data: { queue_id: 1, queue_entries: [
      { id: 8, queue_id: 1, number: 8, status: 'called' },
    ] } });
    await refreshSnapshot(push, { event_id: 'live-room-omitted', queue_id: 1, queue_entry_id: 8, queue_number: 8, cabinet: '506' });
    expect(screen.getByText('🚪 506')).toBeInTheDocument();
    expect(speak).toHaveBeenCalledTimes(1);
  });

  it('keeps a recovered call silent when its room changes', async () => {
    const speak = vi.fn();
    vi.stubGlobal('speechSynthesis', { getVoices: () => [{ lang: 'ru-RU' }], speak, cancel: vi.fn() });
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} });
    const { push } = await renderBoard({}, {
      sound_enabled: true, voice_announcements: true, voice_language: 'ru', volume_level: 50,
    });
    push({ type: 'initial_state', data: { queue_entries: [], current_call: {
      event_id: 'restored-call', queue_id: 1, queue_entry_id: 8,
      queue_number: 8, cabinet: '506', expires_at: new Date(Date.now() + 10000).toISOString(),
    } } });
    push({ type: 'queue_update', data: { queue_id: 1, cabinet: '507', queue_entries: [
      { id: 8, queue_id: 1, number: 8, status: 'called', cabinet: '507' },
    ] } });
    await refreshSnapshot(push, { event_id: 'restored-call', queue_id: 1, queue_entry_id: 8, queue_number: 8, cabinet: '507' });
    expect(screen.getAllByText('🚪 507')).not.toHaveLength(0);
    expect(speak).not.toHaveBeenCalled();
  });

  it('updates the current room and preserves an explicitly unknown resource room', async () => {
    const { push } = await renderBoard();
    push({ type: 'patient_call', data: { queue_id: 1, queue_entry_id: 11, queue_number: 5, cabinet: '101' } });
    push({ type: 'queue_update', data: { queue_id: 1, cabinet: '102', queue_entries: [
      { id: 11, queue_id: 1, number: 5, status: 'called', cabinet: '505' },
      { id: 12, queue_id: 1, number: 6, status: 'called', cabinet: null },
    ] } });
    await refreshSnapshot(push, { queue_id: 1, queue_entry_id: 11, queue_number: 5, cabinet: '505' }, [
      { id: 11, queue_id: 1, number: 5, status: 'called', cabinet: '505' },
      { id: 12, queue_id: 1, number: 6, status: 'called', cabinet: null },
    ]);
    expect(screen.getAllByText('🚪 505')).toHaveLength(2);
    expect(screen.queryByText('🚪 102')).not.toBeInTheDocument();
  });

  it('keeps the known invitation room when a later resource update cannot resolve it', async () => {
    const { push } = await renderBoard();
    push({ type: 'patient_call', data: { queue_id: 1, queue_entry_id: 11, queue_number: 5, cabinet: '505' } });
    push({ type: 'queue_update', data: { queue_id: 1, cabinet: '102', queue_entries: [
      { id: 11, queue_id: 1, number: 5, status: 'called', cabinet: null },
    ] } });
    await refreshSnapshot(push, { queue_id: 1, queue_entry_id: 11, queue_number: 5, cabinet: '505' }, [
      { id: 11, queue_id: 1, number: 5, status: 'called', cabinet: null },
    ]);
    expect(screen.getByText('🚪 505')).toBeInTheDocument();
    expect(screen.queryByText('🚪 102')).not.toBeInTheDocument();
  });

  it.each([['ru', 'ru-RU'], ['uz', 'uz-UZ']])(
    'restores silently and voices a live call in %s with the profile volume',
    async (voiceLanguage, voiceLocale) => {
      const speak = vi.fn((utterance: { onstart?: () => void }) => utterance.onstart?.());
      vi.stubGlobal('speechSynthesis', { getVoices: () => [{ lang: voiceLocale }], speak, cancel: vi.fn() });
      vi.stubGlobal('SpeechSynthesisUtterance', class {
        constructor(public text: string) {}
      });
      const { push } = await renderBoard({}, {
        sound_enabled: true, voice_announcements: true, voice_language: voiceLanguage, volume_level: 25,
      });
      const deadline = new Date(Date.now() + 5000).toISOString();
      push({
        type: 'initial_state',
        data: { queue_entries: [], current_call: {
          queue_number: 7, cabinet: '701', expires_at: deadline,
        } },
      });
      expect(screen.getByText(/№\s*7/)).toBeInTheDocument();
      expect(speak).not.toHaveBeenCalled();
      act(() => { vi.advanceTimersByTime(5000); });
      expect(screen.queryByText(/№\s*7/)).not.toBeInTheDocument();

      const invitation = {
        type: 'patient_call',
        data: {
          queue_number: 11, cabinet: '801', event_id: 'event-11', issued_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 6000).toISOString(),
        },
      };
      push(invitation);
      push(invitation);
      expect(screen.getByText(/№\s*11/)).toBeInTheDocument();
      await waitFor(() => expect(speak).toHaveBeenCalledTimes(1), { timeout: 5000 });
      expect(speak).toHaveBeenCalledWith(expect.objectContaining({
        text: expect.stringMatching(voiceLanguage === 'uz' ? /11-raqamli talon.*801/ : /Талон номер 11.*801/),
        lang: voiceLocale,
        volume: 0.25,
      }));
    },
  );

  it('voices Uzbek calls while the locale is unavailable and does not replay expired calls', async () => {
    const locale = 'uz-Latn';
    const connector = i18n.services.backendConnector as unknown as {
      state: Record<string, number>;
      backend: { read: (language: string, namespace: string, callback: (error: Error | null, data: object | null) => void) => void };
    };
    const stateKey = `${locale}|translation`;
    // Drain any real lazy locale import started by the previous voice tests
    // before installing the synthetic outage, otherwise its late callback
    // can repopulate the bundle after removal.
    await act(async () => { await i18n.reloadResources([locale], ['translation']); });
    const previousState = connector.state[stateKey];
    const previousBundle = i18n.getResourceBundle(locale, 'translation');
    const previousPreload = i18n.options.preload;
    i18n.removeResourceBundle(locale, 'translation');
    // This is i18next's real state after the locale backend failed once.
    connector.state[stateKey] = -1;
    i18n.options.preload = [
      ...(Array.isArray(previousPreload) ? previousPreload.filter((language) => language !== locale) : []),
      locale,
    ];

    let networkAvailable = false;
    const read = vi.spyOn(connector.backend, 'read').mockImplementation((language, namespace, callback) => {
      if (language !== locale || namespace !== 'translation') throw new Error('Unexpected locale request');
      if (!networkAvailable) callback(new Error('Synthetic network outage'), null);
      else callback(null, { misc: { dbu_voice_patient_call: '{number}-raqamli talon, {cabinet}-xonaga oʻting' } });
    });
    const speak = vi.fn((utterance: { onstart?: () => void }) => utterance.onstart?.());
    vi.stubGlobal('speechSynthesis', { getVoices: () => [{ lang: 'uz-UZ' }], speak, cancel: vi.fn() });
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} });

    try {
      const { push } = await renderBoard({}, {
        sound_enabled: true, voice_announcements: true, voice_language: 'uz', volume_level: 50,
      });
      await act(async () => {});
      push({ type: 'patient_call', data: {
        event_id: 'outage-call', issued_at: new Date().toISOString(),
        queue_number: 21, cabinet: '701', expires_at: new Date(Date.now() + 5000).toISOString(),
      } });
      expect(screen.getByText(/№\s*21/)).toBeInTheDocument();
      expect(i18n.hasResourceBundle(locale, 'translation')).toBe(false);
      await waitFor(() => expect(speak).toHaveBeenCalledTimes(1));
      expect(speak).toHaveBeenNthCalledWith(1, expect.objectContaining({
        text: expect.stringMatching(/21-raqamli talon.*701/),
        lang: 'uz-UZ',
        volume: 0.5,
      }));

      networkAvailable = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
      await waitFor(() => expect(i18n.hasResourceBundle(locale, 'translation')).toBe(true));
      expect(speak).toHaveBeenCalledTimes(1);
      push({ type: 'patient_call', data: {
        event_id: 'recovered-call', issued_at: new Date().toISOString(),
        queue_number: 22, cabinet: '702', expires_at: new Date(Date.now() + 5000).toISOString(),
      } });
      await waitFor(() => expect(speak).toHaveBeenCalledTimes(2));
      expect(speak).toHaveBeenNthCalledWith(2, expect.objectContaining({ text: expect.stringMatching(/22-raqamli talon.*702/) }));
    } finally {
      read.mockRestore();
      i18n.removeResourceBundle(locale, 'translation');
      if (previousBundle) i18n.addResourceBundle(locale, 'translation', previousBundle);
      if (previousState === undefined) delete connector.state[stateKey];
      else connector.state[stateKey] = previousState;
      i18n.options.preload = previousPreload;
    }
  });

  it('voices the first live packet after a routine snapshot exactly once in the confirmed room', async () => {
    const { start, speak } = stubBoardAudio();
    const { push } = await renderBoard({}, {
      sound_enabled: true, voice_announcements: true, voice_language: 'uz', volume_level: 50,
    });
    const call = {
      event_id: 'synthetic-live-after-snapshot', issued_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 5000).toISOString(), queue_number: 6, cabinet: '207',
    };
    push({ type: 'queue_update', data: {} });
    await refreshSnapshot(push, { ...call, cabinet: '208' });
    expect(start).not.toHaveBeenCalled();
    push({ type: 'patient_call', data: call });
    push({ type: 'patient_call', data: call });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(start).toHaveBeenCalledTimes(1);
    expect(speak).toHaveBeenCalledTimes(1);
    expect(speak).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringMatching(/6.*208/) }));
    expect(screen.getByText('🚪 208')).toBeInTheDocument();
  });

  it('keeps a startup snapshot silent even when its event is redelivered after a refresh', async () => {
    const { start, speak } = stubBoardAudio();
    const { push } = await renderBoard({}, {
      sound_enabled: true, voice_announcements: true, voice_language: 'uz', volume_level: 50,
    }, false);
    const call = {
      event_id: 'synthetic-startup', issued_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 5000).toISOString(), queue_number: 6, cabinet: '207',
    };
    push({ type: 'initial_state', data: { current_call: call, queue_entries: [] } });
    push({ type: 'queue_update', data: {} });
    await refreshSnapshot(push, call);
    push({ type: 'patient_call', data: call });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(screen.getByText(/№\s*6/)).toBeInTheDocument();
    expect(start).not.toHaveBeenCalled();
    expect(speak).not.toHaveBeenCalled();
  });

  it('backs off unavailable call-state reads, restores the card silently and honors its original expiry', async () => {
    const { start, speak } = stubBoardAudio();
    const { push, requestSnapshot } = await renderBoard({}, {
      sound_enabled: true, voice_announcements: true, voice_language: 'uz', volume_level: 50,
    });
    const call = {
      event_id: 'synthetic-retry', issued_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 5000).toISOString(), queue_number: 6, cabinet: '207',
    };
    push({ type: 'patient_call', data: call });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    push({ type: 'queue_update', data: {} });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    const unavailable = { type: 'initial_state', data: {
      current_call: null, call_state_available: false, queue_entries: [],
    } };
    push(unavailable);
    expect(screen.queryByText(/№\s*6/)).not.toBeInTheDocument();
    expect(screen.getByText(i18n.t('misc.dbu_call_unavailable'))).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(requestSnapshot).toHaveBeenCalledTimes(2);
    push(unavailable);
    await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
    expect(requestSnapshot).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    expect(requestSnapshot).toHaveBeenCalledTimes(3);
    push({ type: 'initial_state', data: { current_call: call, call_state_available: true, queue_entries: [] } });
    expect(screen.getByText(/№\s*6/)).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
    expect(screen.queryByText(/№\s*6/)).not.toBeInTheDocument();
    expect(start).toHaveBeenCalledTimes(1);
    expect(speak).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(requestSnapshot).toHaveBeenCalledTimes(3);
  });

  it('accepts a newer live call while waiting to retry a failed call-store read', async () => {
    const { start, speak } = stubBoardAudio();
    const { push, requestSnapshot } = await renderBoard({}, {
      sound_enabled: true, voice_announcements: true, voice_language: 'uz', volume_level: 50,
    });
    push({ type: 'queue_update', data: {} });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    push({ type: 'initial_state', data: { current_call: null, call_state_available: false, queue_entries: [] } });
    push({ type: 'patient_call', data: {
      event_id: 'synthetic-after-failure', issued_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 5000).toISOString(), queue_number: 7, cabinet: '208',
    } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect(screen.getByText(/№\s*7/)).toBeInTheDocument();
    expect(requestSnapshot).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(speak).toHaveBeenCalledTimes(1);
  });

  it('defers speech without repeating the chime when a refresh interrupts the same call', async () => {
    const { start, speak } = stubBoardAudio();
    const { push } = await renderBoard({}, {
      sound_enabled: true, voice_announcements: true, voice_language: 'uz', volume_level: 50,
    });
    const call = {
      event_id: 'synthetic-chime', issued_at: new Date().toISOString(), expires_at: new Date(Date.now() + 30000).toISOString(),
      queue_id: 1, queue_entry_id: 11, queue_number: 11, cabinet: '207',
    };
    push({ type: 'patient_call', data: call });
    expect(start).toHaveBeenCalledTimes(1);
    push({ type: 'queue_update', data: {} });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(speak).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    push({ type: 'initial_state', data: { current_call: { ...call }, queue_entries: [], last_update: new Date().toISOString() } });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(start).toHaveBeenCalledTimes(1);
    expect(speak).toHaveBeenCalledTimes(1);
    expect(speak).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringMatching(/11.*207/) }));
  });

  it('honors the mute button even if autoplay suspended the chime', async () => {
    const { resume, speak } = stubBoardAudio('suspended');
    const { push } = await renderBoard({}, {
      sound_enabled: true, voice_announcements: true, voice_language: 'uz', volume_level: 50,
    });
    push({ type: 'patient_call', data: { queue_number: 11, cabinet: '207' } });
    expect(speak).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: /выключить звук|disable sound/i }));
    expect(resume).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /включить звук|enable sound/i })).toBeInTheDocument();
    push({ type: 'patient_call', data: { queue_number: 12, cabinet: '208' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(speak).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('uses the saved audio profile for T007 before the next poll (manual mute: %s)', async (mute) => {
    const { start, speak } = stubBoardAudio();
    const { push } = await renderBoard({}, {
      sound_enabled: true, voice_announcements: true, voice_language: 'ru', volume_level: 80,
    });
    if (mute) await userEvent.click(screen.getByRole('button', { name: /выключить звук|disable sound/i }));
    const reply = vi.fn();
    push({ type: 'display_test', data: {
      test_id: 'synthetic-settings', test_type: 'call', queue_number: 'T007', cabinet: '207',
      expires_at: new Date(Date.now() + 5000).toISOString(),
      audio_profile: { sound_enabled: true, voice_announcements: true, voice_language: 'uz', volume_level: 25 },
    } }, reply);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(reply).toHaveBeenCalledWith({
      test_id: 'synthetic-settings', status: 'displayed', audio_status: mute ? 'disabled' : 'started',
    });
    expect(start).toHaveBeenCalledTimes(mute ? 0 : 1);
    expect(speak).toHaveBeenCalledTimes(mute ? 0 : 1);
    if (!mute) expect(speak).toHaveBeenCalledWith(expect.objectContaining({
      text: expect.stringMatching(/T007-raqamli talon.*207/), lang: 'uz-UZ', volume: 0.25,
    }));
  });

  it('acknowledges a visibly rendered test and yields to an active clinical call', async () => {
    const { push } = await renderBoard({}, { sound_enabled: false });
    const reply = vi.fn();
    const makeTest = (id: string) => ({
      type: 'display_test',
      data: {
        test_id: id, test_type: 'call', queue_number: 'T007', cabinet: '101',
        expires_at: new Date(Date.now() + 5000).toISOString(),
      },
    });
    push(makeTest('test-one'), reply);
    expect(screen.getByTestId('display-board-test')).toHaveTextContent('T007');
    await act(async () => { await vi.advanceTimersByTimeAsync(40); });
    expect(reply).toHaveBeenCalledWith({ test_id: 'test-one', status: 'displayed', audio_status: 'disabled' });

    push({ type: 'patient_call', data: { queue_number: 9, cabinet: '702' } });
    expect(screen.queryByTestId('display-board-test')).not.toBeInTheDocument();
    push(makeTest('test-two'), reply);
    expect(reply).toHaveBeenCalledWith({ test_id: 'test-two', status: 'busy' });
    expect(screen.getByText(/№\s*9/)).toBeInTheDocument();
  });

  it.each(['idle', 'busy', 'expired'])('holds T007 until the refreshed call state is known (%s)', async (outcome) => {
    const { push } = await renderBoard({}, { sound_enabled: false });
    const reply = vi.fn();
    push({ type: 'queue_update', data: {} });
    push({ type: 'display_test', data: {
      test_id: 'synthetic-deferred', test_type: 'call', queue_number: 'T007', cabinet: '208',
      expires_at: new Date(Date.now() + (outcome === 'expired' ? 300 : 5000)).toISOString(),
    } }, reply);
    expect(screen.queryByTestId('display-board-test')).not.toBeInTheDocument();
    expect(reply).not.toHaveBeenCalled();
    await refreshSnapshot(push, outcome === 'busy' ? { queue_number: 6, cabinet: '208' } : null);
    await act(async () => { await vi.advanceTimersByTimeAsync(40); });
    if (outcome === 'idle') {
      expect(screen.getByTestId('display-board-test')).toHaveTextContent(/T007.*208/);
      expect(reply).toHaveBeenCalledWith({ test_id: 'synthetic-deferred', status: 'displayed', audio_status: 'disabled' });
      expect(reply).toHaveBeenCalledTimes(1);
    } else {
      expect(screen.queryByTestId('display-board-test')).not.toBeInTheDocument();
      if (outcome === 'busy') {
        expect(screen.getByText(/№\s*6/)).toBeInTheDocument();
        expect(reply).toHaveBeenCalledWith({ test_id: 'synthetic-deferred', status: 'busy' });
      } else {
        expect(reply).not.toHaveBeenCalled();
      }
    }
  });

  it('does not replay a display test or duplicate its acknowledgement after a queue refresh', async () => {
    const { push } = await renderBoard({}, { sound_enabled: false });
    const reply = vi.fn();
    push({ type: 'display_test', data: { test_id: 'synthetic-refresh-test', test_type: 'call',
      queue_number: 'T009', cabinet: '506', expires_at: new Date(Date.now() + 5000).toISOString() } }, reply);
    await act(async () => { await vi.advanceTimersByTimeAsync(40); });
    expect(reply).toHaveBeenCalledTimes(1);
    push({ type: 'queue_update', data: { queue_id: 1, queue_entries: [] } });
    await refreshSnapshot(push, null);
    await act(async () => { await vi.advanceTimersByTimeAsync(40); });
    expect(screen.getByTestId('display-board-test')).toHaveTextContent('T009');
    expect(reply).toHaveBeenCalledTimes(1);
    push({ type: 'queue_update', data: { queue_id: 1, queue_entries: [] } });
    await refreshSnapshot(push, { event_id: 'synthetic-clinical-call', queue_id: 1, queue_entry_id: 11,
      queue_number: 11, cabinet: '507', expires_at: new Date(Date.now() + 5000).toISOString() });
    expect(screen.queryByTestId('display-board-test')).not.toBeInTheDocument();
    expect(screen.getByText(/№\s*11/)).toBeInTheDocument();
    expect(reply).toHaveBeenLastCalledWith({ test_id: 'synthetic-refresh-test', status: 'busy' });
  });

  // DISPLAYANNOUNCE-FE-001: each announcement lives its requested
  // display_duration window, independently of newer events.
  it('removes an announcement when its display_duration passes', async () => {
    const { push } = await renderBoard();

    push({
      type: 'announcement',
      display_duration: 5,
      data: { text: 'Synthetic warning', announcement_type: 'warning', created_at: 'a1' },
    });
    push({
      type: 'announcement',
      data: { text: 'Synthetic info', announcement_type: 'info', created_at: 'a2', display_duration: 60 },
    });

    expect(screen.getByText(/Synthetic warning/)).toBeInTheDocument();
    expect(screen.getByText(/Synthetic info/)).toBeInTheDocument();

    act(() => { vi.advanceTimersByTime(5000); });
    expect(screen.queryByText(/Synthetic warning/)).not.toBeInTheDocument();
    // The second notice keeps its own independent timer.
    expect(screen.getByText(/Synthetic info/)).toBeInTheDocument();
  });

  // DISPLAYERROR-FE-001: a backend failure snapshot is a visible error,
  // never a live-looking empty board; last good rows are kept.
  it('shows a visible error banner on an error snapshot and keeps last good rows', async () => {
    const { push, requestSnapshot } = await renderBoard();

    push({
      type: 'initial_state',
      data: {
        queue_entries: [
          { id: 1, number: 7, patient_name: 'Synthetic Patient 7', status: 'waiting', created_at: '2026-05-23T08:00:00' },
        ],
        current_call: null,
        announcements: [],
      },
    });
    expect(await screen.findByText('7')).toBeInTheDocument();

    push({
      type: 'initial_state',
      data: { queue_entries: [], current_call: null, announcements: [], error: 'Ошибка загрузки данных' },
    });

    expect(screen.getByTestId('dbu-snapshot-error')).toBeInTheDocument();
    // Last good rows are retained, not wiped into a fake empty board.
    expect(screen.getByText('7')).toBeInTheDocument();

    // A successful requested snapshot clears the error banner (positive control).
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(requestSnapshot).toHaveBeenCalledTimes(1);
    push({
      type: 'initial_state',
      data: { queue_entries: [], current_call: null, announcements: [] },
    });
    expect(screen.queryByTestId('dbu-snapshot-error')).not.toBeInTheDocument();
  });

  // DISPLAYAUDIO-FE-001: an explicit soundInitial=false applies on the
  // first render and the manual mute survives the periodic stats refresh.
  it('honors soundInitial=false and keeps the manual mute across refreshes', async () => {
    const { push } = await renderBoard({ soundInitial: false });

    // The sound toggle starts muted (VolumeX icon): aria-label is the
    // "turn sound ON" title when currently muted.
    const soundButton = () =>
      screen.queryByRole('button', { name: /включить звук|enable sound/i });
    expect(soundButton()).not.toBeNull();

    // Manual unmute, then a REST refresh arrives with sound_default=true —
    // the session override must survive the poll.
    await userEvent.click(soundButton()!);
    expect(screen.queryByRole('button', { name: /включить звук|enable sound/i })).toBeNull();

    push({ type: 'initial_state', data: { queue_entries: [], current_call: null, announcements: [] } });
    const before = apiMock.api.get.mock.calls.length;
    act(() => { vi.advanceTimersByTime(61000); });
    expect(apiMock.api.get.mock.calls.length).toBeGreaterThan(before);
    // Still unmuted — the poll did not reset the manual choice.
    expect(screen.queryByRole('button', { name: /включить звук|enable sound/i })).toBeNull();
  });
});
