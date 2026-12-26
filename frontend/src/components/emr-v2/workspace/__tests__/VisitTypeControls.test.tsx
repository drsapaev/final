import type { ComponentProps } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { getWorkspaceHistoryDocument, type EMRWorkspaceData, type FollowUp } from '@/api/emrWorkspace';
import { FollowUpEditor, WorkspaceSidePanel } from '../VisitHistory';

vi.mock('@/hooks/useLabReporting', () => ({ useLabReporting: () => ({}) }));
vi.mock('@/api/emrWorkspace', () => ({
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
    fireEvent.click(screen.getByRole('button', { name: visit.visit_date }));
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
