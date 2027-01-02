import type { ComponentProps } from 'react';
import type { UseEMRLeaveGuardOptions } from '../../../hooks/useEMRLeaveGuard';
import { act, fireEvent, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setProfile } from '../../../stores/auth';
import { renderWithProviders } from '../../../test/renderWithProviders';
import { EMRContainerV2 } from '../EMRContainerV2';
import { VisitTab } from '../../cardiology/VisitTab';

const mocks = vi.hoisted(() => ({
  data: {} as Record<string, unknown>,
  emr: { id: 1, visit_id: 11, patient_id: 22, status: 'in_progress' } as {
    id?: number; visit_id?: number; patient_id?: number; status: string;
  },
  dirty: false,
  serverFinalized: false,
  leaveGuard: vi.fn<(options: UseEMRLeaveGuardOptions) => void>(),
  conflict: null as { current_version: number } | null,
  accessDenied: false,
  error: null as { status: number } | null,
  setField: vi.fn(),
  saveEMR: vi.fn(),
  signEMR: vi.fn(),
  amendEMR: vi.fn(),
  reloadFromServer: vi.fn(),
  getPrescription: vi.fn(),
  issuePrescription: vi.fn(),
  noOp: () => {},
  scope: { visit: { id: 11, status: 'open' }, patient: { id: 22, full_name: 'SYNTHETIC patient' } },
}));

vi.mock('../../../hooks/useEMR', () => ({
  useEMR: () => ({
    data: mocks.data,
    emr: mocks.emr,
    status: 'idle',
    isDirty: mocks.dirty,
    serverFinalized: mocks.serverFinalized,
    isSigned: mocks.emr.status === 'signed',
    isAmended: mocks.emr.status === 'amended',
    conflict: mocks.conflict,
    accessDenied: mocks.accessDenied,
    error: mocks.error,
    rowVersion: mocks.emr.id == null ? 0 : 19,
    version: 7,
    setField: mocks.setField,
    saveEMR: mocks.saveEMR,
    signEMR: mocks.signEMR,
    amendEMR: mocks.amendEMR,
    reloadFromServer: mocks.reloadFromServer,
  }),
}));
vi.mock('../../../hooks/useEMRWorkspace', () => ({
  useEMRWorkspace: () => ({ status: 'ready', scope: '11:22', data: mocks.scope, reload: mocks.noOp }),
}));
vi.mock('../../../hooks/useEMRAutosave', () => ({
  useEMRAutosave: () => ({ config: {}, suppressOnDiscard: mocks.noOp }),
}));
vi.mock('../../../hooks/useEMRLeaveGuard', () => ({ useEMRLeaveGuard: mocks.leaveGuard }));
vi.mock('../../../contexts/AppDataContext', () => ({ useAppData: () => ({}) }));
vi.mock('../../../hooks/useMcpClient', () => ({ useMcpClient: () => ({}) }));
vi.mock('../../../api/emrWorkspace', () => ({
  getWorkspacePrescription: mocks.getPrescription,
  issueWorkspacePrescription: mocks.issuePrescription,
}));
vi.mock('../workspace/VisitHistory', () => ({ FollowUpEditor: mocks.noOp, WorkspaceSidePanel: mocks.noOp }));
vi.mock('../workspace/FieldDictation', () => ({ FieldDictation: mocks.noOp }));
vi.mock('../sections/LabResultsSection', () => ({
  default: ({ reviewerId }: { reviewerId: number | null }) => (
    <output aria-label="Laboratory reviewer">{reviewerId}</output>
  ),
}));
vi.mock('../sections', () => ({
  ComplaintsSection: mocks.noOp,
  AnamnesisMorbiSection: mocks.noOp,
  AnamnesisVitaeSection: mocks.noOp,
  ExaminationSection: mocks.noOp,
  DiagnosisSection: mocks.noOp,
  RecommendationsSection: mocks.noOp,
  NotesSection: mocks.noOp,
  TreatmentSection: ({
    value, medications, onChange, onMedicationsChange, disabled,
  }: {
    value: string;
    medications: Array<{ drug: string }>;
    onChange: (value: string) => void;
    onMedicationsChange: (value: unknown[]) => void;
    disabled: boolean;
  }) => (
    <>
      <label>
        Treatment note
        <textarea aria-label="Treatment note" value={value} disabled={disabled} onChange={event => onChange(event.target.value)} />
      </label>
      {medications.map(item => <p key={item.drug}>{item.drug}</p>)}
      <button type="button" onClick={() => onMedicationsChange(medications.slice(0, 1))}>
        Remove last medication
      </button>
    </>
  ),
}));

const legacyMedications = [
  { drug: 'SYNTHETIC medication 1', dosage: '1 test unit', freq: 'test interval', duration: 'test course', reference: 'SYNTHETIC origin' },
  { drug: 'SYNTHETIC medication 2', dosage: '2 test units', freq: 'test interval', duration: 'test course' },
];
const legacyPrescription = {
  id: 5, visit_id: 11, emr_version: null, is_draft: false, review_token: 'original-review-token',
  instructions: 'SYNTHETIC existing instructions', doctor_notes: 'SYNTHETIC existing notes',
};
type EditorOptions = Pick<ComponentProps<typeof EMRContainerV2>, 'isReadOnly' | 'readOnlyActions' | 'completionBusy' | 'onDirtyChange' | 'requireVisitStatus' | 'onComplete'>;
async function renderEditor(options: EditorOptions = {}) {
  await act(async () => {
    renderWithProviders(<EMRContainerV2 visitId={11} patientId={22} specialty="general" {...options} />);
  });
}

beforeEach(() => {
  mocks.data = { medications: legacyMedications };
  mocks.emr = { id: 1, visit_id: 11, patient_id: 22, status: 'in_progress' };
  mocks.scope = { visit: { id: 11, status: 'open' }, patient: { id: 22, full_name: 'SYNTHETIC patient' } };
  mocks.dirty = false;
  mocks.serverFinalized = false;
  mocks.leaveGuard.mockClear();
  mocks.conflict = null;
  mocks.accessDenied = false;
  mocks.error = null;
  mocks.setField.mockReset();
  mocks.saveEMR.mockReset();
  mocks.signEMR.mockReset();
  mocks.amendEMR.mockReset();
  mocks.reloadFromServer.mockReset();
  mocks.getPrescription.mockReset().mockResolvedValue(null);
  mocks.issuePrescription.mockReset().mockResolvedValue({ id: 5, visit_id: 11, emr_version: 7, is_draft: false });
});

it('uses the active session for laboratory review and clears the reviewer on logout', async () => {
  await renderEditor();
  expect(screen.getByLabelText('Laboratory reviewer')).toBeEmptyDOMElement();

  try {
    act(() => {
      sessionStorage.setItem('auth_token', 'SYNTHETIC-session');
      setProfile({ id: 42 });
    });
    expect(screen.getByLabelText('Laboratory reviewer')).toHaveTextContent('42');

    act(() => {
      sessionStorage.removeItem('auth_token');
      setProfile({ id: 42 });
    });
    expect(screen.getByLabelText('Laboratory reviewer')).toBeEmptyDOMElement();
  } finally {
    act(() => {
      sessionStorage.removeItem('auth_token');
      setProfile(null);
    });
  }
});

describe('Cardiology diagnostics in a verified chart', () => {
  const results = 'Результаты исследований';
  const refer = 'Направить на исследование';

  async function renderVisit(status = 'in_progress', nestedId = 22, busy = false, policy?: 'signed' | 'saved') {
    await act(async () => {
      renderWithProviders(<VisitTab selectedPatient={{
        patient_id: 22, patient: { id: nestedId }, visit_id: 11, status, completion_policy: policy,
      }} loading={busy} onComplete={vi.fn()} onCancel={vi.fn()} onGoToAppointments={vi.fn()} />);
    });
  }

  it('keeps the cardiologist from finishing an unsigned chart under a signature rule', async () => {
    await renderVisit('in_progress', 22, false, 'signed');
    expect(screen.getByText('Чтобы завершить приём, подпишите ЭМК.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Завершить прием' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Сохранить и подписать EMR' })).toBeEnabled();
    expect(screen.getByText(refer)).toBeInTheDocument();
  });

  it.each(['signed', 'amended'])('allows completion of a %s cardiology document', async status => {
    mocks.emr.status = status;
    await renderVisit('in_progress', 22, false, 'signed');
    expect(screen.getByRole('button', { name: 'Завершить прием' })).toBeEnabled();
    expect(screen.queryByText('Чтобы завершить приём, подпишите ЭМК.')).toBeNull();
  });

  it('allows completion of an unsigned saved chart under a save rule', async () => {
    await renderVisit('in_progress', 22, false, 'saved');
    expect(screen.getByRole('button', { name: 'Завершить прием' })).toBeEnabled();
  });

  it('offers a referral and results without requiring a queue ticket or reopening a signed document', async () => {
    mocks.emr.status = 'signed';
    await renderVisit();
    expect(screen.getByText(results)).toBeInTheDocument();
    expect(screen.getByText(refer)).toBeInTheDocument();
  });

  it('can refer from a verified workspace before the first chart save', async () => {
    mocks.emr = { status: 'draft' };
    await renderVisit();
    expect(screen.getByText(refer)).toBeInTheDocument();
  });

  it.each([
    ['served', 'open', false],
    ['in_progress', 'closed', false],
    ['in_progress', 'unknown', false],
    ['in_progress', 'open', true],
  ] as const)('allows only results for worklist=%s workspace=%s busy=%s', async (status, workspaceStatus, busy) => {
    mocks.scope.visit.status = workspaceStatus;
    await renderVisit(status, 22, busy);
    expect(screen.getByText(results)).toBeInTheDocument();
    expect(screen.queryByText(refer)).toBeNull();
  });

  it.each(['workspace visit', 'workspace patient', 'record patient', 'record visit', 'selection', 'denied'])(
    'does not offer actions on an unverified identity (%s)', async mismatch => {
      if (mismatch === 'workspace visit') mocks.scope.visit.id = 33;
      if (mismatch === 'workspace patient') mocks.scope.patient.id = 44;
      if (mismatch === 'record patient') mocks.emr.patient_id = 44;
      if (mismatch === 'record visit') mocks.emr.visit_id = 33;
      if (mismatch === 'denied') mocks.accessDenied = true;
      if (mismatch === 'selection') {
        mocks.emr.patient_id = 44;
        mocks.scope.patient.id = 44;
      }
      await renderVisit('in_progress', mismatch === 'selection' ? 44 : 22);
      expect(screen.queryByText(results)).toBeNull();
      expect(screen.queryByText(refer)).toBeNull();
    });
});

describe('Signed EMR corrections', () => {
  it.each(['signed', 'amended', 'serverFinalized'])('blocks Ctrl+Enter on a %s document', async status => {
    if (status === 'serverFinalized') mocks.serverFinalized = true;
    else mocks.emr.status = status;
    await renderEditor();
    expect(fireEvent.keyDown(document.body, { key: 'Enter', ctrlKey: true })).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mocks.saveEMR).not.toHaveBeenCalled();
    expect(mocks.signEMR).not.toHaveBeenCalled();
  });

  it.each(['Заметки', 'Причина поправки'])('guards an unsaved %s change on a closed review until explicit discard', async label => {
    mocks.emr.status = 'signed';
    mocks.scope.visit.status = 'closed';
    const onDirtyChange = vi.fn();
    await renderEditor({ isReadOnly: true, readOnlyActions: 'review', onDirtyChange });
    const open = screen.getByRole('button', { name: /Внести поправку/ });
    const field = () => within(screen.getByRole('dialog')).getByLabelText(new RegExp(label), { selector: 'textarea' });
    const unload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    fireEvent.click(open);
    expect(unload()).toBe(true);
    fireEvent.change(field(), { target: { value: 'DEV-DEMO local' } });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(unload()).toBe(false);
    expect(mocks.leaveGuard.mock.lastCall?.[0]).toMatchObject({ enabled: true, isDirty: true });
    fireEvent.keyDown(field(), { key: 'Escape' });
    const discard = () => within(screen.getByRole('dialog')).getByRole('button', { name: 'Закрыть без сохранения' });
    expect(discard()).toBeVisible();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(field()).toHaveValue('DEV-DEMO local');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Отмен/ }));
    fireEvent.click(discard());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(unload()).toBe(true);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    fireEvent.click(open);
    expect(field()).toHaveValue('');
    expect(mocks.saveEMR).not.toHaveBeenCalled();
    expect(mocks.amendEMR).not.toHaveBeenCalled();
  });

  it('only saves a complete amendment on explicit save-and-leave, never a draft', async () => {
    mocks.emr.status = 'amended';
    mocks.data = { notes: 'DEV-DEMO original' };
    await renderEditor();
    fireEvent.click(screen.getByRole('button', { name: /Внести поправку/ }));
    const form = within(screen.getByRole('dialog'));
    fireEvent.change(form.getByRole('textbox', { name: 'Заметки' }), { target: { value: 'DEV-DEMO local' } });
    const saveAndLeave = () => mocks.leaveGuard.mock.lastCall![0].saveEMR({ isDraft: true });
    await expect(saveAndLeave()).resolves.toBeUndefined();
    expect(mocks.amendEMR).not.toHaveBeenCalled();
    fireEvent.change(form.getByRole('textbox', { name: /Причина поправки/ }), { target: { value: 'DEV-DEMO reason' } });
    mocks.amendEMR.mockResolvedValueOnce({ status: 'amended' });
    await act(async () => { await expect(saveAndLeave()).resolves.toEqual({ status: 'amended' }); });
    expect(mocks.amendEMR).toHaveBeenCalledExactlyOnceWith('DEV-DEMO reason', { data: { notes: 'DEV-DEMO local' } });
    expect(mocks.saveEMR).not.toHaveBeenCalled();
    expect(mocks.leaveGuard.mock.lastCall?.[0].isDirty).toBe(false);
  });

  it.each(['closed', 'completed', 'served', 'done'])('honors a %s workspace on a direct link without a worklist row', async status => {
    mocks.scope.visit.status = status;
    mocks.emr.status = 'signed';
    await renderEditor({ requireVisitStatus: true, onComplete: vi.fn() });
    expect(screen.queryByRole('button', { name: /Завершить/i })).toBeNull();
    expect(screen.getByRole('button', { name: /Внести поправку/ })).toBeEnabled();
    expect(mocks.saveEMR).not.toHaveBeenCalled();
  });

  it.each(['', 'cancelled', 'closed'])('does not edit or sign a draft with unconfirmed active status "%s"', async status => {
    mocks.scope.visit.status = status;
    mocks.emr.status = 'draft';
    await renderEditor({ requireVisitStatus: true, onComplete: vi.fn() });
    expect(screen.queryByRole('button', { name: /Завершить|Сохранить|Подписать/i })).toBeNull();
    expect(mocks.saveEMR).not.toHaveBeenCalled();
  });

  it.each(['signed', 'amended'])('allows only a reasoned correction of a closed %s chart', async status => {
    mocks.emr.status = status;
    mocks.scope.visit.status = 'closed';
    await renderEditor({ isReadOnly: true, readOnlyActions: 'completed' });
    expect(screen.queryByRole('button', { name: /подписать/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Внести поправку/ }));
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Сохранить' })).toBeDisabled();
    expect(mocks.saveEMR).not.toHaveBeenCalled();
    expect(mocks.signEMR).not.toHaveBeenCalled();
  });

  it.each(['cancelled', 'open', 'no_show'])('does not offer a correction for a %s review', async status => {
    mocks.emr.status = 'signed';
    mocks.scope.visit.status = status;
    await renderEditor({ isReadOnly: true, readOnlyActions: 'review' });
    expect(screen.queryByRole('button', { name: /Внести поправку/ })).toBeNull();
  });

  it('keeps an unsigned record in a review surface non-signable', async () => {
    await renderEditor({ isReadOnly: true, readOnlyActions: 'review' });
    expect(screen.queryByRole('button', { name: /подписать|внести поправку/i })).toBeNull();
  });

  it.each(['signed', 'amended'])('requires a meaningful change and a trimmed reason for %s', async status => {
    mocks.emr.status = status;
    mocks.data = { notes: 'DEV-DEMO original' };
    await renderEditor();
    fireEvent.click(screen.getByRole('button', { name: /Внести поправку/ }));
    const form = within(screen.getByRole('dialog'));
    const save = form.getByRole('button', { name: 'Сохранить' });
    const why = form.getByRole('textbox', { name: /Причина поправки/ });
    const notes = form.getByRole('textbox', { name: 'Заметки' });
    fireEvent.change(why, { target: { value: 'DEV-DEMO reason' } });
    expect(save).toBeDisabled();
    fireEvent.change(notes, { target: { value: 'DEV-DEMO original  ' } });
    expect(save).toBeDisabled();
    fireEvent.change(notes, { target: { value: 'DEV-DEMO updated' } });
    fireEvent.change(why, { target: { value: ' 123456789 ' } });
    expect(save).toBeDisabled();
    fireEvent.change(why, { target: { value: ' DEV-DEMO reason ' } });
    expect(save).toBeEnabled();
    mocks.amendEMR.mockResolvedValueOnce({ status: 'amended' });
    await act(async () => { fireEvent.click(save); });
    expect(mocks.amendEMR).toHaveBeenCalledExactlyOnceWith('DEV-DEMO reason', { data: { notes: 'DEV-DEMO updated' } });
    expect(mocks.saveEMR).not.toHaveBeenCalled();
    expect(mocks.signEMR).not.toHaveBeenCalled();
  });

  it('keeps the local correction on conflict and failed reload until explicit successful reload', async () => {
    mocks.emr.status = 'signed';
    mocks.amendEMR.mockResolvedValueOnce({ conflict: true });
    mocks.reloadFromServer.mockRejectedValueOnce(new Error('DEV-DEMO')).mockResolvedValueOnce({ status: 'amended' });
    await renderEditor();
    fireEvent.click(screen.getByRole('button', { name: /Внести поправку/ }));
    const form = within(screen.getByRole('dialog'));
    const notes = form.getByRole('textbox', { name: 'Заметки' });
    fireEvent.change(notes, { target: { value: 'DEV-DEMO local' } });
    fireEvent.change(form.getByRole('textbox', { name: /Причина поправки/ }), { target: { value: 'DEV-DEMO reason' } });
    await act(async () => { fireEvent.click(form.getByRole('button', { name: 'Сохранить' })); });
    expect(form.getByText('Конфликт версий')).toBeVisible();
    expect(form.queryByRole('button', { name: 'Сохранить' })).toBeNull();
    const refresh = form.getByRole('button', { name: 'Загрузить новую версию' });
    await act(async () => { fireEvent.click(refresh); });
    expect(notes).toHaveValue('DEV-DEMO local');
    expect(form.getByText(/Не удалось загрузить версию/)).toBeVisible();
    await act(async () => { fireEvent.click(refresh); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mocks.amendEMR).toHaveBeenCalledTimes(1);
  });
});

describe('Legacy medications in the EMR', () => {
  it('shows the original list and issues from the saved row version', async () => {
    await renderEditor();
    expect(screen.getByText('SYNTHETIC medication 1')).toBeVisible();
    expect(mocks.setField).not.toHaveBeenCalled();

    const issue = screen.getByRole('button', { name: /Оформить рецепт/ });
    expect(issue).toBeEnabled();
    await act(async () => { fireEvent.click(issue); });
    expect(mocks.issuePrescription).toHaveBeenCalledOnce();
    expect(mocks.issuePrescription).toHaveBeenCalledWith(11, 22, 19);
    expect(screen.getByText('Рецепт №5 оформлен. Препараты из ЭМК, версия 7.')).toBeVisible();
  });

  it('requires an explicit review of the old prescription text before issuing', async () => {
    mocks.getPrescription.mockResolvedValue(legacyPrescription);
    await renderEditor();

    const issue = screen.getByRole('button', { name: /Оформить рецепт/ });
    fireEvent.click(issue);
    let dialog = within(screen.getByRole('dialog', { name: 'Проверка инструкций рецепта' }));
    expect(dialog.getByRole('textbox', { name: 'Инструкции к рецепту' })).toHaveValue(legacyPrescription.instructions);
    expect(dialog.getByRole('textbox', { name: 'Заметки врача' })).toHaveValue(legacyPrescription.doctor_notes);
    fireEvent.click(dialog.getByRole('button', { name: 'Отмена' }));
    expect(mocks.issuePrescription).not.toHaveBeenCalled();

    fireEvent.click(issue);
    dialog = within(screen.getByRole('dialog', { name: 'Проверка инструкций рецепта' }));
    fireEvent.change(dialog.getByRole('textbox', { name: 'Инструкции к рецепту' }), {
      target: { value: 'SYNTHETIC reviewed instructions' },
    });
    fireEvent.change(dialog.getByRole('textbox', { name: 'Заметки врача' }), { target: { value: '' } });
    expect(mocks.issuePrescription).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'Подтвердить и оформить' })); });

    expect(mocks.issuePrescription).toHaveBeenCalledExactlyOnceWith(11, 22, 19, {
      expected_token: legacyPrescription.review_token,
      instructions: 'SYNTHETIC reviewed instructions',
      doctor_notes: null,
    });
    expect(screen.queryByRole('dialog', { name: 'Проверка инструкций рецепта' })).toBeNull();
  });

  it('blocks issuance until the current prescription can be checked', async () => {
    mocks.getPrescription.mockResolvedValueOnce({ ...legacyPrescription, review_token: undefined })
      .mockResolvedValueOnce({ ...legacyPrescription, review_token: null, instructions: null, doctor_notes: null });
    await renderEditor();

    const issue = screen.getByRole('button', { name: /Оформить рецепт/ });
    expect(issue).toBeDisabled();
    fireEvent.click(issue);
    expect(mocks.issuePrescription).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Повторить' })); });
    expect(issue).toBeEnabled();
  });

  it('reloads a changed prescription and requires a fresh explicit review', async () => {
    const changed = { ...legacyPrescription, instructions: 'SYNTHETIC concurrent update', review_token: 'new-review-token' };
    mocks.getPrescription.mockResolvedValueOnce(legacyPrescription).mockResolvedValueOnce(changed);
    mocks.issuePrescription.mockRejectedValueOnce({
      response: { status: 409, data: { detail: { code: 'PRESCRIPTION_TEXT_REVIEW_REQUIRED' } } },
    });
    await renderEditor();

    const issue = screen.getByRole('button', { name: /Оформить рецепт/ });
    fireEvent.click(issue);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Подтвердить и оформить' })); });
    expect(screen.getByRole('alert')).toHaveTextContent('Инструкции рецепта изменились');
    expect(mocks.getPrescription).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('dialog', { name: 'Проверка инструкций рецепта' })).toBeNull();

    fireEvent.click(issue);
    expect(screen.getByRole('textbox', { name: 'Инструкции к рецепту' })).toHaveValue(changed.instructions);
    expect(mocks.issuePrescription).toHaveBeenCalledOnce();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Подтвердить и оформить' })); });
    expect(mocks.issuePrescription).toHaveBeenLastCalledWith(11, 22, 19, {
      expected_token: changed.review_token, instructions: changed.instructions, doctor_notes: changed.doctor_notes,
    });
  });

  it('preserves medication entries when editing the legacy list or its treatment note', async () => {
    await renderEditor();
    fireEvent.click(screen.getByRole('button', { name: 'Remove last medication' }));
    expect(mocks.setField).toHaveBeenLastCalledWith('medications', [legacyMedications[0]], undefined);

    fireEvent.change(screen.getByLabelText('Treatment note'), { target: { value: 'SYNTHETIC note' } });
    expect(mocks.setField).toHaveBeenLastCalledWith('medications', {
      list: legacyMedications, text: 'SYNTHETIC note',
    }, undefined);
  });

  it('preserves wrapper metadata and blocks issue while there are unsaved edits', async () => {
    const wrapper = { list: legacyMedications, text: 'SYNTHETIC existing note', source: { id: 4 } };
    mocks.data.medications = wrapper;
    mocks.dirty = true;
    await renderEditor();

    fireEvent.click(screen.getByRole('button', { name: 'Remove last medication' }));
    expect(mocks.setField).toHaveBeenLastCalledWith('medications', { ...wrapper, list: [legacyMedications[0]] }, undefined);
    expect(screen.getByLabelText('Treatment note')).toHaveValue(wrapper.text);
    const issue = screen.getByRole('button', { name: /Оформить рецепт/ });
    expect(issue).toBeDisabled();
    fireEvent.click(issue);
    expect(mocks.issuePrescription).not.toHaveBeenCalled();
    expect(mocks.getPrescription).toHaveBeenCalledOnce();
  });

  it.each(['signed', 'amended'])('issues a separate prescription from the persisted %s chart during an active visit', async status => {
    mocks.emr.status = status;
    mocks.scope.visit.status = status === 'signed' ? 'open' : 'in_progress';
    const before = structuredClone({ emr: mocks.emr, data: mocks.data });
    await renderEditor();

    expect(screen.getByLabelText('Treatment note')).toBeDisabled();
    const issue = screen.getByRole('button', { name: /Оформить рецепт/ });
    expect(issue).toBeEnabled();
    await act(async () => { fireEvent.click(issue); });
    expect(mocks.issuePrescription).toHaveBeenCalledExactlyOnceWith(11, 22, 19);
    expect(screen.getByText('Рецепт №5 оформлен. Препараты из ЭМК, версия 7.')).toBeVisible();
    expect({ emr: mocks.emr, data: mocks.data }).toEqual(before);
    expect(mocks.setField).not.toHaveBeenCalled();
    expect(mocks.saveEMR).not.toHaveBeenCalled();
    expect(mocks.signEMR).not.toHaveBeenCalled();
    expect(mocks.amendEMR).not.toHaveBeenCalled();
  });

  it.each<EditorOptions>([{ isReadOnly: true }, { completionBusy: true }])(
    'keeps signed prescription issuance unavailable for a restricted editor (%j)', async options => {
      mocks.emr.status = 'signed';
      await renderEditor(options);
      expect(screen.queryByRole('button', { name: /Оформить рецепт/ })).toBeNull();
      expect(mocks.issuePrescription).not.toHaveBeenCalled();
    },
  );

  it.each(['completed', 'closed', 'canceled', 'expired'])('keeps signed prescription issuance unavailable in a %s visit', async status => {
    mocks.emr.status = 'signed';
    mocks.scope.visit.status = status;
    await renderEditor();
    expect(screen.queryByRole('button', { name: /Оформить рецепт/ })).toBeNull();
    expect(mocks.issuePrescription).not.toHaveBeenCalled();
  });

  it('does not offer a signed prescription when the visit identity differs from the workspace', async () => {
    mocks.emr.status = 'signed';
    mocks.emr.visit_id = 44;
    await renderEditor();
    expect(screen.queryByRole('button', { name: /Оформить рецепт/ })).toBeNull();
    expect(mocks.issuePrescription).not.toHaveBeenCalled();
  });

  it('keeps signed prescription issuance unavailable while there is a version conflict', async () => {
    mocks.emr.status = 'signed';
    mocks.conflict = { current_version: 20 };
    await renderEditor();
    expect(screen.queryByRole('button', { name: /Оформить рецепт/ })).toBeNull();
    expect(mocks.issuePrescription).not.toHaveBeenCalled();
  });

  it('explains a lost session without suggesting a permission or network issue', async () => {
    mocks.accessDenied = true;
    mocks.error = { status: 401 };
    mocks.dirty = true;
    await renderEditor();
    expect(screen.getByText(/Правки не сохранены/)).toBeVisible();
    expect(screen.queryByText(/Нет прав на сохранение|Проверьте связь/)).toBeNull();
    expect(mocks.saveEMR).not.toHaveBeenCalled();
  });

  it('keeps signed prescription issuance unavailable after access is denied', async () => {
    mocks.emr.status = 'signed';
    mocks.accessDenied = true;
    await renderEditor();
    expect(screen.queryByRole('button', { name: /Оформить рецепт/ })).toBeNull();
    expect(mocks.issuePrescription).not.toHaveBeenCalled();
  });
});
