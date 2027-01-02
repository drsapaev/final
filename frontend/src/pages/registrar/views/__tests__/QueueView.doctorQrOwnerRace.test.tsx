/** Doctor QR ownership and requested-date regressions. Deferred synthetic API, no real tokens or QR images. */
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '../../../../contexts/ThemeContext';
import QueueView from '../QueueView';

const mock = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), confirm: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn(),
}));
vi.mock('react-toastify', () => ({
  toast: { success: mock.success, error: mock.error, info: mock.info },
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
// Inspect what would be displayed, without generating a QR image.
vi.mock('qrcode.react', () => ({
  QRCodeSVG: ({ value }: { value: string }) =>
    <div data-testid="synthetic-qr-svg" data-qr-value={value} />,
}));

const day = '2026-12-25';
const historyDay = '2026-12-24';
const doctors = [
  { id: 7, full_name: 'SYNTHETIC-DOCTOR-A', specialty: 'cardiology' },
  { id: 8, full_name: 'SYNTHETIC-DOCTOR-B', specialty: 'cardiology' },
];
const pending = new Map<number, {
  resolve: (response: { data: Record<string, unknown> }) => void;
  reject: (error: Error) => void;
}>();
const qrButton = () => screen.getByRole('button', { name: 'misc.mqm_doctor_qr' });
const dateInput = () => screen.getByLabelText('misc.mqm_aria_queue_date');
const doctorSelect = () => screen.getByRole('button', { name: 'misc.mqm_select_doctor' });
const qrUrl = (id: number) => 'https://example.invalid/queue?token=SYNTHETIC-ONLY-' + id;
const qrImage = (id: number) => 'data:image/png;base64,' + btoa('synthetic-not-an-image-' + id);
const downloads: Array<{ name: string; href: string }> = [];
let deferImage = false;
let completeImage: (() => void) | undefined;

class SyntheticImage {
  onerror: (() => void) | null = null;
  set src(_value: string) {
    if (deferImage) completeImage = () => this.onerror?.();
    else this.onerror?.();
  }
}

function Harness() {
  const [params, setParams] = useState(() => new URLSearchParams('doctor=7'));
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

beforeEach(() => {
  // Vitest uses forks: set the worker process's timezone, not the clinic day.
  vi.stubEnv('TZ', 'America/Los_Angeles');
  vi.stubGlobal('Image', SyntheticImage);
  downloads.length = 0;
  deferImage = false;
  completeImage = undefined;
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push({ name: this.download, href: this.href });
  });
  mock.success.mockClear();
  mock.error.mockClear();
  mock.info.mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-25T08:00:00Z'));
  mock.get.mockReset();
  mock.post.mockReset();
  mock.confirm.mockReset();
  pending.clear();
  mock.get.mockImplementation(async (
    url: string, options?: { params?: { day?: string; specialist_id?: string; target_date?: string } },
  ) => {
    if (url === '/queue/available-specialists') return { data: doctors };
    if (url === '/registrar/reception') {
      const doctor = Number(options?.params?.specialist_id);
      if (![day, historyDay].includes(options?.params?.day ?? '') || ![7, 8].includes(doctor)) {
        throw new Error('Unexpected synthetic selection');
      }
      return {
        data: {
          clinic_date: day,
          queues: [{
            id: 700 + doctor, tag: 'A1', cabinet: '6', opened_at: null,
            active: true, can_call_next: true,
          }],
        },
      };
    }
    if (url === '/registrar/queues/today') {
      const requestedDay = options?.params?.target_date;
      if (![day, historyDay].includes(requestedDay ?? '')) throw new Error('Unexpected synthetic day');
      return {
        data: {
          date: requestedDay,
          queues: [{
            queue_id: 2, specialist_id: 7, is_open: true,
            entries: doctors.map(doctor => ({
              id: 900 + doctor.id, daily_queue_id: 700 + doctor.id,
              queue_owner_kind: 'doctor', queue_owner_id: doctor.id,
              patient_name: 'SYNTHETIC-TICKET-' + doctor.id, number: 1, status: 'waiting',
            })),
          }],
        },
      };
    }
    throw new Error('Unexpected synthetic GET: ' + url);
  });
  mock.post.mockImplementation((url: string, payload: { specialist_id: number; target_date: string }) => {
    // All writes are local deferred mock promises, never an actual request.
    if (
      url !== '/queue/admin/qr-tokens/generate' || payload.target_date !== day
      || ![7, 8].includes(payload.specialist_id) || pending.has(payload.specialist_id)
    ) throw new Error('Unexpected synthetic POST');
    return new Promise<{ data: Record<string, unknown> }>((resolve, reject) => {
      pending.set(payload.specialist_id, { resolve, reject });
    });
  });
});

afterEach(() => {
  cleanup();
  pending.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function waitForDoctor(id: number) {
  await screen.findByText('SYNTHETIC-TICKET-' + id);
  await waitFor(() => expect(qrButton()).toBeEnabled());
  expect(dateInput()).toHaveValue(day);
}

async function requestDoctorQr(id: number) {
  await act(async () => { fireEvent.click(qrButton()); });
  expect(pending.has(id)).toBe(true);
  expect(mock.post).toHaveBeenCalledWith('/queue/admin/qr-tokens/generate', {
    specialist_id: id, department: 'cardiology', target_date: day, expires_hours: 24,
  });
}

async function chooseDoctor(id: 7 | 8) {
  fireEvent.click(doctorSelect());
  await act(async () => {
    fireEvent.click(screen.getByRole('option', { name: 'SYNTHETIC-DOCTOR-' + (id === 7 ? 'A' : 'B') + ' • cardiology' }));
  });
  await waitForDoctor(id);
  expect(screen.queryByText('SYNTHETIC-TICKET-' + (id === 7 ? 8 : 7))).toBeNull();
}

// Exact shape of backend QRTokenResponse: no day, target_date or specialist_name.
// The compatibility flag represents a hypothetical older response with a date.
async function resolveQr(id: number, legacyDate = false) {
  const request = pending.get(id);
  if (!request) throw new Error('Missing synthetic completion');
  pending.delete(id);
  await act(async () => {
    request.resolve({
      data: {
        token: 'SYNTHETIC-ONLY-' + id,
        qr_url: qrUrl(id),
        qr_code_base64: qrImage(id),
        specialist_id: id,
        department: 'cardiology',
        ...(legacyDate ? { target_date: day } : {}),
        active: true,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    });
  });
}

describe('Doctor QR response ownership across a registrar selection change', () => {
  it('does not open an A QR dialog after A completes on the already-selected B view', async () => {
    render(<Harness />);
    await waitForDoctor(7);
    await requestDoctorQr(7);
    await chooseDoctor(8);
    expect(screen.queryByRole('dialog')).toBeNull();

    await resolveQr(7);

    expect(screen.getByText('SYNTHETIC-TICKET-8')).toBeInTheDocument();
    expect.soft(screen.queryByRole('dialog')).toBeNull();
    expect.soft(screen.queryByRole('img', { name: 'QR Code' })).toBeNull();
    expect.soft(screen.queryByRole('button', { name: 'misc.mqm_download' })).toBeNull();
    expect.soft(mock.success).not.toHaveBeenCalledWith('misc.mqm_qr_generated');
    expect.soft(downloads).toEqual([]);
    expect(mock.post).toHaveBeenCalledTimes(1);
  });

  it('does not replace B’s independently confirmed QR when the older A response arrives last', async () => {
    render(<Harness />);
    await waitForDoctor(7);
    await requestDoctorQr(7);
    await chooseDoctor(8);
    await requestDoctorQr(8);

    await resolveQr(8);
    let dialog = screen.getByRole('dialog', { name: 'misc.mqm_dialog_title_doctor_qr' });
    expect(within(dialog).getByText('SYNTHETIC-DOCTOR-B')).toBeInTheDocument();
    expect(within(dialog).getByRole('img', { name: 'QR Code' })).toHaveAttribute('src', qrImage(8));

    await resolveQr(7);

    expect(screen.getByText('SYNTHETIC-TICKET-8')).toBeInTheDocument();
    dialog = screen.getByRole('dialog', { name: 'misc.mqm_dialog_title_doctor_qr' });
    expect.soft(within(dialog).queryByText('SYNTHETIC-DOCTOR-B')).toBeInTheDocument();
    expect.soft(within(dialog).queryByText('SYNTHETIC-DOCTOR-A')).toBeNull();
    expect.soft(within(dialog).getByRole('img', { name: 'QR Code' })).toHaveAttribute('src', qrImage(8));
    expect.soft(mock.success.mock.calls.filter(([message]) => message === 'misc.mqm_qr_generated')).toHaveLength(1);
    expect.soft(downloads).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'misc.mqm_download' }));
    expect.soft(downloads).toEqual([{ name: 'qr-queue-' + day + '-SYNTHETIC-DOCTOR-B.png', href: qrImage(8) }]);
    expect(mock.post).toHaveBeenCalledTimes(2);
  });

  it('does not clear B’s busy state or show an error when the former A request rejects', async () => {
    render(<Harness />);
    await waitForDoctor(7);
    await requestDoctorQr(7);
    await chooseDoctor(8);
    await requestDoctorQr(8);
    expect(qrButton()).toBeDisabled();

    const former = pending.get(7);
    if (!former) throw new Error('Missing synthetic A rejection');
    pending.delete(7);
    await act(async () => { former.reject(new Error('synthetic late error')); });
    expect(qrButton()).toBeDisabled();
    expect(mock.error).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();

    await resolveQr(8);
    expect(within(screen.getByRole('dialog')).getByText('SYNTHETIC-DOCTOR-B')).toBeInTheDocument();
    expect(mock.post).toHaveBeenCalledTimes(2);
  });

  it('does not resurrect the first A request after the user returns from B to A', async () => {
    render(<Harness />);
    await waitForDoctor(7);
    await requestDoctorQr(7);
    await chooseDoctor(8);
    await chooseDoctor(7);
    await resolveQr(7);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mock.success).not.toHaveBeenCalledWith('misc.mqm_qr_generated');
    expect(mock.post).toHaveBeenCalledTimes(1);
  });

  it('does not present a QR for yesterday after the user changes the calendar date', async () => {
    render(<Harness />);
    await waitForDoctor(7);
    await requestDoctorQr(7);
    await act(async () => { fireEvent.change(dateInput(), { target: { value: historyDay } }); });
    await waitFor(() => expect(dateInput()).toHaveValue(historyDay));
    await waitFor(() => expect(qrButton()).toBeEnabled());
    await resolveQr(7);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mock.success).not.toHaveBeenCalledWith('misc.mqm_qr_generated');
    expect(mock.post).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending image fallback download on close and doctor selection change', async () => {
    render(<Harness />);
    await waitForDoctor(7);
    await requestDoctorQr(7);
    await resolveQr(7);
    const dialog = screen.getByRole('dialog');
    deferImage = true;
    fireEvent.click(within(dialog).getByRole('button', { name: 'misc.mqm_download' }));
    expect(completeImage).toBeTypeOf('function');
    expect(downloads).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'misc.mqm_close' }));
    await chooseDoctor(8);
    await act(async () => { completeImage?.(); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(downloads).toEqual([]);
    expect(mock.success).not.toHaveBeenCalledWith('misc.mqm_qr_downloaded');
    expect(mock.post).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'displays and downloads the requested calendar day without shifting it to browser time (legacyDate=%s)',
    async (legacyDate) => {
      // The 00:00 UTC date-only timestamp falls on the preceding civil day in LA.
      expect(new Date(day).getDate()).toBe(24);
      render(<Harness />);
      await waitForDoctor(7);
      await requestDoctorQr(7);
      await resolveQr(7, legacyDate);
      const dialog = screen.getByRole('dialog', { name: 'misc.mqm_dialog_title_doctor_qr' });
      expect(within(dialog).getByText('SYNTHETIC-DOCTOR-A')).toBeInTheDocument();

      // Inspect the requested civil date — not proof of a server-reported date.
      // No actual QR is generated or downloaded: the Image loader and anchor are fakes.
      fireEvent.click(within(dialog).getByRole('button', { name: 'misc.mqm_download' }));
      expect(downloads).toEqual([{ name: 'qr-queue-' + day + '-SYNTHETIC-DOCTOR-A.png', href: qrImage(7) }]);
      const label = within(dialog).getByText('misc.mqm_label_appointment_date');
      expect(label.nextElementSibling).toHaveTextContent(new Date(day).toLocaleDateString('ru-RU', {
        day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
      }));
      expect(mock.post).toHaveBeenCalledTimes(1);
    },
  );
});
