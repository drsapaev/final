import '@testing-library/jest-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError } from 'axios';

import { api } from '../../../api/client';
import ServiceBatchEdit from '../ServiceBatchEdit';

vi.mock('../../../api/client', () => ({ api: { get: vi.fn(), post: vi.fn() } }));
vi.mock('../../../services/notify', () => ({ notify: { warning: vi.fn(), error: vi.fn() } }));
vi.mock('../../../utils/logger', () => ({ default: { error: vi.fn() } }));
vi.mock('../../../contexts/ThemeContext', () => ({ useTheme: () => ({}) }));
vi.mock('../../../i18n/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const rows = [
  { id: 5, name: 'SYNTHETIC-A', price: 100, currency: 'UZS', price_revision: 1 },
  { id: 6, name: 'SYNTHETIC-B', price: 200, currency: 'UZS', price_revision: 2 },
];
const result = { updated_count: 2, updated_services: [5, 6], failed_count: 0, failed_services: [] };

const conflict = new AxiosError('SYNTHETIC stale batch', 'ERR_BAD_REQUEST', undefined, {}, {
  status: 409, statusText: 'Conflict', headers: {},
  config: {} as import('axios').InternalAxiosRequestConfig,
  data: { detail: { code: 'service_price_revision_conflict', service_id: 5, current_price_revision: 3 } }
});

const submit = () => screen.getByRole('button', { name: 'admin2.sbe_update_count' });
const priceInput = () => screen.getAllByRole('textbox').find(input => input.getAttribute('inputmode') === 'decimal')!;
const choosePrice = (value: string) => {
  fireEvent.click(screen.getByRole('button', { name: 'admin2.sbe_field_price' }));
  fireEvent.change(priceInput(), { target: { value } });
};

beforeEach(() => vi.resetAllMocks());

describe('ServiceBatchEdit price revision contract (synthetic, no real transport)', () => {
  it('captures the original selected revisions, preserves draft on 409, and only resubmits after explicit fresh reads', async () => {
    vi.mocked(api.post).mockRejectedValueOnce(conflict).mockResolvedValueOnce({ data: result } as never);
    const fresh = rows.map((row, index) => ({ ...row, price: row.price + 10, price_revision: index + 3 }));
    const props = { selectedServices: rows, categories: [], onComplete: vi.fn(), onCancel: vi.fn() };
    const view = render(<ServiceBatchEdit {...props} />);
    choosePrice('25000');
    // A table refresh is not permission to silently adopt the latest revision.
    view.rerender(<ServiceBatchEdit {...props} selectedServices={fresh} />);
    await act(async () => fireEvent.click(submit()));
    expect(api.post).toHaveBeenNthCalledWith(1, '/services/admin/batch-update', expect.objectContaining({
      service_ids: [5, 6], updates: { price: 25000 }, expected_price_revisions: { '5': 1, '6': 2 }
    }));
    expect(submit()).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('admin2.sc_price_revision_title');
    expect(priceInput()).toHaveValue('25000');
    expect(api.get).not.toHaveBeenCalled();
    vi.mocked(api.get).mockImplementation(async (url: string) => ({
      data: fresh.find(row => url.endsWith('/' + row.id))
    }) as never);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'admin2.sc_price_revision_refresh_btn' })));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(priceInput()).toHaveValue('25000');
    expect(submit()).toBeEnabled();
    expect(screen.getByText('admin2.sc_price_revision_batch_review')).toBeInTheDocument();
    vi.mocked(api.get).mockImplementation(async (url: string) => {
      const row = fresh.find(item => url.endsWith('/' + item.id))!;
      return { data: { ...row, price: 25000, price_revision: row.price_revision + 1 } } as never;
    });
    await act(async () => fireEvent.click(submit()));
    expect(api.post).toHaveBeenNthCalledWith(2, '/services/admin/batch-update', expect.objectContaining({
      service_ids: [5, 6], updates: { price: 25000 }, expected_price_revisions: { '5': 3, '6': 4 }
    }));
    expect(screen.getByText('admin2.sbe_success_title')).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledTimes(4);
  });

  it('blocks blind monetary batch against a legacy row but leaves nonmonetary batch possible', async () => {
    vi.mocked(api.post).mockResolvedValue({ data: result } as never);
    render(<ServiceBatchEdit selectedServices={[rows[0], { ...rows[1], price_revision: undefined }]} categories={[]} onComplete={vi.fn()} onCancel={vi.fn()} />);
    choosePrice('0');
    expect(submit()).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('admin2.sc_price_revision_title');
    fireEvent.click(submit());
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'admin2.sbe_field_price' }));
    fireEvent.click(screen.getByRole('button', { name: 'admin2.sbe_field_duration' }));
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '30' } });
    expect(submit()).toBeEnabled();
    await act(async () => fireEvent.click(submit()));
    expect(api.post).toHaveBeenCalledTimes(1);
    const payload = vi.mocked(api.post).mock.calls[0][1];
    expect(payload).toEqual(expect.objectContaining({ updates: { duration_minutes: 30 } }));
    expect(payload).not.toHaveProperty('expected_price_revisions');
    expect(api.get).not.toHaveBeenCalled();
  });

  it('does not claim confirmed versioned success when acknowledgement is not verified by fresh rows', async () => {
    vi.mocked(api.post).mockResolvedValue({ data: result } as never);
    vi.mocked(api.get).mockImplementation(async (url: string) => {
      const row = rows.find(item => url.endsWith('/' + item.id))!;
      return { data: { ...row, price: 0 } } as never; // price changed but revision did not
    });
    const onUnknownPriceOutcome = vi.fn();
    render(<ServiceBatchEdit selectedServices={rows} categories={[]} onComplete={vi.fn()} onCancel={vi.fn()} onUnknownPriceOutcome={onUnknownPriceOutcome} />);
    choosePrice('0');
    await act(async () => fireEvent.click(submit()));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(onUnknownPriceOutcome).toHaveBeenCalledWith(['5', '6']);
    expect(screen.getByRole('alert')).toHaveTextContent('admin2.sc_save_outcome_unknown_title');
    expect(screen.queryByText('admin2.sbe_success_title')).not.toBeInTheDocument();
    expect(submit()).toBeDisabled();
    expect(priceInput()).toHaveValue('0');
  });

  it.each([
    { invalid: '1e-324', corrected: '0' },
    { invalid: '9999999999.9900001', corrected: '9999999999.99' },
    { invalid: '10000000000', corrected: '-2.50' },
    { invalid: '1,000', corrected: '0,29' },
    { invalid: '1.000', corrected: '1.00' },
    { invalid: '1,000.00', corrected: '1000.00' },
    { invalid: '1 000,00', corrected: '1000,00' },
    { invalid: '12.3.4', corrected: '12.34' },
    { invalid: '12.345', corrected: '12.34' },
    { invalid: '0.001', corrected: '0' },
    { invalid: '1.005', corrected: '0.29' },
  ])('blocks non-cent prices without dropping the batch draft ($invalid -> $corrected)', async ({ invalid, corrected }) => {
    vi.mocked(api.post).mockRejectedValue(new Error('SYNTHETIC unexpected POST'));
    render(<ServiceBatchEdit selectedServices={rows} categories={[]} onComplete={vi.fn()} onCancel={vi.fn()} />);
    choosePrice(invalid);
    fireEvent.click(screen.getByRole('button', { name: 'admin2.sbe_field_duration' }));
    const price = priceInput();
    const duration = screen.getByRole('spinbutton');
    fireEvent.change(duration, { target: { value: '30' } });
    await act(async () => fireEvent.click(submit()));
    expect(api.post).not.toHaveBeenCalled();
    expect(api.get).not.toHaveBeenCalled();
    expect(submit()).toBeDisabled();
    expect(price).toHaveValue(invalid);
    expect(price).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('admin2.sc_price_exact_format_error');
    expect(duration).toHaveValue(30);

    fireEvent.change(price, { target: { value: corrected } });
    expect(price).toHaveAttribute('aria-invalid', 'false');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(submit()).toBeEnabled();
    vi.mocked(api.post).mockResolvedValue({ data: result } as never);
    vi.mocked(api.get).mockImplementation(async (url: string) => {
      const row = rows.find(item => url.endsWith('/' + item.id))!;
      return { data: { ...row, price: Number(corrected.replace(',', '.')), duration_minutes: 30, price_revision: row.price_revision + 1 } } as never;
    });
    await act(async () => fireEvent.click(submit()));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/services/admin/batch-update', expect.objectContaining({
      service_ids: [5, 6], updates: { price: Number(corrected.replace(',', '.')), duration_minutes: 30 },
      expected_price_revisions: { '5': 1, '6': 2 }
    }));
    expect(screen.getByText('admin2.sbe_success_title')).toBeInTheDocument();
  });

  it('blocks a price batch containing a service with a pending or unknown single save', async () => {
    render(<ServiceBatchEdit selectedServices={rows} categories={[]} onComplete={vi.fn()} onCancel={vi.fn()} blockedPriceIds={['5']} />);
    choosePrice('0');
    expect(submit()).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('admin2.sc_price_revision_blocked_batch');
    fireEvent.click(submit());
    expect(api.post).not.toHaveBeenCalled();
  });

  it('does not submit a changed selection or a blank price as zero', async () => {
    const props = { selectedServices: rows, categories: [], onComplete: vi.fn(), onCancel: vi.fn() };
    const view = render(<ServiceBatchEdit {...props} />);
    choosePrice('0');
    fireEvent.change(priceInput(), { target: { value: '' } });
    await act(async () => fireEvent.click(submit()));
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.change(priceInput(), { target: { value: '25000' } });
    view.rerender(<ServiceBatchEdit {...props} selectedServices={[rows[0], { ...rows[1], id: 7 }]} />);
    expect(submit()).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('admin2.sc_price_revision_selection_changed');
    expect(api.post).not.toHaveBeenCalled();
  });
});

it('blocks blind replay of an unchanged-price duration batch after HTTP 500 and an intervening metadata writer', async () => {
  let persisted = rows.map(row => ({ ...row, price: 100, duration_minutes: 15 }));
  const baseline = persisted.map(row => ({ ...row }));
  const serverError = new AxiosError('SYNTHETIC response failure after commit', 'ERR_BAD_RESPONSE', undefined, {}, {
    status: 500, statusText: 'Internal Server Error', headers: {},
    config: {} as import('axios').InternalAxiosRequestConfig, data: {}
  });
  const requestBody = {
    service_ids: [5, 6], updates: { price: 100, duration_minutes: 30 },
    comment: 'SYNTHETIC user draft',
    expected_price_revisions: { '5': 1, '6': 2 }
  };
  vi.mocked(api.post).mockImplementation(async (_url, payload) => {
    expect(payload).toEqual(expect.objectContaining(requestBody));
    // Synthetic server behavior: unchanged money preserves money revisions.
    persisted = persisted.map(row => ({ ...row, duration_minutes: 30 }));
    if (vi.mocked(api.post).mock.calls.length === 1) throw serverError;
    return { data: result } as never;
  });
  vi.mocked(api.get).mockImplementation(async (url: string) => ({
    data: persisted.find(row => url.endsWith('/' + row.id))
  }) as never);
  const onUnknownPriceOutcome = vi.fn();
  render(<ServiceBatchEdit selectedServices={baseline} categories={[]} onComplete={vi.fn()} onCancel={vi.fn()} onUnknownPriceOutcome={onUnknownPriceOutcome} />);
  choosePrice('100');
  fireEvent.click(screen.getByRole('button', { name: 'admin2.sbe_field_duration' }));
  const price = priceInput();
  const duration = screen.getByRole('spinbutton');
  fireEvent.change(duration, { target: { value: '30' } });
  const comment = screen.getByPlaceholderText('admin2.sbe_comment_placeholder');
  fireEvent.change(comment, { target: { value: 'SYNTHETIC user draft' } });
  await act(async () => fireEvent.click(submit()));
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.post).toHaveBeenCalledWith('/services/admin/batch-update', expect.objectContaining(requestBody));
  expect(persisted.map(row => row.duration_minutes)).toEqual([30, 30]);
  expect(persisted.map(row => row.price_revision)).toEqual([1, 2]);
  // Independent synthetic metadata write after A's committed-but-500 request.
  persisted = persisted.map(row => ({ ...row, duration_minutes: 45 }));
  expect(price).toHaveValue('100');
  expect(duration).toHaveValue(30);
  expect(api.get).not.toHaveBeenCalled();
  const retry = submit();
  await act(async () => fireEvent.click(retry));
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(persisted.map(row => row.duration_minutes)).toEqual([45, 45]);
  expect(retry).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent('admin2.sc_save_outcome_unknown_title');
  expect(screen.getByRole('alert')).toHaveTextContent('admin2.sc_price_revision_batch_unknown');
  expect(screen.queryByRole('button', { name: 'admin2.sc_price_revision_refresh_btn' })).not.toBeInTheDocument();
  expect(onUnknownPriceOutcome).toHaveBeenCalledExactlyOnceWith(['5', '6']);
  expect(api.get).not.toHaveBeenCalled();
  expect(comment).toHaveValue('SYNTHETIC user draft');
  expect(price).toHaveValue('100');
  expect(duration).toHaveValue(30);
});
