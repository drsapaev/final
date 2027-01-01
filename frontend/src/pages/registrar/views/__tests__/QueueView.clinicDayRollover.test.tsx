/** Clinic-day rollover through the actual registrar QueueView and queue manager.
 * Synthetic clock / API only. No real queue, writes or browser services.
 */
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '../../../../contexts/ThemeContext';
import { getLocalDateString } from '../../../../utils/dateUtils';
import QueueView from '../QueueView';

const mock = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  confirm: vi.fn(),
  setSearchParams: vi.fn(),
}));

vi.mock('../../../../api/client', () => ({ api: mock }));
vi.mock('../../../../hooks/useQueueWebSocket', () => ({
  useQueueWebSocket: () => ({ state: 'disconnected' }),
}));
vi.mock('../../../../components/common/ConfirmDialog', () => ({
  useConfirm: () => [mock.confirm, null],
}));
vi.mock('../../../../i18n/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
const previousDay = '2026-12-24';
const clinicNextDay = '2026-12-25';
let clinicTimeZone: string;
let reportedClinicDay: string | null;
let deferReception: boolean;
let releaseReception: (() => void) | undefined;
const doctors = [{ id: 7, full_name: 'SYNTHETIC-DOCTOR', specialty: 'cardiology' }];
const dateInput = () => screen.getByLabelText('misc.mqm_aria_queue_date');
const callNext = () => screen.getByRole('button', { name: 'misc.mqm_call' });
const openReception = () => screen.getByRole('button', { name: 'misc.mqm_open_reception' });

function clinicDay(): string {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: clinicTimeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(value => value.type === type)!.value;
  return [part('year'), part('month'), part('day')].join('-');
}

function syntheticQueue(day: string, doctorId = 7) {
  if (day !== previousDay && day !== clinicNextDay) {
    throw new Error('Unexpected synthetic queue date: ' + day);
  }
  const isPrevious = day === previousDay;
  const otherDoctor = doctorId === 8;
  const id = (isPrevious ? 701 : 702) + (otherDoctor ? 100 : 0);
  return {
    summary: {
      id, tag: 'A1', cabinet: otherDoctor ? '12' : '11', opened_at: null, active: true,
      can_call_next: day === (reportedClinicDay ?? clinicDay()),
    },
    entry: {
      id: (isPrevious ? 31 : 32) + (otherDoctor ? 100 : 0),
      daily_queue_id: id,
      queue_owner_kind: 'doctor', queue_owner_id: doctorId,
      patient_name: (isPrevious ? 'SYNTHETIC-PREVIOUS-DAY' : 'SYNTHETIC-CLINIC-NEXT-DAY')
        + (otherDoctor ? '-DOCTOR-B' : ''),
      number: 5,
      status: 'waiting',
    },
  };
}

function queueView(
  searchParams: URLSearchParams,
  onSearchParams: (params: URLSearchParams) => void = mock.setSearchParams,
  doctorOptions = doctors,
) {
  return (
    <ThemeProvider>
      <QueueView
        searchParams={searchParams}
        setSearchParams={onSearchParams}
        loadAppointments={vi.fn()}
        getSpacing={() => '8px'}
        getFontSize={() => '16px'}
        getColor={() => '#111'}
        language="ru"
        theme="light"
        doctors={doctorOptions}
      />
    </ThemeProvider>
  );
}

function renderQueue(searchParams: URLSearchParams) {
  return render(queueView(searchParams));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  // The actual local-date helper has a fixed Asia/Tashkent fallback
  // (UTC+05); this clinic is configured UTC+06.
  clinicTimeZone = 'Asia/Dhaka';
  reportedClinicDay = null;
  deferReception = false;
  releaseReception = undefined;
  // Clinic 23:59:30; fixed fallback 22:59:30.
  vi.setSystemTime(new Date('2026-12-24T17:59:30Z'));
  mock.get.mockReset();
  mock.post.mockReset();
  mock.confirm.mockReset();
  mock.setSearchParams.mockReset();
  mock.get.mockImplementation(async (
    url: string, options?: { params?: { day?: string; target_date?: string } },
  ) => {
    if (url === '/queue/available-specialists') return { data: doctors };
    if (url === '/registrar/reception') {
      const day = options?.params?.day;
      if (!day) throw new Error('Missing target day');
      const response = {
        data: { clinic_date: reportedClinicDay ?? clinicDay(), queues: [syntheticQueue(day).summary] },
      };
      if (deferReception) {
        deferReception = false;
        return new Promise(resolve => {
          releaseReception = () => resolve(response);
        });
      }
      return response;
    }
    if (url === '/registrar/queues/today') {
      const day = options?.params?.target_date;
      if (!day) throw new Error('Missing requested date');
      return {
        data: {
          date: day,
          queues: [{ queue_id: 2, specialist_id: 7, is_open: true, entries: [syntheticQueue(day).entry] }],
        },
      };
    }
    throw new Error('Unexpected API request: ' + url);
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function crossClinicMidnight() {
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(getLocalDateString()).toBe(previousDay);
  expect(clinicDay()).toBe(clinicNextDay);
}

describe('registrar clinic calendar follows the server only for implicit today', () => {
  it('follows the clinic rollover through the ordinary polling path without writing a URL date', async () => {
    const params = new URLSearchParams('doctor=7');
    renderQueue(params);
    await screen.findByText('SYNTHETIC-PREVIOUS-DAY');
    expect(dateInput()).toHaveValue(previousDay);
    expect(callNext()).toBeEnabled();

    const callsBefore = mock.get.mock.calls.length;
    await crossClinicMidnight();

    const after = mock.get.mock.calls.slice(callsBefore);
    expect(after).toContainEqual(['/registrar/reception', { params: { day: clinicNextDay, specialist_id: '7' } }]);
    expect(after).toContainEqual(['/registrar/queues/today', { params: { target_date: clinicNextDay } }]);
    expect(dateInput()).toHaveValue(clinicNextDay);
    expect(screen.getByText('SYNTHETIC-CLINIC-NEXT-DAY')).toBeInTheDocument();
    expect(screen.queryByText('SYNTHETIC-PREVIOUS-DAY')).toBeNull();
    expect(callNext()).toBeEnabled();
    expect(params.has('date')).toBe(false);
    expect(mock.setSearchParams).not.toHaveBeenCalled();
    expect(mock.post).not.toHaveBeenCalled();

    // A stale clinic-date response must neither undo the verified day nor
    // enable current-day commands.
    reportedClinicDay = previousDay;
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(dateInput()).toHaveValue(clinicNextDay);
    expect(callNext()).toBeDisabled();
    expect(openReception()).toBeDisabled();
    reportedClinicDay = null;
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(dateInput()).toHaveValue(clinicNextDay);
    expect(callNext()).toBeEnabled();
    expect(mock.post).not.toHaveBeenCalled();
  });

  it('does not let a delayed pre-midnight reception response replace the new-day queue', async () => {
    renderQueue(new URLSearchParams('doctor=7'));
    await screen.findByText('SYNTHETIC-PREVIOUS-DAY');

    deferReception = true;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'misc.mqm_refresh_queue' }));
    });
    expect(releaseReception).toBeTypeOf('function');
    await crossClinicMidnight();
    expect(dateInput()).toHaveValue(clinicNextDay);
    expect(screen.getByText('SYNTHETIC-CLINIC-NEXT-DAY')).toBeInTheDocument();

    await act(async () => { releaseReception!(); });
    expect(dateInput()).toHaveValue(clinicNextDay);
    expect(screen.getByText('SYNTHETIC-CLINIC-NEXT-DAY')).toBeInTheDocument();
    expect(screen.queryByText('SYNTHETIC-PREVIOUS-DAY')).toBeNull();
    expect(callNext()).toBeEnabled();
    expect(mock.post).not.toHaveBeenCalled();
  });

  it('adopts the actual clinic day when the fixed local fallback is already tomorrow', async () => {
    clinicTimeZone = 'Asia/Dubai';
    vi.setSystemTime(new Date('2026-12-24T19:30:00Z'));
    expect(getLocalDateString()).toBe(clinicNextDay);
    expect(clinicDay()).toBe(previousDay);

    renderQueue(new URLSearchParams('doctor=7'));
    await screen.findByText('SYNTHETIC-PREVIOUS-DAY');
    expect(dateInput()).toHaveValue(previousDay);
    expect(callNext()).toBeEnabled();
    expect(mock.setSearchParams).not.toHaveBeenCalled();
    expect(mock.post).not.toHaveBeenCalled();
  });

  it('keeps a real URL-selected day as history after midnight and disables current-day commands', async () => {
    const params = new URLSearchParams('doctor=7&date=' + previousDay);
    renderQueue(params);
    await screen.findByText('SYNTHETIC-PREVIOUS-DAY');
    expect(dateInput()).toHaveValue(previousDay);
    expect(callNext()).toBeEnabled();

    const callsBefore = mock.get.mock.calls.length;
    await crossClinicMidnight();

    const after = mock.get.mock.calls.slice(callsBefore);
    expect(after).toContainEqual(['/registrar/reception', { params: { day: previousDay, specialist_id: '7' } }]);
    expect(after).not.toContainEqual(['/registrar/queues/today', { params: { target_date: clinicNextDay } }]);
    expect(dateInput()).toHaveValue(previousDay);
    expect(screen.getByText('SYNTHETIC-PREVIOUS-DAY')).toBeInTheDocument();
    expect(screen.queryByText('SYNTHETIC-CLINIC-NEXT-DAY')).toBeNull();
    expect(callNext()).toBeDisabled();
    expect(openReception()).toBeDisabled();
    expect(params.get('date')).toBe(previousDay);
    expect(mock.setSearchParams).not.toHaveBeenCalled();
    expect(mock.post).not.toHaveBeenCalled();
  });
  it('retains an explicit historical date and distinct physical queues when switching doctors after clinic midnight', async () => {
    const doctorOptions = [
      ...doctors,
      { id: 8, full_name: 'SYNTHETIC-DOCTOR-B', specialty: 'cardiology' },
    ];
    mock.get.mockImplementation(async (
      url: string,
      options?: { params?: { day?: string; target_date?: string; specialist_id?: string } },
    ) => {
      if (url === '/queue/available-specialists') return { data: doctorOptions };
      if (url === '/registrar/reception') {
        const day = options?.params?.day;
        const doctor = Number(options?.params?.specialist_id);
        if (!day || ![7, 8].includes(doctor)) throw new Error('Invalid synthetic selection');
        return {
          data: { clinic_date: clinicDay(), queues: [syntheticQueue(day, doctor).summary] },
        };
      }
      if (url === '/registrar/queues/today') {
        const day = options?.params?.target_date;
        if (!day) throw new Error('Missing historical date');
        // Deliberately one specialty bucket and identical ticket numbers,
        // distinct stable physical queue IDs and authoritative owners.
        return {
          data: {
            date: day,
            queues: [{
              queue_id: 2, specialist_id: 7, is_open: true,
              entries: [syntheticQueue(day, 7).entry, syntheticQueue(day, 8).entry],
            }],
          },
        };
      }
      throw new Error('Unexpected synthetic API request: ' + url);
    });

    function HistoryHarness() {
      const [params, setParams] = useState(
        () => new URLSearchParams('doctor=7&date=' + previousDay),
      );
      return queueView(params, (next: URLSearchParams) => {
        mock.setSearchParams(next);
        setParams(next);
      }, doctorOptions);
    }

    render(<HistoryHarness />);
    await screen.findByText('SYNTHETIC-PREVIOUS-DAY');
    expect(screen.queryByText('SYNTHETIC-PREVIOUS-DAY-DOCTOR-B')).toBeNull();
    await crossClinicMidnight();
    expect(dateInput()).toHaveValue(previousDay);
    expect(callNext()).toBeDisabled();
    expect(openReception()).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'misc.mqm_select_doctor' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('option', { name: /SYNTHETIC-DOCTOR-B/ }));
    });
    await screen.findByText('SYNTHETIC-PREVIOUS-DAY-DOCTOR-B');
    expect(screen.queryByText('SYNTHETIC-PREVIOUS-DAY')).toBeNull();
    expect(dateInput()).toHaveValue(previousDay);
    expect(mock.get).toHaveBeenCalledWith('/registrar/reception', {
      params: { day: previousDay, specialist_id: '8' },
    });
    const updatedUrl = mock.setSearchParams.mock.lastCall?.[0] as URLSearchParams;
    expect(updatedUrl.get('doctor')).toBe('8');
    expect(updatedUrl.get('date')).toBe(previousDay);
    expect(callNext()).toBeDisabled();
    expect(openReception()).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'misc.mqm_select_doctor' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('option', { name: 'SYNTHETIC-DOCTOR • cardiology' }));
    });
    await screen.findByText('SYNTHETIC-PREVIOUS-DAY');
    expect(screen.queryByText('SYNTHETIC-PREVIOUS-DAY-DOCTOR-B')).toBeNull();
    expect(screen.queryByText('SYNTHETIC-CLINIC-NEXT-DAY')).toBeNull();
    expect(screen.queryByText('SYNTHETIC-CLINIC-NEXT-DAY-DOCTOR-B')).toBeNull();
    expect(dateInput()).toHaveValue(previousDay);
    expect(callNext()).toBeDisabled();
    expect(openReception()).toBeDisabled();
    expect(mock.post).not.toHaveBeenCalled();
  });

});
