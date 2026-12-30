import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AppointmentWizardV2 from '../AppointmentWizardV2';
import { getLocalDateString } from '../../../utils/dateUtils';
import { useRegistrarWizard } from '../../../pages/registrar/useRegistrarWizard';
import { useRegistrarRowActions } from '../../../pages/registrar/useRegistrarRowActions';
import AppointmentContextMenu from '../../tables/AppointmentContextMenu';

const mocks = vi.hoisted(() => ({
  catalog: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  createCart: vi.fn(),
  getPatient: vi.fn(),
  searchPatients: vi.fn(),
  createPatient: vi.fn(),
  updatePatient: vi.fn(),
  confirm: vi.fn(),
  openPayment: vi.fn(),
  openPrint: vi.fn(),
  notifyInfo: vi.fn(),
  wizardSuccess: vi.fn(),
  notifySuccess: vi.fn(),
  reload: vi.fn(),
  reloadIntegrated: vi.fn(),
  role: 'Admin',
}));

vi.mock('react-toastify', () => ({
  toast: { success: mocks.wizardSuccess, error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
vi.mock('../../../services/notify', () => ({
  default: { success: mocks.notifySuccess, info: mocks.notifyInfo },
}));
vi.mock('../../../api/client', () => ({ api: { get: mocks.get, post: mocks.post } }));
vi.mock('../../../api/registrar', () => ({
  fetchRegistrarDoctors: async () => ({ doctors: [] }),
  fetchRegistrarServices: mocks.catalog,
}));
vi.mock('../../../hooks/usePatientsApi', () => ({
  usePatientsApi: () => ({
    checkAuthProbe: async () => true,
    createRegistrarCart: mocks.createCart,
    getPatient: mocks.getPatient,
    searchPatients: mocks.searchPatients,
    createPatient: mocks.createPatient,
    updatePatient: mocks.updatePatient,
  }),
}));
vi.mock('../../../hooks/useQueueApi', () => ({ useQueueApi: () => ({}) }));
vi.mock('../../../utils/tokenManager', () => ({ default: { getAccessToken: () => 'synthetic-session' } }));
vi.mock('../../common/RoleGuard', () => ({
  useRoleAccess: () => ({ hasRole: (roles: string[]) => roles.includes(mocks.role) }),
}));
vi.mock('../../common/ConfirmDialog', () => ({ useConfirm: () => [mocks.confirm, null] }));
vi.mock('../../../i18n/useTranslation', async () => {
  const { default: ru } = await import('../../../i18n/locales/ru');
  const t = (key: string, options?: Record<string, unknown>) => {
    if (key === 'misc.aw_summary_total') return ru.misc.aw_summary_total.replace('{amount}', String(options?.amount));
    if (key === 'misc.aw_currency_sum') return ru.misc.aw_currency_sum;
    return options?.invoice ? `${key} ${options.invoice}` : key;
  };
  return { useTranslation: () => ({ t }) };
});
vi.mock('../PatientStepV2', () => ({
  default: ({ onSelectPatient }: { onSelectPatient: (patient: unknown) => void }) => (
    <button onClick={() => onSelectPatient({ id: 18, fio: 'Synthetic Patient', gender: 'male' })}>Select test patient</button>
  ),
}));
vi.mock('../CartStepV2', () => ({
  default: ({ onUpdateCart, onAddToCart, servicesData }: {
    servicesData: Array<{ id: string | number }>;
    onUpdateCart: (field: string, value: unknown) => void;
    onAddToCart: (service: { id: number; name: string }) => void;
  }) => (
    <>
      <button
        disabled={!servicesData.some((service) => Number(service.id) === 4)}
        onClick={() => onAddToCart({ id: 4, name: 'Synthetic laboratory test' })}
      >
        Add service through catalog
      </button>
      <button onClick={() => onUpdateCart('items', [{ service_id: 4, quantity: 1, service_price: 120 }])}>
        Add test service
      </button>
      <label><input type="checkbox" aria-label="All Free" onChange={(event) => onUpdateCart('all_free', event.currentTarget.checked)} />
        All Free
      </label>
    </>
  ),
}));

const createAction = 'misc.aw_benefit_create_action';
const approvalAction = 'misc.aw_benefit_approve';
const continueAction = 'misc.aw_benefit_continue';
const decisionPath = '/discount-benefits/benefits/encounter/apply';
const summaryPath = '/registrar/records/payment-summary';
const quotePath = '/registrar/cart/quote';
const savedCart = { success: true, invoice_id: 41, total_amount: '120.00', visit_ids: [71, 72] };
const approval = { application_id: 15, invoice_id: 41, gross_total: '120.00', benefit_total: '30.25', total_amount: '89.75' };
const groupedRecords = [
  { record_kind: 'visit', record_id: 71 },
  { record_kind: 'visit', record_id: 72 },
];
const key = (value: string) => value;

function WizardHarness() {
  const [open, setOpen] = useState(true);
  const flow = useRegistrarWizard({
    setPaymentDialog: mocks.openPayment,
    setPrintDialog: mocks.openPrint,
    loadAppointmentsRef: { current: mocks.reload },
    loadIntegratedData: mocks.reloadIntegrated,
    tI18n: key,
  });
  return (
    <AppointmentWizardV2
      isOpen={open}
      onClose={() => setOpen(false)}
      completionNoticeOwner="caller"
      onComplete={flow.handleWizardComplete}
      isProcessing={flow.isProcessing}
      setIsProcessing={flow.setIsProcessing}
    />
  );
}

const historicalQr = Object.freeze({
  id: 4317,
  source_kind: 'online', record_kind: 'online_queue', record_date: '2026-12-11',
  patient_id: null, patient_fio: 'Synthetic historical QR', payment_status: 'paid',
});
const syntheticCards = [
  { id: 18, fio: 'Synthetic shared family name', phone: '+998901000001', birth_date: '1990-03-04' },
  { id: '19', fio: 'Synthetic shared family name', phone: '+998901000001', birth_date: '2008-07-06' },
];

function HistoricalQrHarness({ onClose }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  const [edit, setEdit] = useState(false);
  const [initial, setInitial] = useState<Record<string, unknown> | null>(null);
  const rowActions = useRegistrarRowActions({
    setWizardEditMode: setEdit, setWizardInitialData: setInitial, setShowWizard: setOpen,
  } as never);
  const close = () => {
    setOpen(false);
    setEdit(false);
    setInitial(null);
    onClose?.();
  };
  return (
    <>
      {!open && <AppointmentContextMenu
        row={historicalQr} position={{ x: 0, y: 0 }} onClose={() => {}}
        onAction={(action, row) => { void rowActions.handleContextMenuAction(action, row as never); }}
      />}
      <AppointmentWizardV2 isOpen={open} initialData={initial} editMode={edit} onClose={close} />
    </>
  );
}

function postWithoutDecision(url: string) {
  if (url === quotePath) return Promise.resolve({ data: {
    items: [{ service_id: 4, service_name: 'Synthetic laboratory test', quantity: 1, final_price: 120 }],
    total_amount: '120.00', currency: 'UZS', approval_status: 'approved', quote_token: 'synthetic-quote',
  } });
  return Promise.reject(new Error(`Unexpected test request to ${url}`));
}

function balance(total: string, visitIds = [71, 72]) {
  return { data: {
    total_amount: total, paid_amount: '0.00', remaining_amount: total, can_pay: Number(total) > 0,
    visits: visitIds.map((visitId) => ({ visit_id: visitId })),
  } };
}

async function prepareCart() {
  render(<WizardHarness />);
  fireEvent.click(screen.getByRole('button', { name: 'Select test patient' }));
  fireEvent.click(screen.getByRole('button', { name: 'misc.aw_next' }));
  fireEvent.click(screen.getByRole('button', { name: 'Add test service' }));
  await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(quotePath, expect.any(Object)));
}

async function openReview() {
  await prepareCart();
  fireEvent.click(await screen.findByRole('button', { name: createAction }));
  expect(await screen.findByRole('dialog', { name: 'misc.aw_benefit_title 41' })).toBeVisible();
  const benefitSelect = await screen.findByRole('combobox', { name: 'misc.aw_benefit_select' });
  expect(screen.getByRole('button', { name: approvalAction })).toBeDisabled();
  fireEvent.change(benefitSelect, { target: { value: '23' } });
  return benefitSelect;
}

describe('registrar benefit review and payment handoff', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.role = 'Admin';
    mocks.confirm.mockResolvedValue(true);
    mocks.catalog.mockResolvedValue({ services_by_group: {
      lab: [{ id: 4, name: 'Synthetic laboratory test', price: 120, service_code: 'L04', queue_tag: 'lab' }],
    } });
    mocks.getPatient.mockResolvedValue({ id: 18, sex: 'M' });
    mocks.createCart.mockResolvedValue(savedCart);
    mocks.get.mockResolvedValue({ data: { patient_benefits: [
      { id: 23, benefit: { name: 'Synthetic benefit' }, is_active: true, verified: true, document_number: 'SYNTHETIC_PRIVATE' },
      { id: 24, benefit: { name: 'Unverified benefit' }, is_active: true, verified: false },
    ] } });
    mocks.post.mockImplementation(postWithoutDecision);
  });

  it('waits for the server total without submitting or leaving a stale error', async () => {
    mocks.role = 'Registrar';
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    mocks.post.mockImplementation(async (url: string) => {
      if (url === quotePath) await held;
      return postWithoutDecision(url);
    });
    await prepareCart();
    const finish = screen.getByRole('button', { name: 'misc.aw_finish' });
    expect(finish).toBeDisabled();
    fireEvent.click(finish);
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.createCart).not.toHaveBeenCalled();
    await act(async () => { release(); await held; });
    await waitFor(() => expect(finish).toBeEnabled());
    expect(screen.queryByText('misc.aw_quote_calculating')).not.toBeInTheDocument();
    expect(mocks.createCart).not.toHaveBeenCalled();
  });

  it('waits for the clinic clock and submits new visits on the same date as the catalog', async () => {
    mocks.role = 'Registrar';
    const day = '2030-01-01';
    const { rerender } = render(<AppointmentWizardV2 isOpen clinicDay={null} />);
    fireEvent.click(screen.getByRole('button', { name: 'Select test patient' }));
    fireEvent.click(screen.getByRole('button', { name: 'misc.aw_next' }));
    expect(mocks.catalog).not.toHaveBeenCalled();
    const add = screen.getByRole('button', { name: 'Add service through catalog' });
    expect(add).toBeDisabled();
    rerender(<AppointmentWizardV2 isOpen clinicDay={day} />);
    await waitFor(() => expect(add).toBeEnabled());
    expect(mocks.catalog).toHaveBeenCalledWith(day);
    fireEvent.click(add);
    const finish = screen.getByRole('button', { name: 'misc.aw_finish' });
    await waitFor(() => expect(finish).toBeEnabled());
    await act(async () => { fireEvent.click(finish); });
    expect(mocks.createCart).toHaveBeenCalledWith(expect.objectContaining({
      patient_id: 18, visits: [expect.objectContaining({ visit_date: day })],
    }), expect.anything());
  });

  it('refuses stale new lines after a clinic midnight without submitting a previous-day visit', async () => {
    mocks.role = 'Registrar';
    const { rerender } = render(<AppointmentWizardV2 isOpen clinicDay="2030-01-01" />);
    fireEvent.click(screen.getByRole('button', { name: 'Select test patient' }));
    fireEvent.click(screen.getByRole('button', { name: 'misc.aw_next' }));
    const add = screen.getByRole('button', { name: 'Add service through catalog' });
    await waitFor(() => expect(add).toBeEnabled());
    fireEvent.click(add);
    const finish = screen.getByRole('button', { name: 'misc.aw_finish' });
    await waitFor(() => expect(finish).toBeEnabled());
    rerender(<AppointmentWizardV2 isOpen clinicDay="2030-01-02" />);
    await waitFor(() => expect(mocks.catalog).toHaveBeenLastCalledWith('2030-01-02'));
    expect(screen.getByText(/misc.aw_services_unprocessable_readd/)).toBeVisible();
    expect(finish).toBeDisabled();
    fireEvent.keyDown(document, { key: 'Enter', ctrlKey: true });
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.createCart).not.toHaveBeenCalled();
  });

  it('keeps a future edit on its own date even when the clinic clock changes', async () => {
    const initialData = { ...historicalQr, record_date: '2030-02-02', patient_id: 18 };
    const { rerender } = render(
      <AppointmentWizardV2 isOpen editMode initialData={initialData} clinicDay="2030-01-01" />,
    );
    await waitFor(() => expect(mocks.catalog).toHaveBeenCalledWith('2030-02-02'));
    rerender(<AppointmentWizardV2 isOpen editMode initialData={initialData} clinicDay="2030-01-02" />);
    expect(mocks.catalog).toHaveBeenCalledTimes(1);
  });

  it('retries the add-today cart for the linked QR patient with the same idempotency key', async () => {
    mocks.role = 'Registrar';
    mocks.createCart.mockRejectedValueOnce(new Error('Synthetic response loss'));
    render(
      <AppointmentWizardV2
        isOpen
        clinicDay="2030-01-02"
        initialData={{ add_service_today: true, patient_id: 18, patient_fio: 'SYNTHETIC-4317' }}
      />,
    );
    expect(await screen.findByRole('dialog', { name: 'misc.acm_add_service_today' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Select test patient' })).toBeNull();
    const selectService = screen.getByRole('button', { name: 'Add service through catalog' });
    await waitFor(() => expect(selectService).toBeEnabled());
    fireEvent.click(selectService);
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(quotePath, expect.any(Object)));
    const finish = screen.getByRole('button', { name: 'misc.aw_finish' });
    await act(async () => { fireEvent.click(finish); });
    expect(mocks.createCart).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(finish); });
    expect(mocks.createCart).toHaveBeenCalledTimes(2);

    const [body, options] = mocks.createCart.mock.calls[0];
    expect(body).toMatchObject({
      patient_id: 18,
      today_only: true,
      visits: [{ visit_date: '2030-01-02', services: [{ service_id: 4, quantity: 1 }] }],
    });
    expect(options).toEqual({ idempotencyKey: expect.any(String) });
    expect(mocks.createCart.mock.calls[1]).toEqual([body, options]);
    expect(mocks.wizardSuccess).toHaveBeenCalledTimes(1);
    expect(mocks.wizardSuccess).toHaveBeenCalledWith('misc.aw_record_created_success');
    expect(mocks.getPatient).not.toHaveBeenCalled();
  });

  it('opens the unlinked QR menu, requires an explicit same-name card selection, and retries the today cart unchanged', async () => {
    mocks.role = 'Registrar';
    mocks.searchPatients.mockResolvedValue(syntheticCards);
    mocks.createCart.mockRejectedValueOnce(new Error('Synthetic response loss'));
    render(<HistoricalQrHarness />);
    fireEvent.click(screen.getByRole('button', { name: 'misc.acm_add_service_today' }));

    const chooser = screen.getByRole('searchbox', { name: 'cardio.patient_search_placeholder' });
    expect(screen.queryByRole('button', { name: 'Add service through catalog' })).toBeNull();
    fireEvent.keyDown(chooser, { key: 'Enter', ctrlKey: true });
    expect(chooser).toBeVisible();
    expect(mocks.confirm).not.toHaveBeenCalled();
    fireEvent.change(chooser, { target: { value: 'Synthetic shared family name' } });
    const secondCard = await screen.findByRole('button', { name: /#19/ });
    expect(screen.getByRole('button', { name: /#18/ })).toBeVisible();
    expect(secondCard).toHaveTextContent('06.07.2008');
    expect(mocks.createCart).not.toHaveBeenCalled();
    expect(mocks.createPatient).not.toHaveBeenCalled();
    fireEvent.click(secondCard);

    const service = screen.getByRole('button', { name: 'Add service through catalog' });
    expect(screen.queryByRole('searchbox')).toBeNull();
    await waitFor(() => expect(service).toBeEnabled());
    fireEvent.click(service);
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(quotePath, expect.any(Object)));
    const finish = screen.getByRole('button', { name: 'misc.aw_finish' });
    await act(async () => { fireEvent.click(finish); });
    await act(async () => { fireEvent.click(finish); });

    const [body, options] = mocks.createCart.mock.calls[0];
    expect(body).toMatchObject({
      patient_id: 19,
      today_only: true,
      visits: [{ visit_date: getLocalDateString(), services: [{ service_id: 4, quantity: 1 }] }],
    });
    expect(body).not.toHaveProperty('record_id');
    expect(mocks.createCart.mock.calls).toEqual([[body, options], [body, options]]);
    expect(options).toEqual({ idempotencyKey: expect.any(String) });
    expect(mocks.updatePatient).not.toHaveBeenCalled();
    expect(mocks.createPatient).not.toHaveBeenCalled();
    expect(historicalQr).toMatchObject({ patient_id: null, record_date: '2026-12-11', payment_status: 'paid' });
  });

  it('cancels an unlinked QR without writes and never keeps stale search candidates clickable', async () => {
    mocks.role = 'Registrar';
    mocks.searchPatients.mockResolvedValueOnce(syntheticCards);
    const close = vi.fn();
    render(<HistoricalQrHarness onClose={close} />);
    fireEvent.click(screen.getByRole('button', { name: 'misc.acm_add_service_today' }));
    const chooser = screen.getByRole('searchbox');
    fireEvent.change(chooser, { target: { value: 'First query' } });
    expect(await screen.findByRole('button', { name: /#19/ })).toBeVisible();
    fireEvent.change(chooser, { target: { value: 'Changed query' } });
    expect(screen.queryByRole('button', { name: /#19/ })).toBeNull();

    fireEvent.keyDown(chooser, { key: 'Escape' });
    expect(close).toHaveBeenCalledTimes(1);
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.createCart).not.toHaveBeenCalled();
    expect(mocks.createPatient).not.toHaveBeenCalled();
    expect(mocks.updatePatient).not.toHaveBeenCalled();
  });

  it('shows a card lookup error instead of an empty match, then retries the same search', async () => {
    mocks.role = 'Registrar';
    mocks.searchPatients.mockRejectedValueOnce(new Error('Synthetic network failure')).mockResolvedValueOnce(syntheticCards);
    render(<HistoricalQrHarness />);
    fireEvent.click(screen.getByRole('button', { name: 'misc.acm_add_service_today' }));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Synthetic family' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('misc.aw_search_failed');
    expect(screen.queryByText('cardio.patient_search_empty_title')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'misc.aw_search_retry' }));
    expect(await screen.findByRole('button', { name: /#19/ })).toBeVisible();
    expect(mocks.searchPatients.mock.calls).toEqual([['Synthetic family'], ['Synthetic family']]);
    expect(mocks.createCart).not.toHaveBeenCalled();
  });

  it('invalidates an in-flight card lookup when the same mounted wizard receives a different QR', async () => {
    mocks.role = 'Registrar';
    let resolveOldLookup: (cards: typeof syntheticCards) => void = () => {};
    mocks.searchPatients.mockImplementationOnce(() => new Promise((resolve) => { resolveOldLookup = resolve; }));
    const first = { add_service_today: true, add_service_choose_patient: true, patient_fio: 'Synthetic A' };
    const second = { add_service_today: true, add_service_choose_patient: true, patient_fio: 'Synthetic B' };
    const { rerender } = render(<AppointmentWizardV2 isOpen initialData={first} />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'First lookup' } });
    await waitFor(() => expect(mocks.searchPatients).toHaveBeenCalledWith('First lookup'));

    rerender(<AppointmentWizardV2 isOpen initialData={second} />);
    expect(screen.getByRole('searchbox')).toHaveValue('');
    await act(async () => { resolveOldLookup(syntheticCards); });
    expect(screen.queryByRole('button', { name: /#19/ })).toBeNull();
    expect(mocks.createCart).not.toHaveBeenCalled();

    mocks.searchPatients.mockResolvedValueOnce(syntheticCards);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Second lookup' } });
    expect(await screen.findByRole('button', { name: /#19/ })).toBeVisible();
  });

  it('persists the ordinary cart, then approves one selected assignment and opens payment at the server total', async () => {
    let resolveApproval: (response: { data: typeof approval }) => void = () => {};
    mocks.post.mockImplementation((url: string) => url === decisionPath
      ? new Promise((resolve) => { resolveApproval = resolve; })
      : postWithoutDecision(url));

    const selector = await openReview();
    expect(within(selector).getAllByRole('option')).toHaveLength(2);
    expect(screen.queryByText('SYNTHETIC_PRIVATE')).toBeNull();
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({
      description: expect.stringContaining('misc.aw_benefit_save_first'),
    }));
    expect(mocks.createCart).toHaveBeenCalledWith(
      expect.objectContaining({ patient_id: 18, all_free: false, discount_mode: 'none', quote_token: 'synthetic-quote' }),
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(mocks.get).toHaveBeenCalledWith('/discount-benefits/benefits/patient/18', expect.objectContaining({
      params: { active_only: true },
    }));
    expect(mocks.openPayment).not.toHaveBeenCalled();

    const approveButton = screen.getByRole('button', { name: approvalAction });
    fireEvent.click(approveButton);
    fireEvent.click(approveButton);
    fireEvent.keyDown(document.body, { key: 'Enter', ctrlKey: true });
    expect(mocks.createCart).toHaveBeenCalledTimes(1);
    expect(mocks.post.mock.calls.filter(([path]) => path === decisionPath)).toEqual([
      [decisionPath, { invoice_id: 41, patient_benefit_id: 23 }],
    ]);
    resolveApproval({ data: approval });
    expect(await screen.findByText('misc.aw_benefit_approved')).toBeVisible();
    expect(screen.queryByRole('button', { name: approvalAction })).toBeNull();
    expect(mocks.openPayment).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: continueAction }));

    expect(mocks.openPayment).toHaveBeenCalledWith(expect.objectContaining({
      row: expect.objectContaining({ invoice_id: 41, cost: 89.75, grouped_record_refs: groupedRecords }),
    }));
  });

  it('reconciles a lost response from the exact saved visit group without repeating the approval', async () => {
    mocks.post.mockImplementation((url: string) => {
      if (url === decisionPath) return Promise.reject(new Error('Synthetic response loss'));
      if (url === summaryPath) return Promise.resolve(balance('89.75', [72, 71]));
      return postWithoutDecision(url);
    });

    await openReview();
    fireEvent.click(screen.getByRole('button', { name: approvalAction }));
    expect(await screen.findByText('misc.aw_benefit_reconciled')).toBeVisible();
    expect(mocks.post).toHaveBeenCalledWith(summaryPath, { records: groupedRecords });
    expect(screen.queryByRole('button', { name: approvalAction })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: continueAction }));
    expect(mocks.openPayment).toHaveBeenCalledWith(expect.objectContaining({
      row: expect.objectContaining({ cost: 89.75 }),
    }));
  });

  it('returns to the refreshed worklist when the receipt and its recovery reference a different group', async () => {
    mocks.post.mockImplementation((url: string) => {
      if (url === decisionPath) return Promise.resolve({ data: { ...approval, invoice_id: 42 } });
      if (url === summaryPath) return Promise.resolve(balance('89.75', [71, 73]));
      return postWithoutDecision(url);
    });

    await openReview();
    fireEvent.click(screen.getByRole('button', { name: approvalAction }));
    expect(await screen.findByText('misc.aw_benefit_unknown_total')).toBeVisible();
    expect(screen.queryByRole('button', { name: continueAction })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'misc.aw_benefit_records' }));
    expect(mocks.reload).toHaveBeenCalledTimes(1);
    expect(mocks.openPayment).not.toHaveBeenCalled();
    expect(mocks.openPrint).not.toHaveBeenCalled();
  });

  it('can refresh an unverifiable balance and offers a ticket for a verified zero total', async () => {
    const readBalance = vi.fn()
      .mockResolvedValueOnce(balance('0.00', [71, 71]))
      .mockResolvedValueOnce(balance('0.00'));
    mocks.post.mockImplementation((url: string) => {
      if (url === decisionPath) return Promise.reject(new Error('Synthetic response loss'));
      if (url === summaryPath) return readBalance();
      return postWithoutDecision(url);
    });

    await openReview();
    fireEvent.click(screen.getByRole('button', { name: approvalAction }));
    expect(await screen.findByText('misc.aw_benefit_unknown_total')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'misc.aw_benefit_refresh_total' }));
    expect(await screen.findByText('misc.aw_benefit_reconciled')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: continueAction }));

    expect(readBalance).toHaveBeenCalledTimes(2);
    expect(mocks.openPayment).not.toHaveBeenCalled();
    expect(mocks.openPrint).toHaveBeenCalledWith(expect.objectContaining({
      type: 'ticket',
      data: expect.objectContaining({ invoice_id: 41, cost: 0, grouped_record_refs: groupedRecords }),
    }));
  });

  it('refreshes the worklist without opening payment when a saved cart response is unusable', async () => {
    mocks.createCart.mockResolvedValue(null);
    await prepareCart();
    fireEvent.click(await screen.findByRole('button', { name: createAction }));
    await waitFor(() => expect(mocks.reload).toHaveBeenCalledTimes(1));
    expect(mocks.createCart).toHaveBeenCalledTimes(1);
    expect(mocks.get).not.toHaveBeenCalled();
    expect(mocks.openPayment).not.toHaveBeenCalled();
    expect(mocks.openPrint).not.toHaveBeenCalled();
  });

  it('preserves the direct ordinary payment flow for a registrar', async () => {
    mocks.role = 'Registrar';
    await prepareCart();
    expect(screen.queryByRole('button', { name: createAction })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'misc.aw_finish' }));
    await waitFor(() => expect(mocks.openPayment).toHaveBeenCalledWith(expect.objectContaining({
      row: expect.objectContaining({ cost: 120 }),
    })));
    expect(mocks.get).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalledWith(decisionPath, expect.anything());
  });

  it('shows one currency on each line and one notice even if opening payment fails', async () => {
    mocks.role = 'Registrar';
    mocks.openPayment.mockImplementationOnce(() => { throw new Error('SYNTHETIC payment dialog'); });
    await prepareCart();
    fireEvent.click(screen.getByRole('button', { name: 'misc.aw_finish' }));
    await waitFor(() => expect(mocks.openPayment).toHaveBeenCalledTimes(1));
    const lines = mocks.confirm.mock.calls[0][0].description.split('\n');
    expect(lines).toContain('• Synthetic laboratory test — 120 сум');
    expect(lines).toContain('Итого: 120 сум');
    expect(mocks.notifySuccess).toHaveBeenCalledTimes(1);
    expect(mocks.notifySuccess).toHaveBeenCalledWith('registrarPanel.rp_notify_appointment_created');
    expect(mocks.wizardSuccess).not.toHaveBeenCalled();
  });

  it.each(['pending', 'approved'] as const)('respects the saved %s All Free decision', async (status) => {
    mocks.role = 'Registrar';
    const pending = status === 'pending';
    const total = pending ? '120.00' : '0.00';
    const assignment = { queue_id: 19, queue_tag: 'lab', number: 3, service_price: '0.00' };
    mocks.post.mockImplementation((url: string, body?: { discount_mode?: string; all_free?: boolean }) => {
      if (url !== quotePath || (!body?.all_free && body?.discount_mode !== 'all_free')) return postWithoutDecision(url);
      return Promise.resolve({ data: {
        items: [{ service_id: 4, service_name: 'Synthetic laboratory test', quantity: 1, final_price: Number(total) }],
        total_amount: total, currency: 'UZS', approval_status: status, quote_token: 'synthetic-all-free-quote',
      } });
    });
    mocks.createCart.mockResolvedValue({
      ...savedCart, total_amount: total, visit_ids: [71], print_tickets: [],
      created_visits: [{ visit_id: 71, approval_status: status, status: pending ? 'pending_confirmation' : 'confirmed' }],
      queue_numbers: pending ? {} : { 71: [assignment] },
    });
    await prepareCart();
    fireEvent.click(screen.getByRole('checkbox', { name: 'All Free' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(quotePath, expect.objectContaining({ all_free: true })));
    fireEvent.click(await screen.findByRole('button', { name: 'misc.aw_finish' }));
    await waitFor(() => expect(mocks.reload).toHaveBeenCalledTimes(1));
    expect(mocks.createCart).toHaveBeenCalledWith(
      expect.objectContaining({ all_free: true, quote_token: 'synthetic-all-free-quote' }),
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(mocks.openPayment).not.toHaveBeenCalled();
    expect(mocks.wizardSuccess).not.toHaveBeenCalled();
    expect(mocks.notifySuccess).toHaveBeenCalledTimes(pending ? 0 : 1);
    if (pending) {
      expect(mocks.openPrint).not.toHaveBeenCalled();
      expect(mocks.notifyInfo).toHaveBeenCalledWith('admin2.af_status_pending');
    } else {
      expect(mocks.openPrint).toHaveBeenCalledWith(expect.objectContaining({
        type: 'ticket', data: expect.objectContaining({
          cost: 0, queue_numbers: [expect.objectContaining({ ...assignment, visit_id: 71 })],
        }),
      }));
      expect(mocks.notifyInfo).not.toHaveBeenCalled();
    }
  });
});
