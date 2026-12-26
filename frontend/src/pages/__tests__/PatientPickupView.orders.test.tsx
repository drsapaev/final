import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { Route, Routes, useNavigate } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '@/test/renderWithProviders';
import PatientPickupView from '../PatientPickupView';

const mocks = vi.hoisted(() => ({
  profile: { role: 'Doctor' },
  getPatient: vi.fn(),
  listInstances: vi.fn(),
  print: vi.fn(),
  visits: vi.fn(),
}));

vi.mock('../../stores/auth', () => ({
  default: {
    getState: () => ({ profile: mocks.profile }),
    subscribe: () => () => {},
  },
}));
vi.mock('../../api', () => ({ api: { get: mocks.visits } }));
vi.mock('../../api/patients', () => ({ getPatient: mocks.getPatient }));
vi.mock('../../api/labReporting', () => ({ labReportingApi: { listInstances: mocks.listInstances } }));
vi.mock('../../utils/printWindow', () => ({ openPrintableWindow: mocks.print }));
vi.mock('../../components/patient/FamilyRelationsCard', () => ({ default: () => null }));

const report = (order: number, name: string, id: number) => ({
  id, patient_id: 98461, order_id: order, template: { name, code: 'DEV-DEMO' }, can_print: true,
});
const first = report(98901, 'SYNTHETIC-A', 98800);
const second = report(98902, 'SYNTHETIC-B', 98801);
function OrderSwitcher() {
  const navigate = useNavigate();
  return <button onClick={() => navigate('?tab=lab&orderId=98902')}>Next order</button>;
}

function renderOrder(order = '98901') {
  return renderWithProviders(
    <Routes>
      <Route path="/clinical/pickup/:patientId" element={<><OrderSwitcher /><PatientPickupView /></>} />
    </Routes>,
    { routerProps: { initialEntries: [`/clinical/pickup/98461?tab=lab&orderId=${order}`] } },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.profile.role = 'Doctor';
  mocks.getPatient.mockResolvedValue({ id: 98461, full_name: 'SYNTHETIC-PATIENT' });
  mocks.listInstances.mockResolvedValue([first, second]);
});

describe('laboratory order from header search', () => {
  it('scopes the server request, rendered rows and printout to the chosen patient, order and report', async () => {
    mocks.listInstances.mockResolvedValueOnce([
      { ...first, value: '<b>SYNTHETIC</b>' }, second, { ...first, patient_id: 98462, template: { name: 'OTHER' } },
      report(98901, 'SYNTHETIC-C', 98802), { ...second, id: 98901, order_id: null },
    ]);
    renderOrder();
    await screen.findByText('SYNTHETIC-A');
    expect(mocks.listInstances).toHaveBeenCalledWith({ patient_id: '98461', order_id: 98901, limit: 100 });
    expect(mocks.visits).not.toHaveBeenCalled();
    expect(screen.queryByText('SYNTHETIC-B')).toBeNull();
    expect(screen.queryByText('OTHER')).toBeNull();
    expect(screen.queryByText(/98800/)).toBeNull();
    expect(screen.getAllByText(/98901/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: /Печать.*SYNTHETIC-A/ }));
    const html = mocks.print.mock.calls[0][0].html;
    expect(html).toContain('SYNTHETIC-A');
    expect(html).toContain('&lt;b&gt;SYNTHETIC');
    expect(html).not.toContain('SYNTHETIC-C');
    expect(html).not.toContain('SYNTHETIC-B');
  });

  it('ignores late responses after switching orders for the same patient', async () => {
    let finish!: (data: unknown) => void;
    mocks.listInstances.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    renderOrder();
    await waitFor(() => expect(mocks.listInstances).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Next order'));
    await screen.findByText('SYNTHETIC-B');
    await act(async () => finish([first]));
    expect(screen.queryByText('SYNTHETIC-A')).toBeNull();
    expect(screen.getByText('SYNTHETIC-B')).toBeTruthy();
  });

  it('distinguishes unavailable reports from a real empty order and allows retry', async () => {
    mocks.profile.role = 'Lab';
    mocks.listInstances.mockRejectedValueOnce(new Error('503')).mockResolvedValueOnce([second]);
    renderOrder();
    await screen.findByText('Не удалось загрузить лабораторные отчёты');
    expect(screen.queryByText(/нет доступных отчётов/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Повторить/ }));
    await screen.findByText(/нет доступных отчётов/i);
    expect(screen.queryByText('SYNTHETIC-B')).toBeNull();
  });

  it.each(['Cashier', 'Registrar'])('avoids forbidden lab requests for %s', async role => {
    mocks.profile.role = role;
    renderOrder();
    await screen.findByText(/недоступен в этой панели/i);
    expect(mocks.listInstances).not.toHaveBeenCalled();
    expect(mocks.getPatient).not.toHaveBeenCalled();
  });

  it.each(['0', '1.5', '98901&orderId=98902', ''])('rejects malformed order %s without querying all orders', async order => {
    renderOrder(order);
    await screen.findByText(/недоступен в этой панели/i);
    expect(mocks.listInstances).not.toHaveBeenCalled();
  });

  it('rejects a patient response for a different ID', async () => {
    mocks.getPatient.mockResolvedValueOnce({ id: 98462, full_name: 'OTHER' });
    renderOrder();
    await screen.findAllByText(/Не удалось загрузить данные пациента/);
    expect(screen.queryByText('OTHER')).toBeNull();
    expect(mocks.listInstances).not.toHaveBeenCalled();
  });
});
