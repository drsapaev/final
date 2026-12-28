import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { apiClient } from '../../../api/client';
import { isGuardedRoutePath, LabDirtyGuardProvider, useGuardedLabNavigate } from '../../laboratory/LabDirtyGuardContext';
import DentalVisitScreen from '../DentalVisitScreen';

vi.mock('../../../api/client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn() },
}));
vi.mock('../../../services/notify', () => ({
  default: { info: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock('../../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../i18n/useTranslation', () => {
  return {
    useTranslation: () => ({ t: (key: string) => key }),
    TranslationProvider: ({ children }: { children: unknown }) => children,
  };
});
vi.mock('../../../contexts/ThemeContext', () => ({
  useTheme: () => ({}),
}));
vi.mock('../../emr-v2/sections/LabResultsSection', () => ({
  default: ({ patientId, visitId, viewOnly }: { patientId: number; visitId: number; viewOnly: boolean }) =>
    <div data-testid="visit-labs">{String(patientId)}/{String(visitId)}/{String(viewOnly)}</div>,
}));
vi.mock('../TeethChart', () => ({ default: () => null }));
vi.mock('../ToothModal', () => ({ default: () => null }));
vi.mock('../../ai/AIAssistant', () => ({ default: () => null }));

type EmrResponse = { status: number; data: Record<string, unknown> };
type SaveResponse = { data: { row_version: number } };

const patient = (visitId: number, patientId = 7) => ({ visit_id: visitId, patient_id: patientId });

const loadedEMR = (data: Record<string, unknown> = {}, rowVersion = 1): EmrResponse => ({
  status: 200,
  data: { data, row_version: rowVersion },
});

const TEXTAREA_NAME = 'dental.dental_dvs_anamnesis_aria';
const COMPLETE_BUTTON_NAME = 'dental.dental_dvs_aria_complete';
const getTextarea = () => screen.getByRole('textbox', { name: TEXTAREA_NAME });
const getCompleteButton = () => screen.getByRole('button', { name: COMPLETE_BUTTON_NAME });

const renderVisit = (visitId = 41, onCompleteVisit = vi.fn()) => {
  const result = render(
    <DentalVisitScreen patient={patient(visitId)} onCompleteVisit={onCompleteVisit} />,
  );
  return { ...result, onCompleteVisit };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(apiClient.get).mockImplementation((url: string) => Promise.resolve(
    url.includes('/patient/')
      ? { status: 404, data: null }
      : loadedEMR(),
  ) as never);
  vi.mocked(apiClient.post).mockResolvedValue({ data: { row_version: 2 } } as never);
});

function DentalRoute() {
  const { search } = useLocation();
  const navigate = useGuardedLabNavigate();
  return search === '?tab=visit' ? (
    <>
      <button type="button" onClick={() => navigate('/doctor/dentistry?tab=patients')}>Patients</button>
      <DentalVisitScreen patient={patient(41)} onCompleteVisit={vi.fn()} />
    </>
  ) : <div>Patients list</div>;
}

describe('DentalVisitScreen guarded navigation', () => {
  const leave = () => fireEvent.click(screen.getByRole('button', { name: 'Patients' }));
  const choose = (key: string) => fireEvent.click(screen.getByRole('button', { name: `confirm.${key}` }));
  const edit = (value = 'SYNTHETIC-EDIT') => fireEvent.change(getTextarea(), { target: { value } });
  const open = async () => {
    render(
      <MemoryRouter initialEntries={['/doctor/dentistry?tab=visit']}>
        <LabDirtyGuardProvider><DentalRoute /></LabDirtyGuardProvider>
      </MemoryRouter>,
    );
    await screen.findByRole('textbox', { name: TEXTAREA_NAME });
    vi.useFakeTimers();
    edit();
  };

  afterEach(() => { vi.useRealTimers(); });

  it('arms browser Back for the dental route, freezes autosave during the decision and resumes on Stay', async () => {
    expect(isGuardedRoutePath('/doctor/dentistry')).toBe(true);
    await open();
    leave();
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(apiClient.post).not.toHaveBeenCalled();
    choose('cancel');
    expect(getTextarea()).toHaveProperty('value', 'SYNTHETIC-EDIT');
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(apiClient.post).toHaveBeenCalledTimes(1);
    leave();
    expect(screen.getByText('Patients list')).toBeTruthy();
  });

  it('only leaves after a single acknowledged draft save and keeps newer edits on the original visit', async () => {
    let resolveSave!: (response: SaveResponse) => void;
    vi.mocked(apiClient.post).mockReturnValueOnce(new Promise((resolve) => { resolveSave = resolve; }) as never);
    await open();
    leave();
    choose('unsaved_save_and_continue');
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(apiClient.post).toHaveBeenCalledTimes(1);
    expect(apiClient.post).toHaveBeenCalledWith('/v2/emr/41', expect.objectContaining({
      row_version: 1, is_draft: true, data: expect.objectContaining({ anamnesis_morbi: 'SYNTHETIC-EDIT' }),
    }));
    expect(screen.queryByText('Patients list')).toBeNull();
    // An asynchronous editor callback may arrive while the dialog owns focus.
    edit('SYNTHETIC-NEWER');
    await act(async () => { resolveSave({ data: { row_version: 2 } }); });
    expect(screen.queryByText('Patients list')).toBeNull();
    expect(getTextarea()).toHaveProperty('value', 'SYNTHETIC-NEWER');
    await act(async () => { choose('unsaved_save_and_continue'); });
    expect(apiClient.post).toHaveBeenLastCalledWith('/v2/emr/41', expect.objectContaining({
      row_version: 2, data: expect.objectContaining({ anamnesis_morbi: 'SYNTHETIC-NEWER' }),
    }));
    expect(screen.getByText('Patients list')).toBeTruthy();
    expect(apiClient.post).toHaveBeenCalledTimes(2);
  });

  it('keeps a failed draft on screen for explicit retry and never runs the canceled debounce', async () => {
    vi.mocked(apiClient.post).mockRejectedValueOnce(new Error('offline'));
    await open();
    leave();
    await act(async () => { choose('unsaved_save_and_continue'); });
    expect(getTextarea()).toHaveProperty('value', 'SYNTHETIC-EDIT');
    expect(screen.getByText('dental2.visit_protocol_save_failed')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(apiClient.post).toHaveBeenCalledTimes(1);
    await act(async () => { choose('unsaved_save_and_continue'); });
    expect(screen.getByText('Patients list')).toBeTruthy();
    expect(apiClient.post).toHaveBeenCalledTimes(2);
  });

  it('discards a pending edit without an autosave while the decision is open or after unmount', async () => {
    await open();
    leave();
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    choose('unsaved_discard_and_continue');
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.getByText('Patients list')).toBeTruthy();
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('does not leave on an acknowledgement for another patient or visit', async () => {
    vi.mocked(apiClient.post).mockResolvedValueOnce({
      data: { patient_id: 8, visit_id: 42, row_version: 3 },
    } as never);
    await open();
    leave();
    await act(async () => { choose('unsaved_save_and_continue'); });
    expect(screen.getByText('dental2.visit_protocol_save_failed')).toBeTruthy();
    choose('cancel');
    expect(getTextarea()).toHaveProperty('value', 'SYNTHETIC-EDIT');
    expect(apiClient.post).toHaveBeenCalledTimes(1);
  });

  it('does not re-post a conflicted revision and honors explicit Discard', async () => {
    vi.mocked(apiClient.post).mockRejectedValueOnce({ response: { status: 409 } });
    await open();
    leave();
    await act(async () => { choose('unsaved_save_and_continue'); });
    await act(async () => { choose('unsaved_save_and_continue'); });
    expect(screen.getByText('dental2.visit_conflict_description')).toBeTruthy();
    choose('unsaved_discard_and_continue');
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.getByText('Patients list')).toBeTruthy();
    expect(apiClient.post).toHaveBeenCalledTimes(1);
  });

  it('blocks sidebar navigation while autosave is pending without a duplicate POST', async () => {
    let resolveSave!: (response: SaveResponse) => void;
    vi.mocked(apiClient.post).mockReturnValueOnce(new Promise((resolve) => { resolveSave = resolve; }) as never);
    await open();
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    leave();
    expect(screen.queryByText('Patients list')).toBeNull();
    expect(screen.queryByText('confirm.unsaved_title')).toBeNull();
    await act(async () => { resolveSave({ data: { row_version: 2 } }); });
    leave();
    expect(screen.getByText('Patients list')).toBeTruthy();
    expect(apiClient.post).toHaveBeenCalledTimes(1);
  });
});

describe('DentalVisitScreen EMR persistence', () => {
  it('binds results to the loaded visit and removes them immediately on patient change', async () => {
    const view = renderVisit();
    expect((await screen.findByTestId('visit-labs')).textContent).toBe('7/41/true');
    view.rerender(<DentalVisitScreen patient={patient(42, 8)} />);
    expect(screen.queryByTestId('visit-labs')).toBeNull();
    expect((await screen.findByTestId('visit-labs')).textContent).toBe('8/42/true');
    view.rerender(<DentalVisitScreen patient={{ id: 7, visit_id: 43 }} />);
    await screen.findByRole('textbox', { name: TEXTAREA_NAME });
    expect(screen.queryByTestId('visit-labs')).toBeNull();
  });

  it('does not refetch the visit EMR when a render receives a fresh translation function', async () => {
    renderVisit();
    const textarea = await screen.findByRole('textbox', { name: TEXTAREA_NAME });
    fireEvent.change(textarea, { target: { value: 'rerender with stable EMR read' } });

    await waitFor(() => {
      const visitReads = vi.mocked(apiClient.get).mock.calls.filter(([url]) => url === '/v2/emr/41');
      expect(visitReads).toHaveLength(1);
    });
  });

  it('keeps completion unavailable without a visit id and offers retry', async () => {
    const onCompleteVisit = vi.fn();
    render(<DentalVisitScreen patient={{ patient_id: 7 }} onCompleteVisit={onCompleteVisit} />);

    expect(await screen.findByText('dental.protocol_needs_visit_id')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'doctor.btn_retry' })).toBeTruthy();
    expect(getCompleteButton()).toHaveProperty('disabled', true);
    expect(apiClient.get).not.toHaveBeenCalledWith('/v2/emr/undefined', expect.anything());
    expect(onCompleteVisit).not.toHaveBeenCalled();
  });

  it('waits for the latest draft save before queue completion', async () => {
    let resolveSave: ((response: SaveResponse) => void) | undefined;
    vi.mocked(apiClient.post).mockReturnValueOnce(new Promise((resolve) => {
      resolveSave = resolve;
    }) as never);

    const { onCompleteVisit } = renderVisit();
    const textarea = await screen.findByRole('textbox', { name: TEXTAREA_NAME });
    fireEvent.change(textarea, { target: { value: 'latest complaint' } });
    fireEvent.click(getCompleteButton());

    await waitFor(() => expect(apiClient.post).toHaveBeenCalledTimes(1));
    expect(apiClient.post).toHaveBeenCalledWith('/v2/emr/41', expect.objectContaining({
      row_version: 1,
      is_draft: true,
      data: expect.objectContaining({ anamnesis_morbi: 'latest complaint' }),
    }));
    expect(onCompleteVisit).not.toHaveBeenCalled();

    await act(async () => {
      resolveSave?.({ data: { row_version: 2 } });
    });
    await waitFor(() => expect(onCompleteVisit).toHaveBeenCalledWith(
      expect.objectContaining({ anamnesis_morbi: 'latest complaint' }),
    ));
  });

  it('keeps the visit open on a load failure and retries the EMR read', async () => {
    let visitReads = 0;
    vi.mocked(apiClient.get).mockImplementation((url: string) => {
      if (url.includes('/patient/')) return Promise.resolve({ status: 404, data: null }) as never;
      visitReads += 1;
      return visitReads === 1
        ? Promise.reject(new Error('network unavailable')) as never
        : Promise.resolve(loadedEMR({ anamnesis_morbi: 'loaded after retry' })) as never;
    });
    const { onCompleteVisit } = renderVisit();

    expect(await screen.findByText('dental2.visit_map_load_failed')).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: TEXTAREA_NAME })).toBeNull();
    expect(onCompleteVisit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'doctor.btn_retry' }));
    await waitFor(() => expect(getTextarea()).toHaveProperty('value', 'loaded after retry'));
    expect(visitReads).toBe(2);
  });

  it.each(['changed patient', 'wrong patient', 'wrong visit', 'signed', 'amended'])(
    'rejects an inapplicable conflict snapshot (%s)', async scenario => {
      vi.mocked(apiClient.post).mockRejectedValueOnce({ response: { status: 409 } });
      const view = renderVisit();
      await screen.findByRole('textbox', { name: TEXTAREA_NAME });
      fireEvent.click(getCompleteButton());
      await screen.findByText('dental2.visit_conflict_description');
      let finish!: (response: EmrResponse) => void;
      const pending = new Promise<EmrResponse>(resolve => { finish = resolve; });
      vi.mocked(apiClient.get).mockReturnValueOnce(pending as never);
      fireEvent.click(screen.getByRole('button', { name: 'doctor.btn_retry' }));
      if (scenario === 'changed patient') {
        vi.mocked(apiClient.get).mockResolvedValue(loadedEMR({ anamnesis_morbi: 'SYNTHETIC-B' }) as never);
        view.rerender(<DentalVisitScreen patient={patient(41, 8)} onCompleteVisit={view.onCompleteVisit} />);
        await screen.findByDisplayValue('SYNTHETIC-B');
      }
      await act(async () => {
        finish({ status: 200, data: {
          patient_id: scenario === 'wrong patient' ? 8 : 7,
          visit_id: scenario === 'wrong visit' ? 42 : 41,
          status: ['signed', 'amended'].includes(scenario) ? scenario : 'draft',
          row_version: 3, data: { anamnesis_morbi: 'SYNTHETIC-FOREIGN' },
        } });
      });
      expect(screen.queryByText('SYNTHETIC-FOREIGN')).toBeNull();
      expect(screen.queryByText('dental2.visit_conflict_use_server')).toBeNull();
      expect(apiClient.post).toHaveBeenCalledTimes(1);
    },
  );

  it('does not return to the queue after a different patient opens the same visit number', async () => {
    let finish!: (response: SaveResponse) => void;
    vi.mocked(apiClient.post).mockReturnValueOnce(new Promise<SaveResponse>(resolve => { finish = resolve; }) as never);
    const onBackToQueue = vi.fn();
    const editor = (owner: number) => (
      <DentalVisitScreen patient={patient(41, owner)} onCompleteVisit={vi.fn()} onBackToQueue={onBackToQueue} />
    );
    const view = render(editor(7));
    const textarea = await screen.findByRole('textbox', { name: TEXTAREA_NAME });
    fireEvent.change(textarea, { target: { value: 'SYNTHETIC-A' } });
    fireEvent.click(screen.getByRole('button', { name: 'doctor.tab_queue' }));
    await waitFor(() => expect(apiClient.post).toHaveBeenCalledTimes(1));
    vi.mocked(apiClient.get).mockResolvedValue(loadedEMR({ anamnesis_morbi: 'SYNTHETIC-B' }) as never);
    view.rerender(editor(8));
    await screen.findByDisplayValue('SYNTHETIC-B');
    await act(async () => { finish({ data: { row_version: 2 } }); });
    expect(onBackToQueue).not.toHaveBeenCalled();
    expect(getTextarea()).toHaveValue('SYNTHETIC-B');
  });

  it('ignores a delayed autosave conflict after switching patients on the same visit number', async () => {
    let fail!: (error: unknown) => void;
    vi.mocked(apiClient.post).mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }) as never);
    const view = renderVisit();
    const textarea = await screen.findByRole('textbox', { name: TEXTAREA_NAME });
    vi.useFakeTimers();
    try {
      fireEvent.change(textarea, { target: { value: 'SYNTHETIC-A' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(apiClient.post).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
    vi.mocked(apiClient.get).mockResolvedValue(loadedEMR({ anamnesis_morbi: 'SYNTHETIC-B' }) as never);
    view.rerender(<DentalVisitScreen patient={patient(41, 8)} onCompleteVisit={view.onCompleteVisit} />);
    await screen.findByDisplayValue('SYNTHETIC-B');
    await act(async () => { fail({ response: { status: 409 } }); });
    expect(screen.queryByText('dental2.visit_conflict_description')).toBeNull();
    expect(getTextarea()).toHaveValue('SYNTHETIC-B');
  });

  it('blocks queue completion after a 409 save conflict and exposes retry', async () => {
    vi.mocked(apiClient.post).mockRejectedValueOnce({ response: { status: 409 } });
    const { onCompleteVisit } = renderVisit();
    const textarea = await screen.findByRole('textbox', { name: TEXTAREA_NAME });
    fireEvent.change(textarea, { target: { value: 'unsaved change' } });
    fireEvent.click(getCompleteButton());

    // Audit 3892 round 3 (DENTVISIT-FE-004): a 409 surfaces the specific
    // conflict explanation; the retry behind it revalidates the server
    // version instead of blindly re-POSTing the stale row_version.
    expect(await screen.findByText('dental2.visit_conflict_description')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'doctor.btn_retry' })).toBeTruthy();
    expect(onCompleteVisit).not.toHaveBeenCalled();
  });

  it('blocks queue completion after a save failure and retries the completion flow', async () => {
    vi.mocked(apiClient.post).mockRejectedValueOnce(new Error('network unavailable'));
    const { onCompleteVisit } = renderVisit();
    const textarea = await screen.findByRole('textbox', { name: TEXTAREA_NAME });
    fireEvent.change(textarea, { target: { value: 'unsaved change' } });
    fireEvent.click(getCompleteButton());

    expect(await screen.findByText('dental2.visit_protocol_save_failed')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'doctor.btn_retry' })).toBeTruthy();
    expect(onCompleteVisit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'doctor.btn_retry' }));
    await waitFor(() => expect(onCompleteVisit).toHaveBeenCalledWith(
      expect.objectContaining({ anamnesis_morbi: 'unsaved change' }),
    ));
    expect(apiClient.post).toHaveBeenCalledTimes(2);
  });

  it('uses the row_version returned by each sequential autosave', async () => {
    let resolveFirst: ((response: SaveResponse) => void) | undefined;
    let resolveSecond: ((response: SaveResponse) => void) | undefined;
    vi.mocked(apiClient.post)
      .mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }) as never)
      .mockReturnValueOnce(new Promise((resolve) => { resolveSecond = resolve; }) as never);
    renderVisit();
    const textarea = await screen.findByRole('textbox', { name: TEXTAREA_NAME });

    fireEvent.change(textarea, { target: { value: 'first edit' } });
    await waitFor(() => expect(apiClient.post).toHaveBeenCalledTimes(1), { timeout: 2500 });

    fireEvent.change(textarea, { target: { value: 'second edit' } });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1600)); });
    expect(apiClient.post).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst?.({ data: { row_version: 2 } });
      await Promise.resolve();
    });
    await waitFor(() => expect(apiClient.post).toHaveBeenCalledTimes(2));
    expect(apiClient.post).toHaveBeenLastCalledWith('/v2/emr/41', expect.objectContaining({
      row_version: 2,
      data: expect.objectContaining({ anamnesis_morbi: 'second edit' }),
    }));
    await act(async () => { resolveSecond?.({ data: { row_version: 3 } }); });
  }, 10000);

  it('edits the existing specialty visit_protocol in the EMR draft', async () => {
    const existingProtocol = {
      procedures: [{ name: 'initial procedure', teeth: '16', description: 'existing note' }],
      photos: { before: [{ filename: 'legacy image' }], during: [], after: [] },
      recommendations: 'keep existing recommendations',
    };
    vi.mocked(apiClient.get).mockImplementation((url: string) => Promise.resolve(
      url.includes('/patient/')
        ? { status: 404, data: null }
        : loadedEMR({ specialty_data: { visit_protocol: existingProtocol } }),
    ) as never);
    const { onCompleteVisit } = renderVisit();

    fireEvent.click(await screen.findByText('dental.dental_vp_tab_procedures'));
    const procedureName = await screen.findByRole('textbox', {
      name: 'dental.dental_vp_proc_label_name 1',
    });
    fireEvent.change(procedureName, { target: { value: 'updated procedure' } });
    fireEvent.click(getCompleteButton());

    await waitFor(() => expect(apiClient.post).toHaveBeenCalledWith('/v2/emr/41', expect.objectContaining({
      data: expect.objectContaining({
        specialty_data: expect.objectContaining({
          visit_protocol: expect.objectContaining({
            procedures: [expect.objectContaining({ name: 'updated procedure', teeth: '16' })],
            photos: existingProtocol.photos,
            recommendations: existingProtocol.recommendations,
          }),
        }),
      }),
    })));
    await waitFor(() => expect(onCompleteVisit).toHaveBeenCalledWith(expect.objectContaining({
      specialty_data: expect.objectContaining({
        visit_protocol: expect.objectContaining({
          procedures: [expect.objectContaining({ name: 'updated procedure' })],
          photos: existingProtocol.photos,
        }),
      }),
    })));
  });

  it('saves the latest draft before returning to the queue without completing it', async () => {
    let resolveSave: ((response: SaveResponse) => void) | undefined;
    vi.mocked(apiClient.post).mockReturnValueOnce(new Promise((resolve) => {
      resolveSave = resolve;
    }) as never);
    const onCompleteVisit = vi.fn();
    const onBackToQueue = vi.fn();
    render(
      <DentalVisitScreen
        patient={patient(41)}
        onCompleteVisit={onCompleteVisit}
        onBackToQueue={onBackToQueue}
      />,
    );
    const textarea = await screen.findByRole('textbox', { name: TEXTAREA_NAME });
    fireEvent.change(textarea, { target: { value: 'draft before queue navigation' } });
    fireEvent.click(screen.getByRole('button', { name: 'doctor.tab_queue' }));

    await waitFor(() => expect(apiClient.post).toHaveBeenCalledWith('/v2/emr/41', expect.objectContaining({
      row_version: 1,
      is_draft: true,
      data: expect.objectContaining({ anamnesis_morbi: 'draft before queue navigation' }),
    })));
    expect(onBackToQueue).not.toHaveBeenCalled();
    expect(onCompleteVisit).not.toHaveBeenCalled();

    await act(async () => { resolveSave?.({ data: { row_version: 2 } }); });
    await waitFor(() => expect(onBackToQueue).toHaveBeenCalledTimes(1));
    expect(onCompleteVisit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'doctor.tab_queue' }));
    await waitFor(() => expect(onBackToQueue).toHaveBeenCalledTimes(2));
    expect(apiClient.post).toHaveBeenCalledTimes(1);
  });

  it.each([
    { success: false, row_version: 2 },
    { finalized: true, row_version: 2 },
    { row_version: 1.5 },
    { patient_id: 8, visit_id: 41, row_version: 2 },
  ])('recovers the outgoing draft on reopen after a rejected switch acknowledgment %j', async ack => {
    vi.mocked(apiClient.post).mockResolvedValueOnce({ data: ack } as never);
    const editor = (id: number, owner: number) => (
      <DentalVisitScreen patient={patient(id, owner)} onCompleteVisit={vi.fn()} />
    );
    const view = render(editor(41, 7));
    const textarea = await screen.findByRole('textbox', { name: TEXTAREA_NAME });
    fireEvent.change(textarea, { target: { value: 'SYNTHETIC-RECOVER' } });
    view.rerender(editor(42, 8));
    await waitFor(() => expect(getTextarea()).toHaveProperty('value', ''));
    expect(apiClient.post).toHaveBeenCalledTimes(1);
    view.rerender(editor(41, 7));
    await waitFor(() => expect(getTextarea()).toHaveProperty('value', 'SYNTHETIC-RECOVER'));
  });

  it.each(['signed', 'amended'])('does not revive a failed old draft after the record becomes %s', async status => {
    let finalized = false;
    vi.mocked(apiClient.get).mockImplementation((url: string) => Promise.resolve(
      url.includes('/patient/') ? { status: 404, data: null }
        : url.endsWith('/41') ? {
          status: 200,
          data: { patient_id: 7, visit_id: 41, row_version: 1, status: finalized ? status : 'draft',
            data: { anamnesis_morbi: finalized ? 'SYNTHETIC-FINAL' : 'SYNTHETIC-BASE' } },
        } : loadedEMR(),
    ) as never);
    vi.mocked(apiClient.post).mockResolvedValueOnce({ data: { success: false, row_version: 1 } } as never);
    const editor = (id: number, owner: number) => (
      <DentalVisitScreen patient={patient(id, owner)} onCompleteVisit={vi.fn()} />
    );
    const view = render(editor(41, 7));
    await waitFor(() => expect(getTextarea()).toHaveValue('SYNTHETIC-BASE'));
    fireEvent.change(getTextarea(), { target: { value: 'SYNTHETIC-UNSAVED' } });
    view.rerender(editor(42, 8));
    await waitFor(() => expect(getTextarea()).toHaveValue(''));
    expect(apiClient.post).toHaveBeenCalledTimes(1);
    finalized = true;
    view.rerender(editor(41, 7));
    await waitFor(() => expect(getTextarea()).toHaveValue('SYNTHETIC-FINAL'));
    expect(getTextarea()).toBeDisabled();
    expect(apiClient.post).toHaveBeenCalledTimes(1);
  });

  it('keeps unsaved drafts separate when returning to the original patient on the same visit number', async () => {
    vi.mocked(apiClient.get).mockResolvedValue({ status: 404, data: null } as never);
    const editor = (owner: number) => (
      <DentalVisitScreen patient={patient(41, owner)} onCompleteVisit={vi.fn()} />
    );
    const view = render(editor(7));
    await waitFor(() => expect(getTextarea()).toBeEnabled());
    fireEvent.change(getTextarea(), { target: { value: 'SYNTHETIC-DRAFT-A' } });
    view.rerender(editor(8));
    await waitFor(() => expect(getTextarea()).toHaveValue(''));
    fireEvent.change(getTextarea(), { target: { value: 'SYNTHETIC-DRAFT-B' } });
    view.rerender(editor(7));
    await waitFor(() => expect(getTextarea()).toHaveValue('SYNTHETIC-DRAFT-A'));
    view.rerender(editor(8));
    await waitFor(() => expect(getTextarea()).toHaveValue('SYNTHETIC-DRAFT-B'));
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('does not restore a failed draft to a different patient on a contradictory visit selection', async () => {
    let owner = 7;
    vi.mocked(apiClient.get).mockImplementation((url: string) => Promise.resolve(
      url.includes('/patient/') ? { status: 404, data: null }
        : url.endsWith('/41') ? {
          status: 200,
          data: { patient_id: owner, visit_id: 41, row_version: 1, status: 'draft',
            data: { anamnesis_morbi: owner === 7 ? 'SYNTHETIC-A' : 'SYNTHETIC-B' } },
        } : loadedEMR(),
    ) as never);
    vi.mocked(apiClient.post).mockResolvedValueOnce({ data: { success: false, row_version: 1 } } as never);
    const editor = (id: number, patientOwner: number) => (
      <DentalVisitScreen patient={patient(id, patientOwner)} onCompleteVisit={vi.fn()} />
    );
    const view = render(editor(41, 7));
    await waitFor(() => expect(getTextarea()).toHaveValue('SYNTHETIC-A'));
    fireEvent.change(getTextarea(), { target: { value: 'SYNTHETIC-UNSAVED-A' } });
    view.rerender(editor(42, 8));
    await waitFor(() => expect(getTextarea()).toHaveValue(''));
    expect(apiClient.post).toHaveBeenCalledTimes(1);
    owner = 8;
    view.rerender(editor(41, 8));
    await waitFor(() => expect(getTextarea()).toHaveValue('SYNTHETIC-B'));
    expect(apiClient.post).toHaveBeenCalledTimes(1);
  });

  it('flushes patient A\'s unsaved draft to A\'s visit across a patient switch (audit 3892 DENTVISIT-FE-005)', async () => {
    vi.mocked(apiClient.get).mockImplementation((url: string) => {
      if (url.includes('/patient/')) return Promise.resolve({ status: 404, data: null }) as never;
      return Promise.resolve(url.endsWith('/41')
        ? loadedEMR({ anamnesis_morbi: 'patient A draft' }, 1)
        : loadedEMR({ anamnesis_morbi: 'patient B draft' }, 5)) as never;
    });
    const onCompleteVisit = vi.fn();
    const view = render(
      <DentalVisitScreen patient={patient(41, 7)} onCompleteVisit={onCompleteVisit} />,
    );
    const textarea = await screen.findByRole('textbox', { name: TEXTAREA_NAME });
    await waitFor(() => expect(textarea).toHaveProperty('value', 'patient A draft'));
    fireEvent.change(textarea, { target: { value: 'unsaved patient A edit' } });

    view.rerender(<DentalVisitScreen patient={patient(42, 8)} onCompleteVisit={onCompleteVisit} />);
    await waitFor(() => expect(getTextarea()).toHaveProperty('value', 'patient B draft'));

    // A's unsaved edit is flushed to A's own visit while the A identity was
    // still bound — never discarded, never attributed to B.
    await waitFor(() => expect(apiClient.post).toHaveBeenCalledWith('/v2/emr/41', expect.objectContaining({
      row_version: 1,
      is_draft: true,
      data: expect.objectContaining({ anamnesis_morbi: 'unsaved patient A edit' }),
    })));

    fireEvent.click(getCompleteButton());
    await waitFor(() => expect(onCompleteVisit).toHaveBeenCalledWith(
      expect.objectContaining({ anamnesis_morbi: 'patient B draft' }),
    ));
    expect(apiClient.post).toHaveBeenCalledWith('/v2/emr/42', expect.objectContaining({
      row_version: 5,
      data: expect.objectContaining({ anamnesis_morbi: 'patient B draft' }),
    }));
  });
});
