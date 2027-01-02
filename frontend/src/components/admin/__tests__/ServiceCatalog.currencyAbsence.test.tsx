import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ThemeProvider } from '@/contexts/ThemeContext';
import ServiceCatalog from '../ServiceCatalog';
import { api } from '@/api/client';

// RQ-06.a — SYNTHETIC/DEV-DEMO fixtures only: service/category/doctor values are
// synthetic domain identifiers ("Синтетический …"), no PHI/PII values anywhere.
const syntheticService = {
  id: 5,
  name: 'Синтетическая валютная услуга',
  code: 'K01',
  service_code: 'K01',
  category_id: 3,
  price: 50000,
  price_revision: 1,
  currency: 'UZS',
  duration_minutes: 45,
  doctor_id: 7,
  active: true,
  department_key: 'cardiology',
  queue_tag: ''
};

const syntheticCategories = [
  { id: 3, name_ru: 'Синтетическая категория', specialty: 'cardiology' }
];

const syntheticDoctors = [
  { id: 7, specialty: 'cardiology', user: { id: 70, full_name: 'Синтетический врач' } }
];

vi.mock('../../../api/client', () => {
  const apiMock = {
    get: vi.fn((url: string) => {
      if (url === '/services') {
        return Promise.resolve({ data: [syntheticService] });
      }

      if (url === '/services/categories') {
        return Promise.resolve({ data: syntheticCategories });
      }

      if (url === '/services/admin/doctors') {
        return Promise.resolve({ data: syntheticDoctors });
      }

      if (url === '/departments' || url === '/admin/departments') {
        return Promise.resolve({ data: { data: [] } });
      }

      if (url.startsWith('/queues/profiles')) {
        return Promise.resolve({ data: { profiles: [] } });
      }

      return Promise.resolve({ data: [] });
    }),
    post: vi.fn(() => Promise.resolve({ data: { id: 9 } })),
    put: vi.fn((_url: string, data: Record<string, unknown> = {}) => {
      const { expected_price_revision, ...fields } = data;
      return Promise.resolve({ data: { ...syntheticService, ...fields,
        price_revision: typeof expected_price_revision === 'number' ? expected_price_revision + 1 : 1 } });
    }),
    delete: vi.fn()
  };

  return {
    default: apiMock,
    api: apiMock,
    apiClient: apiMock
  };
});

afterEach(() => {
  vi.mocked(api.get).mockReset();
  vi.mocked(api.put).mockReset();
  vi.mocked(api.post).mockReset();
  vi.clearAllMocks();
});

const renderCatalog = async () => {
  await act(async () => {
    render(
      <ThemeProvider>
        <ServiceCatalog />
      </ThemeProvider>
    );
  });
  expect(api.get).toHaveBeenCalledTimes(5);
};

function serviceForm(title: string) {
  const modal = screen.getByText(title).closest('.admin-modal-overlay');
  expect(modal).not.toBeNull();
  return within(modal as HTMLElement);
}


function serviceRow() {
  const row = screen.getByText(syntheticService.name).closest('tr');
  expect(row).not.toBeNull();
  return within(row as HTMLTableRowElement);
}

function openEdit() {
  const button = serviceRow().getByLabelText(`Edit service ${syntheticService.name}`, { selector: 'button' });
  expect(button).toBeVisible();
  fireEvent.click(button);
  return serviceForm('Редактирование услуги');
}

function priceField(form: ReturnType<typeof serviceForm>) {
  const field = form.getByText('Цена').closest('div');
  expect(field).not.toBeNull();
  return within(field as HTMLElement);
}

function currencyTrigger(form: ReturnType<typeof serviceForm>) {
  return priceField(form).getByRole('button');
}

function chooseCurrency(form: ReturnType<typeof serviceForm>, value: 'UZS' | 'USD', noCurrentCurrency = false) {
  fireEvent.click(currencyTrigger(form));
  const listbox = screen.getByRole('listbox');
  const options = within(listbox).getAllByRole('option');
  expect(options.map(option => option.textContent)).toEqual(['UZS', 'USD']);
  if (noCurrentCurrency) options.forEach(option => expect(option).toHaveAttribute('aria-selected', 'false'));
  fireEvent.click(within(listbox).getByRole('option', { name: value }));
  expect(currencyTrigger(form)).toHaveTextContent(value);
}

function confirm(form: ReturnType<typeof serviceForm>, expectCurrency?: boolean) {
  fireEvent.click(form.getByRole('button', { name: 'Сохранить' }));
  const preview = form.getByRole('dialog');
  if (expectCurrency === true) expect(within(preview).getByText('Валюта')).toBeVisible();
  if (expectCurrency === false) expect(within(preview).queryByText('Валюта')).not.toBeInTheDocument();
  fireEvent.click(within(preview).getByLabelText(/Подтвердить \d+ изменений/, { selector: 'button' }));
}

describe('ServiceCatalog missing currency and explicit choice', () => {
  it.each([null, ''])('explicitly saves UZS and changed price when stored currency is %s', async (currency) => {
    const original = { ...syntheticService, price: 100, currency, price_revision: 7 };
    vi.mocked(api.get).mockResolvedValueOnce({ data: [original] });
    vi.mocked(api.put).mockResolvedValueOnce({ data: { ...original, price: 125, currency: 'UZS', price_revision: 8 } } as never);
    await renderCatalog();
    const initialPrice = serviceRow().getByText(/^100(?:\s|$)/);
    expect(initialPrice).toBeVisible();
    expect(initialPrice).not.toHaveTextContent(/UZS|USD/);
    const form = openEdit();
    expect(currencyTrigger(form)).not.toHaveTextContent(/UZS|USD/);
    chooseCurrency(form, 'UZS', true);
    fireEvent.change(priceField(form).getByRole('spinbutton'), { target: { value: '125' } });
    expect(api.put).not.toHaveBeenCalled();
    confirm(form, true);
    await waitFor(() => expect(api.put).toHaveBeenCalledExactlyOnceWith('/services/5',
      expect.objectContaining({ currency: 'UZS', price: 125, expected_price_revision: 7 })));
    await waitFor(() => expect(serviceRow().getByText('125 UZS')).toBeVisible());
    expect(api.post).not.toHaveBeenCalled();
  });

  it('does not automatically assign a currency during price-only edit when stored currency is empty', async () => {
    const currency = '';
    const original = { ...syntheticService, price: 100, currency, price_revision: 7 };
    vi.mocked(api.get).mockResolvedValueOnce({ data: [original] });
    vi.mocked(api.put).mockResolvedValueOnce({ data: { ...original, price: 125, price_revision: 8 } } as never);
    await renderCatalog();
    const form = openEdit();
    expect(currencyTrigger(form)).not.toHaveTextContent(/UZS|USD/);
    fireEvent.change(priceField(form).getByRole('spinbutton'), { target: { value: '125' } });
    confirm(form, false);
    await waitFor(() => expect(api.put).toHaveBeenCalledExactlyOnceWith('/services/5',
      expect.objectContaining({ price: 125, expected_price_revision: 7 })));
    expect(vi.mocked(api.put).mock.calls[0][1]).not.toHaveProperty('currency');
    await waitFor(() => {
      const price = serviceRow().getByText(/^125(?:\s|$)/);
      expect(price).toBeVisible();
      expect(price).not.toHaveTextContent(/UZS|USD/);
    });
  });

  it('sends a currency-only change from USD to UZS with original revision', async () => {
    const currency = 'USD';
    const original = { ...syntheticService, price: 100, currency, price_revision: 7 };
    vi.mocked(api.get).mockResolvedValueOnce({ data: [original] });
    vi.mocked(api.put).mockResolvedValueOnce({ data: { ...original, currency: 'UZS', price_revision: 8 } } as never);
    await renderCatalog();
    const form = openEdit();
    expect(currencyTrigger(form)).toHaveTextContent(currency);
    chooseCurrency(form, 'UZS');
    confirm(form, true);
    await waitFor(() => expect(api.put).toHaveBeenCalledExactlyOnceWith('/services/5',
      expect.objectContaining({ currency: 'UZS', expected_price_revision: 7 })));
    expect(vi.mocked(api.put).mock.calls[0][1]).not.toHaveProperty('price');
    await waitFor(() => expect(serviceRow().getByText('100 UZS')).toBeVisible());
  });

  it('preserves the UZS default only for a newly created service', async () => {
    await renderCatalog();
    const add = screen.getAllByRole('button', { name: 'Добавить услугу' })[0];
    fireEvent.click(add);
    const form = serviceForm('Добавление услуги');
    expect(currencyTrigger(form)).toHaveTextContent('UZS');
    const nameField = form.getByText('Название услуги *').closest('div');
    expect(nameField).not.toBeNull();
    fireEvent.change(within(nameField as HTMLElement).getByRole('textbox'), { target: { value: 'Синтетическая новая услуга' } });
    fireEvent.change(priceField(form).getByRole('spinbutton'), { target: { value: '100' } });
    fireEvent.click(form.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledExactlyOnceWith('/services',
      expect.objectContaining({ currency: 'UZS', price: 100 })));
    expect(vi.mocked(api.post).mock.calls[0][1]).not.toHaveProperty('expected_price_revision');
    expect(api.put).not.toHaveBeenCalled();
  });
});
