/** The active action snapshot is canonical and bound to one doctor/date selection. */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ThemeProvider } from '../../../contexts/ThemeContext';

const queueMocks = vi.hoisted(() => ({
  callNextPatientInQueue: vi.fn(),
  getTodayQueue: vi.fn(),
  loadQueueSnapshot: vi.fn(async () => ({ entries: [], is_open: true })),
  loadReceptionOptions: vi.fn(),
  specialists: [{ id: '7', full_name: 'Doctor A', specialty: 'cardiology' }],
  generateDoctorQRCode: vi.fn(),
  generateClinicQRCode: vi.fn(),
  openReceptionForDoctor: vi.fn(),
  closeReceptionForDoctor: vi.fn(),
  isReceptionOpen: true,
  confirm: vi.fn(),
  setQrData: vi.fn(),
}));

vi.mock('../../../hooks/useQueueManager', () => ({
  useQueueManager: () => ({
    loading: false,
    queueData: { entries: [], is_open: queueMocks.isReceptionOpen },
    statistics: null,
    qrData: null,
    specialists: queueMocks.specialists,
    loadQueueSnapshot: queueMocks.loadQueueSnapshot,
    loadReceptionOptions: queueMocks.loadReceptionOptions,
    generateDoctorQRCode: queueMocks.generateDoctorQRCode,
    generateClinicQRCode: queueMocks.generateClinicQRCode,
    openReceptionForDoctor: queueMocks.openReceptionForDoctor,
    closeReceptionForDoctor: queueMocks.closeReceptionForDoctor,
    callNextPatientInQueue: queueMocks.callNextPatientInQueue,
    setQrData: queueMocks.setQrData,
  }),
}));

vi.mock('../../../services/queue', () => ({
  queueService: { getTodayQueue: queueMocks.getTodayQueue },
}));

vi.mock('../../../hooks/useQueueWebSocket', () => ({
  useQueueWebSocket: () => ({ state: 'disconnected' }),
}));

vi.mock('../../common/ConfirmDialog', () => ({
  useConfirm: () => [queueMocks.confirm, null],
}));

vi.mock('../../../i18n/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn(), debug: vi.fn() },
}));

import ModernQueueManager from '../ModernQueueManager';

const DOCTORS = [
  { id: '7', full_name: 'Doctor A', specialty: 'cardiology' },
  { id: '3', full_name: 'Doctor B', specialty: 'cardiology' },
];

const OPENED_AT = '2026-11-03T08:00:00.123456+05:00';
const CALLED_PATIENT = { id: 42, name: 'Synthetic patient', number: 6 };
const CALLED_ENTRY = { id: 42, patient_id: 1008, visit_id: 801, patient_name: 'Synthetic patient', number: 6, status: 'called', can_start_visit: true };
const queueSnapshot = (entries: Array<typeof CALLED_ENTRY> = [], doctorId = 7, date = '2026-11-03') => ({
  doctor: { id: doctorId }, date, entries,
});

function renderManager(props: Record<string, unknown> = {}) {
  return render(
    <ThemeProvider>
      <ModernQueueManager
        mode="doctor"
        doctorQueueSpecialty="dentistry"
        doctors={DOCTORS}
        selectedDoctor="7"
        selectedDate="2026-11-03"
        onStartVisit={vi.fn(async () => true)}
        {...props}
      />
    </ThemeProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  queueMocks.isReceptionOpen = true;
  queueMocks.loadReceptionOptions.mockReset().mockImplementation(async ({ specialistId }) => ({
    clinic_date: '2026-11-03',
    queues: [{ id: specialistId === '7' ? 183 : 274, tag: 'cardiology', cabinet: '101', active: true,
      opened_at: queueMocks.isReceptionOpen ? OPENED_AT : null }],
  }));
  queueMocks.confirm.mockReset().mockResolvedValue(true);
  queueMocks.openReceptionForDoctor.mockResolvedValue({ success: true });
  queueMocks.closeReceptionForDoctor.mockResolvedValue({ success: true });
  queueMocks.loadQueueSnapshot.mockResolvedValue({ entries: [], is_open: true });
  queueMocks.getTodayQueue.mockResolvedValue(queueSnapshot());
  queueMocks.callNextPatientInQueue.mockImplementation(async () => {
    queueMocks.getTodayQueue.mockResolvedValue(queueSnapshot([CALLED_ENTRY]));
    return { success: true, patient: CALLED_PATIENT };
  });
});

afterEach(() => {
  vi.useRealTimers();
});

async function callNextPatient() {
  const user = userEvent.setup();
  const callButton = await screen.findByRole('button', { name: 'misc.mqm_call' });
  await user.click(callButton);
  await waitFor(() => expect(queueMocks.callNextPatientInQueue).toHaveBeenCalledTimes(1));
}

describe('QMAN-FE-002: called-patient list is owned by the current doctor/date selection', () => {
  it.each(['dentistry', 'dermatology'])('restores %s from the server without a local call', async (specialty) => {
    queueMocks.getTodayQueue.mockResolvedValue(queueSnapshot([CALLED_ENTRY]));
    const onStartVisit = vi.fn(async () => true);
    const view = renderManager({ onStartVisit, doctorQueueSpecialty: specialty });
    // Flush the already-resolved synthetic snapshots on each mount. Retain
    // both visible-button assertions and the actual user-event click.
    await act(async () => {});
    await screen.findByRole('button', { name: 'dental.dental_panel_start_visit_for' });
    view.unmount();
    renderManager({ onStartVisit, doctorQueueSpecialty: specialty });
    await act(async () => {});
    await userEvent.setup().click(await screen.findByRole('button', { name: 'dental.dental_panel_start_visit_for' }));
    expect(queueMocks.callNextPatientInQueue).not.toHaveBeenCalled();
    expect(onStartVisit).toHaveBeenCalledWith(CALLED_PATIENT);
  });

  it('follows the clinic day on a UTC workstation without replacing an explicit history selection', async () => {
    vi.setSystemTime(new Date('2026-11-25T19:00:00Z'));
    queueMocks.getTodayQueue.mockResolvedValue(queueSnapshot([CALLED_ENTRY], 7, '2026-11-26'));
    const view = renderManager({ selectedDate: undefined });
    const startName = 'dental.dental_panel_start_visit_for';
    await screen.findByRole('button', { name: startName });
    const dateField = screen.getByLabelText<HTMLInputElement>('misc.mqm_aria_queue_date');
    expect(dateField.value).toBe('2026-11-26');
    expect(dateField.max).toBe('2026-11-26');
    expect(queueMocks.loadQueueSnapshot).toHaveBeenLastCalledWith(expect.objectContaining({
      targetDate: '2026-11-26',
    }));

    fireEvent.change(dateField, { target: { value: '2026-11-25' } });
    await waitFor(() => expect(queueMocks.loadQueueSnapshot).toHaveBeenLastCalledWith(expect.objectContaining({
      targetDate: '2026-11-25',
    })));
    expect(dateField.value).toBe('2026-11-25');
    expect(screen.queryByRole('button', { name: startName })).toBeNull();
    expect(screen.getByRole('button', { name: 'misc.mqm_call' })).toBeDisabled();
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.change(dateField, { target: { value: '2026-11-26' } });
    await screen.findByRole('button', { name: startName });
    view.unmount();
    renderManager({ selectedDate: undefined });
    await screen.findByRole('button', { name: startName });
  });

  it('reconciles an automatic call and only exposes positively authorized called entries', async () => {
    renderManager();
    await waitFor(() => expect(queueMocks.getTodayQueue).toHaveBeenCalled());
    queueMocks.getTodayQueue.mockResolvedValue(queueSnapshot([
      { ...CALLED_ENTRY, can_start_visit: false },
      { ...CALLED_ENTRY, id: 88, status: 'in_progress' },
      { ...CALLED_ENTRY, id: 0 },
      { ...CALLED_ENTRY, id: 45 },
    ]));
    window.dispatchEvent(new CustomEvent('queueUpdated', { detail: { action: 'nextPatientCalled' } }));
    expect(await screen.findAllByRole('button', { name: 'dental.dental_panel_start_visit_for' })).toHaveLength(1);
    expect(queueMocks.callNextPatientInQueue).not.toHaveBeenCalled();
  });

  it('does not expose Start from another doctor or the previous server day', async () => {
    queueMocks.getTodayQueue.mockResolvedValue(queueSnapshot([CALLED_ENTRY], 3, '2026-11-03'));
    const { unmount } = renderManager();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'dental.dental_panel_start_visit_for' })).toBeNull();
    unmount();

    queueMocks.getTodayQueue.mockResolvedValue(queueSnapshot([CALLED_ENTRY], 7, '2026-11-02'));
    renderManager();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'dental.dental_panel_start_visit_for' })).toBeNull();
  });

  it('a called entry for doctor A disappears when the selection switches to doctor B', async () => {
    const { rerender } = renderManager();
    await callNextPatient();

    // X was called under doctor A and shows a Start Visit action.
    expect(await screen.findByRole('button', { name: /dental\.dental_panel_start_visit/ }))
      .toBeTruthy();

    // The parent moves the selection to doctor B (in-place, no remount).
    rerender(
      <ThemeProvider>
        <ModernQueueManager
          mode="doctor"
          doctorQueueSpecialty="dentistry"
          doctors={DOCTORS}
          selectedDoctor="3"
          selectedDate="2026-11-03"
          onStartVisit={vi.fn(async () => true)}
        />
      </ThemeProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /dental\.dental_panel_start_visit/ }))
        .toBeNull();
    });
    expect(screen.queryByText(/Synthetic patient/)).toBeNull();
  });

  it('a called entry for date D disappears when the selection switches to D+1 (same doctor)', async () => {
    const { rerender } = renderManager();
    await callNextPatient();
    expect(await screen.findByRole('button', { name: /dental\.dental_panel_start_visit/ }))
      .toBeTruthy();

    rerender(
      <ThemeProvider>
        <ModernQueueManager
          mode="doctor"
          doctorQueueSpecialty="dentistry"
          doctors={DOCTORS}
          selectedDoctor="7"
          selectedDate="2026-11-04"
          onStartVisit={vi.fn(async () => true)}
        />
      </ThemeProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /dental\.dental_panel_start_visit/ }))
        .toBeNull();
    });
  });

  it('a pending call-next for A that resolves only after the switch to B never appends to B\'s list', async () => {
    let resolveCall!: (value: { success: boolean; patient: typeof CALLED_PATIENT }) => void;
    queueMocks.callNextPatientInQueue.mockImplementation(
      () => new Promise((resolve) => { resolveCall = resolve; }),
    );

    const { rerender } = renderManager();
    const user = userEvent.setup();
    const callButton = await screen.findByRole('button', { name: 'misc.mqm_call' });
    await user.click(callButton);
    await waitFor(() => expect(queueMocks.callNextPatientInQueue).toHaveBeenCalledTimes(1));

    // Selection moves to doctor B while A's call-next is still pending.
    rerender(
      <ThemeProvider>
        <ModernQueueManager
          mode="doctor"
          doctorQueueSpecialty="dentistry"
          doctors={DOCTORS}
          selectedDoctor="3"
          selectedDate="2026-11-03"
          onStartVisit={vi.fn(async () => true)}
        />
      </ThemeProvider>,
    );

    resolveCall({ success: true, patient: CALLED_PATIENT });
    await waitFor(() => expect(queueMocks.loadQueueSnapshot).toHaveBeenCalled());

    // The stale A response must not surface X under doctor B.
    expect(screen.queryByRole('button', { name: /dental\.dental_panel_start_visit/ }))
      .toBeNull();
    expect(screen.queryByText(/Synthetic patient/)).toBeNull();
  });

  it('positive control: the same selection keeps the called entry and its Start Visit action', async () => {
    const onStartVisit = vi.fn(async () => true);
    renderManager({ onStartVisit });
    await callNextPatient();

    const startButton = await screen.findByRole('button', { name: /dental\.dental_panel_start_visit/ });
    const user = userEvent.setup();
    await user.click(startButton);

    await waitFor(() => expect(onStartVisit).toHaveBeenCalledWith(CALLED_PATIENT));
  });
});

describe('QMAN-FE-001 (UI half): a failed current-selection load surfaces a recoverable error', () => {
  it('keeps a selected historical queue readable without exposing current-day visit actions', async () => {
    queueMocks.getTodayQueue.mockResolvedValue(queueSnapshot([CALLED_ENTRY], 7, '2026-11-04'));
    renderManager({ selectedDate: '2026-11-03' });

    await waitFor(() => expect(queueMocks.getTodayQueue).toHaveBeenCalledWith('dentistry'));
    expect(queueMocks.loadQueueSnapshot).toHaveBeenCalledWith(expect.objectContaining({
      targetDate: '2026-11-03',
    }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: /dental\.dental_panel_start_visit/ })).toBeNull();
  });

  it('shows an error banner with a retry action when the current selection fails to load', async () => {
    queueMocks.loadQueueSnapshot.mockRejectedValue(new Error('network down'));
    renderManager();

    const banner = await screen.findByRole('alert');
    // Localized headline + the raw failure detail; retry targets the
    // canonical snapshot load for the current selection.
    expect(banner.textContent).toContain('misc.mqm_queue_load_failed');
    expect(banner.textContent).toContain('network down');

    const user = userEvent.setup();
    const retryButton = screen.getByRole('button', { name: 'misc.mqm_retry_load' });
    await user.click(retryButton);
    await waitFor(() => expect(queueMocks.loadQueueSnapshot.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('keeps the localized headline even for a non-Error rejection reason', async () => {
    queueMocks.loadQueueSnapshot.mockRejectedValue(undefined);
    renderManager();

    const banner = await screen.findByRole('alert');
    expect(banner.textContent).toContain('misc.mqm_queue_load_failed');
  });

  it('positive control: a successful load shows no error banner', async () => {
    renderManager();
    await waitFor(() => expect(queueMocks.loadQueueSnapshot).toHaveBeenCalled());
    expect(screen.queryByRole('alert')).toBeNull();
  });
});


describe.each([
  { action: 'open', name: 'misc.mqm_open_reception', isOpen: false, run: queueMocks.openReceptionForDoctor },
  { action: 'close', name: 'misc.mqm_btn_close_reception', isOpen: true, run: queueMocks.closeReceptionForDoctor },
])('registrar $action confirmation', ({ name, isOpen, run }) => {
  const registrar = (doctor = '7', date = '2026-11-03') => (
    <ThemeProvider>
      <ModernQueueManager mode="registrar" doctors={DOCTORS} selectedDoctor={doctor} selectedDate={date} />
    </ThemeProvider>
  );

  it.each(['doctor', 'round-trip', 'date', 'unmount', 'unchanged', 'cancelled'])(
    'does not reuse consent from a different selection (%s)',
    async (change) => {
      queueMocks.isReceptionOpen = isOpen;
      let resolve!: (result: boolean) => void;
      queueMocks.confirm.mockImplementationOnce(() => new Promise<boolean>((done) => { resolve = done; }));
      const view = render(registrar());
      await act(async () => {});
      await waitFor(() => expect(screen.getByRole('button', { name })).toBeEnabled());
      fireEvent.click(screen.getByRole('button', { name }));
      expect(queueMocks.confirm).toHaveBeenCalledTimes(1);

      if (change === 'doctor' || change === 'round-trip') await act(async () => { view.rerender(registrar('3')); });
      if (change === 'round-trip') await act(async () => { view.rerender(registrar()); });
      if (change === 'date') await act(async () => { view.rerender(registrar('7', '2026-11-04')); });
      if (change === 'unmount') view.unmount();

      await act(async () => { resolve(change !== 'cancelled'); });
      if (change === 'unchanged') {
        expect(run).toHaveBeenCalledExactlyOnceWith({ specialistId: '7', targetDate: '2026-11-03', dailyQueueId: 183, ...(isOpen ? { expectedOpenedAt: OPENED_AT } : {}) });
      } else {
        expect(run).not.toHaveBeenCalled();
      }
    },
  );
});

describe('authoritative registrar reception choices', () => {
  const registrar = (doctor = '7', date = '2026-11-03') => (
    <ThemeProvider>
      <ModernQueueManager mode="registrar" doctors={DOCTORS} selectedDoctor={doctor} selectedDate={date} />
    </ThemeProvider>
  );
  const openName = 'misc.mqm_open_reception';
  const closeName = 'misc.mqm_btn_close_reception';
  const option = (id: number, opened_at: string | null = null, active = true) => ({
    id, opened_at, active, cabinet: String(id), tag: 'cardiology',
  });

  it('opens a missing physical queue with a create-only zero sentinel', async () => {
    queueMocks.loadReceptionOptions.mockResolvedValue({ clinic_date: '2026-11-03', queues: [] });
    render(registrar());
    await act(async () => {});
    await waitFor(() => expect(screen.getByRole('button', { name: openName })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: openName }));
    await waitFor(() => expect(queueMocks.openReceptionForDoctor).toHaveBeenCalledExactlyOnceWith({
      specialistId: '7', targetDate: '2026-11-03', dailyQueueId: 0,
    }));
  });

  it('uses only the newly selected doctor physical queue even when the bucket state disagrees', async () => {
    queueMocks.isReceptionOpen = true;
    queueMocks.loadReceptionOptions.mockImplementation(async ({ specialistId }) => ({
      clinic_date: '2026-11-03', queues: [option(specialistId === '7' ? 183 : 274, specialistId === '7' ? OPENED_AT : null)],
    }));
    const view = render(registrar());
    await act(async () => {});
    await screen.findByRole('button', { name: closeName });
    await act(async () => { view.rerender(registrar('3')); });
    await waitFor(() => expect(screen.getByRole('button', { name: openName })).toBeEnabled());
    expect(screen.queryByRole('button', { name: closeName })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: openName }));
    await waitFor(() => expect(queueMocks.openReceptionForDoctor).toHaveBeenCalledExactlyOnceWith({
      specialistId: '3', targetDate: '2026-11-03', dailyQueueId: 274,
    }));
  });

  it('requires an explicit physical queue for multiple choices and blocks ambiguous call-next', async () => {
    queueMocks.loadReceptionOptions.mockResolvedValue({ clinic_date: '2026-11-03',
      queues: [option(183), option(274, OPENED_AT)] });
    render(registrar());
    await act(async () => {});
    const choice = await screen.findByLabelText('misc.mqm_current_queue');
    expect(screen.getByRole('button', { name: openName })).toBeDisabled();
    expect(screen.queryByRole('button', { name: closeName })).toBeNull();
    expect(screen.getByRole('button', { name: 'misc.mqm_call' })).toBeDisabled();
    await userEvent.setup().click(choice);
    await userEvent.setup().click(await screen.findByRole('option', { name: /#274/ }));
    const close = await screen.findByRole('button', { name: closeName });
    fireEvent.click(close);
    await waitFor(() => expect(queueMocks.closeReceptionForDoctor).toHaveBeenCalledExactlyOnceWith({
      specialistId: '7', targetDate: '2026-11-03', dailyQueueId: 274, expectedOpenedAt: OPENED_AT,
    }));
    expect(queueMocks.openReceptionForDoctor).not.toHaveBeenCalled();
    expect(queueMocks.callNextPatientInQueue).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'historical day', date: '2026-11-02', response: { clinic_date: '2026-11-03', queues: [option(183)] } },
    { label: 'inactive queue', date: '2026-11-03', response: { clinic_date: '2026-11-03', queues: [option(183, null, false)] } },
  ])('fails closed for $label', async ({ date, response }) => {
    queueMocks.loadReceptionOptions.mockResolvedValue(response);
    render(registrar('7', date));
    await waitFor(() => expect(queueMocks.loadReceptionOptions).toHaveBeenCalledWith({ specialistId: '7', targetDate: date }));
    await act(async () => {});
    expect(screen.getByRole('button', { name: openName })).toBeDisabled();
    expect(screen.queryByRole('button', { name: closeName })).toBeNull();
    expect(screen.getByRole('button', { name: 'misc.mqm_call' })).toBeDisabled();
  });

  it('invalidates closing consent when a refresh returns a changed opened_at', async () => {
    let openedAt = OPENED_AT;
    queueMocks.loadReceptionOptions.mockImplementation(async () => ({
      clinic_date: '2026-11-03', queues: [option(183, openedAt)],
    }));
    let resolve!: (confirm: boolean) => void;
    queueMocks.confirm.mockImplementationOnce(() => new Promise<boolean>((done) => { resolve = done; }));
    render(registrar());
    await act(async () => {});
    await waitFor(() => expect(screen.getByRole('button', { name: closeName })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: closeName }));
    expect(queueMocks.confirm).toHaveBeenCalledTimes(1);
    openedAt = '2026-11-03T09:00:00+05:00';
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'misc.mqm_refresh_queue' })); });
    await waitFor(() => expect(screen.getByRole('button', { name: closeName })).toBeEnabled());
    await act(async () => { resolve(true); });
    expect(queueMocks.closeReceptionForDoctor).not.toHaveBeenCalled();
  });

  it('ignores a delayed reception response from the previous doctor', async () => {
    let resolveOld!: (value: { clinic_date: string; queues: ReturnType<typeof option>[] }) => void;
    const old = new Promise<{ clinic_date: string; queues: ReturnType<typeof option>[] }>((resolve) => { resolveOld = resolve; });
    queueMocks.loadReceptionOptions.mockImplementation(({ specialistId }) => specialistId === '7'
      ? old : Promise.resolve({ clinic_date: '2026-11-03', queues: [option(274)] }));
    const view = render(registrar());
    await waitFor(() => expect(queueMocks.loadReceptionOptions).toHaveBeenCalledWith({ specialistId: '7', targetDate: '2026-11-03' }));
    await act(async () => { view.rerender(registrar('3')); });
    await waitFor(() => expect(screen.getByRole('button', { name: openName })).toBeEnabled());
    await act(async () => { resolveOld({ clinic_date: '2026-11-03', queues: [option(183, OPENED_AT)] }); });
    expect(screen.queryByRole('button', { name: closeName })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: openName }));
    await waitFor(() => expect(queueMocks.openReceptionForDoctor).toHaveBeenCalledExactlyOnceWith({
      specialistId: '3', targetDate: '2026-11-03', dailyQueueId: 274,
    }));
  });

  it('does not read registrar reception options in doctor mode', async () => {
    renderManager();
    await act(async () => {});
    expect(queueMocks.loadReceptionOptions).not.toHaveBeenCalled();
  });

});
