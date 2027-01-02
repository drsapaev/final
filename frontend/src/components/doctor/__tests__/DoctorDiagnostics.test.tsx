import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { renderWithProviders } from '../../../test/renderWithProviders';
import DoctorDiagnostics from '../DoctorDiagnostics';

const { get, post, session, listCritical, updateCritical } = vi.hoisted(() => ({
  listCritical: vi.fn(), updateCritical: vi.fn(), get: vi.fn(), post: vi.fn(), session: vi.fn(() => 4),
}));
vi.mock('../../../api/labOperations', () => ({
  labOperationsApi: { listCritical, updateCritical },
}));
vi.mock('../../../api/client', async original => ({
  ...await original<typeof import('../../../api/client')>(),
  api: { get, post }, getAuthSessionGeneration: session,
}));

const target = { patientId: 54, visitId: 59, entryId: 58, completed: false };
const study = { id: 20, name: 'SYNTHETIC-Study', price: '30000', currency: 'UZS', queue_tag: 'xray' };
const result = {
  id: 12, source_visit_id: 59, visit_id: 60, patient_id: 54, patient_name: 'SYNTHETIC-Person',
  service_name: 'SYNTHETIC-Study', version: 2, signed_at: '2026-09-12T09:00:00Z',
  acknowledged: false, conclusion: 'SYNTHETIC-Conclusion',
};
const openResults = () => fireEvent.click(screen.getByRole('button', { name: 'Результаты исследований' }));
const repeatable = { ...result, can_repeat: true };
const selectService = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Направить на исследование' }));
  fireEvent.change(await screen.findByRole('combobox'), { target: { value: '20' } });
};

beforeEach(() => {
  get.mockReset();
  listCritical.mockReset();
  updateCritical.mockReset();
  post.mockReset();
  session.mockReturnValue(4);
});

it('loads services on demand and sends only the canonical visit and selected service once', async () => {
  get.mockResolvedValue({ data: [study] });
  post.mockResolvedValue({ data: { id: 12, status: 'pending' } });
  renderWithProviders(<DoctorDiagnostics target={target} canRefer />);
  expect(get).not.toHaveBeenCalled();
  await selectService();
  expect(get).toHaveBeenCalledWith('/diagnostics/services', expect.anything());
  const submit = screen.getByRole('button', { name: 'Создать направление' });
  fireEvent.click(submit);
  fireEvent.click(submit);
  expect(await screen.findByText(/Направление создано/)).toBeVisible();
  expect(post).toHaveBeenCalledExactlyOnceWith('/diagnostics/referrals', { source_visit_id: 59, service_id: 20 });
});

it('does not treat an ambiguous write as a confirmed referral or automatically retry it', async () => {
  get.mockResolvedValue({ data: [study] });
  post.mockResolvedValue({ data: {} });
  renderWithProviders(<DoctorDiagnostics target={target} canRefer />);
  await selectService();
  fireEvent.click(screen.getByText('Создать направление'));
  expect(await screen.findByText(/Создание не подтверждено/)).toBeVisible();
  expect(post).toHaveBeenCalledTimes(1);
});

it('confirms a repeat against the exact signed version and retries an uncertain response with the same key', async () => {
  get.mockResolvedValueOnce({ data: [repeatable] }).mockResolvedValue({ data: [
    { ...result, next_referral_id: 13, can_repeat: false },
  ] });
  post.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
    data: { id: 13, status: 'pending', repeat_of_id: 12, repeat_version: 2 },
  });
  renderWithProviders(<DoctorDiagnostics target={target} canRefer />);
  openResults();
  fireEvent.click(await screen.findByText('Назначить повторно'));
  const confirm = screen.getByRole('button', { name: 'Подтвердить повтор' });
  const reason = screen.getByRole('textbox', { name: /Причина повтора/ });
  fireEvent.change(reason, { target: { value: '   ' } });
  expect(confirm).toBeDisabled();
  expect(post).not.toHaveBeenCalled();
  fireEvent.change(reason, { target: { value: ' SYNTHETIC follow-up ' } });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  const retry = await screen.findByRole('button', { name: 'Повторить' });
  expect(reason).toHaveAttribute('readonly');
  expect(post).toHaveBeenCalledExactlyOnceWith('/diagnostics/referrals/12/repeat', {
    source_visit_id: 59, patient_id: 54, expected_version: 2, repeat_reason: 'SYNTHETIC follow-up',
    confirm: true, request_id: expect.stringMatching(/^[a-f0-9-]{36}$/),
  });
  fireEvent.click(retry);
  expect(await screen.findByText('Назначен повтор №13')).toBeVisible();
  expect(post.mock.calls[0]).toEqual(post.mock.calls[1]);
  expect(screen.queryByText('Назначить повторно')).toBeNull();
  expect(screen.getByText(/Направление создано/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
  expect(await screen.findByText('Назначен повтор №13')).toBeVisible();
  expect(screen.queryByText(/Направление создано/)).toBeNull();
});

it('rechecks a changed report and never resubmits an obsolete version', async () => {
  get.mockResolvedValueOnce({ data: [repeatable] }).mockResolvedValue({
    data: [{ ...repeatable, conclusion: 'SYNTHETIC amended', version: 3 }],
  });
  post.mockRejectedValueOnce({ response: { status: 409 } });
  renderWithProviders(<DoctorDiagnostics target={target} canRefer />);
  openResults();
  fireEvent.click(await screen.findByText('Назначить повторно'));
  fireEvent.change(screen.getByRole('textbox', { name: /Причина повтора/ }), { target: { value: 'SYNTHETIC' } });
  fireEvent.click(screen.getByText('Подтвердить повтор'));
  expect(await screen.findByText('SYNTHETIC amended')).toBeVisible();
  expect(screen.getByRole('alert')).toHaveTextContent('Повтор не оформлен');
  expect(post).toHaveBeenCalledTimes(1);
});

it.each([{}, { target }, { target: { ...target, completed: true }, canRefer: true }])(
  'never offers repeats outside the active authorized chart %o', async props => {
    get.mockResolvedValue({ data: [repeatable] });
    renderWithProviders(<DoctorDiagnostics {...props} />);
    openResults();
    expect(await screen.findByText(result.conclusion)).toBeVisible();
    expect(screen.queryByText('Назначить повторно')).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

it('displays separate result, lineage, reason and review state for a repeated code', async () => {
  get.mockResolvedValue({ data: [
    { ...result, acknowledged: true, next_referral_id: 13, can_repeat: false },
    { ...result, id: 13, visit_id: 66, repeat_of_id: 12, repeat_version: 2,
      repeat_reason: 'SYNTHETIC reason', conclusion: 'SYNTHETIC repeat', version: 1 },
  ] });
  post.mockResolvedValue({ data: { version: 1 } });
  renderWithProviders(<DoctorDiagnostics target={target} canRefer />);
  openResults();
  expect(await screen.findByText(result.conclusion)).toBeVisible();
  expect(screen.getByText('SYNTHETIC repeat')).toBeVisible();
  expect(screen.getByText(/Повтор направления №12/)).toBeVisible();
  expect(screen.getByText(/SYNTHETIC reason/)).toBeVisible();
  fireEvent.click(screen.getByText('Подтвердить ознакомление'));
  await waitFor(() => expect(post).toHaveBeenCalledExactlyOnceWith('/diagnostics/referrals/13/acknowledge', { version: 1 }));
});

it('loads the signed inbox and only marks the exact version shown, reloading any amendment', async () => {
  get.mockResolvedValueOnce({ data: [result] })
    .mockResolvedValueOnce({ data: [{ ...result, version: 3, conclusion: 'SYNTHETIC-Amendment' }] });
  post.mockRejectedValue(new Error('conflict'));
  renderWithProviders(<DoctorDiagnostics />);
  openResults();
  expect(await screen.findByText(result.conclusion)).toBeVisible();
  expect(get).toHaveBeenCalledWith('/diagnostics/inbox', expect.anything());
  fireEvent.click(screen.getByText('Подтвердить ознакомление'));
  expect(await screen.findByText('SYNTHETIC-Amendment')).toBeVisible();
  expect(post).toHaveBeenCalledExactlyOnceWith('/diagnostics/referrals/12/acknowledge', { version: 2 });
  expect(screen.queryByText('Ознакомление подтверждено')).toBeNull();
  expect(screen.getByText(/Ознакомление не подтверждено/)).toBeVisible();
});

it('keeps acknowledged results available after completion and disables new referrals', async () => {
  get.mockResolvedValue({ data: [{ ...result, acknowledged: true }] });
  renderWithProviders(<DoctorDiagnostics target={{ ...target, completed: true }} canRefer />);
  expect(screen.queryByText('Направить на исследование')).toBeNull();
  openResults();
  expect(await screen.findByText('Ознакомление подтверждено')).toBeVisible();
  expect(get).toHaveBeenCalledWith('/diagnostics/visits/59/results', expect.anything());
  expect(screen.getByText(result.conclusion)).toBeVisible();
  expect(screen.queryByText('Подтвердить ознакомление')).toBeNull();
});

it.each([{ lab_report_id: 3 }, { source_visit_id: 60 }, { patient_id: 58 }, { signed_at: null }, { version: 0 }])(
  'fails closed on a contradictory or unsigned report %o', async changed => {
    get.mockResolvedValue({ data: [{ ...result, ...changed }] });
    renderWithProviders(<DoctorDiagnostics target={target} />);
    openResults();
    expect(await screen.findByText(/Не удалось загрузить данные исследования/)).toBeVisible();
    expect(screen.queryByText(result.conclusion)).toBeNull();
  });

it('drops an old result even if the server responds after opening another visit', async () => {
  let resolve!: (data: unknown) => void;
  get.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const view = renderWithProviders(<DoctorDiagnostics target={target} />);
  openResults();
  await waitFor(() => expect(get).toHaveBeenCalledOnce());
  view.rerender(<DoctorDiagnostics target={{ ...target, visitId: 71 }} />);
  await act(async () => { resolve({ data: [result] }); });
  expect(screen.queryByText(result.conclusion)).toBeNull();
});


it('keeps the critical receipt separate from a routine review on the exact referred report', async () => {
  get.mockResolvedValueOnce({ data: [{ ...result, lab_report_id: 2, acknowledged: true }] });
  const task = { id: 64, report_instance_id: 2, state: 'pending', available_actions: ['acknowledge'] };
  listCritical.mockResolvedValue([task, { ...task, id: 74, report_instance_id: 8 }]);
  updateCritical.mockResolvedValue({ ...task, state: 'acknowledged', available_actions: [] });
  renderWithProviders(<DoctorDiagnostics />);
  openResults();
  const receipt = await screen.findByRole('button', { name: 'Подтвердить получение' });
  expect(screen.getByText('Ознакомление подтверждено')).toBeVisible();
  expect(listCritical).toHaveBeenCalledWith(result.source_visit_id, expect.anything());
  fireEvent.click(receipt);
  await waitFor(() => expect(receipt).not.toBeInTheDocument());
  expect(updateCritical).toHaveBeenCalledExactlyOnceWith(64, 'acknowledge');
  expect(post).not.toHaveBeenCalled();
});

it('batches interleaved visits once and places each receipt by its exact report, including the 51st task', async () => {
  const reports = [
    { ...result, lab_report_id: 2 },
    { ...result, id: 13, patient_id: 56, source_visit_id: 61, visit_id: 62, version: 3, lab_report_id: 3 },
    { ...result, id: 14, version: 4, lab_report_id: 4, next_cursor: 'older' },
  ];
  get.mockResolvedValueOnce({ data: reports })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ data: [{ ...result, id: 15, version: 5, lab_report_id: 5 }] });
  const task = (id: number, report: number) => ({
    id, report_instance_id: report, state: 'pending', available_actions: ['acknowledge'],
  });
  const first = [task(51, 3), task(50, 2), task(49, 5),
    ...Array.from({ length: 47 }, (_, i) => task(48 - i, 1000 + i))];
  listCritical.mockResolvedValueOnce(first).mockResolvedValueOnce([task(1, 4)]);
  updateCritical.mockResolvedValue({ ...task(1, 4), state: 'acknowledged', available_actions: [] });
  renderWithProviders(<DoctorDiagnostics />);
  openResults();
  expect(await screen.findByText(/Отчёт #4/)).toBeVisible();
  expect(listCritical).toHaveBeenNthCalledWith(1, [59, 61], expect.any(AbortSignal));
  expect(listCritical).toHaveBeenNthCalledWith(2, [59, 61], expect.any(AbortSignal), 2);
  const articles = screen.getAllByRole('article');
  for (const [i, report] of [2, 3, 4].entries()) {
    expect(within(articles[i]).getByText(new RegExp('Отчёт #' + report))).toBeVisible();
    expect(within(articles[i]).getAllByRole('region')).toHaveLength(1);
  }
  fireEvent.click(within(articles[2]).getByRole('button', { name: 'Подтвердить получение' }));
  await waitFor(() => expect(updateCritical).toHaveBeenCalledExactlyOnceWith(1, 'acknowledge'));
  const more = screen.getByText(/doctor.diagnostic_more|Показать ещё/);
  fireEvent.click(more);
  expect(await screen.findByRole('alert')).toBeVisible();
  expect(screen.getAllByRole('article')).toHaveLength(3);
  fireEvent.click(more);
  expect(await screen.findByText(/Отчёт #5/)).toBeVisible();
  expect(get).toHaveBeenLastCalledWith('/diagnostics/inbox', expect.objectContaining({ params: { cursor: 'older' } }));
  expect(listCritical).toHaveBeenCalledTimes(2);
  expect(more).not.toBeInTheDocument();
});

it('aborts old pages and critical tasks on a patient change, even when the first visit has not refreshed', async () => {
  let finish!: (value: unknown) => void;
  let late!: (value: unknown) => void;
  get.mockResolvedValueOnce({ data: [{ ...result, lab_report_id: 2, next_cursor: 'next' }] })
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  listCritical.mockReturnValueOnce(new Promise(resolve => { late = resolve; }));
  const view = renderWithProviders(<DoctorDiagnostics target={target} />);
  openResults();
  fireEvent.click(await screen.findByText(/doctor.diagnostic_more|Показать ещё/));
  view.rerender(<DoctorDiagnostics target={{ ...target, patientId: 72, visitId: 73 }} />);
  expect(listCritical.mock.calls[0][1].aborted).toBe(true);
  expect(get.mock.calls[1][1].signal.aborted).toBe(true);
  await act(async () => {
    finish({ data: [{ ...result, id: 20 }] });
    late([{ id: 66, report_instance_id: 2, state: 'pending', available_actions: ['acknowledge'] }]);
  });
  expect(screen.queryByRole('article')).toBeNull();
  expect(screen.queryByText(/Отчёт #2/)).toBeNull();
});
