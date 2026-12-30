import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { getClinicalHistory, saveClinicalEntry, type ClinicalEntry, type EMRWorkspaceData } from '@/api/emrWorkspace';
import i18n from '@/i18n';
import { ClinicalSummary } from '../workspace/ClinicalSummary';

vi.mock('@/api/emrWorkspace', () => ({
  getClinicalHistory: vi.fn(),
  saveClinicalEntry: vi.fn(),
}));

const entry: ClinicalEntry = {
  entry_id: 'synthetic-entry',
  version: 1,
  schema_version: 1,
  visit_id: 501,
  author_id: 1,
  source: 'clinician',
  clinical_details: { kind: 'medication', name: 'SYNTHETIC medication', status: 'taking', dose: '1' },
  recorded_at: '2026-06-15T10:00:00Z',
  confirmed_at: null,
};

const workspace: EMRWorkspaceData = {
  patient: { id: 101, full_name: 'SYNTHETIC patient', birth_date: null, legacy_allergies: null, legacy_conditions: null },
  visit: { id: 501, date: '2026-06-15', status: 'open' },
  allergy_state: 'not_checked',
  clinical_entries: [entry],
  history: [],
  has_more_history: false,
};

beforeEach(async () => {
  vi.resetAllMocks();
  await i18n.changeLanguage('en');
});

it('keeps a previous declaration accessible as history when a specific allergy is active', () => {
  const declaration: ClinicalEntry = {
    ...entry, entry_id: 'synthetic-check', source: 'patient_report',
    clinical_details: { kind: 'allergy_check', status: 'none_reported' },
  };
  const allergy: ClinicalEntry = {
    ...entry, entry_id: 'synthetic-allergy',
    clinical_details: { kind: 'allergy', name: 'SYNTHETIC-allergen', status: 'active' },
  };
  const { rerender } = render(<ClinicalSummary workspace={{
    ...workspace, allergy_state: 'none_reported', clinical_entries: [declaration],
  }} readOnly reload={vi.fn()} />);
  const prior = i18n.t('emr_workspace.none_reported');
  expect(screen.getByText(prior)).toBeVisible();

  rerender(<ClinicalSummary workspace={{
    ...workspace, allergy_state: 'specific', clinical_entries: [declaration, allergy],
  }} readOnly reload={vi.fn()} />);
  expect(screen.getByText('SYNTHETIC-allergen')).toBeVisible();
  expect(screen.getByText(prior)).not.toBeVisible();
  fireEvent.click(screen.getByText(`${i18n.t('emr_workspace.historical_only')} · ${i18n.t('emr_workspace.allergy_check')}`));
  expect(screen.getByText(prior)).toBeVisible();
  expect(saveClinicalEntry).not.toHaveBeenCalled();
});

it('distinguishes missing facts and identifies a previous visit even on the same day', () => {
  const previous = {
    id: 30, visit_id: 500, visit_date: workspace.visit.date, version: 4, signed_at: '2026-06-15T11:00:00Z',
    status: 'signed', treatment: 'SYNTHETIC-plan', complaints: '', recommendations: '', diagnosis: '',
    vitals: {}, echo: {}, laboratory: [],
  };
  render(<ClinicalSummary workspace={{ ...workspace, clinical_entries: [], history: [previous] }} readOnly reload={vi.fn()} />);
  expect(screen.getAllByText(i18n.t('emr_workspace.entry_absent'))).toHaveLength(2);
  const source = screen.getByRole('region', { name: i18n.t('emr_workspace.previous_plan') });
  expect(source).toHaveTextContent(i18n.t('emr_workspace.visit_number', { id: 500 }));
  expect(source).toHaveTextContent(i18n.t('emr_workspace.version', { version: 4 }));
  expect(source).toHaveTextContent('SYNTHETIC-plan');
  expect(saveClinicalEntry).not.toHaveBeenCalled();
});

it('preserves a conflicting draft and submits it against the displayed revision only on explicit confirmation', async () => {
  const latest: ClinicalEntry = { ...entry, version: 2, clinical_details: {
    kind: 'medication', name: 'SYNTHETIC updated medication', status: 'taking', dose: '2',
  } };
  vi.mocked(saveClinicalEntry)
    .mockRejectedValueOnce({ response: { status: 409, data: { detail: { code: 'CLINICAL_ENTRY_CONFLICT' } } } })
    .mockResolvedValueOnce(undefined);
  vi.mocked(getClinicalHistory)
    .mockRejectedValueOnce(new Error('Synthetic transport error'))
    .mockResolvedValueOnce([latest, entry]);
  const reload = vi.fn();
  const { rerender } = render(<ClinicalSummary workspace={workspace} readOnly={false} reload={reload} />);

  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  const dose = screen.getByRole('textbox', { name: 'Dose' });
  fireEvent.change(dose, { target: { value: '3' } });
  const save = screen.getByRole('button', { name: i18n.t('common.save') });
  fireEvent.click(save);

  await screen.findByText('This entry changed. Compare the server version with your draft.');
  expect(save).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Open version' }));
  await screen.findByText('Unable to load the information');
  expect(dose).toHaveValue('3');
  expect(reload).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Open version' }));
  await screen.findByText('Server version 2');
  expect(screen.getByText('SYNTHETIC updated medication')).toBeInTheDocument();
  expect(dose).toHaveValue('3');
  expect(getClinicalHistory).toHaveBeenLastCalledWith(501, 101, entry.entry_id);
  expect(save).toBeDisabled();

  rerender(<ClinicalSummary workspace={{ ...workspace, clinical_entries: [latest] }} readOnly={false} reload={reload} />);
  const edit = screen.getByRole('button', { name: 'Edit' });
  expect(edit).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Add entry for Current therapy' })).toBeDisabled();
  fireEvent.click(edit);
  expect(dose).toHaveValue('3');
  expect(save).toBeDisabled();

  const form = dose.closest('form')!;
  fireEvent.submit(form);
  expect(saveClinicalEntry).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Save my version' }));
  await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  expect(saveClinicalEntry).toHaveBeenLastCalledWith(501, 101, entry.entry_id, 2,
    expect.objectContaining({ name: 'SYNTHETIC medication', dose: '3' }), 'clinician', false);
});
