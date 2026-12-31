import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '@/test/renderWithProviders';
import PatientPickupView from '../PatientPickupView';

const mocks = vi.hoisted(() => ({
  profile: { role: 'Doctor' },
  getPatient: vi.fn(),
  listInstances: vi.fn(),
  downloadPdf: vi.fn(),
  createUrl: vi.fn(),
  error: vi.fn(),
  visits: vi.fn(),
}));

vi.mock('../../stores/auth', () => ({
  getState: () => ({ profile: mocks.profile }),
  subscribe: () => () => {},
  default: {
    getState: () => ({ profile: mocks.profile }),
    subscribe: () => () => {},
  },
}));
vi.mock('../../api', () => ({ api: { get: mocks.visits } }));
vi.mock('../../api/patients', () => ({ getPatient: mocks.getPatient }));
vi.mock('../../api/labReporting', () => ({
  labReportingApi: { listInstances: mocks.listInstances, downloadPdf: mocks.downloadPdf },
}));
vi.mock('../../services/notify', () => ({ notify: { error: mocks.error } }));
vi.mock('../../components/patient/FamilyRelationsCard', () => ({ default: () => null }));

const report = (order: number, name: string, id: number) => ({
  id, patient_id: 98461, order_id: order, template_id: 1, template_version_id: 2,
  template: { id: 1, name, code: 'DEV-DEMO', family: 'test', is_active: true },
  patient_snapshot: {}, created_at: '2026-01-01T12:00:00Z', status: 'FINALIZED', can_print: true,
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

const popup = { opener: {}, closed: false, close: vi.fn(), location: { replace: vi.fn() } };
const clickPrint = () => fireEvent.click(screen.getByRole('button', { name: /Печать.*SYNTHETIC-A/ }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = mocks.createUrl.mockReturnValue('blob:synthetic');
    static revokeObjectURL = vi.fn();
  });
  mocks.profile.role = 'Doctor';
  mocks.getPatient.mockResolvedValue({ id: 98461, full_name: 'SYNTHETIC-PATIENT' });
  mocks.listInstances.mockResolvedValue([first, second]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('laboratory order from header search', () => {
  it('scopes the server request, rendered rows and printout to the chosen patient, order and report', async () => {
    mocks.listInstances.mockResolvedValueOnce([
      first, second, { ...first, patient_id: 98462, template: { name: 'OTHER' } },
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
    const pdf = new Blob(['%PDF-1.4 SYNTHETIC-RESULT-A'], { type: 'application/pdf' });
    mocks.downloadPdf.mockResolvedValueOnce(pdf);
    clickPrint();
    expect(window.open).toHaveBeenCalledTimes(1);
    expect(mocks.downloadPdf).toHaveBeenCalledExactlyOnceWith(first.id);
    await waitFor(() => expect(popup.location.replace).toHaveBeenCalledWith('blob:synthetic'));
    expect(mocks.createUrl.mock.calls[0][0]).toBe(pdf);
    expect(popup.opener).toBeNull();
  });

  it('reports a blocked print window without fetching a document', async () => {
    vi.mocked(window.open).mockReturnValueOnce(null);
    renderOrder();
    await screen.findByText('SYNTHETIC-A');
    clickPrint();
    expect(mocks.downloadPdf).not.toHaveBeenCalled();
    expect(mocks.error).toHaveBeenCalledTimes(1);
  });

  it.each(['offline', 'empty', 'html'])('rejects %s instead of opening a blank report', async kind => {
    if (kind === 'offline') mocks.downloadPdf.mockRejectedValueOnce(new Error('503'));
    else mocks.downloadPdf.mockResolvedValueOnce(kind === 'empty'
      ? new Blob([], { type: 'application/pdf' }) : new Blob(['error'], { type: 'text/html' }));
    renderOrder();
    await screen.findByText('SYNTHETIC-A');
    clickPrint();
    await waitFor(() => expect(mocks.error).toHaveBeenCalledTimes(1));
    expect(popup.close).toHaveBeenCalled();
    expect(mocks.createUrl).not.toHaveBeenCalled();
  });

  it('discards a delayed PDF when another order becomes active', async () => {
    let finish!: (data: Blob) => void;
    mocks.downloadPdf.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    renderOrder();
    await screen.findByText('SYNTHETIC-A');
    clickPrint();
    fireEvent.click(screen.getByText('Next order'));
    await screen.findByText('SYNTHETIC-B');
    expect(popup.close).toHaveBeenCalled();
    await act(async () => finish(new Blob(['%PDF-1.4 LATE'], { type: 'application/pdf' })));
    expect(mocks.createUrl).not.toHaveBeenCalled();
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it('distinguishes an outdated report API from a truly empty order', async () => {
    mocks.listInstances.mockResolvedValueOnce([{ ...first, order_id: undefined }]);
    renderOrder();
    await screen.findByText('Не удалось загрузить лабораторные отчёты');
    expect(screen.queryByText(/нет доступных отчётов/i)).toBeNull();
    expect(screen.queryByText('SYNTHETIC-A')).toBeNull();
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
