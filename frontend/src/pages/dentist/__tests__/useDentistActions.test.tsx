/**
 * PR-UI-15-5 unit contract: useDentistActions — verbatim extraction of the
 * DentistPanelUnified business-action handler slice (registrar/cashier
 * decomposition precedent). Pins:
 *  - patient field normalization (resolvePatientId / resolvePatientName)
 *  - queue→visit routing guards (handlePatientSelect no-visit fallback)
 *  - C-3 critical ICD-10 prefix gate (K04/K10, cardio codes rejected)
 *  - C-1 tiered confirm flow in handleCompleteVisit (danger intent on
 *    critical codes; no completeVisit without confirm; state reset +
 *    callNextWaiting after success)
 *  - protocol-template draft mapping (buildVisitProtocolDraftFromTemplate)
 *  - dialog-opening handlers (visitProtocol / dentalChart)
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';

import notify from '../../../services/notify';
import logger from '../../../utils/logger';
import { apiClient, getAuthSessionGeneration } from '../../../api/client';
import { queueService } from '../../../services/queue';
import { printPanelTicket } from '../../../services/panelPrint';

import { useDentistActions } from '../useDentistActions';
import type { SelectedPatient } from '../dentistContracts';

vi.mock('../../../services/notify', () => ({
  default: { info: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock('../../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../api/client', () => ({
  apiClient: {
    post: vi.fn(async () => ({ status: 200 })),
    get: vi.fn(async () => ({ data: { doctor: { id: 7 }, entries: [] } })),
  },
  getAuthSessionGeneration: vi.fn(() => 1),
}));
vi.mock('../../../utils/tokenManager', () => ({
  default: { getAccessToken: vi.fn(() => 'test-token') },
}));
vi.mock('../../../services/queue', () => ({
  queueService: {
    startVisit: vi.fn(async () => ({ success: true, patient_id: 23, visit_id: 77, status: 'in_progress' })),
    completeVisit: vi.fn(async () => ({ success: true })),
    callNextWaiting: vi.fn(async () => ({ success: true, entry: { number: 7 } })),
  },
}));
vi.mock('../../../services/panelPrint', () => ({
  printPanelTicket: vi.fn(async () => ({ message: 'printed' })),
}));

const t = (key: string, params?: Record<string, unknown>) =>
  params ? `${key}:${JSON.stringify(params)}` : key;

type Deps = Parameters<typeof useDentistActions>[0];

const makeDeps = (overrides: Partial<Deps> = {}): Deps => ({
  navigationKey: 'initial',
  tI18n: t,
  confirm: vi.fn(async (_options: Record<string, unknown>) => true),
  setLoading: vi.fn(),
  selectedPatient: null,
  setSelectedPatient: vi.fn(),
  handleTabChange: vi.fn((_tab: string, accept: () => void) => accept()),
  ensureCanonicalVisitId: vi.fn(async () => null),
  loadDentistryAppointments: vi.fn(async () => []),
  loadDentistVisitProtocolByVisitId: vi.fn(async () => null),
  setShowDiagnosisForm: vi.fn(),
  setShowVisitProtocol: vi.fn(),
  setShowPhotoArchive: vi.fn(),
  setShowProtocolTemplates: vi.fn(),
  setShowReports: vi.fn(),
  setShowDentalChart: vi.fn(),
  setShowTreatmentPlanner: vi.fn(),
  setDentalChartData: vi.fn(),
  setProtocolTemplateDraft: vi.fn(),
  ...overrides,
});

const optIn = async (options: Record<string, unknown>) => {
  (options.confirmationOption as { onConfirm: (checked: boolean) => void }).onConfirm(true);
  return true;
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(apiClient.get).mockReset();
  vi.mocked(apiClient.get).mockResolvedValue({ data: { doctor: { id: 7 }, entries: [] } } as never);
});

describe('useDentistActions (PR-UI-15-5) — patient normalization', () => {
  it('resolvePatientId reads nested patient.id, then patient_id, then id', () => {
    const { result } = renderHook(() => useDentistActions(makeDeps()));
    expect(result.current.resolvePatientId({ patient: { id: 11 } })).toBe(11);
    expect(result.current.resolvePatientId({ patient_id: 22 })).toBe(22);
    expect(result.current.resolvePatientId({ id: 33 })).toBe(33);
    expect(result.current.resolvePatientId(null)).toBeNull();
    expect(result.current.resolvePatientId({})).toBeNull();
  });

  it('resolvePatientName falls back through patient_name → patient_fio → name → i18n default', () => {
    const { result } = renderHook(() => useDentistActions(makeDeps()));
    expect(result.current.resolvePatientName({ patient_name: 'A' })).toBe('A');
    expect(result.current.resolvePatientName({ patient_fio: 'B' })).toBe('B');
    expect(result.current.resolvePatientName({ name: 'C' })).toBe('C');
    expect(result.current.resolvePatientName(null)).toBe('dental.dental_panel_patient_default');
  });
});

describe('useDentistActions (PR-UI-15-5) — handlePatientSelect routing', () => {
  it('routes to visit tab when the patient has an active visit', () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDentistActions(deps));
    act(() => {
      result.current.handlePatientSelect({ patient_name: 'P', visit_id: 5 });
    });
    expect(deps.setSelectedPatient).toHaveBeenCalledWith(
      expect.objectContaining({ patient_name: 'P', patient_fio: 'P', visit_id: 5 }),
    );
    expect(deps.handleTabChange).toHaveBeenCalledWith('visit', expect.any(Function));
    expect(notify.info).not.toHaveBeenCalled();
  });

  it('shows no-visit notice and stays on patients tab without a visit', async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDentistActions(deps));
    await act(async () => {
      await result.current.handlePatientSelect({ patient_name: 'P', patient_id: 23 });
    });
    expect(notify.info).toHaveBeenCalledWith('dental.no_active_visit');
    expect(deps.handleTabChange).toHaveBeenCalledWith('patients', expect.any(Function));
    expect(deps.handleTabChange).not.toHaveBeenCalledWith('visit', expect.any(Function));
  });

  it('opens only the selected patient’s active visit from the owned queue', async () => {
    vi.mocked(apiClient.get).mockResolvedValue({ data: { doctor: { id: 7 }, entries: [
      { id: 90, patient_id: 24, visit_id: 78, status: 'in_progress' },
      { id: 91, patient_id: 23, visit_id: 77, status: 'in_progress' },
    ] } } as never);
    const deps = makeDeps();
    const { result } = renderHook(() => useDentistActions(deps));
    await act(async () => { await result.current.handlePatientSelect({ id: 23, patient_id: 23, name: 'Synthetic' }); });
    expect(apiClient.get).toHaveBeenCalledWith('/doctor/dentistry/queue/today');
    expect(deps.setSelectedPatient).toHaveBeenLastCalledWith(expect.objectContaining({
      patient_id: 23, visit_id: 77, doctor_queue_entry_id: 91,
    }));
    expect(deps.handleTabChange).toHaveBeenCalledWith('visit', expect.any(Function));
  });

  it('does not select an ambiguous visit or treat a failed lookup as no visit', async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDentistActions(deps));
    vi.mocked(apiClient.get).mockResolvedValue({ data: { doctor: { id: 7 }, entries: [
      { id: 91, patient_id: 23, visit_id: 77, status: 'in_progress' },
      { id: 92, patient_id: 23, visit_id: 78, status: 'diagnostics' },
    ] } } as never);
    await act(async () => { await result.current.handlePatientSelect({ patient_id: 23 }); });
    expect(deps.handleTabChange).not.toHaveBeenCalledWith('visit', expect.any(Function));
    expect(deps.setSelectedPatient).toHaveBeenLastCalledWith(expect.objectContaining({ patient_id: 23 }));
    expect(vi.mocked(deps.setSelectedPatient).mock.calls[0][0]).not.toHaveProperty('visit_id');
    expect(notify.error).toHaveBeenCalled();
    vi.mocked(apiClient.get).mockRejectedValue(new Error('unavailable'));
    await act(async () => { await result.current.handlePatientSelect({ patient_id: 23 }); });
    expect(notify.error).toHaveBeenCalledTimes(2);
    expect(notify.info).not.toHaveBeenCalled();
  });

  it('ignores a late lookup after selecting another patient', async () => {
    let resolve!: (value: never) => void;
    vi.mocked(apiClient.get).mockReturnValue(new Promise(res => { resolve = res; }) as never);
    const deps = makeDeps();
    const { result } = renderHook(() => useDentistActions(deps));
    await act(async () => {
      const pending = result.current.handlePatientSelect({ patient_id: 23 });
      await result.current.handlePatientSelect({ patient_id: 24, visit_id: 78 });
      resolve({ data: { doctor: { id: 7 }, entries: [{ id: 91, patient_id: 23, visit_id: 77, status: 'in_progress' }] } } as never);
      await pending;
    });
    expect(deps.setSelectedPatient).toHaveBeenLastCalledWith(expect.objectContaining({ patient_id: 24, visit_id: 78 }));
  });

  it.each(['Escape', 'change tab', 'unmount', 'session change'])('ignores a late search after %s', async action => {
    let resolve!: (response: never) => void;
    vi.mocked(apiClient.get).mockReturnValueOnce(new Promise<never>(res => { resolve = res; }));
    const deps = makeDeps({ locationSearch: '?tab=patients' });
    const { result, rerender, unmount } = renderHook((props: Deps) => useDentistActions(props), { initialProps: deps });
    const pending = result.current.handlePatientSelect({ patient_id: 23 });
    expect(deps.setSelectedPatient).not.toHaveBeenCalled();
    if (action === 'Escape') result.current.clearPatientSelection();
    else if (action === 'change tab') rerender({ ...deps, locationSearch: '?tab=queue' });
    else if (action === 'session change') vi.mocked(getAuthSessionGeneration).mockReturnValueOnce(2);
    else unmount();
    resolve({ data: { doctor: { id: 7 }, entries: [{ id: 91, patient_id: 23, visit_id: 77, status: 'in_progress' }] } } as never);
    await pending;
    expect(deps.setSelectedPatient).toHaveBeenCalledTimes(action === 'Escape' ? 1 : 0);
    if (action === 'Escape') expect(deps.setSelectedPatient).toHaveBeenLastCalledWith(null);
    expect(deps.handleTabChange).not.toHaveBeenCalled();
    expect(notify.info).not.toHaveBeenCalled();
    expect(notify.error).not.toHaveBeenCalled();
  });

  it('waits for a guarded transition after finding an active visit and ignores a dismissed choice', async () => {
    vi.mocked(apiClient.get).mockResolvedValueOnce({ data: { doctor: { id: 7 }, entries: [
      { id: 91, patient_id: 23, visit_id: 77, status: 'in_progress' },
    ] } } as never);
    const change = vi.fn<Deps['handleTabChange']>();
    const deps = makeDeps({ handleTabChange: change });
    const { result } = renderHook(() => useDentistActions(deps));
    await result.current.handlePatientSelect({ patient_id: 23 });
    expect(change).toHaveBeenCalledWith('visit', expect.any(Function));
    expect(deps.setSelectedPatient).not.toHaveBeenCalled();
    result.current.clearPatientSelection();
    change.mock.calls[0][1]();
    expect(deps.setSelectedPatient).toHaveBeenCalledTimes(1);
    expect(deps.setSelectedPatient).toHaveBeenLastCalledWith(null);
  });

  it('does not let an older row resolution replace a newer visit for the same patient', async () => {
    let resolve!: (visitId: number) => void;
    const deps = makeDeps({
      ensureCanonicalVisitId: () => new Promise<number>(res => { resolve = res; }),
    });
    const { result } = renderHook(() => useDentistActions(deps));
    const pending = result.current.handleAppointmentRowClick({ patient_id: 23, patient_fio: 'SYNTHETIC' } as never);
    await result.current.handlePatientSelect({ patient_id: 23, visit_id: 78 });
    resolve(77);
    await pending;
    expect(deps.setSelectedPatient).toHaveBeenCalledTimes(1);
    expect(deps.setSelectedPatient).toHaveBeenCalledWith(expect.objectContaining({ patient_id: 23, visit_id: 78 }));
    expect(deps.handleTabChange).toHaveBeenCalledTimes(1);
  });
});

describe('useDentistActions — start a called queue patient', () => {
  it('keeps the queue acknowledgement without navigating after Escape', async () => {
    type Response = Awaited<ReturnType<typeof queueService.startVisit>>;
    let resolve!: (response: Response) => void;
    vi.mocked(queueService.startVisit).mockReturnValueOnce(new Promise<Response>(res => { resolve = res; }));
    const deps = makeDeps();
    const { result } = renderHook(() => useDentistActions(deps));
    const pending = result.current.handleStartQueueVisit({ id: 91 });
    result.current.clearPatientSelection();
    resolve({ success: true, patient_id: 23, visit_id: 77 });
    await expect(pending).resolves.toBe(true);
    expect(deps.setSelectedPatient).toHaveBeenCalledTimes(1);
    expect(deps.setSelectedPatient).toHaveBeenLastCalledWith(null);
    expect(deps.handleTabChange).not.toHaveBeenCalled();
  });

  it('starts the canonical queue entry, opens its returned visit, and keeps the queue entry id for completion', async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDentistActions(deps));

    let started = false;
    await act(async () => {
      started = await result.current.handleStartQueueVisit({ id: 91, name: 'Synthetic', number: 8 });
    });

    expect(queueService.startVisit).toHaveBeenCalledWith(91);
    expect(started).toBe(true);
    expect(deps.setSelectedPatient).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 23,
        patient_id: 23,
        visit_id: 77,
        doctor_queue_entry_id: 91,
        queue_entry_id: 91,
        patient_name: 'Synthetic',
        source: 'queue',
      }),
    );
    expect(deps.handleTabChange).toHaveBeenCalledWith('visit', expect.any(Function));
    expect(notify.error).not.toHaveBeenCalled();
  });

  it('does not call the backend when the queue entry id is missing', async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDentistActions(deps));

    let started = true;
    await act(async () => {
      started = await result.current.handleStartQueueVisit({ name: 'Synthetic' });
    });

    expect(started).toBe(false);
    expect(queueService.startVisit).not.toHaveBeenCalled();
    expect(deps.setSelectedPatient).not.toHaveBeenCalled();
    expect(notify.error).toHaveBeenCalledWith('dental.no_queue_id_for_visit');
  });

  it('keeps the queue open and reports incomplete start responses', async () => {
    vi.mocked(queueService.startVisit).mockResolvedValueOnce({ success: true, patient_id: 23 } as never);
    const deps = makeDeps();
    const { result } = renderHook(() => useDentistActions(deps));

    let started = true;
    await act(async () => {
      started = await result.current.handleStartQueueVisit({ id: 91, name: 'Synthetic' });
    });

    expect(started).toBe(false);
    expect(deps.setSelectedPatient).not.toHaveBeenCalled();
    expect(deps.handleTabChange).not.toHaveBeenCalledWith('visit', expect.any(Function));
    expect(notify.error).toHaveBeenCalledWith('dental.dental_panel_start_visit_failed');
  });
});

describe('useDentistActions (PR-UI-15-5) — C-3 critical ICD-10 gate', () => {
  it('matches critical dental codes by prefix (case-insensitive)', () => {
    const { result } = renderHook(() => useDentistActions(makeDeps()));
    expect(result.current.getCriticalDiagnosisWarning('K04.5')).toMatchObject({ code: 'K04', fullCode: 'K04.5' });
    expect(result.current.getCriticalDiagnosisWarning('k10.2')).toMatchObject({ code: 'K10', fullCode: 'K10.2'.toUpperCase() });
    expect(result.current.getCriticalDiagnosisWarning('K049')).toMatchObject({ code: 'K04' });
  });

  it('returns null for non-critical codes and non-string input', () => {
    const { result } = renderHook(() => useDentistActions(makeDeps()));
    expect(result.current.getCriticalDiagnosisWarning('I21.0')).toBeNull();
    expect(result.current.getCriticalDiagnosisWarning('')).toBeNull();
    expect(result.current.getCriticalDiagnosisWarning(null)).toBeNull();
    expect(result.current.getCriticalDiagnosisWarning(42)).toBeNull();
  });

  it('label is resolved through the i18n adapter (dental.dental_panel_critical_*)', () => {
    const { result } = renderHook(() => useDentistActions(makeDeps()));
    expect(result.current.getCriticalDiagnosisWarning('K04.1')?.label).toBe('dental.dental_panel_critical_K04');
  });
});

describe('useDentistActions (PR-UI-15-5) — handleCompleteVisit C-1 tiered confirm', () => {
  const patientWith = (extra: Partial<SelectedPatient>): SelectedPatient =>
    ({ doctor_queue_entry_id: 99, patient_name: 'P', ...extra }) as SelectedPatient;

  it('refuses without a selected patient', async () => {
    const deps = makeDeps({ selectedPatient: null });
    const { result } = renderHook(() => useDentistActions(deps));
    await result.current.handleCompleteVisit();
    expect(notify.error).toHaveBeenCalledWith('dental.no_patient_for_complete');
    expect(queueService.completeVisit).not.toHaveBeenCalled();
  });

  it('refuses when the queue entry id cannot be resolved', async () => {
    const deps = makeDeps({ selectedPatient: { patient_name: 'P' } as SelectedPatient });
    const { result } = renderHook(() => useDentistActions(deps));
    await result.current.handleCompleteVisit();
    expect(notify.error).toHaveBeenCalledWith('dental.no_queue_id_for_complete');
    expect(queueService.completeVisit).not.toHaveBeenCalled();
  });

  it('refuses to complete without the saved latest EMR draft', async () => {
    const deps = makeDeps({ selectedPatient: patientWith({}) });
    const { result } = renderHook(() => useDentistActions(deps));
    await result.current.handleCompleteVisit();
    expect(notify.error).toHaveBeenCalledWith('dental2.visit_protocol_save_failed');
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(queueService.completeVisit).not.toHaveBeenCalled();
  });

  it('aborts when the user rejects the confirm dialog', async () => {
    const confirm = vi.fn(async (_options: Record<string, unknown>) => false);
    const deps = makeDeps({ confirm, selectedPatient: patientWith({}) });
    const { result } = renderHook(() => useDentistActions(deps));
    await result.current.handleCompleteVisit({});
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(queueService.completeVisit).not.toHaveBeenCalled();
    expect(deps.handleTabChange).not.toHaveBeenCalled();
  });

  it('uses danger intent when the ICD-10 code is critical (K04)', async () => {
    const confirm = vi.fn(async (_options: Record<string, unknown>) => false);
    const deps = makeDeps({
      confirm,
      selectedPatient: patientWith({ visitData: { icd10: 'K02.1' } }),
    });
    const { result } = renderHook(() => useDentistActions(deps));
    await result.current.handleCompleteVisit({ icd10_code: 'K04.7' });
    const options = confirm.mock.calls[0][0] as Record<string, unknown>;
    expect(options.intent).toBe('danger');
    expect(options.title).toContain('dental.dental_panel_critical_title');
  });

  it('uses primary intent for non-critical diagnoses', async () => {
    const confirm = vi.fn(async (_options: Record<string, unknown>) => false);
    const deps = makeDeps({
      confirm,
      selectedPatient: patientWith({ visitData: { icd10: 'K04.7' } }),
    });
    const { result } = renderHook(() => useDentistActions(deps));
    await result.current.handleCompleteVisit({ icd10_code: 'K02.1' });
    const options = confirm.mock.calls[0][0] as Record<string, unknown>;
    expect(options.intent).toBe('primary');
  });

  it('uses danger intent for an AI-applied K10 code in the latest draft', async () => {
    const confirm = vi.fn(async (_options: Record<string, unknown>) => false);
    const deps = makeDeps({
      confirm,
      selectedPatient: patientWith({ visitData: { icd10: 'K02.1' } }),
    });
    const { result } = renderHook(() => useDentistActions(deps));
    await result.current.handleCompleteVisit({ icd10_code: 'K10.2' });
    expect((confirm.mock.calls[0][0] as Record<string, unknown>).intent).toBe('danger');
  });

  it('completes the visit, resets state and calls the next patient when opted in', async () => {
    const deps = makeDeps({
      confirm: optIn,
      selectedPatient: patientWith({
        patient_id: 42,
        visitData: { diagnosis: 'stale diagnosis', icd10: 'K04.7', complaint: 'stale complaint' },
      }),
    });
    const { result } = renderHook(() => useDentistActions(deps));
    await result.current.handleCompleteVisit({
      diagnosis: 'latest diagnosis',
      icd10_code: 'K02.1',
      anamnesis_morbi: 'latest complaint',
      recommendations: 'latest notes',
    });

    expect(queueService.completeVisit).toHaveBeenCalledWith(99, {
      patient_id: 42,
      complaint: 'latest complaint',
      diagnosis: 'latest diagnosis',
      icd10: 'K02.1',
      services: [],
      notes: 'latest notes',
    });
    expect(deps.setSelectedPatient).toHaveBeenCalledWith(null);
    expect(deps.setShowVisitProtocol).toHaveBeenCalledWith(false);
    expect(deps.setProtocolTemplateDraft).toHaveBeenCalledWith(null);
    expect(deps.handleTabChange).toHaveBeenCalledWith('queue', expect.any(Function));
    expect(queueService.callNextWaiting).toHaveBeenCalledWith('dentistry');
    expect(notify.success).toHaveBeenCalledWith('dental.dental_panel_next_patient_called:{"number":7}');
    expect(deps.setLoading).toHaveBeenCalledWith(false);
  });

  it('completes without calling the next patient by default', async () => {
    const deps = makeDeps({ selectedPatient: patientWith({}) });
    const { result } = renderHook(() => useDentistActions(deps));
    expect(await result.current.handleCompleteVisit({})).toBe(true);
    expect(queueService.completeVisit).toHaveBeenCalledTimes(1);
    expect(queueService.callNextWaiting).not.toHaveBeenCalled();
  });

  it('does not break the flow when callNextWaiting fails (visit already completed)', async () => {
    vi.mocked(queueService.callNextWaiting).mockRejectedValueOnce(new Error('boom'));
    const deps = makeDeps({ selectedPatient: patientWith({}), confirm: optIn });
    const { result } = renderHook(() => useDentistActions(deps));
    expect(await result.current.handleCompleteVisit({})).toBe(true);
    expect(queueService.completeVisit).toHaveBeenCalledTimes(1);
    expect(deps.handleTabChange).toHaveBeenCalledWith('queue', expect.any(Function));
    expect(notify.warning).toHaveBeenCalledWith('misc.visit_completed_call_next_unconfirmed');
    expect(notify.error).not.toHaveBeenCalled();
  });

  it.each([
    [{ success: false, noCandidate: true }, 'info', 'misc.visit_completed_no_next_patient'],
    [{ success: false, unknown: true }, 'warning', 'misc.visit_completed_call_next_unconfirmed'],
  ] as const)('reports the optional call result separately: %j', async (ack, level, key) => {
    vi.mocked(queueService.callNextWaiting).mockResolvedValueOnce(ack as never);
    const deps = makeDeps({ selectedPatient: patientWith({}), confirm: optIn });
    const { result } = renderHook(() => useDentistActions(deps));
    expect(await result.current.handleCompleteVisit({})).toBe(true);
    expect(notify[level]).toHaveBeenCalledWith(key);
    expect(notify.error).not.toHaveBeenCalled();
    expect(queueService.callNextWaiting).toHaveBeenCalledTimes(1);
  });
});

describe('useDentistActions (PR-UI-15-5) — appointment table actions', () => {
  it('payment action shows the i18n TODO notice with the patient name', async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDentistActions(deps));
    const event = { stopPropagation: vi.fn() } as unknown as React.MouseEvent<HTMLElement>;
    await result.current.handleAppointmentActionClick('payment', { patient_fio: 'Q' } as never, event);
    expect(notify.info).toHaveBeenCalledWith('dental.dental_panel_payment_todo:{"name":"Q"}');
  });

  it('call action errors when no queue entry id is available', async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDentistActions(deps));
    const event = { stopPropagation: vi.fn() } as unknown as React.MouseEvent<HTMLElement>;
    await result.current.handleAppointmentActionClick('call', { patient_fio: 'Q' } as never, event);
    expect(notify.error).toHaveBeenCalledWith('dental.no_queue_id_for_visit');
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('call action posts to the doctor queue start-visit endpoint and reloads', async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDentistActions(deps));
    const event = { stopPropagation: vi.fn() } as unknown as React.MouseEvent<HTMLElement>;
    await result.current.handleAppointmentActionClick(
      'call',
      { patient_fio: 'Q', doctor_queue_entry_id: 12 } as never,
      event,
    );
    expect(apiClient.post).toHaveBeenCalledWith('/doctor/queue/12/start-visit');
    expect(deps.loadDentistryAppointments).toHaveBeenCalledWith(true);
  });

  it('print action reports the print result through notify', async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDentistActions(deps));
    const event = { stopPropagation: vi.fn() } as unknown as React.MouseEvent<HTMLElement>;
    await result.current.handleAppointmentActionClick('print', { patient_fio: 'Q' } as never, event);
    expect(printPanelTicket).toHaveBeenCalled();
    expect(notify.success).toHaveBeenCalledWith('printed');
  });

  it('row click requires a canonical visit id before switching to the visit tab', async () => {
    const ensureCanonicalVisitId = vi.fn(async () => null);
    const deps = makeDeps({ ensureCanonicalVisitId });
    const { result } = renderHook(() => useDentistActions(deps));
    await result.current.handleAppointmentRowClick({ patient_fio: 'Q' } as never);
    expect(deps.setSelectedPatient).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('row click switches to the visit tab once the visit id resolves', async () => {
    const ensureCanonicalVisitId = vi.fn(async () => 55);
    const deps = makeDeps({ ensureCanonicalVisitId });
    const { result } = renderHook(() => useDentistActions(deps));
    await result.current.handleAppointmentRowClick({
      id: 1,
      patient_fio: 'Q',
      doctor_queue_entry_id: 12,
    } as never);
    expect(deps.setSelectedPatient).toHaveBeenCalledWith(
      expect.objectContaining({ visit_id: 55, patient_name: 'Q', source: 'appointments' }),
    );
    expect(deps.handleTabChange).toHaveBeenCalledWith('visit', expect.any(Function));
  });
});

describe('useDentistActions (PR-UI-15-5) — protocol templates', () => {
  it('buildVisitProtocolDraftFromTemplate maps template fields onto the EMR draft shape', () => {
    const { result } = renderHook(() => useDentistActions(makeDeps()));
    const draft = result.current.buildVisitProtocolDraftFromTemplate({
      name: 'T-name',
      description: 'T-desc',
      steps: [{ name: 'step-one' }, 'step-two'],
      materials: [{ name: 'anesthetic', quantity: '2', required: true }],
      anesthesia: [{ drug: 'lidocaine', dose: '2ml', required: true }],
      photos: [
        { type: 'before', description: 'before-shot' },
        { type: 'after', description: 'after-shot' },
      ],
      prescriptions: [{ medication: 'ibuprofen', dosage: '400mg' }],
      aftercare: 'rinse',
    }) as Record<string, any>;

    expect(draft.chiefComplaint).toBe('T-desc');
    expect(draft.historyOfPresentIllness).toBe('T-desc');
    expect(draft.procedures).toHaveLength(2);
    expect(draft.procedures[0].name).toBe('step-one');
    expect(draft.procedures[1].name).toBe('step-two');
    expect(draft.materials[0]).toMatchObject({ name: 'anesthetic', quantity: '2' });
    expect(draft.materials[0].notes).toBe('dental.dental_panel_required_material');
    expect(draft.anesthesia[0]).toMatchObject({ drug: 'lidocaine', dose: '2ml', required: true });
    expect(draft.photos.before).toHaveLength(1);
    expect(draft.photos.before[0].filename).toBe('before-shot');
    expect(draft.photos.after).toHaveLength(1);
    expect(draft.photos.during).toHaveLength(0);
    expect(draft.radiographs).toEqual([]);
    expect(draft.prescriptions[0]).toMatchObject({ medication: 'ibuprofen', dosage: '400mg' });
    expect(draft.recommendations).toBe('rinse');
    expect(draft.nextVisit).toEqual({ date: '', time: '', purpose: '' });
  });

  it('buildVisitProtocolDraftFromTemplate returns null without a template', () => {
    const { result } = renderHook(() => useDentistActions(makeDeps()));
    expect(result.current.buildVisitProtocolDraftFromTemplate(null)).toBeNull();
  });

  it('handleProtocolTemplateSelect stages the draft and opens the visit protocol screen', () => {
    const deps = makeDeps({
      selectedPatient: { patient_id: 3, patient_name: 'P', visit_id: 8 } as SelectedPatient,
    });
    const { result } = renderHook(() => useDentistActions(deps));
    act(() => {
      result.current.handleProtocolTemplateSelect({ name: 'T-name', description: 'D' });
    });
    expect(deps.setProtocolTemplateDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        patient_name: 'P',
        patient_id: 3,
        visit_id: 8,
        source: 'protocol-template',
        visitData: expect.objectContaining({ chiefComplaint: 'D' }),
      }),
    );
    expect(deps.setShowProtocolTemplates).toHaveBeenCalledWith(false);
    expect(deps.setShowVisitProtocol).toHaveBeenCalledWith(true);
  });
});

describe('useDentistActions (PR-UI-15-5) — dialog-opening handlers', () => {
  it('handleVisitProtocol requires a visit id (own or canonical)', async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDentistActions(deps));
    await result.current.handleVisitProtocol({ patient_name: 'P' });
    expect(notify.error).toHaveBeenCalledWith('dental.protocol_needs_visit_id');
    expect(deps.setShowVisitProtocol).not.toHaveBeenCalled();
  });

  it('handleVisitProtocol loads the backend protocol and merges visitData', async () => {
    const loadDentistVisitProtocolByVisitId = vi.fn(async () => ({
      visitData: { icd10: 'K02.1' },
      source: 'emr-v2',
    }));
    const deps = makeDeps({ loadDentistVisitProtocolByVisitId });
    const { result } = renderHook(() => useDentistActions(deps));
    await result.current.handleVisitProtocol({ patient_name: 'P', visit_id: 77 });
    expect(loadDentistVisitProtocolByVisitId).toHaveBeenCalledWith(77, { patient_name: 'P', visit_id: 77 });
    expect(deps.setSelectedPatient).toHaveBeenCalledWith(
      expect.objectContaining({
        visit_id: 77,
        visitData: { icd10: 'K02.1' },
        source: 'emr-v2',
      }),
    );
    expect(deps.setShowVisitProtocol).toHaveBeenCalledWith(true);
  });

  it('handleDentalChart passes the chart payload and opens the chart dialog', async () => {
    // Audit 3892 round 3 (DENTDIALOG-FE-001): the chart dialog requires the
    // canonical visit before opening — an editable chart writes tooth
    // records into the visit's EMR.
    const deps = makeDeps({ ensureCanonicalVisitId: vi.fn(async () => 55) });
    const { result } = renderHook(() => useDentistActions(deps));
    await result.current.handleDentalChart({ patient_name: 'P', dentalChart: { teeth: 32 } });
    expect(deps.setDentalChartData).toHaveBeenCalledWith({ teeth: 32 });
    expect(deps.setShowDentalChart).toHaveBeenCalledWith(true);
    expect(deps.setSelectedPatient).toHaveBeenCalledWith(expect.objectContaining({ visit_id: 55 }));
  });

  it('handleTreatmentPlanner requires a visit id', async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDentistActions(deps));
    await result.current.handleTreatmentPlanner({ patient_name: 'P' });
    expect(notify.error).toHaveBeenCalledWith('dental.treatment_plan_needs_visit_id');
    expect(deps.setShowTreatmentPlanner).not.toHaveBeenCalled();
  });

  it('simple dialog openers flip exactly their own dialog flag', () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDentistActions(deps));
    act(() => {
      result.current.handleProtocolTemplates();
      result.current.handleReports();
    });
    expect(deps.setShowProtocolTemplates).toHaveBeenCalledWith(true);
    expect(deps.setShowReports).toHaveBeenCalledWith(true);
    expect(deps.setShowDiagnosisForm).not.toHaveBeenCalled();
    expect(deps.setShowPhotoArchive).not.toHaveBeenCalled();
  });
});

describe('useDentistActions (PR-UI-15-5) — source boundary', () => {
  it('keeps queue completion on the doctor queue endpoint (no registrar start-visit)', async () => {
    const deps = makeDeps({
      selectedPatient: { doctor_queue_entry_id: 5 } as SelectedPatient,
    });
    const { result } = renderHook(() => useDentistActions(deps));
    await result.current.handleCompleteVisit({});
    const posted = vi.mocked(apiClient.post).mock.calls.map((c) => c[0]);
    expect(posted).toHaveLength(0); // completeVisit goes through queueService, not apiClient
    expect(queueService.completeVisit).toHaveBeenCalledWith(5, expect.anything());
    expect(posted.join(' ')).not.toContain('/registrar/queue');
  });

  it('exposes every extracted handler on its return object', () => {
    const { result } = renderHook(() => useDentistActions(makeDeps()));
    const h = result.current;
    expect(typeof h.resolvePatientId).toBe('function');
    expect(typeof h.resolvePatientName).toBe('function');
    expect(typeof h.handleAppointmentRowClick).toBe('function');
    expect(typeof h.handleAppointmentActionClick).toBe('function');
    expect(typeof h.handlePatientSelect).toBe('function');
    expect(typeof h.getCriticalDiagnosisWarning).toBe('function');
    expect(typeof h.handleCompleteVisit).toBe('function');
    expect(typeof h.handleDiagnosis).toBe('function');
    expect(typeof h.handleVisitProtocol).toBe('function');
    expect(typeof h.handlePhotoArchive).toBe('function');
    expect(typeof h.handleProtocolTemplates).toBe('function');
    expect(typeof h.buildVisitProtocolDraftFromTemplate).toBe('function');
    expect(typeof h.handleProtocolTemplateSelect).toBe('function');
    expect(typeof h.handleReports).toBe('function');
    expect(typeof h.handleDentalChart).toBe('function');
    expect(typeof h.handleTreatmentPlanner).toBe('function');
  });
});

describe('useDentistActions (PR-UI-15-5) — loading gate around loadData', () => {
  it('waitFor helper sanity (panel still owns the loading effect)', async () => {
    const deps = makeDeps();
    renderHook(() => useDentistActions(deps));
    await waitFor(() => expect(deps.setLoading).not.toHaveBeenCalled());
  });
});

describe('useDentistActions — DOCFLOW-FE-001/002 (audit 3886): honest completion ack + confirm identity binding', () => {
  const synth = (extra: Partial<SelectedPatient>): SelectedPatient =>
    ({ doctor_queue_entry_id: 99, patient_name: 'P', ...extra }) as SelectedPatient;
  const patientA = synth({ doctor_queue_entry_id: 91, patient_id: 11, patient_name: 'A' });
  const patientB = synth({ doctor_queue_entry_id: 92, patient_id: 22, patient_name: 'B' });

  it('DOCFLOW-FE-001: an ambiguous (unreadable 2xx) completion ack is NOT a success — no reset, no auto-next-call', async () => {
    vi.mocked(queueService.completeVisit).mockResolvedValueOnce({
      success: false,
      unknown: true,
      message: 'Не подтверждено сервером / Not confirmed by the server',
    } as never);
    const deps = makeDeps({ selectedPatient: patientA, confirm: optIn });
    const { result } = renderHook(() => useDentistActions(deps));

    await result.current.handleCompleteVisit({ diagnosis: 'd', icd10_code: 'K02.1' });

    expect(queueService.completeVisit).toHaveBeenCalledTimes(1);
    expect(notify.error).toHaveBeenCalledWith(expect.stringContaining('Не подтверждено сервером'));
    expect(notify.success).not.toHaveBeenCalledWith('dental.visit_completed');
    expect(deps.setSelectedPatient).not.toHaveBeenCalledWith(null);
    expect(deps.setShowVisitProtocol).not.toHaveBeenCalledWith(false);
    expect(deps.handleTabChange).not.toHaveBeenCalledWith('queue', expect.any(Function));
    expect(queueService.callNextWaiting).not.toHaveBeenCalled();
    expect(deps.setLoading).toHaveBeenCalledWith(false);
  });

  it('DOCFLOW-FE-001: an explicit success:false rejection keeps the clinical state intact', async () => {
    vi.mocked(queueService.completeVisit).mockResolvedValueOnce({
      success: false,
      message: 'Сервер отклонил завершение визита. / The server rejected the visit completion.',
    } as never);
    const deps = makeDeps({ selectedPatient: patientA, confirm: optIn });
    const { result } = renderHook(() => useDentistActions(deps));

    await result.current.handleCompleteVisit({ diagnosis: 'd', icd10_code: 'K02.1' });

    expect(queueService.completeVisit).toHaveBeenCalledTimes(1);
    expect(notify.error).toHaveBeenCalled();
    expect(notify.success).not.toHaveBeenCalledWith('dental.visit_completed');
    expect(deps.setSelectedPatient).not.toHaveBeenCalledWith(null);
    expect(queueService.callNextWaiting).not.toHaveBeenCalled();
  });

  it('DOCFLOW-FE-001: the ambiguous branch reconciles the visible queue with the canonical server snapshot', async () => {
    vi.mocked(queueService.completeVisit).mockResolvedValueOnce({
      success: false,
      unknown: true,
      message: 'ambiguous',
    } as never);
    const deps = makeDeps({ selectedPatient: patientA, confirm: optIn });
    const { result } = renderHook(() => useDentistActions(deps));

    await result.current.handleCompleteVisit({ diagnosis: 'd', icd10_code: 'K02.1' });

    expect(deps.loadDentistryAppointments).toHaveBeenCalledWith(true);
  });

  it('DOCFLOW-FE-002: a confirm resolved after the selection changed A→B never completes A and never wipes B', async () => {
    let resolveConfirm!: (value: boolean) => void;
    const confirm = vi.fn(
      (_options: Record<string, unknown>) => new Promise<boolean>((resolve) => { resolveConfirm = resolve; }),
    );
    const depsA = makeDeps({ confirm, selectedPatient: patientA });
    const { result, rerender } = renderHook(
      ({ deps }: { deps: Deps }) => useDentistActions(deps),
      { initialProps: { deps: depsA } },
    );

    const completion = result.current.handleCompleteVisit({ diagnosis: 'd', icd10_code: 'K02.1' });
    // While the confirm dialog for A is pending, the panel moves to patient B.
    rerender({ deps: makeDeps({ confirm, selectedPatient: patientB }) });
    resolveConfirm(true);
    await completion;

    expect(queueService.completeVisit).not.toHaveBeenCalled();
    expect(depsA.setSelectedPatient).not.toHaveBeenCalledWith(null);
    expect(depsA.handleTabChange).not.toHaveBeenCalledWith('queue', expect.any(Function));
    expect(queueService.callNextWaiting).not.toHaveBeenCalled();
    expect(notify.success).not.toHaveBeenCalledWith('dental.visit_completed');
  });

  it('ignores a late completion acknowledgement after another patient was selected, even with opt-in', async () => {
    let resolveAck!: (value: { success: true }) => void;
    vi.mocked(queueService.completeVisit).mockImplementationOnce(
      () => new Promise((resolve) => { resolveAck = resolve; }),
    );
    const depsA = makeDeps({ confirm: optIn, selectedPatient: patientA });
    const { result, rerender } = renderHook(
      ({ deps }: { deps: Deps }) => useDentistActions(deps),
      { initialProps: { deps: depsA } },
    );
    const completion = result.current.handleCompleteVisit({ diagnosis: 'd' });
    await waitFor(() => expect(queueService.completeVisit).toHaveBeenCalledTimes(1));
    rerender({ deps: makeDeps({ selectedPatient: patientB }) });
    resolveAck({ success: true });
    expect(await completion).toBe(true);
    expect(depsA.setSelectedPatient).not.toHaveBeenCalled();
    expect(depsA.handleTabChange).not.toHaveBeenCalled();
    expect(queueService.callNextWaiting).not.toHaveBeenCalled();
  });

  it('DOCFLOW-FE-002 positive control: an unchanged selection across the confirm still completes normally', async () => {
    let resolveConfirm!: (value: boolean) => void;
    const confirm = vi.fn(
      (_options: Record<string, unknown>) => new Promise<boolean>((resolve) => { resolveConfirm = resolve; }),
    );
    const depsA = makeDeps({ confirm, selectedPatient: patientA });
    const { result, rerender } = renderHook(
      ({ deps }: { deps: Deps }) => useDentistActions(deps),
      { initialProps: { deps: depsA } },
    );

    const completion = result.current.handleCompleteVisit({ diagnosis: 'd', icd10_code: 'K02.1' });
    // Same patient re-selected (fresh object, same identity) while confirming.
    rerender({ deps: makeDeps({ confirm, selectedPatient: synth({ doctor_queue_entry_id: 91, patient_id: 11 }) }) });
    resolveConfirm(true);
    await completion;

    expect(queueService.completeVisit).toHaveBeenCalledWith(91, expect.objectContaining({ patient_id: 11 }));
    expect(depsA.setSelectedPatient).toHaveBeenCalledWith(null);
    expect(queueService.callNextWaiting).not.toHaveBeenCalled();
  });
});

describe('dental selection ownership during navigation', () => {
  const started = { success: true, patient_id: 23, visit_id: 77 };
  const called = { id: 91, name: 'SYNTHETIC-QUEUE' };

  it.each(['navigation', 'selection', 'unmount'])('drops a late queue start after %s', async reason => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(queueService.startVisit).mockImplementationOnce(async () => {
      await gate;
      return started as never;
    });
    const deps = makeDeps();
    const { result, rerender, unmount } = renderHook(
      (props: Deps) => useDentistActions(props), { initialProps: deps },
    );
    const pending = result.current.handleStartQueueVisit(called);
    if (reason === 'navigation') {
      rerender({ ...deps, navigationKey: 'another-entry' });
      // Back to the original history entry must not revive the request.
      rerender(deps);
    } else if (reason === 'selection') {
      rerender({ ...deps, selectedPatient: { patient_id: 901, visit_id: 904 } });
    } else {
      unmount();
    }
    release();
    expect(await pending).toBe(false);
    expect(deps.handleTabChange).not.toHaveBeenCalled();
    expect(deps.setSelectedPatient).not.toHaveBeenCalled();
  });

  it.each([
    { entry_id: 92 }, { patient_id: 55 }, { visit_id: 88 }, { visit_id: '77x' },
  ])('does not select a different or malformed queue acknowledgement %o', async override => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDentistActions(deps));
    vi.mocked(queueService.startVisit).mockResolvedValueOnce({ ...started, ...override } as never);
    expect(await result.current.handleStartQueueVisit({ ...called, patient_id: 23, visit_id: 77 })).toBe(false);
    expect(deps.setSelectedPatient).not.toHaveBeenCalled();
    expect(deps.handleTabChange).not.toHaveBeenCalled();
  });

  it('waits for guard acceptance and rechecks ownership before applying a delayed transition', async () => {
    const change = vi.fn<Deps['handleTabChange']>();
    const deps = makeDeps({ handleTabChange: change });
    const { result } = renderHook(() => useDentistActions(deps));
    await result.current.handleStartQueueVisit(called);
    expect(deps.setSelectedPatient).not.toHaveBeenCalled();
    result.current.handlePatientSelect({ patient_id: 902, visit_id: 905 });
    const [[, stale], [, accepted]] = change.mock.calls;
    stale();
    expect(deps.setSelectedPatient).not.toHaveBeenCalled();
    accepted();
    expect(deps.setSelectedPatient).toHaveBeenCalledWith(expect.objectContaining({ patient_id: 902 }));
  });

  it('drops async row and protocol resolutions after a different manual choice', async () => {
    const deps = makeDeps({ ensureCanonicalVisitId: vi.fn(async () => 77) });
    const { result } = renderHook(() => useDentistActions(deps));
    const row = { patient_id: 23, patient_fio: 'SYNTHETIC-ROW', visit_id: 77 };
    const pending = [
      result.current.handleAppointmentRowClick(row as never),
      result.current.handleVisitProtocol(row),
    ];
    result.current.handlePatientSelect({ patient_id: 902, visit_id: 905 });
    await Promise.all(pending);
    expect(deps.setSelectedPatient).toHaveBeenCalledTimes(1);
    expect(deps.setSelectedPatient).toHaveBeenCalledWith(expect.objectContaining({ patient_id: 902 }));
    expect(deps.setShowVisitProtocol).not.toHaveBeenCalled();
  });

  it('accepts a newer manual selection even before React has committed it', async () => {
    const deps = makeDeps();
    const { result } = renderHook(() => useDentistActions(deps));
    const pending = result.current.handleStartQueueVisit(called);
    result.current.handlePatientSelect({ patient_id: 902, visit_id: 905 });
    expect(await pending).toBe(false);
    expect(deps.setSelectedPatient).toHaveBeenCalledTimes(1);
    expect(deps.setSelectedPatient).toHaveBeenCalledWith(expect.objectContaining({ patient_id: 902 }));
  });

  it('never changes patients or clears a completed visit before the guard accepts the transition', async () => {
    const deps = makeDeps({
      handleTabChange: vi.fn(),
      selectedPatient: { doctor_queue_entry_id: 92, patient_id: 902, visit_id: 905 },
    });
    const { result } = renderHook(() => useDentistActions(deps));
    result.current.handlePatientSelect({ patient_id: 903 });
    expect(deps.setSelectedPatient).not.toHaveBeenCalled();
    expect(notify.info).not.toHaveBeenCalled();
    await result.current.handleCompleteVisit({});
    expect(deps.handleTabChange).toHaveBeenCalledWith('queue', expect.any(Function));
    expect(deps.setSelectedPatient).not.toHaveBeenCalled();
    expect(deps.setShowVisitProtocol).not.toHaveBeenCalled();
  });

  it('invalidates a pending completion when the visit changes for the same patient and queue entry', async () => {
    const selectedPatient = { doctor_queue_entry_id: 92, patient_id: 902, visit_id: 905 };
    const deps = makeDeps({ selectedPatient });
    const { result, rerender } = renderHook((props: Deps) => useDentistActions(props), { initialProps: deps });
    const pending = result.current.handleCompleteVisit({});
    rerender({ ...deps, selectedPatient: { ...selectedPatient, visit_id: 906 } });
    await pending;
    expect(queueService.completeVisit).not.toHaveBeenCalled();
    expect(deps.setSelectedPatient).not.toHaveBeenCalled();
  });
});
