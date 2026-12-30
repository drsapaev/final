import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@/contexts/ThemeContext';
import { api } from '@/api/client';
import { createRegistrarCart } from '@/api/patients';
import DiagnosticReferrals from '../DiagnosticReferrals';
import WorklistView from '../WorklistView';

vi.mock('@/components/tables/EnhancedAppointmentsTable', () => ({ default: () => null }));
vi.mock('@/components/ui', () => ({ AnimatedLoader: { TableSkeleton: () => null } }));

vi.mock('@/api/client', () => ({ api: { get: vi.fn(), post: vi.fn() } }));
vi.mock('@/api/patients', () => ({ createRegistrarCart: vi.fn() }));
const pending = {
  id: 12, source_visit_id: 45, patient_id: 7, patient_name: 'SYNTHETIC-Patient',
  service_id: 32, service_name: 'SYNTHETIC-Xray', queue_tag: 'xray', visit_date: '2026-12-28',
  price: '90000', currency: 'UZS',
};
const quote = {
  items: [{ service_id: 32, service_name: pending.service_name, quantity: 1, final_price: '92000.00' }],
  total_amount: '92000.00', currency: 'UZS', approval_status: 'approved', quote_token: 'synthetic-quote',
};
const receipt = {
  success: true, visit_ids: [71],
  queue_numbers: { '71': [{ queue_tag: 'xray', queue_cabinet: '104', number: 8 }] },
};
const done = vi.fn();

async function preview() {
  render(<ThemeProvider><DiagnosticReferrals t={(k) => k} disabled={false} onRegistered={done} /></ThemeProvider>);
  expect(api.get).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('registrarPanel.referrals_title'));
  fireEvent.click(await screen.findByText(/SYNTHETIC-Patient/));
  expect(api.get).toHaveBeenCalledWith('/diagnostics/pending');
  expect(api.post).toHaveBeenCalledWith('/registrar/cart/quote', {
    items: [{ service_id: 32, quantity: 1 }], pricing_mode: 'cart', discount_mode: 'none', all_free: false,
  });
}

describe('Paid diagnostic referrals', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.get).mockResolvedValueOnce({ data: [pending] } as never)
      .mockResolvedValue({ data: [] } as never);
    vi.mocked(api.post).mockResolvedValue({ data: quote } as never);
    vi.mocked(createRegistrarCart).mockResolvedValue(receipt);
  });

  it('shows the authoritative price and creates one separate visit only after confirmation', async () => {
    await preview();
    expect(await screen.findByText('92000.00 UZS')).toBeVisible();
    expect(createRegistrarCart).not.toHaveBeenCalled();
    const confirm = screen.getByText('registrarPanel.referrals_confirm');
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(await screen.findByText(/№ 8/)).toHaveTextContent('104');
    expect(createRegistrarCart).toHaveBeenCalledTimes(1);
    expect(createRegistrarCart).toHaveBeenCalledWith({
      diagnostic_referral_id: 12, patient_id: 7, today_only: true, quote_token: 'synthetic-quote',
      visits: [{ visit_date: '2026-12-28', department: 'xray', services: [{ service_id: 32, quantity: 1 }] }],
    }, { idempotencyKey: expect.any(String) });
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('keeps the issued ticket through the non-silent worklist reload', async () => {
    const worklist = (dataSource: string) => (
      <ThemeProvider>
        <WorklistView activeTab={null} currentWorklistLabel="SYNTHETIC" statusFilterLabel={null}
          selectedDate={pending.visit_date} loadedDate={pending.visit_date} today={pending.visit_date}
          historyDate={pending.visit_date} showCalendar={false} language="ru-RU" legacyLanguage="ru"
          isMobile={false} services={{}} filteredAppointments={[]} dataSource={dataSource}
          appointmentsLoading={dataSource === 'loading'} paginationInfo={{ total: 0, hasMore: false, loadingMore: false }}
          onActionClick={vi.fn()} loadMoreAppointments={vi.fn()} onNewAppointment={vi.fn()}
          onEmptyStateCta={vi.fn()} onRetry={done} tI18n={(key) => key} />
      </ThemeProvider>
    );
    const { rerender } = render(worklist('api'));
    const trigger = screen.getByRole('button', { name: 'registrarPanel.referrals_title' });
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByText(/SYNTHETIC-Patient/));
    fireEvent.click(await screen.findByText('registrarPanel.referrals_confirm'));
    await waitFor(() => expect(done).toHaveBeenCalledTimes(1));
    rerender(worklist('loading'));
    expect(screen.getByText(/№ 8/)).toHaveTextContent('104');
    expect(trigger).toBeDisabled();
    rerender(worklist('api'));
    expect(screen.getByText(/№ 8/)).toBeVisible();
    expect(createRegistrarCart).toHaveBeenCalledTimes(1);
  });

  it('identifies the repeat and quotes the new referral without reusing the previous receipt', async () => {
    vi.mocked(api.get).mockReset().mockResolvedValueOnce({ data: [
      { ...pending, id: 13, repeat_of_id: 12 },
    ] } as never).mockResolvedValue({ data: [] } as never);
    await preview();
    expect(await screen.findByText('92000.00 UZS')).toBeVisible();
    expect(screen.getByText(/doctor.repeat_referral №13 · doctor.repeat_of №12/)).toBeVisible();
    fireEvent.click(screen.getByText('registrarPanel.referrals_confirm'));
    expect(await screen.findByText(/№ 8/)).toBeVisible();
    expect(createRegistrarCart).toHaveBeenCalledWith(
      expect.objectContaining({ diagnostic_referral_id: 13, quote_token: 'synthetic-quote' }),
      { idempotencyKey: expect.any(String) },
    );
  });

  it('does not confirm a different service', async () => {
    vi.mocked(api.post).mockResolvedValue({ data: { ...quote, items: [{ ...quote.items[0], service_id: 99 }] } } as never);
    await preview();
    expect(await screen.findByRole('alert')).toHaveTextContent('registrarPanel.referrals_price');
    expect(createRegistrarCart).not.toHaveBeenCalled();
  });

  it('requires a new selection after a conflict', async () => {
    vi.mocked(createRegistrarCart).mockRejectedValueOnce({ response: { status: 409 } });
    await preview();
    fireEvent.click(await screen.findByText('registrarPanel.referrals_confirm'));
    expect(await screen.findByRole('alert')).toHaveTextContent('registrarPanel.referrals_changed');
    expect(screen.queryByText('registrarPanel.referrals_confirm')).toBeNull();
    expect(done).not.toHaveBeenCalled();
  });

  it('reuses the identical key and payload after losing a response', async () => {
    vi.mocked(createRegistrarCart).mockRejectedValueOnce(new Error('offline'));
    await preview();
    fireEvent.click(await screen.findByText('registrarPanel.referrals_confirm'));
    fireEvent.click(await screen.findByText('registrarPanel.ds_retry'));
    expect(await screen.findByText(/№ 8/)).toBeVisible();
    const [first, retry] = vi.mocked(createRegistrarCart).mock.calls;
    expect(first[1]?.idempotencyKey).toBeTruthy();
    expect(retry).toEqual(first);
    expect(done).toHaveBeenCalledTimes(1);
  });
});

describe('Compatible laboratory referrals', () => {
  const first = { ...pending, queue_tag: 'laboratory', queue_resource_id: 3, service_name: 'SYNTHETIC-A' };
  const second = { ...first, id: 13, service_id: 33, service_name: 'SYNTHETIC-B' };
  const line = (row: typeof first) => ({
    service_id: row.service_id, quantity: 1, service_name: row.service_name, final_price: row.price,
  });
  beforeEach(() => {
    vi.mocked(api.get).mockReset();
    vi.mocked(api.post).mockReset();
    vi.mocked(createRegistrarCart).mockReset();
    vi.mocked(api.post).mockResolvedValueOnce({
      data: { ...quote, total_amount: first.price, items: [line(first)] },
    } as never);
  });

  it('leaves blocked referrals visible without issuing a quote', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ data: [
      { ...first, unavailable_reason: 'active_ticket' },
      { ...second, unavailable_reason: 'service' },
    ] } as never);
    render(<ThemeProvider><DiagnosticReferrals t={(k) => k} disabled={false} /></ThemeProvider>);
    fireEvent.click(screen.getByText('registrarPanel.referrals_title'));
    expect(await screen.findByText('registrarPanel.referrals_blocked_active_ticket')).toBeVisible();
    expect(screen.getByText('registrarPanel.referrals_blocked_service')).toBeVisible();
    expect(screen.getByRole('button', { name: /SYNTHETIC-A/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /SYNTHETIC-B/ })).toBeDisabled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('shows the exact submitted lines and prices when reopening an uncertain grouped cart', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ data: [
      first, second, { ...second, id: 14, service_id: 34, service_name: 'SYNTHETIC-C' },
    ] } as never).mockResolvedValue({ data: [] } as never);
    vi.mocked(api.post).mockResolvedValueOnce({
      data: { ...quote, total_amount: '181000.00', items: [
        line(first), { ...line(second), final_price: '91000.00' },
      ], quote_token: 'combined' },
    } as never);
    vi.mocked(createRegistrarCart).mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
      ...receipt, queue_numbers: { '71': [{ queue_tag: 'laboratory', number: 5 }] },
    });
    render(<ThemeProvider><DiagnosticReferrals t={(k) => k} disabled={false} /></ThemeProvider>);
    const trigger = screen.getByText('registrarPanel.referrals_title');
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByText(/SYNTHETIC-A/));
    fireEvent.click(await screen.findByRole('checkbox', { name: /SYNTHETIC-B/ }));
    expect(await screen.findByText('181000.00 UZS')).toBeVisible();
    fireEvent.click(screen.getByText('registrarPanel.referrals_confirm'));
    expect(await screen.findByText('registrarPanel.ds_retry')).toBeVisible();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByText('registrarPanel.ds_retry')).toBeNull();
    fireEvent.click(trigger);
    expect(screen.getByText(/SYNTHETIC-A/)).toHaveTextContent('90000 UZS');
    expect(screen.getByText(/SYNTHETIC-B · 91000.00 UZS/)).toBeVisible();
    expect(screen.queryByText(/SYNTHETIC-C/)).toBeNull();
    fireEvent.click(screen.getByText('registrarPanel.ds_retry'));
    expect(await screen.findByText(/№ 5/)).toBeVisible();
    const [original, retry] = vi.mocked(createRegistrarCart).mock.calls;
    expect(retry).toEqual(original);
    expect(api.post).toHaveBeenCalledTimes(2);
  });

  it('requotes only a compatible group and binds both lines to one new ticket', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ data: [
      first, second, { ...second, id: 14, source_visit_id: 46 }, { ...second, id: 15, patient_id: 9 },
      { ...second, id: 16, queue_resource_id: 5 }, { ...second, id: 17, unavailable_reason: 'release' },
    ] } as never).mockResolvedValue({ data: [] } as never);
    vi.mocked(api.post).mockResolvedValueOnce({
      data: { ...quote, total_amount: '181000.00', items: [
        { ...line(second), final_price: '91000.00' }, line(first),
      ], quote_token: 'combined' },
    } as never);
    vi.mocked(createRegistrarCart).mockResolvedValue({ ...receipt,
      queue_numbers: { '71': [{ queue_tag: 'laboratory', number: 5 }] },
    });
    render(<ThemeProvider><DiagnosticReferrals t={(k) => k} disabled={false} /></ThemeProvider>);
    fireEvent.click(screen.getByText('registrarPanel.referrals_title'));
    fireEvent.click(await screen.findByText(/SYNTHETIC-A/));
    fireEvent.click(await screen.findByRole('checkbox'));
    expect(await screen.findByText('181000.00 UZS')).toBeVisible();
    expect(screen.getByRole('checkbox', { name: /SYNTHETIC-B · 91000.00/ })).toBeChecked();
    expect(createRegistrarCart).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('registrarPanel.referrals_confirm'));
    expect(await screen.findByText(/№ 5/)).toBeVisible();
    expect(createRegistrarCart).toHaveBeenCalledWith({
      patient_id: 7, diagnostic_referral_id: 12, additional_diagnostic_referral_ids: [13],
      today_only: true, quote_token: 'combined',
      visits: [{ department: 'laboratory', visit_date: first.visit_date,
        services: [{ service_id: 32, quantity: 1 }, { service_id: 33, quantity: 1 }] }],
    }, { idempotencyKey: expect.any(String) });
  });
});
