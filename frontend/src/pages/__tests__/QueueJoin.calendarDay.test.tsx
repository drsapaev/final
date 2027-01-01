import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const queueApi = vi.hoisted(() => ({
  fetchQrTokenInfo: vi.fn(),
  startQueueJoinSession: vi.fn(),
  completeQueueJoinSession: vi.fn(),
  probeQueueJoinSession: vi.fn(),
}));
const directionApi = vi.hoisted(() => ({ startPublicDirectionSession: vi.fn() }));
vi.mock('../../api/queue', () => queueApi);
vi.mock('../../api/queueDirections', () => directionApi);

import QueueJoin from '../QueueJoin';

const nativeLocaleDate = Date.prototype.toLocaleDateString;
const day = '2026-02-21';
const correctDate = /21 февраля 2026/;
const shiftedDate = /20 февраля 2026/;

// Model only the browser's missing-default-timeZone behavior using native Intl.
// Do not override an explicit zone chosen by the implementation, or the system clock.
function useBrowserDateZone(zone: 'America/Los_Angeles' | 'UTC') {
  vi.spyOn(Date.prototype, 'toLocaleDateString').mockImplementation(function (this: Date, locales, options) {
    return nativeLocaleDate.call(this, locales, { ...options, timeZone: options?.timeZone ?? zone });
  });
}

function renderQueueJoin() {
  return render(
    <MemoryRouter initialEntries={['/queue/join/synthetic-calendar-day']}>
      <Routes>
        <Route path="/queue/join/:token" element={<QueueJoin />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('QueueJoin preserves server calendar dates across browser time zones', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it.each([
    { zone: 'UTC', waiting: true },
    { zone: 'UTC', waiting: false },
    { zone: 'America/Los_Angeles', waiting: true },
    { zone: 'America/Los_Angeles', waiting: false },
  ] as const)('keeps February 21 in $zone (waiting=$waiting)', async ({ zone, waiting }) => {
    useBrowserDateZone(zone);
    const queueInfo = {
      is_clinic_wide: !waiting,
      queue_active: true,
      allowed: !waiting,
      status: waiting ? 'before_start_time' : 'available',
      message: 'Synthetic queue status',
      queue_length: 2,
      department_name: 'Синтетическая очередь',
      specialist_name: 'Синтетический специалист',
      target_date: day,
      start_time: '08:00',
      selectable_specialists: [{ id: 1, specialty: 'cardiology', specialty_display: 'Кардиолог' }],
    };
    queueApi.fetchQrTokenInfo.mockResolvedValue(queueInfo);
    queueApi.startQueueJoinSession.mockResolvedValue({
      session_token: 'synthetic-calendar-session',
      queue_info: queueInfo,
    });

    renderQueueJoin();
    if (waiting) {
      await screen.findByRole('heading', { name: /очередь скоро откроется/i });
      expect(screen.getByText('День приёма')).toBeInTheDocument();
      expect(queueApi.startQueueJoinSession).not.toHaveBeenCalled();
    } else {
      await screen.findByRole('button', { name: /продолжить/i });
      expect(screen.getByText(/День приёма:/)).toBeInTheDocument();
      expect(queueApi.startQueueJoinSession).toHaveBeenCalledTimes(1);
    }
    expect(queueApi.fetchQrTokenInfo).toHaveBeenCalledTimes(1);
    expect(queueApi.completeQueueJoinSession).not.toHaveBeenCalled();
    expect(queueApi.probeQueueJoinSession).not.toHaveBeenCalled();
    expect(directionApi.startPublicDirectionSession).not.toHaveBeenCalled();
    expect(screen.queryByText(correctDate)).toBeInTheDocument();
    expect(screen.queryByText(shiftedDate)).not.toBeInTheDocument();
  });

  it.each([true, false] as const)('does not label an absent server calendar day as today (waiting=%s)', async (waiting) => {
    useBrowserDateZone('America/Los_Angeles');
    // The server omits target_date entirely. Neither host nor clinic clocks
    // establish which day this QR represents, so the UI must not invent one.
    const queueInfo = {
      is_clinic_wide: !waiting,
      queue_active: true,
      allowed: !waiting,
      status: waiting ? 'before_start_time' : 'available',
      message: 'Synthetic queue status',
      queue_length: 2,
      department_name: 'Синтетическая очередь',
      specialist_name: 'Синтетический специалист',
      start_time: '08:00',
      selectable_specialists: [{ id: 1, specialty: 'cardiology', specialty_display: 'Кардиолог' }],
    };
    queueApi.fetchQrTokenInfo.mockResolvedValue(queueInfo);
    queueApi.startQueueJoinSession.mockResolvedValue({
      session_token: 'synthetic-calendar-session',
      queue_info: queueInfo,
    });

    const { container } = renderQueueJoin();
    if (waiting) {
      await screen.findByRole('heading', { name: /очередь скоро откроется/i });
      expect(queueApi.startQueueJoinSession).not.toHaveBeenCalled();
    } else {
      await screen.findByRole('button', { name: /продолжить/i });
      expect(queueApi.startQueueJoinSession).toHaveBeenCalledTimes(1);
    }
    expect(screen.getByText('Синтетическая очередь')).toBeInTheDocument();
    expect(queueApi.fetchQrTokenInfo).toHaveBeenCalledTimes(1);
    expect(queueApi.completeQueueJoinSession).not.toHaveBeenCalled();
    expect(queueApi.probeQueueJoinSession).not.toHaveBeenCalled();
    expect(directionApi.startPublicDirectionSession).not.toHaveBeenCalled();
    // Allow an explicit unknown label or an omitted appointment-day row, but
    // never a guessed date, relative day, or invalid-date string.
    expect(container).not.toHaveTextContent(/\bInvalid Date\b|Сегодня|\d{1,2} (?:января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря) \d{4}|\d{2}\.\d{2}\.\d{4}/i);
  });
});
