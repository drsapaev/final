import { useState, type ComponentProps } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { getEMRWorkspace, getWorkspaceHistoryDocument, type EMRWorkspaceData, type FollowUp, type HistoryDocument } from '@/api/emrWorkspace';
import { useEMRWorkspace } from '@/hooks/useEMRWorkspace';
import { FollowUpEditor, WorkspaceSidePanel } from '../VisitHistory';

vi.mock('@/hooks/useMediaQuery', () => ({ useMediaQuery: () => false }));
const { downloadPdf } = vi.hoisted(() => ({ downloadPdf: vi.fn() }));
vi.mock('@/hooks/useLabReporting', () => ({ useLabReporting: () => ({ downloadPdf }) }));
vi.mock('@/api/emrWorkspace', async importOriginal => ({
  ...await importOriginal<typeof import('@/api/emrWorkspace')>(),
  getEMRWorkspace: vi.fn(),
  getWorkspaceHistoryDocument: vi.fn(),
}));
vi.mock('@/i18n/useTranslation', () => ({
  useTranslation: () => ({
    t: (key: string) => ({
      'emr_workspace.visit_type': 'Visit type',
      'emr_workspace.initial_visit': 'Initial',
      'emr_workspace.repeat_visit': 'Follow-up',
      'emr_workspace.new_complaint_toggle': 'New complaint',
      'emr_workspace.unselected': 'Unselected',
    }[key] ?? key),
  }),
}));
vi.mock('../../../ui/macos', () => ({
  Button: ({ size: _size, variant: _variant, ...props }: ComponentProps<'button'> & { size?: string; variant?: string }) => <button {...props} />,
  Input: (props: ComponentProps<'input'>) => <input {...props} />,
  Textarea: (props: ComponentProps<'textarea'>) => <textarea {...props} />,
}));
vi.mock('../AdultTteSummary', () => ({ AdultTteSummary: () => null }));
vi.mock('../ClinicalSummary', () => ({ ClinicalSummary: () => null }));
vi.mock('../DocumentPreview', () => ({ DocumentPreview: () => null }));
vi.mock('../LabTrendPanel', () => ({ LabTrendPanel: () => null }));

describe('Visit history transfer confirmation', () => {
  async function openHistory(followUp: FollowUp = {}) {
    const visit = {
      id: 101, visit_id: 98, version: 3, visit_date: '2026-09-05', signed_at: null,
      status: 'signed', complaints: 'SYNTHETIC-A', diagnosis: 'SYNTHETIC-B', treatment: '', recommendations: '',
      vitals: {}, echo: {}, laboratory: [],
    };
    const workspace: EMRWorkspaceData = {
      patient: { id: 1, full_name: 'SYNTHETIC-patient', birth_date: null, legacy_allergies: null, legacy_conditions: null },
      visit: { id: 99, date: '2026-11-20', status: 'open' },
      clinical_entries: [], allergy_state: 'not_checked', has_more_history: false, history: [visit],
    };
    vi.mocked(getWorkspaceHistoryDocument).mockResolvedValueOnce({ ...visit, data: {} });
    const onFollowUpChange = vi.fn();
    render(<WorkspaceSidePanel workspace={workspace} status="ready" readOnly={false} reload={vi.fn()}
      followUp={followUp} onFollowUpChange={onFollowUpChange} />);
    fireEvent.click(screen.getByText('emr_workspace.history_details'));
    fireEvent.click(screen.getByRole('button', { name: 'emr_workspace.visit_number · 05.09.2026' }));
    const confirm = await screen.findByRole('checkbox', { name: 'emr_workspace.confirm_today' });
    const [complaints, diagnosis] = screen.getAllByRole('checkbox', { name: 'emr_workspace.choose_field' });
    const transfer = screen.getByRole('button', { name: 'emr_workspace.transfer' });
    return { complaints, diagnosis, confirm, transfer, onFollowUpChange };
  }

  it('requires fresh confirmation for a second transfer from the same document', async () => {
    const { complaints, diagnosis, confirm, transfer, onFollowUpChange } = await openHistory();
    fireEvent.click(complaints);
    fireEvent.click(confirm);
    fireEvent.click(transfer);
    expect(onFollowUpChange).toHaveBeenLastCalledWith({
      transferred_fields: [expect.objectContaining({ field: 'complaints', confirmed_current: true })],
    });
    expect(confirm).not.toBeChecked();
    expect(confirm).toBeDisabled();
    fireEvent.click(diagnosis);
    fireEvent.click(transfer);
    expect(onFollowUpChange).toHaveBeenLastCalledWith({
      transferred_fields: [expect.objectContaining({ field: 'diagnosis', confirmed_current: false })],
    });
  });

  it('invalidates confirmation on both adding and removing a field', async () => {
    const { complaints, diagnosis, confirm } = await openHistory();
    expect(confirm).toBeDisabled();
    fireEvent.click(complaints);
    fireEvent.click(confirm);
    fireEvent.click(diagnosis);
    expect(confirm).not.toBeChecked();
    fireEvent.click(confirm);
    fireEvent.click(complaints);
    expect(confirm).not.toBeChecked();
  });

  it('retains the selection when the 24-field limit prevents transfer', async () => {
    const { complaints, confirm, transfer, onFollowUpChange } = await openHistory({
      transferred_fields: Array.from({ length: 24 }, (_, index) => ({
        source_visit_id: index + 1, source_version: 1, source_patient_id: 1, source_document_id: index + 1,
        text: 'SYNTHETIC-fragment', field: 'diagnosis', confirmed_current: false,
      })),
    });
    fireEvent.click(complaints);
    fireEvent.click(confirm);
    fireEvent.click(transfer);
    expect(onFollowUpChange).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('emr_workspace.transfer_limit');
    expect(complaints).toBeChecked();
  });
});

describe('FollowUpEditor visit type controls', () => {
  it('keeps initial, follow-up and new-complaint modes distinct', () => {
    const onChange = vi.fn();
    const value = {
      mode: null,
      changes: '',
      actual_treatment: '',
      prior_plan_follow_through: '',
      new_results: '',
      transferred_fields: [],
    };

    const { rerender } = render(<FollowUpEditor value={value} disabled={false} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Initial' }));
    expect(onChange).toHaveBeenLastCalledWith({ ...value, mode: 'initial' });

    fireEvent.click(screen.getByRole('button', { name: 'Follow-up' }));
    expect(onChange).toHaveBeenLastCalledWith({ ...value, mode: 'follow_up' });

    rerender(<FollowUpEditor value={{ ...value, mode: 'follow_up' }} disabled={false} onChange={onChange} />);
    const newComplaint = screen.getByRole('checkbox', { name: 'New complaint' });
    fireEvent.click(newComplaint);
    expect(onChange).toHaveBeenLastCalledWith({ ...value, mode: 'new_complaint' });

    rerender(<FollowUpEditor value={{ ...value, mode: 'new_complaint' }} disabled={false} onChange={onChange} />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'New complaint' }));
    expect(onChange).toHaveBeenLastCalledWith({ ...value, mode: 'follow_up' });
  });
});

it('binds confirmation to one selection, keeps the source and undoes only the selected transfer', async () => {
  const source = {
    id: 77, visit_id: 10, version: 3, visit_date: '2026-01-01', signed_at: null, status: 'signed',
    treatment: 'DEV-DEMO A', recommendations: 'DEV-DEMO B', complaints: '', diagnosis: '',
    vitals: {}, echo: {}, laboratory: [], data: {},
  };
  vi.mocked(getWorkspaceHistoryDocument).mockResolvedValue(source);
  const change = vi.fn();
  const workspace = {
    patient: { id: 5, full_name: 'DEV-DEMO', birth_date: null, legacy_allergies: null, legacy_conditions: null },
    visit: { id: 11, date: source.visit_date, status: 'in_progress' },
    allergy_state: 'not_checked' as const, clinical_entries: [], history: [source], has_more_history: false,
  };
  const view = render(<WorkspaceSidePanel workspace={workspace} status="ready" readOnly={false}
    reload={vi.fn()} followUp={{ mode: 'follow_up' }} onFollowUpChange={change} />);
  fireEvent.click(screen.getByText('emr_workspace.history_details'));
  fireEvent.click(screen.getByRole('button', { name: /emr_workspace.visit_number/ }));
  const confirm = await screen.findByRole('checkbox', { name: 'emr_workspace.confirm_today' });
  const [first, second] = screen.getAllByRole('checkbox', { name: 'emr_workspace.choose_field' });
  const transfer = screen.getByRole('button', { name: 'emr_workspace.transfer' });
  fireEvent.click(first!);
  fireEvent.click(confirm);
  fireEvent.click(second!);
  expect(confirm).not.toBeChecked();
  fireEvent.click(second!);
  fireEvent.click(confirm);
  fireEvent.click(transfer);
  expect(confirm).not.toBeChecked();
  const selected = change.mock.calls[0]![0];
  expect(selected.transferred_fields).toEqual([{
    field: 'treatment', source_visit_id: 10, source_version: 3, source_document_id: 77,
    source_patient_id: 5, source_visit_date: source.visit_date, confirmed_current: true, text: 'DEV-DEMO A',
  }]);
  view.rerender(<WorkspaceSidePanel workspace={workspace} status="ready" readOnly={false}
    reload={vi.fn()} followUp={selected} onFollowUpChange={change} />);
  fireEvent.click(second!);
  fireEvent.click(transfer);
  const both = change.mock.calls[1]![0];
  expect(both.transferred_fields[1]).toMatchObject({ field: 'recommendations', confirmed_current: false });
  view.rerender(<FollowUpEditor value={both} disabled={false} onChange={change} />);
  expect(screen.getAllByText(/01\.01\.2026/)).toHaveLength(2);
  fireEvent.click(screen.getAllByRole('button', { name: 'emr_workspace.remove_transfer' })[1]!);
  expect(change).toHaveBeenLastCalledWith(selected);

  const legacy = { ...selected.transferred_fields[0], source_visit_date: undefined };
  const renderLegacy = (id: number) => view.rerender(<FollowUpEditor
    value={{ transferred_fields: [legacy] }} disabled={false} onChange={change}
    workspace={{ ...workspace, patient: { ...workspace.patient, id } }} />);
  renderLegacy(5);
  expect(screen.getByText(/01\.01\.2026/)).toBeVisible();
  renderLegacy(6);
  expect(screen.queryByText(/01\.01\.2026/)).toBeNull();
});

describe('Workspace history access snapshot', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  }

  const sourceA: HistoryDocument = {
    id: 201, visit_id: 98, version: 3, visit_date: '2026-09-05',
    signed_at: null, status: 'signed', complaints: '', diagnosis: '', treatment: '',
    recommendations: 'SYNTHETIC-A history detail', vitals: {}, echo: {}, laboratory: [], data: {},
  };
  const sourceB: HistoryDocument = {
    ...sourceA, id: 202, visit_id: 97, visit_date: '2026-09-04',
    recommendations: 'SYNTHETIC-B history detail',
  };
  const sourceC: HistoryDocument = {
    ...sourceA, id: 203, visit_id: 96, visit_date: '2026-09-03',
    recommendations: 'SYNTHETIC-C history detail',
  };
  const savedSelection: FollowUp = {
    mode: 'follow_up',
    transferred_fields: [{
      field: 'recommendations', source_visit_id: 90, source_version: 1, source_document_id: 190,
      source_patient_id: 1, source_visit_date: '2026-08-01', text: 'SYNTHETIC previously transferred draft',
      confirmed_current: false,
    }],
  };
  function workspace(history: EMRWorkspaceData['history'], hasMore = false): EMRWorkspaceData {
    return {
      patient: { id: 1, full_name: 'SYNTHETIC patient', birth_date: null, legacy_allergies: null, legacy_conditions: null },
      visit: { id: 99, date: '2026-11-20', status: 'open' },
      clinical_entries: [], allergy_state: 'not_checked', history, has_more_history: hasMore,
    };
  }

  // Real workspace hook and production component key, with only network
  // mocked. The outer refresh button represents the editor's reload action.
  function Harness({ change, visitId = 99, patientId = 1, readOnly = false }: {
    change: (value: FollowUp) => void; visitId?: number; patientId?: number; readOnly?: boolean;
  }) {
    const state = useEMRWorkspace(visitId, patientId);
    const data = state.status === 'ready' ? state.data : undefined;
    const [followUp, setFollowUp] = useState(savedSelection);
    const update = (value: FollowUp) => { change(value); setFollowUp(value); };
    return <>
      <button type="button" onClick={state.reload}>Refresh fixture workspace</button>
      <WorkspaceSidePanel key={state.scope} workspace={data} status={state.status} readOnly={readOnly}
        reload={state.reload} followUp={followUp} onFollowUpChange={update} />
      <FollowUpEditor value={followUp} disabled={false} workspace={data} onChange={update} />
    </>;
  }

  async function openSource(date: string) {
    const sidebar = screen.getByRole('complementary', { name: 'emr_workspace.summary' });
    const details = sidebar.querySelector<HTMLDetailsElement>('.emr-workspace-history-details')!;
    if (!details.open) fireEvent.click(within(sidebar).getByText('emr_workspace.history_details'));
    fireEvent.click(await within(sidebar).findByRole('button', { name: 'emr_workspace.visit_number · ' + date }));
    return sidebar;
  }

  it.each(['resolved', 'pending'] as const)(
    'does not expose or transfer an old %s history detail after failed refresh and successful retry, but preserves the draft',
    async phase => {
      vi.mocked(getEMRWorkspace).mockReset();
      vi.mocked(getWorkspaceHistoryDocument).mockReset();
      const initial = workspace([sourceA]);
      const replacement = workspace([sourceB]);
      const refresh = deferred<EMRWorkspaceData>();
      const retry = deferred<EMRWorkspaceData>();
      const oldDetail = deferred<HistoryDocument>();
      vi.mocked(getEMRWorkspace)
        .mockResolvedValueOnce(initial)
        .mockReturnValueOnce(refresh.promise)
        .mockReturnValueOnce(retry.promise);
      vi.mocked(getWorkspaceHistoryDocument).mockReturnValueOnce(oldDetail.promise).mockResolvedValueOnce(sourceB);
      const change = vi.fn();
      render(<Harness change={change} />);
      await screen.findByText('emr_workspace.history_details');
      const sidebar = await openSource('05.09.2026');
      if (phase === 'resolved') {
        await act(async () => { oldDetail.resolve(sourceA); });
        expect(await within(sidebar).findByText(sourceA.recommendations)).toBeVisible();
        fireEvent.click(within(sidebar).getByRole('checkbox', { name: 'emr_workspace.choose_field' }));
        expect(within(sidebar).getByRole('button', { name: 'emr_workspace.transfer' })).toBeEnabled();
      } else {
        expect(within(sidebar).getByText('emr_workspace.loading')).toBeVisible();
      }
      fireEvent.click(screen.getByRole('button', { name: 'Refresh fixture workspace' }));
      await act(async () => { refresh.reject(new Error('synthetic refresh refused')); });
      expect(within(sidebar).getByRole('alert')).toHaveTextContent('emr_workspace.load_error');
      expect(within(sidebar).queryByText('emr_workspace.no_history')).not.toBeInTheDocument();
      expect(within(sidebar).queryByText(sourceA.recommendations)).not.toBeInTheDocument();
      expect(screen.getByText('SYNTHETIC previously transferred draft')).toBeVisible();

      fireEvent.click(within(sidebar).getByRole('button', { name: 'emr_workspace.retry' }));
      await act(async () => { retry.resolve(replacement); });
      expect(within(sidebar).queryByRole('alert')).not.toBeInTheDocument();
      expect(within(sidebar).queryByText('emr_workspace.no_history')).not.toBeInTheDocument();
      const newDetails = sidebar.querySelector<HTMLDetailsElement>('.emr-workspace-history-details')!;
      if (!newDetails.open) fireEvent.click(within(sidebar).getByText('emr_workspace.history_details'));
      expect(within(sidebar).getByRole('button', { name: 'emr_workspace.visit_number · 04.09.2026' })).toBeVisible();
      if (phase === 'pending') await act(async () => { oldDetail.resolve(sourceA); });
      expect(within(sidebar).queryByText(sourceA.recommendations)).not.toBeInTheDocument();
      expect(within(sidebar).queryByRole('button', { name: 'emr_workspace.transfer' })).not.toBeInTheDocument();
      expect(change).not.toHaveBeenCalled();
      expect(screen.getByText('SYNTHETIC previously transferred draft')).toBeVisible();

      await openSource('04.09.2026');
      expect(await within(sidebar).findByText(sourceB.recommendations)).toBeVisible();
      fireEvent.click(within(sidebar).getByRole('checkbox', { name: 'emr_workspace.choose_field' }));
      fireEvent.click(within(sidebar).getByRole('button', { name: 'emr_workspace.transfer' }));
      expect(change).toHaveBeenCalledExactlyOnceWith({
        ...savedSelection, transferred_fields: [
          ...savedSelection.transferred_fields!,
          expect.objectContaining({ source_visit_id: 97, source_document_id: 202, source_patient_id: 1,
            text: sourceB.recommendations, confirmed_current: false }),
        ],
      });
      expect(vi.mocked(getWorkspaceHistoryDocument).mock.calls).toEqual([[99, 1, 98, 3], [99, 1, 97, 3]]);
    },
  );

  it.each([
    { status: 401, phase: 'resolved' },
    { status: 403, phase: 'pending' },
    { status: 404, phase: 'resolved' },
    { status: 409, phase: 'pending' },
  ] as const)('hides selected and listed history on terminal $status pagination refusal ($phase detail)', async ({ status, phase }) => {
    vi.mocked(getEMRWorkspace).mockReset();
    vi.mocked(getWorkspaceHistoryDocument).mockReset();
    const initial = workspace([sourceA], true);
    const page = deferred<EMRWorkspaceData>();
    const retry = deferred<EMRWorkspaceData>();
    const detail = deferred<HistoryDocument>();
    vi.mocked(getEMRWorkspace)
      .mockResolvedValueOnce(initial).mockReturnValueOnce(page.promise).mockReturnValueOnce(retry.promise);
    vi.mocked(getWorkspaceHistoryDocument).mockReturnValueOnce(detail.promise).mockResolvedValueOnce(sourceB);
    const change = vi.fn();
    render(<Harness change={change} />);
    await screen.findByText('emr_workspace.history_details');
    const sidebar = await openSource('05.09.2026');
    if (phase === 'resolved') {
      await act(async () => { detail.resolve(sourceA); });
      expect(within(sidebar).getByText(sourceA.recommendations)).toBeVisible();
      fireEvent.click(within(sidebar).getByRole('checkbox', { name: 'emr_workspace.choose_field' }));
      expect(within(sidebar).getByRole('button', { name: 'emr_workspace.transfer' })).toBeEnabled();
    } else {
      expect(within(sidebar).getByText('emr_workspace.loading')).toBeVisible();
    }
    fireEvent.click(within(sidebar).getByRole('button', { name: 'emr_workspace.more_history' }));
    const refusal = Object.assign(new Error('synthetic terminal workspace refusal'), { response: {
      status, data: { detail: status === 409 ? { code: 'PATIENT_CONTEXT_CHANGED' } : 'synthetic refusal' },
    } });
    await act(async () => { page.reject(refusal); });
    if (phase === 'pending') await act(async () => { detail.resolve(sourceA); });
    expect(within(sidebar).getByRole('alert')).toHaveTextContent('emr_workspace.load_error');
    expect(within(sidebar).queryByText(sourceA.recommendations)).not.toBeInTheDocument();
    expect(within(sidebar).queryByRole('button', { name: 'emr_workspace.transfer' })).not.toBeInTheDocument();
    expect(within(sidebar).queryByText('emr_workspace.history_details')).not.toBeInTheDocument();
    expect(within(sidebar).queryByText('emr_workspace.no_history')).not.toBeInTheDocument();
    expect(screen.getByText('SYNTHETIC previously transferred draft')).toBeVisible();
    expect(change).not.toHaveBeenCalled();

    fireEvent.click(within(sidebar).getByRole('button', { name: 'emr_workspace.retry' }));
    expect(within(sidebar).getByRole('alert')).toHaveTextContent('emr_workspace.load_error');
    expect(within(sidebar).queryByText(sourceA.recommendations)).not.toBeInTheDocument();
    // Model a legitimate replacement workspace response. This component test
    // does not establish network freshness or actual reauthorization.
    await act(async () => { retry.resolve(workspace([sourceB])); });
    expect(within(sidebar).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(sidebar).queryByText(sourceA.recommendations)).not.toBeInTheDocument();
    expect(within(sidebar).queryByRole('button', { name: 'emr_workspace.transfer' })).not.toBeInTheDocument();
    await openSource('04.09.2026');
    expect(await within(sidebar).findByText(sourceB.recommendations)).toBeVisible();
    fireEvent.click(within(sidebar).getByRole('checkbox', { name: 'emr_workspace.choose_field' }));
    fireEvent.click(within(sidebar).getByRole('button', { name: 'emr_workspace.transfer' }));
    expect(change).toHaveBeenCalledExactlyOnceWith({
      ...savedSelection, transferred_fields: [
        ...savedSelection.transferred_fields!,
        expect.objectContaining({ source_visit_id: 97, source_document_id: 202, source_patient_id: 1 }),
      ],
    });
    expect(vi.mocked(getEMRWorkspace).mock.calls.map(call => [call[0], call[1], call[3] ?? 0]))
      .toEqual([[99, 1, 0], [99, 1, 1], [99, 1, 0]]);
  });

  it.each([
    { status: 401, detail: 'synthetic unauthorized' },
    { status: 403, detail: 'Access denied' },
    { status: 409, detail: { code: 'PATIENT_CONTEXT_CHANGED' } },
    { status: 404, detail: { code: 'VISIT_NOT_FOUND' } },
    { status: 404, detail: 'Visit not found' },
  ])('quarantines the workspace after terminal source refusal $status ($detail)', async ({ status, detail }) => {
    vi.mocked(getEMRWorkspace).mockReset();
    vi.mocked(getWorkspaceHistoryDocument).mockReset();
    const retry = deferred<EMRWorkspaceData>();
    const pendingPage = deferred<EMRWorkspaceData>();
    vi.mocked(getEMRWorkspace).mockResolvedValueOnce(workspace([sourceA, sourceB], true))
      .mockReturnValueOnce(pendingPage.promise).mockReturnValueOnce(retry.promise);
    vi.mocked(getWorkspaceHistoryDocument).mockResolvedValueOnce(sourceA).mockRejectedValueOnce(
      Object.assign(new Error('synthetic signed source refusal'), { response: { status, data: { detail } } }),
    ).mockResolvedValueOnce(sourceB);
    const change = vi.fn();
    render(<Harness change={change} />);
    await screen.findByText('emr_workspace.history_details');
    const sidebar = await openSource('05.09.2026');
    expect(await within(sidebar).findByText(sourceA.recommendations)).toBeVisible();
    fireEvent.click(within(sidebar).getByRole('checkbox', { name: 'emr_workspace.choose_field' }));
    expect(within(sidebar).getByRole('button', { name: 'emr_workspace.transfer' })).toBeEnabled();
    fireEvent.click(within(sidebar).getByRole('button', { name: 'emr_workspace.more_history' }));
    fireEvent.click(within(sidebar).getByRole('button', { name: 'emr_workspace.open_version' }));
    expect(await within(sidebar).findByRole('alert')).toHaveTextContent('emr_workspace.load_error');
    await act(async () => { pendingPage.resolve(workspace([sourceC])); });
    expect(within(sidebar).queryByText('emr_workspace.history_details')).not.toBeInTheDocument();
    expect(within(sidebar).queryByRole('button', { name: 'emr_workspace.visit_number · 03.09.2026' })).not.toBeInTheDocument();
    expect(within(sidebar).queryByRole('button', { name: 'emr_workspace.transfer' })).not.toBeInTheDocument();
    expect(within(sidebar).queryByText('emr_workspace.no_history')).not.toBeInTheDocument();
    expect(screen.getByText('SYNTHETIC previously transferred draft')).toBeVisible();
    expect(change).not.toHaveBeenCalled();
    fireEvent.click(within(sidebar).getByRole('button', { name: 'emr_workspace.retry' }));
    expect(within(sidebar).queryByText('emr_workspace.history_details')).not.toBeInTheDocument();
    await act(async () => { retry.resolve(workspace([sourceB])); });
    await openSource('04.09.2026');
    expect(await within(sidebar).findByText(sourceB.recommendations)).toBeVisible();
    expect(within(sidebar).queryByText(sourceA.recommendations)).not.toBeInTheDocument();
    expect(vi.mocked(getEMRWorkspace).mock.calls.map(call => call[3] ?? 0)).toEqual([0, 2, 0]);
    expect(change).not.toHaveBeenCalled();
  });

  it.each([
    new Error('synthetic network failure'),
    Object.assign(new Error('synthetic server failure'), { response: { status: 500 } }),
    Object.assign(new Error('synthetic unrelated conflict'), { response: { status: 409, data: { detail: { code: 'OTHER' } } } }),
    Object.assign(new Error('synthetic source revision missing'), { response: { status: 404, data: { detail: { code: 'HISTORY_DOCUMENT_NOT_FOUND' } } } }),
  ])('retains the workspace for source-local or transient failures (%s)', async failure => {
    vi.mocked(getEMRWorkspace).mockReset();
    vi.mocked(getWorkspaceHistoryDocument).mockReset();
    vi.mocked(getEMRWorkspace).mockResolvedValueOnce(workspace([sourceA, sourceB]));
    vi.mocked(getWorkspaceHistoryDocument).mockRejectedValueOnce(failure).mockResolvedValueOnce(sourceB);
    const change = vi.fn();
    render(<Harness change={change} />);
    await screen.findByText('emr_workspace.history_details');
    const sidebar = await openSource('05.09.2026');
    expect(await within(sidebar).findByRole('alert')).toHaveTextContent('emr_workspace.history_error');
    expect(within(sidebar).queryByRole('button', { name: 'emr_workspace.transfer' })).not.toBeInTheDocument();
    expect(within(sidebar).getByText('emr_workspace.history_details')).toBeVisible();
    await openSource('04.09.2026');
    expect(await within(sidebar).findByText(sourceB.recommendations)).toBeVisible();
    expect(vi.mocked(getEMRWorkspace)).toHaveBeenCalledTimes(1);
    expect(change).not.toHaveBeenCalled();
  });

  it('quarantines a successful-HTTP pagination response with the wrong patient or visit context', async () => {
    vi.mocked(getEMRWorkspace).mockReset();
    vi.mocked(getWorkspaceHistoryDocument).mockReset();
    vi.mocked(getEMRWorkspace).mockResolvedValueOnce(workspace([sourceA], true)).mockRejectedValueOnce(
      Object.assign(new Error('EMR workspace context mismatch'), { code: 'EMR_WORKSPACE_CONTEXT_MISMATCH' }),
    );
    vi.mocked(getWorkspaceHistoryDocument).mockResolvedValueOnce(sourceA);
    const change = vi.fn();
    render(<Harness change={change} />);
    await screen.findByText('emr_workspace.history_details');
    const sidebar = await openSource('05.09.2026');
    expect(await within(sidebar).findByText(sourceA.recommendations)).toBeVisible();
    fireEvent.click(within(sidebar).getByRole('button', { name: 'emr_workspace.more_history' }));
    expect(await within(sidebar).findByRole('alert')).toHaveTextContent('emr_workspace.load_error');
    expect(within(sidebar).queryByText('emr_workspace.history_details')).not.toBeInTheDocument();
    expect(within(sidebar).queryByText(sourceA.recommendations)).not.toBeInTheDocument();
    expect(within(sidebar).queryByRole('button', { name: 'emr_workspace.transfer' })).not.toBeInTheDocument();
    expect(screen.getByText('SYNTHETIC previously transferred draft')).toBeVisible();
    expect(change).not.toHaveBeenCalled();
  });

  it('does not quarantine the replacement workspace on denial of its retired source request', async () => {
    vi.mocked(getEMRWorkspace).mockReset();
    vi.mocked(getWorkspaceHistoryDocument).mockReset();
    const old = deferred<HistoryDocument>();
    vi.mocked(getEMRWorkspace).mockResolvedValueOnce(workspace([sourceA]))
      .mockResolvedValueOnce(workspace([sourceB]));
    vi.mocked(getWorkspaceHistoryDocument).mockReturnValueOnce(old.promise).mockResolvedValueOnce(sourceB);
    const change = vi.fn();
    render(<Harness change={change} />);
    await screen.findByText('emr_workspace.history_details');
    const sidebar = await openSource('05.09.2026');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh fixture workspace' }));
    await openSource('04.09.2026');
    expect(await within(sidebar).findByText(sourceB.recommendations)).toBeVisible();
    await act(async () => { old.reject(Object.assign(new Error('retired denial'), { response: { status: 403 } })); });
    expect(within(sidebar).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(sidebar).getByText(sourceB.recommendations)).toBeVisible();
    expect(change).not.toHaveBeenCalled();
  });

  it.each([
    { transition: 'denied', response: 'success' },
    { transition: 'denied', response: 'failure' },
    { transition: 'replacement', response: 'success' },
    { transition: 'replacement', response: 'failure' },
  ] as const)('discards a late PDF $response after workspace $transition, but allows the current read-only report', async ({ transition, response }) => {
    vi.mocked(getEMRWorkspace).mockReset();
    vi.mocked(getWorkspaceHistoryDocument).mockReset();
    downloadPdf.mockReset();
    const oldReport = deferred<Blob>();
    const makeReport = (instance_id: number) => ({
      instance_id, name: 'SYNTHETIC lab', value: '1', unit: null, finalized_at: null, abnormal: null,
    });
    const before = workspace([{ ...sourceA, laboratory: [makeReport(901)] }], true);
    const after = workspace([{ ...sourceB, laboratory: [makeReport(902)] }]);
    const replacement = deferred<EMRWorkspaceData>();
    const currentBlob = new Blob(['SYNTHETIC current PDF'], { type: 'application/pdf' });
    downloadPdf.mockReturnValueOnce(oldReport.promise).mockResolvedValueOnce(currentBlob);
    vi.mocked(getEMRWorkspace).mockResolvedValueOnce(before);
    if (transition === 'denied') {
      vi.mocked(getEMRWorkspace).mockRejectedValueOnce(Object.assign(new Error('synthetic denial'), { response: { status: 403 } }));
    }
    vi.mocked(getEMRWorkspace).mockReturnValueOnce(replacement.promise);
    const create = vi.fn(() => 'blob:synthetic-report');
    const revoke = vi.fn();
    const createDescriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const revokeDescriptor = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: create });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revoke });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const change = vi.fn();
    try {
      render(<Harness change={change} readOnly />);
      await screen.findByText('emr_workspace.history_details');
      const sidebar = screen.getByRole('complementary', { name: 'emr_workspace.summary' });
      async function openReport() {
        const historyDetails = sidebar.querySelector<HTMLDetailsElement>('.emr-workspace-history-details')!;
        if (!historyDetails.open) fireEvent.click(within(sidebar).getByText('emr_workspace.history_details'));
        const labs = within(historyDetails).getByText('emr_workspace.previous_labs');
        if (!labs.closest('details')?.open) fireEvent.click(labs);
        fireEvent.click(within(historyDetails).getByRole('button', { name: 'emr_workspace.lab_report' }));
      }
      await openReport();
      expect(downloadPdf.mock.calls).toEqual([[901]]);
      if (transition === 'denied') {
        fireEvent.click(within(sidebar).getByRole('button', { name: 'emr_workspace.more_history' }));
        expect(await within(sidebar).findByRole('alert')).toHaveTextContent('emr_workspace.load_error');
        expect(within(sidebar).queryByText('emr_workspace.history_details')).not.toBeInTheDocument();
      } else {
        fireEvent.click(screen.getByRole('button', { name: 'Refresh fixture workspace' }));
        await act(async () => { replacement.resolve(after); });
        expect(within(sidebar).getByText('emr_workspace.history_details')).toBeVisible();
      }

      await act(async () => {
        if (response === 'success') oldReport.resolve(new Blob(['SYNTHETIC retired PDF'], { type: 'application/pdf' }));
        else oldReport.reject(new Error('synthetic old PDF failure'));
      });
      expect(create).not.toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
      if (transition === 'denied') {
        fireEvent.click(within(sidebar).getByRole('button', { name: 'emr_workspace.retry' }));
        await act(async () => { replacement.resolve(after); });
      }
      expect(within(sidebar).queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.getByText('SYNTHETIC previously transferred draft')).toBeVisible();
      await openReport();
      await act(async () => {});
      expect(downloadPdf.mock.calls).toEqual([[901], [902]]);
      expect(create).toHaveBeenCalledExactlyOnceWith(currentBlob);
      expect(click).toHaveBeenCalledOnce();
      expect(change).not.toHaveBeenCalled();
    } finally {
      click.mockRestore();
      if (createDescriptor) Object.defineProperty(URL, 'createObjectURL', createDescriptor);
      else Reflect.deleteProperty(URL, 'createObjectURL');
      if (revokeDescriptor) Object.defineProperty(URL, 'revokeObjectURL', revokeDescriptor);
      else Reflect.deleteProperty(URL, 'revokeObjectURL');
    }
  });

  it('does not quarantine a replacement workspace on a late denial of its retired pagination', async () => {
    vi.mocked(getEMRWorkspace).mockReset();
    vi.mocked(getWorkspaceHistoryDocument).mockReset();
    const oldPage = deferred<EMRWorkspaceData>();
    vi.mocked(getEMRWorkspace)
      .mockResolvedValueOnce(workspace([sourceA], true))
      .mockReturnValueOnce(oldPage.promise)
      .mockResolvedValueOnce(workspace([sourceB]));
    vi.mocked(getWorkspaceHistoryDocument).mockResolvedValueOnce(sourceA).mockResolvedValueOnce(sourceB);
    const change = vi.fn();
    render(<Harness change={change} />);
    await screen.findByText('emr_workspace.history_details');
    const sidebar = await openSource('05.09.2026');
    expect(await within(sidebar).findByText(sourceA.recommendations)).toBeVisible();
    fireEvent.click(within(sidebar).getByRole('button', { name: 'emr_workspace.more_history' }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh fixture workspace' }));
    await openSource('04.09.2026');
    expect(await within(sidebar).findByText(sourceB.recommendations)).toBeVisible();
    await act(async () => { oldPage.reject(Object.assign(new Error('retired denial'), { response: { status: 403 } })); });
    expect(within(sidebar).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(sidebar).getByText(sourceB.recommendations)).toBeVisible();
    fireEvent.click(within(sidebar).getByRole('checkbox', { name: 'emr_workspace.choose_field' }));
    expect(within(sidebar).getByRole('button', { name: 'emr_workspace.transfer' })).toBeEnabled();
    expect(change).not.toHaveBeenCalled();
  });

  it.each([
    new Error('synthetic page failure'),
    Object.assign(new Error('synthetic server failure'), { response: { status: 500 } }),
    Object.assign(new Error('synthetic unrelated conflict'), { response: { status: 409, data: { detail: { code: 'OTHER' } } } }),
  ])('retains an authorized selection across transient pagination failure and success of the same snapshot (%s)', async failure => {
    vi.mocked(getEMRWorkspace).mockReset();
    vi.mocked(getWorkspaceHistoryDocument).mockReset();
    const initial = workspace([sourceA], true);
    vi.mocked(getEMRWorkspace)
      .mockResolvedValueOnce(initial)
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(workspace([sourceC]));
    vi.mocked(getWorkspaceHistoryDocument).mockResolvedValueOnce(sourceA);
    const change = vi.fn();
    render(<Harness change={change} />);
    await screen.findByText('emr_workspace.history_details');
    const sidebar = await openSource('05.09.2026');
    expect(await within(sidebar).findByText(sourceA.recommendations)).toBeVisible();
    const choose = within(sidebar).getByRole('checkbox', { name: 'emr_workspace.choose_field' });
    fireEvent.click(choose);
    fireEvent.click(within(sidebar).getByRole('button', { name: 'emr_workspace.more_history' }));
    expect(await within(sidebar).findByRole('alert')).toHaveTextContent('emr_workspace.load_error');
    expect(choose).toBeChecked();
    expect(within(sidebar).queryByText('emr_workspace.no_history')).not.toBeInTheDocument();
    fireEvent.click(within(sidebar).getByRole('button', { name: 'emr_workspace.more_history' }));
    expect(await within(sidebar).findByRole('button', { name: 'emr_workspace.visit_number · 03.09.2026' })).toBeVisible();
    expect(choose).toBeChecked();
    expect(within(sidebar).getByText(sourceA.recommendations)).toBeVisible();
    fireEvent.click(within(sidebar).getByRole('button', { name: 'emr_workspace.transfer' }));
    expect(change).toHaveBeenCalledOnce();
    expect(change.mock.calls[0]![0].transferred_fields[1]).toMatchObject({ source_visit_id: 98, source_document_id: 201 });
  });

  it('does not report empty history on loading or rejection and ignores an aborted previous-patient read', async () => {
    vi.mocked(getEMRWorkspace).mockReset();
    vi.mocked(getWorkspaceHistoryDocument).mockReset();
    const old = deferred<EMRWorkspaceData>();
    const current = deferred<EMRWorkspaceData>();
    const retry = deferred<EMRWorkspaceData>();
    vi.mocked(getEMRWorkspace)
      .mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise).mockReturnValueOnce(retry.promise);
    const change = vi.fn();
    const { rerender } = render(<Harness change={change} />);
    expect(screen.getByRole('status')).toHaveTextContent('emr_workspace.loading');
    expect(screen.queryByText('emr_workspace.no_history')).not.toBeInTheDocument();
    rerender(<Harness change={change} visitId={199} patientId={2} />);
    expect(vi.mocked(getEMRWorkspace).mock.calls[0]?.[2]?.aborted).toBe(true);
    await act(async () => { old.resolve(workspace([sourceA])); });
    expect(screen.getByRole('status')).toHaveTextContent('emr_workspace.loading');
    expect(screen.queryByText('emr_workspace.history_details')).not.toBeInTheDocument();
    await act(async () => { current.reject(new Error('synthetic current workspace failure')); });
    expect(screen.getByRole('alert')).toHaveTextContent('emr_workspace.load_error');
    expect(screen.queryByText('emr_workspace.no_history')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'emr_workspace.retry' }));
    const empty = workspace([]);
    await act(async () => { retry.resolve({ ...empty, patient: { ...empty.patient, id: 2 }, visit: { ...empty.visit, id: 199 } }); });
    expect(screen.getByText('emr_workspace.no_history')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(change).not.toHaveBeenCalled();
  });
});
