import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ThemeProvider } from '@/contexts/ThemeContext';
import ServiceCatalog from '../ServiceCatalog';
import { api } from '@/api/client';

// RQ-06.a — SYNTHETIC/DEV-DEMO fixtures only: service/category/doctor values are
// synthetic domain identifiers ("Синтетический …"), no PHI/PII values anywhere.
const syntheticService = {
  id: 5,
  name: 'Синтетическая консультация',
  code: 'K01',
  service_code: 'K01',
  category_id: 3,
  price: 50000,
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
    put: vi.fn(() => Promise.resolve({ data: { ...syntheticService } })),
    delete: vi.fn()
  };

  return {
    default: apiMock,
    api: apiMock,
    apiClient: apiMock
  };
});

afterEach(() => {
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

function catalogAction(name: string | RegExp) {
  const button = screen.getByLabelText(name, { selector: 'button' });
  expect(button).toHaveRole('button');
  expect(button).toBeVisible();
  expect(button).toHaveAccessibleName(name);
  return button;
}

function serviceForm(title: string) {
  const modal = screen.getByText(title).closest('.admin-modal-overlay');
  expect(modal).not.toBeNull();
  return within(modal as HTMLElement);
}

const fillName = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
  const label = screen.getByText('Название услуги *');
  const fieldContainer = label.closest('div');
  expect(fieldContainer).not.toBeNull();
  const nameInput = within(fieldContainer as HTMLElement).getByRole('textbox');
  await user.type(nameInput, name);
};

const fillNumberField = (labelText: string, value: string) => {
  // The same text may also appear as a table column header — select only the
  // form label by its canonical class (admin2 ServiceForm labels).
  const label = screen
    .getAllByText(labelText)
    .find((el) => el.className.includes('admin-label-14-500-primary-mb-8'));
  expect(label).toBeDefined();
  const fieldContainer = (label as HTMLElement).closest('div');
  expect(fieldContainer).not.toBeNull();
  const numberInput = within(fieldContainer as HTMLElement).getByRole('spinbutton');
  // Number inputs normalize intermediate values (parseInt(x) || 30), so char-by-char
  // typing races the controlled re-render. One change event with the full value
  // exercises the same onChange contract (parseFloat/parseInt(e.target.value)).
  fireEvent.change(numberInput, { target: { value } });
};

describe('ServiceCatalog save payload fields (RQ-06.a)', () => {
  describe('pending service editor ownership', () => {
    afterEach(() => {
      // vi.fn(implementation).mockReset restores the initial implementation,
      // including clearing queued once mocks after any interrupted test.
      vi.mocked(api.get).mockReset();
      vi.mocked(api.put).mockReset();
    });

    const serviceRow = () => {
      const row = screen.getByText(syntheticService.name).closest('tr');
      expect(row).not.toBeNull();
      return row as HTMLTableRowElement;
    };

    const openEditor = () => {
      const name = 'Edit service Синтетическая консультация';
      const button = within(serviceRow()).getByLabelText(name, { selector: 'button' });
      expect(button).toHaveRole('button');
      expect(button).toBeVisible();
      expect(button).toHaveAccessibleName(name);
      fireEvent.click(button);
      return serviceForm('Редактирование услуги');
    };

    const inputIn = (form: ReturnType<typeof serviceForm>, label: string, role: 'spinbutton' | 'textbox') => {
      const field = form.getByText(label).closest('div');
      expect(field).not.toBeNull();
      return within(field as HTMLElement).getByRole(role);
    };

    const formAction = (form: ReturnType<typeof serviceForm>, name: string) => {
      // Scope text and button semantics to the current editor, rather than
      // computing the accessible names of the entire catalog.
      const button = form.getByText(name).closest('button');
      expect(button).not.toBeNull();
      expect(button).toHaveRole('button');
      expect(button).toBeVisible();
      expect(button).toHaveAccessibleName(name);
      fireEvent.click(button as HTMLButtonElement);
    };

    const confirmationButton = (form: ReturnType<typeof serviceForm>) => {
      formAction(form, 'Сохранить');
      const dialog = form.getByRole('dialog');
      return within(dialog).getByLabelText(/Подтвердить \d+ изменений/, { selector: 'button' });
    };

    const openNewDraft = () => {
      const add = screen.getAllByText('Добавить услугу')
        .map((entry) => entry.closest('button')).find(Boolean);
      expect(add).toHaveRole('button');
      expect(add).toBeVisible();
      expect(add).toHaveAccessibleName('Добавить услугу');
      fireEvent.click(add as HTMLButtonElement);
      return serviceForm('Добавление услуги');
    };

    const cancelEditor = (form: ReturnType<typeof serviceForm>) => {
      formAction(form, 'Отменить');
      // Keep established explicit cancellation behavior. A passing test
      // must actually leave the prior editor, not accept a blocked cancel.
      expect(form.queryByText('Редактирование услуги')).not.toBeInTheDocument();
    };

    it.each([
      { title: 'new service', reopen: false },
      { title: 'same service', reopen: true },
    ])('does not let a late zero-price save close a newer editor ($title)', async ({ reopen }) => {
      vi.mocked(api.get).mockResolvedValueOnce({ data: [{ ...syntheticService, price: 100 }] });
      let resolveSave!: (value: Awaited<ReturnType<typeof api.put>>) => void;
      vi.mocked(api.put).mockReturnValueOnce(new Promise((resolve) => { resolveSave = resolve; }));
      await renderCatalog();
      const form = openEditor();
      fireEvent.change(inputIn(form, 'Цена', 'spinbutton'), { target: { value: '0' } });
      fireEvent.click(confirmationButton(form));
      expect(api.put).toHaveBeenCalledWith('/services/5', expect.objectContaining({ price: 0 }));

      cancelEditor(form);
      const newForm = reopen ? openEditor() : openNewDraft();
      fireEvent.change(inputIn(newForm, 'Название услуги *', 'textbox'), {
        target: { value: 'Новая синтетическая услуга' }
      });
      // Distinguish the server result from the optimistic update.
      await act(async () => resolveSave({ data: { ...syntheticService, price: 0, duration_minutes: 77 } } as never));
      expect(newForm.getByText(reopen ? 'Редактирование услуги' : 'Добавление услуги')).toBeInTheDocument();
      expect(newForm.getByDisplayValue('Новая синтетическая услуга')).toBeInTheDocument();
      expect(within(serviceRow()).getByText('0 UZS')).toBeInTheDocument();
      expect(within(serviceRow()).getByText('77 мин')).toBeInTheDocument();
      expect(api.put).toHaveBeenCalledTimes(1);
      expect(api.post).not.toHaveBeenCalled();
    });

    it('does not publish a late rejection into a newly opened service draft', async () => {
      vi.mocked(api.get).mockResolvedValueOnce({ data: [{ ...syntheticService, price: 100 }] });
      let rejectSave!: (reason: Error) => void;
      vi.mocked(api.put).mockReturnValueOnce(new Promise((_, reject) => { rejectSave = reject; }));
      await renderCatalog();
      const form = openEditor();
      fireEvent.change(inputIn(form, 'Цена', 'spinbutton'), { target: { value: '0' } });
      fireEvent.click(confirmationButton(form));
      expect(api.put).toHaveBeenCalledWith('/services/5', expect.objectContaining({ price: 0 }));

      cancelEditor(form);
      const newForm = openNewDraft();
      fireEvent.change(inputIn(newForm, 'Название услуги *', 'textbox'), {
        target: { value: 'Новая синтетическая услуга' }
      });
      await act(async () => rejectSave(new Error('synthetic previous editor rejected')));
      expect(newForm.getByText('Добавление услуги')).toBeInTheDocument();
      expect(newForm.getByDisplayValue('Новая синтетическая услуга')).toBeInTheDocument();
      expect(screen.queryByText('synthetic previous editor rejected')).not.toBeInTheDocument();
      expect(within(serviceRow()).getByText('100 UZS')).toBeInTheDocument();
      expect(api.put).toHaveBeenCalledTimes(1);
      expect(api.post).not.toHaveBeenCalled();
    });

    it('preserves entered zero when a mocked save fails and sends zero on explicit retry', async () => {
      vi.mocked(api.get).mockResolvedValueOnce({ data: [{ ...syntheticService, price: 100 }] });
      vi.mocked(api.put).mockRejectedValueOnce(new Error('synthetic network unavailable'))
        .mockResolvedValueOnce({ data: { ...syntheticService, price: 0 } });
      await renderCatalog();
      const form = openEditor();
      fireEvent.change(inputIn(form, 'Цена', 'spinbutton'), { target: { value: '0' } });
      const firstConfirmation = confirmationButton(form);
      await act(async () => fireEvent.click(firstConfirmation));
      expect(screen.getByText('synthetic network unavailable')).toBeInTheDocument();
      expect(inputIn(form, 'Цена', 'spinbutton')).toHaveValue(0);
      expect(within(serviceRow()).getByText('100 UZS')).toBeInTheDocument();
      const retryConfirmation = confirmationButton(form);
      await act(async () => fireEvent.click(retryConfirmation));
      expect(api.put).toHaveBeenCalledTimes(2);
      expect(api.put).toHaveBeenNthCalledWith(2, '/services/5', expect.objectContaining({ price: 0 }));
    });
  });

  it('preserves price/category/doctor/duration of an edited service in the update payload', async () => {
    const user = userEvent.setup();
    await renderCatalog();

    await user.click(catalogAction('Edit service Синтетическая консультация'));
    const form = serviceForm('Редактирование услуги');

    // A deliberate user change (price) so the changes preview has a diff to confirm.
    fillNumberField('Цена', '65000');

    await user.click(form.getByRole('button', { name: 'Сохранить' }));

    // Edit mode shows the changes preview before saving. The confirm button's
    // accessible name comes from its aria-label («Подтвердить N изменений услуги»).
    await user.click(catalogAction(/Подтвердить \d+ изменений/));

    await waitFor(() => {
      expect(api.put).toHaveBeenCalledWith(
        '/services/5',
        expect.objectContaining({
          price: 65000,
          category_id: 3,
          doctor_id: 7,
          duration_minutes: 45
        })
      );
    });
  });

  it.each([
    { price: 0, display: '0 UZS' },
    { price: null, display: 'Не указана' },
  ])('preserves $price when another field is edited', async ({ price, display }) => {
    vi.mocked(api.get).mockResolvedValueOnce({
      data: [{ ...syntheticService, price }],
    });
    const user = userEvent.setup();
    await renderCatalog();

    expect(screen.getByText(display)).toBeInTheDocument();
    await user.click(catalogAction('Edit service Синтетическая консультация'));
    const form = serviceForm('Редактирование услуги');
    const priceContainer = form.getByText('Цена').closest('div');
    expect(priceContainer).not.toBeNull();
    const priceInput = within(priceContainer as HTMLElement).getByRole('spinbutton');
    expect(priceInput).toHaveValue(price);

    fillNumberField('Длительность (мин)', '60');
    await user.click(form.getByRole('button', { name: 'Сохранить' }));
    await user.click(catalogAction(/Подтвердить \d+ изменений/));

    await waitFor(() => {
      expect(api.put).toHaveBeenCalledWith(
        '/services/5',
        expect.objectContaining({ price, duration_minutes: 60 })
      );
    });
  });

  it('saves a deliberately typed zero rather than an unset price', async () => {
    const user = userEvent.setup();
    await renderCatalog();

    await user.click(screen.getAllByRole('button', { name: 'Добавить услугу' })[0]);
    const form = serviceForm('Добавление услуги');
    await fillName(user, 'Синтетическая бесплатная услуга');
    fillNumberField('Цена', '0');

    await user.click(form.getByRole('button', { name: 'Сохранить' }));

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(
        '/services',
        expect.objectContaining({ price: 0 })
      );
    });
  });

  it('saves the typed price and duration of a new service instead of parsing the code field', async () => {
    const user = userEvent.setup();
    await renderCatalog();

    const addButtons = screen.getAllByRole('button', { name: 'Добавить услугу' });
    await user.click(addButtons[0]);

    const form = serviceForm('Добавление услуги');

    await fillName(user, 'Синтетическая услуга');
    fillNumberField('Цена', '50000');
    fillNumberField('Длительность (мин)', '45');

    // New services save directly without the preview step.
    await user.click(form.getByRole('button', { name: 'Сохранить' }));

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(
        '/services',
        expect.objectContaining({
          price: 50000,
          duration_minutes: 45,
          category_id: null,
          doctor_id: null
        })
      );
    });
  });

  it('keeps explicit nulls for untouched numeric fields of a new service', async () => {
    const user = userEvent.setup();
    await renderCatalog();

    const addButtons = screen.getAllByRole('button', { name: 'Добавить услугу' });
    await user.click(addButtons[0]);

    const form = serviceForm('Добавление услуги');

    await fillName(user, 'Синтетическая услуга без цены');

    await user.click(form.getByRole('button', { name: 'Сохранить' }));

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(
        '/services',
        expect.objectContaining({
          price: null,
          category_id: null,
          doctor_id: null,
          duration_minutes: 30
        })
      );
    });

    const payload = (api.post as ReturnType<typeof vi.fn>).mock.calls[0][1] as Record<string, unknown>;
    expect(payload.price).not.toBeNaN();
  });
});
