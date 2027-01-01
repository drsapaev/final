/** Test-only diagnostic: implicit Doctor QR must not use an unverified date. */
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '../../../../contexts/ThemeContext';
import { getLocalDateString } from '../../../../utils/dateUtils';
import QueueView from '../QueueView';

const mock = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), confirm: vi.fn() }));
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

const fallbackDay = '2026-12-24';
const clinicDay = '2026-12-25';
const explicitDay = '2026-12-23';
const doctors = [
  { id: 7, full_name: 'SYNTHETIC-DOCTOR-A', specialty: 'cardiology' },
  { id: 8, full_name: 'SYNTHETIC-DOCTOR-B', specialty: 'cardiology' },
];
let failedDoctor: number | null;
let reportedClinicDay: string;
const qrButton = () => screen.getByRole('button', { name: 'misc.mqm_doctor_qr' });
const dateInput = () => screen.getByLabelText('misc.mqm_aria_queue_date');
const loadError = () => screen.findByText(/mqm_queue_load_failed/);

function Harness({ search }: { search: string }) {
  const [params, setParams] = useState(() => new URLSearchParams(search));
  return (
    <ThemeProvider>
      <QueueView
        searchParams={params}
        setSearchParams={setParams}
        loadAppointments={vi.fn()}
        getSpacing={() => '8px'}
        getFontSize={() => '16px'}
        getColor={() => '#111'}
        language="ru"
        theme="light"
        doctors={doctors}
      />
    </ThemeProvider>
  );
}

function queueId(day: string, doctor: number) {
  return (day === clinicDay ? 800 : 700) + doctor;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  // In this UTC+06 clinic it is already 25 December, while the application's
  // real UTC+05 bootstrap helper still evaluates to the 24th.
  vi.setSystemTime(new Date('2026-12-24T18:30:00Z'));
  expect(getLocalDateString()).toBe(fallbackDay);
  failedDoctor = null;
  reportedClinicDay = clinicDay;
  mock.get.mockReset();
  mock.post.mockReset();
  mock.post.mockRejectedValue(new Error('SYNTHETIC mock: no external POST'));
  mock.confirm.mockReset();
  mock.get.mockImplementation(async (
    url: string,
    options?: { params?: { day?: string; specialist_id?: string; target_date?: string } },
  ) => {
    if (url === '/queue/available-specialists') return { data: doctors };
    if (url === '/registrar/reception') {
      const doctor = Number(options?.params?.specialist_id);
      const day = options?.params?.day;
      if (!day || ![7, 8].includes(doctor)) throw new Error('Invalid synthetic selection');
      if (doctor === failedDoctor) throw new Error('SYNTHETIC reception read failed');
      return {
        data: {
          clinic_date: reportedClinicDay,
          queues: [{
            id: queueId(day, doctor), tag: 'A1', cabinet: '11',
            opened_at: null, active: true, can_call_next: day === reportedClinicDay,
          }],
        },
      };
    }
    if (url === '/registrar/queues/today') {
      const day = options?.params?.target_date;
      if (!day) throw new Error('Missing target date');
      return {
        data: {
          date: day,
          queues: [{
            queue_id: 2, specialist_id: 7,
            entries: doctors.map(doctor => ({
              id: queueId(day, doctor.id) + 900,
              daily_queue_id: queueId(day, doctor.id),
              queue_owner_kind: 'doctor', queue_owner_id: doctor.id,
              patient_name: 'SYNTHETIC-TICKET-' + doctor.id,
              number: 5, status: 'waiting',
            })),
          }],
        },
      };
    }
    throw new Error('Unexpected API request: ' + url);
  });
});

afterEach(() => { cleanup(); vi.useRealTimers(); });

async function clickQr() {
  await act(async () => { fireEvent.click(qrButton()); });
}

async function recoverAndVerify(doctorId: number) {
  failedDoctor = null;
  reportedClinicDay = clinicDay;
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'misc.mqm_refresh_queue' }));
  });
  await waitFor(() => expect(dateInput()).toHaveValue(clinicDay));
  await waitFor(() => expect(qrButton()).toBeEnabled());
  await screen.findByText('SYNTHETIC-TICKET-' + doctorId);
  expect(screen.queryByText(/mqm_queue_load_failed/)).toBeNull();
  await clickQr();
  expect(mock.post).toHaveBeenCalledTimes(1);
  expect(mock.post).toHaveBeenCalledWith('/queue/admin/qr-tokens/generate', {
    specialist_id: doctorId, department: 'cardiology', target_date: clinicDay, expires_hours: 24,
  });
}

describe('implicit registrar Doctor QR date requires a current server confirmation', () => {
  it('does not issue a QR using the fallback day when the first reception read fails', async () => {
    failedDoctor = 7;
    render(<Harness search="doctor=7" />);
    await loadError();
    expect(dateInput()).toHaveValue(fallbackDay);

    expect.soft(qrButton()).toBeDisabled();
    await clickQr();
    expect(mock.post).not.toHaveBeenCalled();
    await recoverAndVerify(7);
  });

  it('does not issue a QR for a different doctor after that doctor’s reception read fails', async () => {
    render(<Harness search="doctor=7" />);
    await screen.findByText('SYNTHETIC-TICKET-7');
    await waitFor(() => expect(dateInput()).toHaveValue(clinicDay));
    await waitFor(() => expect(qrButton()).toBeEnabled());

    failedDoctor = 8;
    fireEvent.click(screen.getByRole('button', { name: 'misc.mqm_select_doctor' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('option', { name: /SYNTHETIC-DOCTOR-B/ }));
    });
    await loadError();
    expect(dateInput()).toHaveValue(clinicDay);
    expect(screen.queryByText('SYNTHETIC-TICKET-7')).toBeNull();

    expect.soft(qrButton()).toBeDisabled();
    await clickQr();
    expect(mock.post).not.toHaveBeenCalled();
    await recoverAndVerify(8);
  });

  it('does not issue an implicit Doctor QR when a successful reception response disagrees with the selected day', async () => {
    render(<Harness search="doctor=7" />);
    await screen.findByText('SYNTHETIC-TICKET-7');
    await waitFor(() => expect(dateInput()).toHaveValue(clinicDay));
    await waitFor(() => expect(qrButton()).toBeEnabled());

    reportedClinicDay = fallbackDay;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'misc.mqm_refresh_queue' }));
    });
    expect(dateInput()).toHaveValue(clinicDay);
    expect(qrButton()).toBeDisabled();
    expect(screen.queryByText(/mqm_queue_load_failed/)).toBeNull();
    await clickQr();
    expect(mock.post).not.toHaveBeenCalled();
    await recoverAndVerify(7);
  });

  it('preserves the existing explicit URL-date QR path when the reception read fails', async () => {
    failedDoctor = 7;
    render(<Harness search={'doctor=7&date=' + explicitDay} />);
    await loadError();
    expect(dateInput()).toHaveValue(explicitDay);
    expect(qrButton()).toBeEnabled();
    await clickQr();
    // This is only the mock function; a rejected synthetic response prevents
    // creating a QR or making any external request.
    expect(mock.post).toHaveBeenCalledWith('/queue/admin/qr-tokens/generate', {
      specialist_id: 7, department: 'cardiology', target_date: explicitDay, expires_hours: 24,
    });
  });
});
