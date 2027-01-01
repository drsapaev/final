import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '../../../contexts/ThemeContext';
import QueueView from '../../../pages/registrar/views/QueueView';

const mock = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), confirm: vi.fn(), success: vi.fn(), error: vi.fn(),
}));
vi.mock('../../../api/client', () => ({ api: mock }));
vi.mock('../../../hooks/useQueueWebSocket', () => ({
  useQueueWebSocket: () => ({ state: 'disconnected' }),
}));
vi.mock('../../common/ConfirmDialog', () => ({ useConfirm: () => [mock.confirm, null] }));
vi.mock('../../../i18n/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-toastify', () => ({ toast: { success: mock.success, error: mock.error } }));

const D = '2026-08-29';
const N = '2026-08-30';
const H = '2026-08-27';
const E = '2026-09-02';
const qrEndpoint = '/queue/admin/qr-tokens/generate-clinic';
const doctors = [
  { id: 7, full_name: 'SYNTHETIC-A', specialty: 'cardiology' },
  { id: 8, full_name: 'SYNTHETIC-B', specialty: 'cardiology' },
];
let clinicDay: string;
const setSearchParams = vi.fn<(params: URLSearchParams) => void>();
const loadAppointments = vi.fn<() => void>();
const view = (query = '') => (
  <ThemeProvider>
    <QueueView searchParams={new URLSearchParams(query)} setSearchParams={setSearchParams}
      loadAppointments={loadAppointments} getSpacing={() => '0px'}
      getFontSize={() => '16px'} getColor={() => 'inherit'} language="ru"
      theme="light" doctors={doctors} />
  </ThemeProvider>
);
const qrButton = () => {
  const button = screen.getByText('misc.mqm_clinic_qr', { exact: true }).closest('button');
  if (!button) throw new Error('Clinic QR action is not a button');
  expect(button).toHaveAccessibleName('misc.mqm_clinic_qr');
  return button;
};
const dateInput = () => screen.getByLabelText('misc.mqm_aria_queue_date');
const dialogName = 'misc.mqm_dialog_title_clinic_qr';
const formatDay = (day: string) => new Date(day).toLocaleDateString('ru-RU', {
  day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
});
const queueId = (day: string, id: number) => (day === H ? 800 : 700) + id;
const entries = (day: string) => [
  { id: queueId(day, 7) * 10 + 1, daily_queue_id: queueId(day, 7), queue_owner_kind: 'doctor',
    queue_owner_id: 7, patient_name: 'SYNTHETIC-' + day + '-A1', status: 'waiting' },
  { id: queueId(day, 7) * 10 + 2, daily_queue_id: queueId(day, 7), queue_owner_kind: 'doctor',
    queue_owner_id: 7, patient_name: 'SYNTHETIC-' + day + '-A2', status: 'waiting' },
  { id: queueId(day, 8) * 10 + 1, daily_queue_id: queueId(day, 8), queue_owner_kind: 'doctor',
    queue_owner_id: 8, patient_name: 'SYNTHETIC-' + day + '-B1', status: 'completed' },
];
const response = (day?: string) => ({
  data: {
    ...(day === undefined ? {} : { day }),
    token: 'SYNTHETIC', is_clinic_wide: true,
    qr_url: 'https://synthetic.invalid/queue/join?token=SYNTHETIC',
    expires_at: '2026-09-03T00:00:00Z',
  },
});
async function requestQr() {
  const button = qrButton();
  await waitFor(() => expect(button).toBeEnabled());
  await act(async () => { fireEvent.click(button); });
}
async function confirmedDialog(day: string) {
  const dialog = await screen.findByRole('dialog', { name: dialogName });
  await waitFor(() => expect(within(dialog).getByText(formatDay(day))).toBeVisible());
  return dialog;
}
async function closeQr(dialog: HTMLElement) {
  fireEvent.click(within(dialog).getByRole('button', { name: 'misc.mqm_close' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: dialogName })).toBeNull());
}
function stats(total: string, waiting: string, completed: string) {
  expect(screen.getByText('misc.mqm_total_entries').previousElementSibling).toHaveTextContent(total);
  expect(screen.getByText('misc.mqm_waiting').previousElementSibling).toHaveTextContent(waiting);
  expect(screen.getByText('misc.mqm_completed').previousElementSibling).toHaveTextContent(completed);
}

beforeEach(() => {
  vi.clearAllMocks();
  mock.get.mockReset();
  mock.post.mockReset();
  vi.setSystemTime(new Date('2026-08-29T14:59:00Z'));
  clinicDay = D;
  mock.get.mockImplementation(async (url: string, config?: { params?: Record<string, unknown> }) => {
    if (url === '/queue/available-specialists') return { data: doctors };
    if (url === '/registrar/reception') {
      const day = String(config?.params?.day);
      const id = Number(config?.params?.specialist_id);
      return { data: { clinic_date: clinicDay, queues: [{
        id: queueId(day, id), tag: 'cardiology', cabinet: '11', active: true,
        opened_at: null, can_call_next: false,
      }] } };
    }
    if (url === '/registrar/queues/today') {
      const day = String(config?.params?.target_date);
      return { data: { date: day, clinic_date: clinicDay, timezone: 'Asia/Tokyo',
        queues: [{ queue_id: 1, specialist_id: 8, specialty: 'cardiology', entries: entries(day) }] } };
    }
    throw new Error('Unexpected GET: ' + url);
  });
  mock.post.mockImplementation(async (url: string, body: { target_date?: string }) => {
    if (url !== qrEndpoint) throw new Error('Unexpected POST: ' + url);
    return response(body.target_date ?? clinicDay);
  });
});
afterEach(() => { vi.useRealTimers(); });

describe('clinic-wide QR uses the clinic day without changing the queue date selection', () => {
  it('omits an implicit target date across Tokyo midnight without selecting a doctor', async () => {
    render(view());
    await requestQr();
    expect(mock.post).toHaveBeenNthCalledWith(1, qrEndpoint, { expires_hours: 24 });
    await closeQr(await confirmedDialog(D));

    vi.setSystemTime(new Date('2026-08-29T15:01:00Z'));
    clinicDay = N;
    await requestQr();
    expect(mock.post).toHaveBeenNthCalledWith(2, qrEndpoint, { expires_hours: 24 });
    await confirmedDialog(N);
    expect(mock.post).toHaveBeenCalledTimes(2);
    expect(mock.get.mock.calls.some(([url]) => url === '/registrar/reception')).toBe(false);
  });

  it.each([D, E])('preserves an explicit date %s even when the clinic day differs', async date => {
    vi.setSystemTime(new Date('2026-08-29T15:01:00Z'));
    clinicDay = N;
    render(view('date=' + date));
    await requestQr();
    expect(mock.post).toHaveBeenCalledExactlyOnceWith(qrEndpoint, { target_date: date, expires_hours: 24 });
    await confirmedDialog(date);
  });

  it('waits for the exact date to become visible when its parent is still fading in', async () => {
    // Keep the real dialog and its real enclosing QueueView mounted. A controlled
    // outer opacity models the interval before the actual parent fade completes.
    const wrapped = (visible: boolean) => <div style={{ opacity: visible ? 1 : 0 }}>{view('date=' + E)}</div>;
    const rendered = render(wrapped(false));
    await requestQr();
    expect(mock.post).toHaveBeenCalledExactlyOnceWith(qrEndpoint, { target_date: E, expires_hours: 24 });
    const dialog = await screen.findByRole('dialog', { name: dialogName });
    const day = within(dialog).getByText(formatDay(E));
    expect(day).toBeInTheDocument();
    expect(day).not.toBeVisible();

    // Intentionally reveal the parent after confirmation has started, without
    // changing any production delay or assertion timeout. Await both completions
    // even if the old immediate assertion rejects, so nothing leaks to the next test.
    const reveal = new Promise<void>(resolve => setTimeout(() => {
      rendered.rerender(wrapped(true));
      resolve();
    }, 150));
    const [confirmed] = await Promise.allSettled([confirmedDialog(E), reveal]);
    expect(confirmed.status).toBe('fulfilled');
    expect(day).toBeVisible();
    expect(mock.post).toHaveBeenCalledTimes(1);
  });

  it('still rejects confirmation when the exact date stays permanently hidden', async () => {
    render(<div style={{ opacity: 0 }}>{view('date=' + E)}</div>);
    await requestQr();
    expect(mock.post).toHaveBeenCalledExactlyOnceWith(qrEndpoint, { target_date: E, expires_hours: 24 });
    const dialog = await screen.findByRole('dialog', { name: dialogName });
    const day = within(dialog).getByText(formatDay(E));
    expect(day).toBeInTheDocument();
    expect(day).not.toBeVisible();
    await expect(confirmedDialog(E)).rejects.toThrow(/not visible/i);
    expect(day).not.toBeVisible();
    expect(mock.post).toHaveBeenCalledTimes(1);
  });

  it('keeps queue rows, counts and doctor identity when a historical URL is cleared', async () => {
    const rendered = render(view('doctor=7'));
    await screen.findByText('SYNTHETIC-' + D + '-A1');
    expect(dateInput()).toHaveValue(D);
    stats('2', '2', '0');

    fireEvent.change(dateInput(), { target: { value: H } });
    expect(setSearchParams).toHaveBeenCalledWith(new URLSearchParams('doctor=7&date=' + H));
    rendered.rerender(view('doctor=7&date=' + H));
    await screen.findByText('SYNTHETIC-' + H + '-A1');
    expect(dateInput()).toHaveValue(H);
    stats('2', '2', '0');

    // Same mounted manager, browser history/URL change rather than clearing its local draft.
    rendered.rerender(view('doctor=7'));
    await screen.findByText('SYNTHETIC-' + D + '-A1');
    expect(dateInput()).toHaveValue(D);
    expect(screen.queryByText('SYNTHETIC-' + H + '-A1')).toBeNull();
    stats('2', '2', '0');

    rendered.rerender(view('doctor=8&date='));
    await screen.findByText('SYNTHETIC-' + D + '-B1');
    expect(dateInput()).toHaveValue(D);
    expect(screen.queryByText('SYNTHETIC-' + D + '-A1')).toBeNull();
    stats('1', '0', '1');
    expect(mock.get).toHaveBeenCalledWith('/registrar/reception', {
      params: { day: D, specialist_id: '8' },
    });
    expect(mock.get).toHaveBeenCalledWith('/registrar/queues/today', { params: { target_date: D } });
    await requestQr();
    expect(mock.post).toHaveBeenCalledExactlyOnceWith(qrEndpoint, { expires_hours: 24 });
    await confirmedDialog(D);
  });

  it.each([undefined, '2026-02-30', '2026-8-30'])('does not confirm a malformed or missing day: %s', async day => {
    mock.post.mockResolvedValueOnce(response(day));
    render(view());
    await requestQr();
    await waitFor(() => expect(mock.error).toHaveBeenCalledTimes(1));
    expect(mock.error).toHaveBeenCalledWith('misc.mqm_clinic_qr_gen_error');
    expect(mock.success).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: dialogName })).toBeNull();
    expect(mock.post).toHaveBeenCalledExactlyOnceWith(qrEndpoint, { expires_hours: 24 });
    expect(qrButton()).toBeEnabled();
  });

  it.each([undefined, N])('does not confirm a missing or mismatching explicit day: %s', async day => {
    mock.post.mockResolvedValueOnce(response(day));
    render(view('date=' + E));
    await requestQr();
    await waitFor(() => expect(mock.error).toHaveBeenCalledTimes(1));
    expect(mock.error).toHaveBeenCalledWith('misc.mqm_clinic_qr_gen_error');
    expect(mock.success).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: dialogName })).toBeNull();
    expect(mock.post).toHaveBeenCalledExactlyOnceWith(qrEndpoint, { target_date: E, expires_hours: 24 });
    expect(qrButton()).toBeEnabled();
  });
});
