/**
 * DERMAURL-FE-001 / DERMAURL-FE-002 (audit 3892, post-merge group 7
 * «dermatology deep links») — fail-first regressions for the URL
 * patient/visit resolution in DermatologistPanelUnified:
 *
 * - DERMAURL-FE-001: a deep link with a CONTRADICTORY patientId + visitId
 *   pair must not produce an unverified patient/visit context in the EMR
 *   editor. When both IDs are supplied, the matched queue row must
 *   satisfy both; an unmatched pair must fail closed (no synthetic
 *   patient with a fabricated visit), never open the editor at the
 *   URL-supplied visit.
 * - DERMAURL-FE-002: a manual patient selection made after a deep link
 *   was applied must survive — the URL resolution must not clobber it
 *   back to the stale deep-link target on every state change.
 *
 * Red-first: on the pre-fix source the mixed-pair and fallback cases fail
 * (the editor renders a fabricated context), and the manual-selection
 * case fails (the URL row is re-applied over the clinician's choice). The
 * consistent-pair control passes on both.
 */
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useLocation, useNavigate } from 'react-router-dom';
import { renderWithProviders } from '../../test/renderWithProviders';

const holder = vi.hoisted(() => ({
  manualPatient: null as Record<string, unknown> | null,
  navigate: null as ((to: string) => void) | null,
}));

function NavigateProbe() {
  const navigate = useNavigate();
  holder.navigate = navigate as unknown as (to: string) => void;
  return <output data-testid="current-route">{useLocation().search}</output>;
}

vi.mock('../../api/client', () => ({
  api: { get: vi.fn(), post: vi.fn() },
  getAuthSessionGeneration: () => principalCounter,
}));
vi.mock('../../api/runtime', () => ({
  getApiBaseUrl: () => 'http://synthetic.test/api/v1',
  getApiOrigin: () => 'http://synthetic.test',
}));
vi.mock('../../utils/tokenManager', () => ({
  default: { getAccessToken: vi.fn() },
}));
vi.mock('../../utils/canonicalVisit', () => ({
  resolveCanonicalVisitId: async (row: { visit_id?: unknown }) =>
    (row?.visit_id ?? null) as string | number | null,
}));
vi.mock('../../utils/logger', () => ({
  default: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));
vi.mock('../../services/notify', () => ({
  default: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock('../../services/queue', () => ({
  queueService: { completeVisit: vi.fn(), callNextWaiting: vi.fn(), startVisit: vi.fn() },
}));
vi.mock('../../services/print', () => ({
  printService: { printPrescription: vi.fn() },
}));
vi.mock('../../services/panelPrint', () => ({
  printPanelTicket: vi.fn(),
}));
vi.mock('../../stores/auth', () => ({
  getState: () => ({ token: null, profile: null }),
  subscribe: () => () => undefined,
}));
vi.mock('../../components/emr-v2/EMRContainerV2', () => ({
  EMRContainerV2: (props: { visitId?: unknown; patientId?: unknown; onDirtyChange?: unknown; isReadOnly?: boolean; readOnlyActions?: string }) => (
    <div
      data-testid="emr-editor"
      data-readonly={String(props.isReadOnly)}
      data-actions={props.readOnlyActions}
      data-visit={String(props.visitId ?? '')}
      data-patient={String(props.patientId ?? '')}
      data-dirty-callback={typeof props.onDirtyChange === 'function' ? 'yes' : 'no'}
    />
  ),
}));
vi.mock('../../components/dermatology/DermaVisitGallery', () => ({
  default: ({ readOnly }: { readOnly: boolean }) => <div data-testid="derma-gallery" data-readonly={String(readOnly)} />,
}));
vi.mock('../../components/QueueIntegration', () => ({
  default: ({ onOpenVisit }: { onOpenVisit: (patientId: number, visitId: number) => void }) => (
    <button data-testid="queue-integration" type="button" onClick={() => onOpenVisit(40, 55)}>
      Open synthetic visit B
    </button>
  ),
}));
vi.mock('../../components/tables/EnhancedAppointmentsTable', () => ({
  default: () => <div data-testid="appointments-table" />,
}));
vi.mock('../../components/dermatology/DermaPatientsTab', () => ({
  // Exposes the real manual selection path: onSelectPatient.
  default: (props: { onSelectPatient?: (patient: Record<string, unknown>) => void }) => (
    <button
      type="button"
      data-testid="patients-tab"
      aria-label="Select the synthetic patient"
      onClick={() => props.onSelectPatient?.(holder.manualPatient as Record<string, unknown>)}
    />
  ),
}));
vi.mock('../../components/ai/AIAssistant', () => ({ default: () => <div /> }));
vi.mock('../../components/VisitTimeline', () => ({ default: () => <div /> }));
vi.mock('../../components/doctor/AppointmentSummaryBar', () => ({ default: () => <div /> }));
vi.mock('../../components/common/EditPatientModal', () => ({ default: () => <div /> }));
vi.mock('../../components/common/ScheduleNextModal', () => ({
  default: () => <div data-testid="schedule-next-modal" />,
}));
vi.mock('../../components/common/SessionWarningModal', () => ({ default: () => <div /> }));
vi.mock('../../components/common/ConfirmDialog', () => ({
  useConfirm: () => [() => Promise.resolve(true), null],
}));
vi.mock('../../hooks/useSessionTimeoutWarning', () => ({
  useSessionTimeoutWarning: () => undefined,
}));
vi.mock('../../hooks/useVisitLifecycle', () => ({ useVisitLifecycle: vi.fn() }));
vi.mock('../../useDermatologyPatientHistory', () => ({
  useDermatologyPatientHistory: () => ({
    appointments: [],
    skinExaminations: [],
    cosmeticProcedures: [],
    skinExaminationsTotal: 0,
    cosmeticProceduresTotal: 0,
    hasMoreExaminations: false,
    hasMoreProcedures: false,
    loadingMoreExaminations: false,
    loadingMoreProcedures: false,
    loadMoreExaminations: () => undefined,
    loadMoreProcedures: () => undefined,
    loading: false,
    ready: true,
    error: null,
  }),
}));

import { api } from '../../api/client';
import notify from '../../services/notify';
import tokenManager from '../../utils/tokenManager';
import DermatologistPanelUnified from '../DermatologistPanelUnified';

const mockedGet = vi.mocked(api.get);

function queueResponse(rows: Array<Record<string, unknown>>) {
  return {
    data: { queues: [{ specialty: 'derma', entries: rows }] },
    status: 200,
  } as never;
}

const ROW_PATIENT_23 = {
  id: 501,
  appointment_id: 40,
  patient_id: 23,
  patient_name: 'SYNTHETIC PATIENT A',
  phone: '100',
  status: 'waiting',
  visit_id: 98,
};

const ROW_PATIENT_40 = {
  id: 502,
  appointment_id: 41,
  patient_id: 40,
  patient_name: 'SYNTHETIC PATIENT B',
  phone: '200',
  status: 'waiting',
  visit_id: 55,
};

let principalCounter = 0;

function mountPanel(initialEntry: string, rows: Array<Record<string, unknown>>, visit?: Record<string, unknown> | Promise<Record<string, unknown>>) {
  principalCounter += 1;
  vi.mocked(tokenManager.getAccessToken).mockReturnValue(`deep-link-principal-${principalCounter}`);
  mockedGet.mockReset();
  mockedGet.mockImplementation(async (url: unknown) => {
    const path = String(url);
    if (path === '/registrar/queues/today') return queueResponse(rows);
    if (path === '/visits/visits/77' && visit) return { data: { visit: await visit }, status: 200 } as never;
    if (path === '/appointments/40/status') {
      return { data: { visit_id: 98, emr: { id: 1, is_draft: false }, prescription: null, can_create_prescription: true, can_complete: true }, status: 200 } as never;
    }
    if (path === '/appointments/41/status') {
      return { data: { visit_id: 55, emr: { id: 2, is_draft: false }, prescription: null, can_create_prescription: true, can_complete: true }, status: 200 } as never;
    }
    if (path.startsWith('/v2/emr/')) {
      return { data: { id: 3, is_draft: false, visit_id: Number(path.split('/').pop()) }, status: 200 } as never;
    }
    throw new Error(`unexpected GET ${path}`);
  });
  return renderWithProviders(
    <>
      <DermatologistPanelUnified />
      <NavigateProbe />
    </>,
    {
      routerProps: { initialEntries: [initialEntry] },
    },
  );
}

function emrEditor(): HTMLElement | null {
  return screen.queryByTestId('emr-editor');
}

describe('DERMAURL-FE-001 — contradictory patientId + visitId deep link fails closed', () => {
  it('does not open the EMR editor for a mixed pair (pre-fix: visit 77 rendered under patient 23)', async () => {
    mountPanel('/doctor/dermatology?patientId=23&visitId=77', [ROW_PATIENT_23]);

    await waitFor(() => expect(mockedGet).toHaveBeenCalledWith('/registrar/queues/today'));

    // The deep-link row matches patient 23 but belongs to visit 98 — the
    // URL pair (23, 77) must not be combined into an editor context.
    await waitFor(() => {
      expect(emrEditor()).toBeNull();
    }, { timeout: 2500 });
  });

  it('does not fabricate a synthetic patient/visit pair when no row matches (pre-fix: editor at visit 77)', async () => {
    mountPanel('/doctor/dermatology?patientId=23&visitId=77', [ROW_PATIENT_40]);

    await waitFor(() => expect(mockedGet).toHaveBeenCalledWith('/registrar/queues/today'));

    await waitFor(() => {
      expect(emrEditor()).toBeNull();
    }, { timeout: 2500 });
  });

  it('positive control: a consistent pair opens the editor with the row\'s own visit', async () => {
    mountPanel('/doctor/dermatology?patientId=23&visitId=98', [ROW_PATIENT_23]);

    const editor = await screen.findByTestId('emr-editor');
    expect(editor.getAttribute('data-visit')).toBe('98');
    expect(editor.getAttribute('data-patient')).toBe('23');
  });
});

describe('DERMAURL-FE-002 — a manual selection survives the applied deep link', () => {
  it.each([
    'patientId=40&visitId=98x',
    'patientId=23&patientId=40&visitId=98',
    'patientId=23&visitId=98&visit_id=55',
  ])('retires an active editor on an invalid explicit visit link (%s)', async (query) => {
    mountPanel('/doctor/dermatology?patientId=23&visitId=98', [ROW_PATIENT_23, ROW_PATIENT_40]);
    expect((await screen.findByTestId('emr-editor')).getAttribute('data-visit')).toBe('98');
    await act(async () => holder.navigate?.('/doctor/dermatology?tab=visit&' + query));
    expect(emrEditor()).toBeNull();
    expect(mockedGet).not.toHaveBeenCalledWith('/appointments/41/status');
    await act(async () => holder.navigate?.('/doctor/dermatology?tab=visit&patientId=40&visitId=55'));
    expect((await screen.findByTestId('emr-editor')).getAttribute('data-patient')).toBe('40');
  });

  it('preserves the current visit on ordinary tab navigation without identity parameters', async () => {
    mountPanel('/doctor/dermatology?patientId=23&visitId=98', [ROW_PATIENT_23]);
    await screen.findByTestId('emr-editor');
    await act(async () => holder.navigate?.('/doctor/dermatology?tab=patients'));
    await act(async () => holder.navigate?.('/doctor/dermatology?tab=visit'));
    expect(emrEditor()?.getAttribute('data-patient')).toBe('23');
    expect(emrEditor()?.getAttribute('data-visit')).toBe('98');
  });

  it('replaces an open visit when the header selects another patient and visit', async () => {
    vi.mocked(notify.info).mockClear();
    mountPanel('/doctor/dermatology?patientId=23&visitId=98', [ROW_PATIENT_23, ROW_PATIENT_40]);
    expect((await screen.findByTestId('emr-editor')).getAttribute('data-visit')).toBe('98');

    await act(async () => holder.navigate?.('/doctor/dermatology?patientId=40&visitId=55'));
    await waitFor(() => {
      expect(emrEditor()?.getAttribute('data-patient')).toBe('40');
      expect(emrEditor()?.getAttribute('data-visit')).toBe('55');
    });
    expect(mockedGet).toHaveBeenCalledWith('/appointments/41/status');
    expect(vi.mocked(notify.info).mock.calls.flat()).not.toContainEqual(expect.stringContaining('SYNTHETIC PATIENT A'));
  });

  it('closes the previous editor when a different link cannot be verified', async () => {
    mountPanel('/doctor/dermatology?patientId=23&visitId=98', [ROW_PATIENT_23, ROW_PATIENT_40]);
    await screen.findByTestId('emr-editor');
    await act(async () => holder.navigate?.('/doctor/dermatology?patientId=40&visitId=98'));
    await waitFor(() => expect(emrEditor()).toBeNull());
    expect(mockedGet).not.toHaveBeenCalledWith('/appointments/41/status');
  });

  it('retires the previous editor while a new visit awaits queue confirmation', async () => {
    mountPanel('/doctor/dermatology?patientId=23&visitId=98', [ROW_PATIENT_23]);
    await screen.findByTestId('emr-editor');
    await waitFor(() => expect(mockedGet).toHaveBeenCalledWith('/appointments/40/status'));
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);
    let release!: () => void;
    const pending = new Promise<never>(resolve => {
      release = () => resolve(queueResponse([ROW_PATIENT_40]));
    });
    const original = mockedGet.getMockImplementation()!;
    mockedGet.mockImplementation((url, ...args) => (
      url === '/registrar/queues/today' ? pending : original(url, ...args)
    ));
    try {
      await act(async () => holder.navigate?.('/doctor/dermatology?patientId=40&visitId=55'));
      expect(mockedGet.mock.calls.filter(([url]) => url === '/registrar/queues/today')).toHaveLength(2);
      expect(emrEditor()).toBeNull();
    } finally {
      now.mockRestore();
      await act(async () => release());
    }
    const editor = await screen.findByTestId('emr-editor');
    expect(editor.getAttribute('data-patient')).toBe('40');
    expect(editor.getAttribute('data-visit')).toBe('55');
  });

  it('does not accept a partial visit number in the queue as ownership proof', async () => {
    mountPanel('/doctor/dermatology?patientId=23&visitId=98', [{ ...ROW_PATIENT_23, visit_id: '98x' }]);
    await screen.findByTestId('patients-tab');
    expect(emrEditor()).toBeNull();
    expect(mockedGet).not.toHaveBeenCalledWith('/appointments/40/status');
  });

  it('honors an explicit Patients tab when a visit link resolves', async () => {
    mountPanel('/doctor/dermatology?tab=patients&patientId=23&visitId=98', [ROW_PATIENT_23]);
    await waitFor(() => expect(mockedGet).toHaveBeenCalledWith('/appointments/40/status'));
    expect(screen.getByTestId('patients-tab')).toBeInTheDocument();
    expect(emrEditor()).toBeNull();
  });

  it('keeps a manual selection after a patient-only link matched a row with a visit', async () => {
    holder.manualPatient = ROW_PATIENT_40;
    mountPanel('/doctor/dermatology?patientId=23', [ROW_PATIENT_23, ROW_PATIENT_40]);
    await waitFor(() => expect(mockedGet).toHaveBeenCalledWith('/appointments/40/status'));
    fireEvent.click(screen.getByTestId('patients-tab'));
    await waitFor(() => expect(screen.getByTestId('current-route').textContent).toBe('?tab=patients'));
    await act(async () => holder.navigate?.('/doctor/dermatology?tab=visit'));
    const editor = await screen.findByTestId('emr-editor');
    expect(editor.getAttribute('data-patient')).toBe('40');
    expect(editor.getAttribute('data-visit')).toBe('55');
  });

  it('keeps the clinician\'s later selection instead of re-applying the URL row (pre-fix: clobbered back)', async () => {
    holder.manualPatient = {
      id: 40,
      patient_id: 40,
      visit_id: 55,
      patient_name: 'SYNTHETIC PATIENT B',
      appointment_id: 41,
    };
    mountPanel('/doctor/dermatology?patientId=23&visitId=98', [ROW_PATIENT_23, ROW_PATIENT_40]);

    // The deep link resolves first (patient 23 / visit 98).
    await screen.findByTestId('emr-editor');
    expect(emrEditor()?.getAttribute('data-patient')).toBe('23');

    // The clinician opens the patients tab (URL params persist) and
    // manually selects patient B through the patient search path.
    holder.navigate?.('/doctor/dermatology?tab=patients&patientId=23&visitId=98');
    fireEvent.click(await screen.findByTestId('patients-tab'));

    // The clinician returns to the visit tab; the editor must open
    // patient B's visit, and it must STILL be patient B after settling.
    await waitFor(() => expect(screen.getByTestId('current-route').textContent).toBe('?tab=patients'));
    await act(async () => holder.navigate?.('/doctor/dermatology?tab=visit'));
    await waitFor(() => {
      expect(emrEditor()?.getAttribute('data-patient')).toBe('40');
      expect(emrEditor()?.getAttribute('data-visit')).toBe('55');
    });
    await new Promise((resolve) => { setTimeout(resolve, 150); });
    expect(emrEditor()?.getAttribute('data-patient')).toBe('40');
    expect(emrEditor()?.getAttribute('data-visit')).toBe('55');
  });
});

describe('DERMAURL-FE-001 self-review — visit-only deep links never fabricate a patient id', () => {
  it('refuses to open the editor for a queue-only row (patient_id null) matched by visitId (pre-fix: patient_id = queue-entry id 503)', async () => {
    // A queue-only row: online/QR entry with NO canonical patient id, but a
    // real visit. Distinct queue-entry (503) and patient (would-be 503) ids.
    mountPanel('/doctor/dermatology?visitId=77', [{
      id: 503,
      appointment_id: 42,
      patient_id: null,
      patient_name: 'QUEUE-ONLY ROW',
      phone: '300',
      status: 'waiting',
      visit_id: 77,
    }]);

    await waitFor(() => expect(mockedGet).toHaveBeenCalledWith('/registrar/queues/today'));

    // The visit exists, but the row carries no canonical patient id — the
    // editor must NOT open with a patient identity fabricated from the
    // queue-entry id (503).
    await waitFor(() => {
      expect(emrEditor()).toBeNull();
    }, { timeout: 2500 });
  });

  it('positive control: a visit-only deep link opens the editor for a row with a canonical patient id', async () => {
    mountPanel('/doctor/dermatology?visitId=77', [{
      id: 503,
      appointment_id: 42,
      patient_id: 23,
      patient_name: 'SYNTHETIC PATIENT A',
      phone: '300',
      status: 'waiting',
      visit_id: 77,
    }]);

    const editor = await screen.findByTestId('emr-editor', {}, { timeout: 2500 });
    expect(editor.getAttribute('data-patient')).toBe('23');
    expect(editor.getAttribute('data-visit')).toBe('77');
  });
});

describe('dermatology persisted visit restoration', () => {
  it('keeps a newly opened queue visit closed after immediate Escape', async () => {
    mountPanel('/doctor/dermatology?tab=queue&patientId=23&visit_id=98&filter=test', [ROW_PATIENT_23, ROW_PATIENT_40]);
    await waitFor(() => expect(mockedGet).toHaveBeenCalledWith('/appointments/40/status'));
    fireEvent.click(screen.getByTestId('queue-integration'));
    const editor = await screen.findByTestId('emr-editor');
    expect(editor.dataset.patient).toBe('40');
    expect(editor.dataset.visit).toBe('55');
    const route = screen.getByTestId('current-route');
    expect(Object.fromEntries(new URLSearchParams(route.textContent ?? ''))).toEqual({
      tab: 'visit', patientId: '40', visitId: '55', filter: 'test',
    });

    // Fire before the effect from opening B has finished, while it can
    // still see the previous selection.
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(route.textContent).toBe('?tab=visit&filter=test'));
    expect(emrEditor()).toBeNull();
  });

  it('ignores a pending visit lookup after Escape before the editor mounts', async () => {
    let finish!: (value: Record<string, unknown>) => void;
    const pending = new Promise<Record<string, unknown>>(resolve => { finish = resolve; });
    mountPanel('/doctor/dermatology?tab=visit&patientId=23&visitId=77&filter=test', [], pending);
    await waitFor(() => expect(mockedGet).toHaveBeenCalledWith('/visits/visits/77'));
    expect(emrEditor()).toBeNull();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.getByTestId('current-route').textContent).toBe('?tab=visit&filter=test'));
    await act(async () => finish({
      id: 77, patient_id: 23, doctor_id: 9, status: 'in_progress',
      patient_name: 'SYNTHETIC PATIENT', doctor: { id: 9, specialty: 'dermatology' },
    }));
    expect(emrEditor()).toBeNull();
    expect(screen.getByTestId('current-route').textContent).toBe('?tab=visit&filter=test');
  });

  it.each(['closed', 'completed'])('restores a %s visit in review mode after a credential refresh', async (status) => {
    let resolveVisit!: (value: Record<string, unknown>) => void;
    const pending = new Promise<Record<string, unknown>>(resolve => { resolveVisit = resolve; });
    mountPanel('/doctor/dermatology?tab=visit&patientId=23&visitId=77', [], pending);
    await waitFor(() => expect(mockedGet).toHaveBeenCalledWith('/visits/visits/77'));
    vi.mocked(tokenManager.getAccessToken).mockReturnValue('SYNTHETIC-refreshed');
    await act(async () => {
      resolveVisit({ id: 77, patient_id: 23, doctor_id: 9, status,
        patient_name: 'SYNTHETIC PATIENT', doctor: { id: 9, specialty: 'dermatology' } });
    });
    const editor = await screen.findByTestId('emr-editor');
    expect(editor.getAttribute('data-readonly')).toBe('true');
    expect(editor.getAttribute('data-actions')).toBe('review');
    expect(screen.getByTestId('derma-gallery').getAttribute('data-readonly')).toBe('true');
  });

  it('preserves the completed state when the visit is already in the queue', async () => {
    mountPanel('/doctor/dermatology?tab=visit&patientId=23&visitId=98', [
      { ...ROW_PATIENT_23, status: 'completed', appointment_id: null },
    ]);
    expect((await screen.findByTestId('emr-editor')).getAttribute('data-readonly')).toBe('true');
    expect(screen.getByTestId('derma-gallery').getAttribute('data-readonly')).toBe('true');
  });

  it('does not restore an unknown visit status as an editable record', async () => {
    vi.mocked(notify.info).mockClear();
    mountPanel('/doctor/dermatology?tab=visit&patientId=23&visitId=77', [], {
      id: 77, patient_id: 23, doctor_id: 9, status: 'unknown', doctor: { id: 9, specialty: 'dermatology' },
    });
    await waitFor(() => expect(mockedGet).toHaveBeenCalledWith('/visits/visits/77'));
    await waitFor(() => expect(notify.info).toHaveBeenCalled());
    expect(emrEditor()).toBeNull();
  });

  it('restores an authorized visit that has left the live queue', async () => {
    mountPanel('/doctor/dermatology?tab=visit&patientId=23&visitId=77', [ROW_PATIENT_40], {
      id: 77, patient_id: 23, doctor_id: 9, status: 'in_progress',
      patient_name: 'SYNTHETIC PATIENT A', doctor: { id: 9, specialty: 'dermatology' },
    });
    const editor = await screen.findByTestId('emr-editor');
    expect(editor.getAttribute('data-patient')).toBe('23');
    expect(editor.getAttribute('data-visit')).toBe('77');
  });

  it.each([
    { patient_id: 40, specialty: 'dermatology' },
    { patient_id: 23, specialty: 'cardiology' },
  ])('rejects a persisted visit with mismatched identity or specialty $specialty', async ({ patient_id, specialty }) => {
    mountPanel('/doctor/dermatology?tab=visit&patientId=23&visitId=77', [], {
      id: 77, patient_id, doctor_id: 9, status: 'in_progress',
      patient_name: 'SYNTHETIC PATIENT', doctor: { id: 9, specialty },
    });
    await waitFor(() => expect(mockedGet).toHaveBeenCalledWith('/visits/visits/77'));
    expect(emrEditor()).toBeNull();
  });

  it('ignores a late canonical visit response after navigating to another patient', async () => {
    let release: (value: Record<string, unknown>) => void = () => undefined;
    const pending = new Promise<Record<string, unknown>>((resolve) => { release = resolve; });
    mountPanel('/doctor/dermatology?tab=visit&patientId=23&visitId=77', [ROW_PATIENT_40], pending);
    await waitFor(() => expect(mockedGet).toHaveBeenCalledWith('/visits/visits/77'));
    act(() => holder.navigate?.('/doctor/dermatology?tab=visit&patientId=40&visitId=55'));
    const editor = await screen.findByTestId('emr-editor');
    expect(editor.getAttribute('data-patient')).toBe('40');
    await act(async () => {
      release({ id: 77, patient_id: 23, doctor_id: 9, patient_name: 'SYNTHETIC PATIENT A',
        doctor: { id: 9, specialty: 'dermatology' } });
    });
    expect(emrEditor()?.getAttribute('data-patient')).toBe('40');
    expect(emrEditor()?.getAttribute('data-visit')).toBe('55');
  });
});
