/**
 * DOCFLOW-FE-004 — the cardiology completion POST belongs to its initiating
 * queue/patient, even when an old server response arrives after switching.
 *
 * Runtime component test, not a source-string assertion. All people/visits
 * below are synthetic fixtures. No real EMR, PHI, or backend traffic.
 *
 * A success, rejection and ambiguous ACK all arrive *after* selecting B:
 * none may toast A's result, reset B, switch away from B or auto-call.
 * Positive control: a successful current A completion still resets and calls.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type TestSelection = {
  id: number;
  patient_id: number;
  visit_id: number;
  doctor_queue_entry_id: number;
  patient_name: string;
  source: string;
  status: string;
};
const A: TestSelection = {
  id: 1001, patient_id: 11, visit_id: 101,
  doctor_queue_entry_id: 1001, patient_name: 'SYNTHETIC A',
  source: 'doctor_queue', status: 'in_progress',
};
const B: TestSelection = {
  id: 2002, patient_id: 22, visit_id: 202,
  doctor_queue_entry_id: 2002, patient_name: 'SYNTHETIC B',
  source: 'doctor_queue', status: 'in_progress',
};

// The real panel owns the completion handler and selectedPatientRef.
// Only the shared navigation hook + presentational VisitTab are substituted.
const state = vi.hoisted(() => ({
  changeSelection: null as ((value: TestSelection | null) => void) | null,
  currentSelection: null as TestSelection | null,
  activeTab: 'visit',
  callNext: true,
}));

vi.mock('../../hooks/useDoctorPanelState', async () => {
  const ReactHooks = await import('react');
  const { useDoctorPanelState: useRealPanel } = await vi.importActual<typeof import('../../hooks/useDoctorPanelState')>('../../hooks/useDoctorPanelState');
  return {
    useDoctorPanelState: (options: Parameters<typeof useRealPanel>[0]) => {
      const panel = useRealPanel(options);
      const [selectedPatient, setSelectedPatient] = ReactHooks.useState<TestSelection | null>({
        id: 1001, patient_id: 11, visit_id: 101,
        doctor_queue_entry_id: 1001, patient_name: 'SYNTHETIC A',
        source: 'doctor_queue', status: 'in_progress',
      });
      state.changeSelection = setSelectedPatient;
      state.currentSelection = selectedPatient;
      state.activeTab = panel.activeTab;
      return {
        ...panel,
        selectedPatient,
        setSelectedPatient,
      };
    },
  };
});
vi.mock('../../contexts/ThemeContext', () => ({
  useTheme: () => ({
    isDark: false,
    getColor: () => '#777',
    getSpacing: () => 8,
    getFontSize: () => 14,
  }),
}));
vi.mock('../../hooks/useLocalStorage', () => ({
  useLocalStorage: (_key: string, initial: unknown) => [initial, vi.fn()],
}));
vi.mock('../../hooks/useSessionTimeoutWarning', () => ({
  useSessionTimeoutWarning: () => undefined,
}));
vi.mock('../../hooks/useCardiologistHotkeys', () => ({
  useCardiologistHotkeys: () => undefined,
}));
vi.mock('../../hooks/useVisitLifecycle', () => ({
  useVisitLifecycle: () => undefined,
}));
vi.mock('../../i18n/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../../components/common/ConfirmDialog', () => ({
  useConfirm: () => [async (options: { confirmationOption?: { onConfirm: (checked: boolean) => void } }) => {
    options.confirmationOption?.onConfirm(state.callNext);
    return true;
  }, null],
}));
vi.mock('../../components/cardiology/VisitTab', () => ({
  default: (props: {
    selectedPatient: TestSelection | null;
    onCancel: () => void;
    onComplete: (saved: Record<string, unknown>) => Promise<void>;
    loading?: boolean;
  }) => (
    <div
      data-testid="cardio-visit"
      data-patient={String(props.selectedPatient?.patient_id ?? 'none')}
      data-entry={String(props.selectedPatient?.doctor_queue_entry_id ?? 'none')}
      data-loading={String(props.loading ?? false)}
    >
      <button type="button" onClick={props.onCancel}>Cancel synthetic visit</button>
      <button
        type="button"
        data-testid="cardio-complete"
        disabled={props.loading}
        onClick={() => {
          void props.onComplete({
            complaints: 'SYNTHETIC complaint',
            diagnosis: 'SYNTHETIC diagnosis',
            icd10_code: 'R00',
            notes: 'SYNTHETIC note',
          });
        }}
      >Complete synthetic visit</button>
    </div>
  ),
}));
vi.mock('../../components/cardiology/CardiologyQueueTab', () => ({
  default: ({ onStartVisit, onOpenVisit }: {
    onStartVisit: (entry: TestSelection, result: TestSelection) => void;
    onOpenVisit: (entry: TestSelection, completed: boolean) => void;
  }) => (
    <div data-testid="cardio-queue">
      <button type="button" onClick={() => onStartVisit(B, B)}>Start B</button>
      <button type="button" onClick={() => onOpenVisit(B, true)}>Open B</button>
      <button type="button" onClick={() => {
        void queueService.startVisit(B.id).then(() => onStartVisit(B, B));
      }}>Delayed start B</button>
    </div>
  ),
}));
vi.mock('../../components/cardiology/AppointmentsTab', () => ({
  default: ({ onActionClick, onRowClick }: {
    onActionClick: (action: string, selection: TestSelection) => void;
    onRowClick: (selection: Record<string, unknown>) => void;
  }) => (
    <>
      <button type="button" onClick={() => onActionClick('cancel', B)}>
        Cancel synthetic appointment
      </button>
      <button type="button" onClick={() => onRowClick({ ...B, patient_fio: B.patient_name })}>Row B</button>
      <button type="button" onClick={() => onActionClick('view_emr', B)}>View B</button>
      <button type="button" onClick={() => onActionClick('complete', B)}>Complete B</button>
      <button type="button" onClick={() => onRowClick({
        ...B, patient_fio: B.patient_name, appointment_id: B.id, visit_id: null,
      })}>Resolve B</button>
    </>
  ),
}));
vi.mock('../../components/cardiology/PatientSearch', () => ({
  default: ({ onPick }: { onPick: (patient: {id: number}) => void }) => (
    <div data-testid="patient-search">
      <button type="button" onClick={() => onPick({ id: B.patient_id })}>Pick B</button>
      <button type="button" onClick={() => onPick({ id: A.patient_id })}>Pick A</button>
    </div>
  ),
}));
vi.mock('../../utils/canonicalVisit', () => ({ resolveCanonicalVisitId: vi.fn() }));
vi.mock('../../components/cardiology/ManualEcgForm', () => ({
  default: () => <div />,
}));
vi.mock('../../api/runtime', () => ({
  getApiBaseUrl: () => 'http://synthetic.invalid/api/v1',
}));
vi.mock('../../api/client', () => ({
  default: { get: vi.fn(), post: vi.fn() },
  getAuthSessionGeneration: () => 1, // Each synthetic test keeps one login generation.
}));
vi.mock('../../utils/tokenManager', () => ({
  default: { getAccessToken: () => 'synthetic-test-only-token' },
}));
vi.mock('../../utils/logger', () => ({
  default: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));
vi.mock('../../services/notify', () => ({
  default: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
vi.mock('../../services/queue', () => ({
  queueService: { completeVisit: vi.fn(), callNextWaiting: vi.fn(), startVisit: vi.fn() },
}));
vi.mock('../../services/panelPrint', () => ({
  printPanelTicket: vi.fn(),
}));

import apiClient from '../../api/client';
import { queueService } from '../../services/queue';
import notify from '../../services/notify';
import { resolveCanonicalVisitId } from '../../utils/canonicalVisit';
import { LabDirtyGuardProvider, useLabDirtyGuard } from '../../components/laboratory/LabDirtyGuardContext';
import CardiologistPanelUnified from '../CardiologistPanelUnified';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function RouteQueryProbe() {
  const location = useLocation();
  const { setPendingOperationSources } = useLabDirtyGuard();
  return (
    <>
      <button type="button" onClick={() => setPendingOperationSources(['synthetic'])}>Block navigation</button>
      <button type="button" onClick={() => setPendingOperationSources([])}>Allow navigation</button>
      <output data-testid="cardio-route-query">{location.search}</output>
      <Link to="?tab=patients&patientId=11&visit_id=101&filter=test">Patients A</Link>
      <Link to="?tab=queue&patientId=11&visit_id=101&filter=test">Queue A</Link>
      <Link to="?tab=patients&filter=test">Patients tab</Link>
      <Link to="?tab=appointments">Synthetic appointments</Link>
      <Link to="?tab=visit">Synthetic visit</Link>
      <Link to="?tab=blood">Synthetic blood</Link>
      <Link to="?patientId=22">Patient B</Link>
      <Link to="?patientId=33">Patient C</Link>
      <Link to="?patientId=22&visitId=202">Visit B</Link>
    </>
  );
}

async function mount(initialEntry = '/doctor/cardiology?tab=visit') {
  render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <LabDirtyGuardProvider>
        <CardiologistPanelUnified />
        <RouteQueryProbe />
      </LabDirtyGuardProvider>
    </MemoryRouter>,
  );
  await screen.findByTestId('cardio-visit');
  expect(screen.getByTestId('cardio-visit').getAttribute('data-patient')).toBe('11');
}

async function switchToB() {
  await act(async () => {
    state.changeSelection?.(B);
  });
  await waitFor(() => {
    expect(screen.getByTestId('cardio-visit').getAttribute('data-patient')).toBe('22');
  });
}

const patientRead = vi.fn<(url: string) => unknown>();
const visitRead = vi.fn<(url: string) => unknown>();

beforeEach(() => {
  patientRead.mockReset();
  visitRead.mockReset();
  vi.clearAllMocks();
  state.changeSelection = null;
  state.currentSelection = null;
  state.activeTab = 'visit';
  state.callNext = true;
  vi.mocked(apiClient.get).mockImplementation(async (url: unknown) => {
    if (typeof url === 'string' && url.startsWith('/patients/')) return { data: await patientRead(url) } as never;
    if (typeof url === 'string' && url.startsWith('/v2/emr/')) return { data: await visitRead(url) } as never;
    if (url === '/doctor/my-info') return { data: { doctor: { id: 1 } } } as never;
    if (url === '/registrar/queues/today') return { data: { queues: [] } } as never;
    return { data: {} } as never;
  });
  vi.mocked(queueService.callNextWaiting).mockResolvedValue({ success: false } as never);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('cardiology header patient selection', () => {
  it.each([
    ['Patients A', 'Pick B', 'patients', 22, null],
    ['Patients A', 'Pick A', 'patients', 11, null],
    ['Patients A', 'Row B', 'visit', 22, 202],
    ['Patients A', 'View B', 'visit', 22, 202],
    ['Patients A', 'Complete B', 'visit', 22, 202],
    ['Queue A', 'Start B', 'visit', 22, 202],
    ['Queue A', 'Open B', 'visit', 22, 202],
  ] as const)('retires the link on %s → %s only when the guard allows it', async (from, action, tab, patient, visit) => {
    await mount('/doctor/cardiology?tab=visit&patientId=11&visit_id=101');
    fireEvent.click(screen.getByText(from));
    const button = await screen.findByText(action);
    fireEvent.click(screen.getByText('Block navigation'));
    await act(async () => fireEvent.click(button));
    expect(state.currentSelection).toMatchObject(A);
    expect(visitRead).not.toHaveBeenCalledWith('/v2/emr/202');
    expect(screen.getByTestId('cardio-route-query').textContent).toContain('patientId=11');

    fireEvent.click(screen.getByText('Allow navigation'));
    await act(async () => fireEvent.click(button));
    await waitFor(() => expect(screen.getByTestId('cardio-route-query').textContent).toBe(`?tab=${tab}&filter=test`));
    expect(state.currentSelection).toMatchObject({ patient_id: patient, visit_id: visit });
    if (visit) {
      expect(screen.getByTestId('cardio-visit').dataset.patient).toBe(String(patient));
    }
    // The keyed editor is mocked here. The panel must never fetch a second
    // copy of a manually selected visit or retry the outgoing link.
    expect(visitRead).not.toHaveBeenCalled();
  });

  it('keeps a later search pick when an appointment resolves on the same unlinked tab', async () => {
    const pending = deferred<number>();
    vi.mocked(resolveCanonicalVisitId).mockReturnValue(pending.promise);
    await mount();
    fireEvent.click(screen.getByText('Synthetic appointments'));
    fireEvent.click(await screen.findByText('Resolve B'));
    expect(resolveCanonicalVisitId).toHaveBeenCalledWith(B.id);
    fireEvent.click(screen.getByText('Pick A'));
    await act(async () => pending.resolve(202));
    expect(state.activeTab).toBe('appointments');
    expect(state.currentSelection).toMatchObject({ patient_id: 11, visit_id: null, source: 'patient_search' });
    expect(visitRead).not.toHaveBeenCalledWith('/v2/emr/202');
  });

  it('clears the patient link on explicit cancel and does not rehydrate the old visit', async () => {
    patientRead.mockResolvedValue({ id: 11 });
    visitRead.mockResolvedValue({ patient_id: 11, visit_id: 101 });
    await mount('/doctor/cardiology?tab=visit&patientId=11&visit_id=101&filter=test');
    await act(async () => fireEvent.click(screen.getByText('Cancel synthetic visit')));
    expect(state.currentSelection).toBeNull();
    expect(screen.getByTestId('cardio-route-query').textContent).toBe('?tab=queue&filter=test');
    expect(patientRead).not.toHaveBeenCalled();
  });

  it.each([
    ['Patients A', 'Resolve B', 'Queue A', 'queue'],
    ['Queue A', 'Delayed start B', 'Patients A', 'patients'],
  ])('drops a late %s → %s after a tab change retaining the original IDs', async (from, action, target, tab) => {
    const pending = deferred<number>();
    vi.mocked(resolveCanonicalVisitId).mockReturnValue(pending.promise);
    vi.mocked(queueService.startVisit).mockReturnValue(pending.promise as never);
    await mount('/doctor/cardiology?tab=visit&patientId=11&visit_id=101');
    fireEvent.click(screen.getByText(from));
    fireEvent.click(await screen.findByText(action));
    fireEvent.click(screen.getByText(target));
    await waitFor(() => expect(state.activeTab).toBe(tab));
    await act(async () => pending.resolve(202));
    expect(state.activeTab).toBe(tab);
    expect(state.currentSelection).toMatchObject(A);
    expect(visitRead).not.toHaveBeenCalledWith('/v2/emr/202');
  });

  it.each([B, { ...A, visit_id: 102 }])('discards an open blood test on switch to $patient_id/$visit_id', async next => {
    await mount();
    fireEvent.click(screen.getByText('Synthetic blood'));
    fireEvent.click(await screen.findByText('cardio.cardio_blood_manual_input'));
    const field = screen.getByLabelText('cardio.cardio_blood_total_ch_label');
    fireEvent.change(field, { target: { value: '5' } });
    await act(async () => state.changeSelection?.(next));
    expect(screen.queryByLabelText('cardio.cardio_blood_date_aria')).toBeNull();
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure'])('isolates a delayed blood test %s from the new draft', async outcome => {
    const save = deferred<void>();
    vi.mocked(apiClient.post).mockReturnValueOnce(save.promise as never);
    await mount();
    fireEvent.click(screen.getByText('Synthetic blood'));
    fireEvent.click(await screen.findByText('cardio.cardio_blood_manual_input'));
    const field = screen.getByLabelText('cardio.cardio_blood_total_ch_label');
    fireEvent.change(field, { target: { value: '5' } });
    fireEvent.submit(field.closest('form')!);
    expect(apiClient.post).toHaveBeenCalledWith('/cardio/blood-tests',
      expect.objectContaining({ patient_id: 11, visit_id: 101, cholesterol_total: 5 }), { silent: true });
    await act(async () => state.changeSelection?.(B));
    fireEvent.click(screen.getByText('cardio.cardio_blood_manual_input'));
    const newField = screen.getByLabelText('cardio.cardio_blood_total_ch_label');
    expect(newField).toHaveValue(null);
    fireEvent.change(newField, { target: { value: '4' } });
    vi.mocked(notify.error).mockClear();
    await act(async () => outcome === 'success' ? save.resolve() : save.reject(new Error('late')));
    expect(screen.getByLabelText('cardio.cardio_blood_total_ch_label')).toHaveValue(4);
    expect(notify.success).not.toHaveBeenCalled();
    expect(notify.error).not.toHaveBeenCalled();
    expect(apiClient.post).toHaveBeenCalledTimes(1);
  });

  it('replaces an earlier selection and ignores a late response after a second link', async () => {
    const delayed = deferred<{ id: number; last_name: string }>();
    patientRead.mockImplementation(url => url === '/patients/22'
      ? delayed.promise : { id: 33, last_name: 'SYNTHETIC-C' });
    await mount('/doctor/cardiology?patientId=11&visitId=101');
    fireEvent.click(screen.getByText('Patient B'));
    await waitFor(() => expect(state.currentSelection).toBeNull());
    expect(patientRead).toHaveBeenCalledWith('/patients/22');
    fireEvent.click(screen.getByText('Patient C'));
    await waitFor(() => expect(state.currentSelection?.patient_id).toBe(33));
    await act(async () => delayed.resolve({ id: 22, last_name: 'SYNTHETIC-B' }));
    expect(state.currentSelection).toMatchObject({ patient_id: 33, visit_id: null });
    expect(state.currentSelection).not.toHaveProperty('doctor_queue_entry_id');
    expect(notify.info).not.toHaveBeenCalled();
  });

  it('rejects a response for the wrong patient', async () => {
    patientRead.mockResolvedValue({ id: 33 });
    await mount();
    await act(async () => fireEvent.click(screen.getByText('Patient B')));
    expect(state.currentSelection).toBeNull();
  });

  it('does not attach an unverified visit to a patient', async () => {
    patientRead.mockResolvedValue({ id: 22 });
    visitRead.mockResolvedValue({ visit_id: 202, patient_id: 33 });
    await mount();
    await act(async () => fireEvent.click(screen.getByText('Visit B')));
    expect(visitRead).toHaveBeenCalledWith('/v2/emr/202');
    expect(state.currentSelection).toBeNull();
  });

  it('loads a confirmed patient and visit pair without retaining the previous appointment', async () => {
    patientRead.mockResolvedValue({ id: 22, last_name: 'SYNTHETIC-B' });
    visitRead.mockResolvedValue({ visit_id: 202, patient_id: 22 });
    await mount();
    fireEvent.click(screen.getByText('Visit B'));
    await waitFor(() => expect(state.currentSelection).toMatchObject({ patient_id: 22, visit_id: 202 }));
    expect(state.currentSelection).not.toHaveProperty('doctor_queue_entry_id');
    expect(state.activeTab).toBe('visit');
  });

  it('preserves a later manual choice while the new link is resolving', async () => {
    const delayed = deferred<{ id: number }>();
    patientRead.mockReturnValue(delayed.promise);
    await mount();
    fireEvent.click(screen.getByText('Patient B'));
    await waitFor(() => expect(state.currentSelection).toBeNull());
    await act(async () => state.changeSelection?.(A));
    await act(async () => delayed.resolve({ id: 22 }));
    expect(state.currentSelection).toMatchObject({ patient_id: 11, visit_id: 101 });
  });
});

describe('cardiology visit deep links', () => {
  it.each([
    { label: 'another visit moves first', otherVisitId: 102, keepOriginal: true },
    { label: 'the only row has no visit', otherVisitId: null, keepOriginal: false },
  ])('pins a visit opened through a patient-only link when $label', async ({ otherVisitId, keepOriginal }) => {
    const original = { id: 1001, appointment_id: 501, patient_id: 11, visit_id: 101, patient_name: 'SYNTHETIC A', status: 'in_progress' };
    const other = { ...original, id: 1002, appointment_id: 502, visit_id: otherVisitId, status: 'completed' };
    let refreshed = false;
    vi.mocked(apiClient.get).mockImplementation(async (url: unknown) => {
      if (url === '/doctor/my-info') return { data: { doctor: { id: 1 } } } as never;
      if (url === '/registrar/queues/today') {
        const entries = refreshed
          ? [other, ...(keepOriginal ? [{ ...original, status: 'diagnostics' }] : [])]
          : [original];
        return { data: { queues: [{ specialist_id: 1, specialty: 'cardiology', entries }] } } as never;
      }
      return { data: {} } as never;
    });

    await mount('/doctor/cardiology?tab=visit&patientId=11');
    await waitFor(() => expect(state.currentSelection).toMatchObject({ appointment_id: 501, visit_id: 101 }));
    refreshed = true;
    vi.useFakeTimers();
    await act(async () => {
      window.dispatchEvent(new Event('queueUpdated'));
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(vi.mocked(apiClient.get).mock.calls.filter(([url]) => url === '/registrar/queues/today')).toHaveLength(2);
    expect(state.currentSelection).toMatchObject({
      appointment_id: 501, patient_id: 11, visit_id: 101, status: keepOriginal ? 'diagnostics' : 'in_progress',
    });
  });

  it('keeps the requested visit when an earlier queue row belongs to the same patient', async () => {
    vi.mocked(apiClient.get).mockImplementation(async (url: unknown) => {
      if (url === '/doctor/my-info') return { data: { doctor: { id: 1 } } } as never;
      if (url === '/registrar/queues/today') return { data: { queues: [{
        specialist_id: 1, specialty: 'cardiology', entries: [
          { id: 1000, patient_id: 11, visit_id: 100, patient_name: 'SYNTHETIC A' },
          { id: 1001, patient_id: 11, visit_id: 101, patient_name: 'SYNTHETIC A' },
        ],
      }] } } as never;
      return { data: {} } as never;
    });

    await mount('/doctor/cardiology?tab=visit&patientId=11&visitId=101');
    await waitFor(() => expect(state.currentSelection?.source).toBe('appointments'));
    expect(state.currentSelection?.patient_id).toBe(11);
    expect(state.currentSelection?.visit_id).toBe(101);
  });
});

describe('DOCFLOW-FE-004 — deferred cardiology completion ACK respects live selection', () => {
  it.each([
    { label: 'success', response: { success: true } },
    { label: 'rejected', response: { success: false, message: 'SYNTHETIC A rejected' } },
    { label: 'ambiguous', response: { success: false, unknown: true, message: 'SYNTHETIC A ambiguous' } },
  ])('drops a late $label A reply after selecting B, without B UI/reset/toast or auto-call', async ({ response }) => {
    const held = deferred<typeof response>();
    vi.mocked(queueService.completeVisit).mockReturnValue(held.promise as never);
    await mount();
    vi.mocked(notify.success).mockClear();
    vi.mocked(notify.error).mockClear();

    fireEvent.click(screen.getByTestId('cardio-complete'));
    await waitFor(() => expect(queueService.completeVisit).toHaveBeenCalledWith(
      A.doctor_queue_entry_id,
      expect.objectContaining({ patient_id: A.patient_id }),
    ));

    await switchToB();
    const backgroundGetCalls = vi.mocked(apiClient.get).mock.calls.length;
    await act(async () => {
      held.resolve(response);
      await held.promise;
      await Promise.resolve();
    });

    expect(state.currentSelection?.patient_id).toBe(B.patient_id);
    expect(state.activeTab).toBe('visit');
    expect(screen.getByTestId('cardio-route-query').textContent).toContain('tab=visit');
    expect(screen.getByTestId('cardio-visit').getAttribute('data-patient')).toBe('22');
    expect(screen.getByTestId('cardio-visit').getAttribute('data-entry')).toBe('2002');
    // An old A completion must not leave B's controls permanently busy.
    expect(screen.getByTestId('cardio-visit').getAttribute('data-loading')).toBe('false');
    expect(vi.mocked(notify.success)).not.toHaveBeenCalled();
    expect(vi.mocked(notify.error)).not.toHaveBeenCalled();
    expect(queueService.callNextWaiting).not.toHaveBeenCalled();
    // An old ambiguous A ACK must not initiate B-context reconciliation.
    if (response.unknown === true) {
      expect(vi.mocked(apiClient.get).mock.calls.length).toBe(backgroundGetCalls);
    }
  });

  it('retires the completed visit without leaving the patients tab on late success', async () => {
    state.callNext = true;
    const held = deferred<{ success: boolean }>();
    vi.mocked(queueService.completeVisit).mockReturnValue(held.promise as never);
    await mount();
    fireEvent.click(screen.getByTestId('cardio-complete'));
    await waitFor(() => expect(queueService.completeVisit).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByText('Patients tab'));
    await waitFor(() => expect(state.activeTab).toBe('patients'));
    await act(async () => { held.resolve({ success: true }); await held.promise; });
    expect(state.currentSelection).toBeNull();
    expect(state.activeTab).toBe('patients');
    expect(screen.getByTestId('cardio-route-query').textContent).toBe('?tab=patients&filter=test');
    expect(queueService.callNextWaiting).not.toHaveBeenCalled();
  });

  it('does not reset a newer visit for the same patient and queue entry after a late completion', async () => {
    const held = deferred<{ success: boolean }>();
    vi.mocked(queueService.completeVisit).mockReturnValue(held.promise as never);
    await mount();
    vi.mocked(notify.success).mockClear();
    vi.mocked(notify.error).mockClear();
    fireEvent.click(screen.getByTestId('cardio-complete'));
    await waitFor(() => expect(queueService.completeVisit).toHaveBeenCalledTimes(1));
    await act(async () => { state.changeSelection?.({ ...A, visit_id: 303 }); });
    await act(async () => { held.resolve({ success: true }); await held.promise; });
    expect(state.currentSelection?.visit_id).toBe(303);
    expect(state.activeTab).toBe('visit');
    expect(notify.success).not.toHaveBeenCalled();
    expect(notify.error).not.toHaveBeenCalled();
    expect(queueService.callNextWaiting).not.toHaveBeenCalled();
  });

  it('drops a late network rejection from A after switching to B, without an A error toast', async () => {
    const held = deferred<{ success: boolean }>();
    vi.mocked(queueService.completeVisit).mockReturnValue(held.promise as never);
    await mount();
    vi.mocked(notify.error).mockClear();
    vi.mocked(notify.success).mockClear();

    fireEvent.click(screen.getByTestId('cardio-complete'));
    await waitFor(() => expect(queueService.completeVisit).toHaveBeenCalledTimes(1));
    await switchToB();

    await act(async () => {
      held.reject(new Error('SYNTHETIC failed A transport'));
      await held.promise.catch(() => undefined);
      await Promise.resolve();
    });

    expect(state.currentSelection?.patient_id).toBe(22);
    expect(state.activeTab).toBe('visit');
    expect(screen.getByTestId('cardio-route-query').textContent).toContain('tab=visit');
    expect(screen.getByTestId('cardio-visit').getAttribute('data-patient')).toBe('22');
    expect(screen.getByTestId('cardio-visit').getAttribute('data-loading')).toBe('false');
    expect(vi.mocked(notify.error)).not.toHaveBeenCalled();
    expect(vi.mocked(notify.success)).not.toHaveBeenCalled();
    expect(queueService.callNextWaiting).not.toHaveBeenCalled();
  });

  it.each([
    { first: 'cancel', last: 'completion' },
    { first: 'completion', last: 'cancel' },
  ] as const)('keeps completion locked while $last is pending after $first settles', async ({ first, last }) => {
    const completion = deferred<{ success: boolean }>();
    const cancellation = deferred<{ status: number }>();
    const cancelPath = `/doctor/queue/${B.doctor_queue_entry_id}/cancel`;
    vi.mocked(queueService.completeVisit).mockReturnValue(completion.promise as never);
    vi.mocked(apiClient.post).mockReturnValueOnce(cancellation.promise as never);

    await mount();
    fireEvent.click(screen.getByTestId('cardio-complete'));
    await waitFor(() => expect(queueService.completeVisit).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('link', { name: 'Synthetic appointments' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel synthetic appointment' }));
    await waitFor(() => expect(apiClient.post).toHaveBeenCalledWith(cancelPath, undefined, { silent: true }));
    fireEvent.click(screen.getByRole('link', { name: 'Synthetic visit' }));
    expect(await screen.findByTestId('cardio-complete')).toBeDisabled();

    const settle = {
      cancel: () => cancellation.resolve({ status: 200 }),
      completion: () => completion.resolve({ success: false }),
    };
    await act(async () => settle[first]());
    expect(screen.getByTestId('cardio-complete')).toBeDisabled();

    await act(async () => settle[last]());
    expect(screen.getByTestId('cardio-complete')).toBeEnabled();
    expect(queueService.completeVisit).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('finishes the current visit and honors call next choice %s', async (callNext) => {
    state.callNext = callNext;
    const held = deferred<{ success: boolean }>();
    vi.mocked(queueService.completeVisit).mockReturnValue(held.promise as never);
    await mount('/doctor/cardiology?tab=visit&patientId=11&visitId=101');
    vi.mocked(notify.success).mockClear();
    vi.mocked(notify.error).mockClear();

    fireEvent.click(screen.getByTestId('cardio-complete'));
    await waitFor(() => expect(queueService.completeVisit).toHaveBeenCalledTimes(1));
    await act(async () => {
      held.resolve({ success: true });
      await held.promise;
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(state.currentSelection).toBeNull();
      expect(state.activeTab).toBe('queue');
      const query = screen.getByTestId('cardio-route-query').textContent ?? '';
      expect(query).toContain('tab=queue');
      expect(query).not.toContain('patientId=');
      expect(query).not.toContain('visitId=');
      expect(query).not.toContain('visit_id=');
    });
    expect(vi.mocked(notify.success)).toHaveBeenCalledWith('cardio.visit_completed');
    expect(vi.mocked(notify.error)).not.toHaveBeenCalled();
    expect(queueService.callNextWaiting).toHaveBeenCalledTimes(callNext ? 1 : 0);
  });
});
