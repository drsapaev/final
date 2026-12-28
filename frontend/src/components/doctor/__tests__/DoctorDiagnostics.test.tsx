import { act, fireEvent, screen, waitFor } from '@testing-library/react';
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
const selectService = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Направить на исследование' }));
  fireEvent.change(await screen.findByRole('combobox'), { target: { value: '20' } });
};

beforeEach(() => {
  get.mockReset();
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
