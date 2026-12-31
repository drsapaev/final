import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AxiosError } from 'axios';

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
      vi.mocked(api.post).mockReset();
    });

    const priceConflict = (revision = 2) => new AxiosError('SYNTHETIC stale revision', 'ERR_BAD_REQUEST', undefined, {}, {
      status: 409, statusText: 'Conflict', headers: {},
      config: {} as import('axios').InternalAxiosRequestConfig,
      data: { detail: { code: 'service_price_revision_conflict', service_id: 5, current_price_revision: revision } }
    });

    const serviceRow = (serviceName = syntheticService.name) => {
      const row = screen.getByText(serviceName).closest('tr');
      expect(row).not.toBeNull();
      return row as HTMLTableRowElement;
    };

    const openEditor = (serviceName = syntheticService.name) => {
      const name = `Edit service ${serviceName}`;
      const button = within(serviceRow(serviceName)).getByLabelText(name, { selector: 'button' });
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
      await act(async () => resolveSave({ data: { ...syntheticService, price: 0, duration_minutes: 77, price_revision: 2 } } as never));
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


    it('prevents a repeated confirmation while the same editor save is pending', async () => {
      vi.mocked(api.get).mockResolvedValueOnce({ data: [{ ...syntheticService, price: 100 }] });
      let resolveSave!: (value: Awaited<ReturnType<typeof api.put>>) => void;
      vi.mocked(api.put).mockReturnValueOnce(new Promise((resolve) => { resolveSave = resolve; }));
      await renderCatalog();
      const form = openEditor();
      fireEvent.change(inputIn(form, '\u0426\u0435\u043d\u0430', 'spinbutton'), { target: { value: '0' } });
      const confirm = confirmationButton(form);
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      expect(api.put).toHaveBeenCalledTimes(1);

      const save = form.getByText('\u0421\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c').closest('button') as HTMLButtonElement;
      fireEvent.click(save);
      const repeat = form.queryByRole('dialog');
      if (repeat) {
        fireEvent.click(within(repeat).getByLabelText(/\u041f\u043e\u0434\u0442\u0432\u0435\u0440\u0434\u0438\u0442\u044c \d+ \u0438\u0437\u043c\u0435\u043d\u0435\u043d\u0438\u0439/, { selector: 'button' }));
      }
      expect(api.put).toHaveBeenCalledTimes(1);
      expect(save).toBeDisabled();
      const nativeForm = save.closest('form') as HTMLFormElement;
      fireEvent.submit(nativeForm);
      expect(form.queryByRole('dialog')).not.toBeInTheDocument();
      expect(inputIn(form, '\u0426\u0435\u043d\u0430', 'spinbutton')).toHaveValue(0);
      await act(async () => resolveSave({ data: { ...syntheticService, price: 0, price_revision: 2 } } as never));
      expect(api.put).toHaveBeenCalledTimes(1);
    });

    // Separate the old same-editor lock invariant from the new per-service ordering rule.
    it('does not unlock a pending editor for a different service when the prior save settles', async () => {
      const otherService = { ...syntheticService, id: 6, name: 'SYNTHETIC other service', code: 'K02', service_code: 'K02', price: 100 };
      vi.mocked(api.get).mockResolvedValueOnce({ data: [{ ...syntheticService, price: 100 }, otherService] });
      let resolveOld!: (value: Awaited<ReturnType<typeof api.put>>) => void;
      let rejectNew!: (reason: Error) => void;
      vi.mocked(api.put)
        .mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }))
        .mockReturnValueOnce(new Promise((_, reject) => { rejectNew = reject; }));
      await renderCatalog();
      const oldForm = openEditor();
      fireEvent.change(inputIn(oldForm, '\u0426\u0435\u043d\u0430', 'spinbutton'), { target: { value: '0' } });
      fireEvent.click(confirmationButton(oldForm));
      cancelEditor(oldForm);
      const newForm = openEditor(otherService.name);
      fireEvent.change(inputIn(newForm, '\u0426\u0435\u043d\u0430', 'spinbutton'), { target: { value: '25' } });
      fireEvent.click(confirmationButton(newForm));
      expect(api.put).toHaveBeenCalledTimes(2);
      expect(api.put).toHaveBeenNthCalledWith(2, '/services/6', expect.objectContaining({ price: 25 }));
      const save = newForm.getByText('\u0421\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c').closest('button') as HTMLButtonElement;
      await act(async () => resolveOld({ data: { ...syntheticService, price: 0, price_revision: 2 } } as never));
      expect(save).toBeDisabled();
      fireEvent.submit(save.closest('form') as HTMLFormElement);
      expect(newForm.queryByRole('dialog')).not.toBeInTheDocument();
      expect(api.put).toHaveBeenCalledTimes(2);
      await act(async () => rejectNew(new Error('synthetic current editor rejected')));
      expect(save).toBeEnabled();
      expect(inputIn(newForm, '\u0426\u0435\u043d\u0430', 'spinbutton')).toHaveValue(25);
      expect(screen.getByText('synthetic current editor rejected')).toBeInTheDocument();
      expect(within(serviceRow(otherService.name)).getByText('100 UZS')).toBeInTheDocument();
      expect(within(serviceRow()).getByText('0 UZS')).toBeInTheDocument();
    });

    it.each([
      { oldResult: 'resolved', nextResult: 'resolved' },
      { oldResult: 'rejected', nextResult: 'resolved' },
      { oldResult: 'rejected', nextResult: 'rejected' },
    ])('serializes saves for the same reopened service ($oldResult then $nextResult)', async ({ oldResult, nextResult }) => {
      vi.mocked(api.get).mockResolvedValueOnce({ data: [{ ...syntheticService, price: 100 }] });
      let resolveOld!: (value: Awaited<ReturnType<typeof api.put>>) => void;
      let rejectOld!: (reason: Error) => void;
      let resolveNew!: (value: Awaited<ReturnType<typeof api.put>>) => void;
      let rejectNew!: (reason: Error) => void;
      vi.mocked(api.put)
        .mockReturnValueOnce(new Promise((resolve, reject) => { resolveOld = resolve; rejectOld = reject; }))
        .mockReturnValueOnce(new Promise((resolve, reject) => { resolveNew = resolve; rejectNew = reject; }));
      await renderCatalog();
      const oldForm = openEditor();
      fireEvent.change(inputIn(oldForm, '\u0426\u0435\u043d\u0430', 'spinbutton'), { target: { value: '0' } });
      fireEvent.click(confirmationButton(oldForm));
      expect(api.put).toHaveBeenNthCalledWith(1, '/services/5', expect.objectContaining({ price: 0 }));
      cancelEditor(oldForm);

      const newForm = openEditor();
      const price = inputIn(newForm, '\u0426\u0435\u043d\u0430', 'spinbutton');
      expect(price).toBeEnabled();
      fireEvent.change(price, { target: { value: '25000' } });
      const save = newForm.getByText('\u0421\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c').closest('button') as HTMLButtonElement;
      expect(save).toBeDisabled();
      expect(save).toHaveAttribute('aria-busy', 'true');
      expect(newForm.getByRole('status')).toHaveTextContent('\u0421\u043e\u0445\u0440\u0430\u043d\u0435\u043d\u0438\u0435\u2026');
      expect(newForm.getByText('\u041e\u0442\u043c\u0435\u043d\u0438\u0442\u044c').closest('button')).toBeEnabled();
      fireEvent.click(save);
      fireEvent.submit(save.closest('form') as HTMLFormElement);
      expect(newForm.queryByRole('dialog')).not.toBeInTheDocument();
      expect(api.put).toHaveBeenCalledTimes(1);

      await act(async () => {
        if (oldResult === 'resolved') {
          resolveOld({ data: { ...syntheticService, price: 0, duration_minutes: 77, price_revision: 2 } } as never);
        } else {
          rejectOld(new Error('synthetic previous editor rejected'));
        }
      });
      expect(newForm.queryByRole('status')).not.toBeInTheDocument();
      expect(save).toBeEnabled();
      expect(price).toHaveValue(25000);
      expect(api.put).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('synthetic previous editor rejected')).not.toBeInTheDocument();
      expect(within(serviceRow()).getByText(oldResult === 'resolved' ? '0 UZS' : '100 UZS')).toBeInTheDocument();

      fireEvent.click(confirmationButton(newForm));
      expect(api.put).toHaveBeenNthCalledWith(2, '/services/5', expect.objectContaining({ price: 25000, expected_price_revision: 1 }));
      expect(save).toBeDisabled();
      if (oldResult === 'resolved') {
        // The second editor opened before A's commit; never silently replace its revision.
        await act(async () => rejectNew(priceConflict()));
        expect(save).toBeDisabled();
        expect(price).toHaveValue(25000);
        expect(newForm.getByRole('alert')).toHaveTextContent('Версия цены не подтверждена');
        vi.mocked(api.get).mockImplementation(async (url: string) => ({
          data: url === '/services/5' ? { ...syntheticService, price: 0, price_revision: 2, duration_minutes: 77 } : [syntheticService]
        }) as never);
        await act(async () => fireEvent.click(newForm.getByRole('button', { name: 'Обновить данные о цене' })));
        expect(api.put).toHaveBeenCalledTimes(2);
        expect(price).toHaveValue(25000);
        expect(save).toBeEnabled();
        expect(newForm.getByText(/Актуальная цена: 0 UZS/)).toBeInTheDocument();
        vi.mocked(api.put).mockResolvedValueOnce({ data: { ...syntheticService, price: 25000, duration_minutes: 88, price_revision: 3 } } as never);
        const confirm = confirmationButton(newForm);
        await act(async () => fireEvent.click(confirm));
        expect(api.put).toHaveBeenNthCalledWith(3, '/services/5', expect.objectContaining({ price: 25000, expected_price_revision: 2 }));
      } else {
        await act(async () => {
          if (nextResult === 'resolved') {
            resolveNew({ data: { ...syntheticService, price: 25000, duration_minutes: 88, price_revision: 2 } } as never);
          } else {
            rejectNew(new Error('synthetic new editor rejected'));
          }
        });
      }
      expect(api.put).toHaveBeenCalledTimes(oldResult === 'resolved' ? 3 : 2);
      expect(api.post).not.toHaveBeenCalled();
      if (nextResult === 'resolved') {
        expect(within(serviceRow()).getByText(/^25[\s\u00a0,]?000 UZS$/)).toBeInTheDocument();
        expect(within(serviceRow()).getByText('88 \u043c\u0438\u043d')).toBeInTheDocument();
      } else {
        expect(within(serviceRow()).getByText('100 UZS')).toBeInTheDocument();
        expect(within(serviceRow()).getByText('45 \u043c\u0438\u043d')).toBeInTheDocument();
        expect(save).toBeEnabled();
        expect(price).toHaveValue(25000);
      }
    });

    const unknownTitle = '\u0420\u0435\u0437\u0443\u043b\u044c\u0442\u0430\u0442 \u0441\u043e\u0445\u0440\u0430\u043d\u0435\u043d\u0438\u044f \u043d\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u0435\u043d';
    const assertUnknown = (editor: ReturnType<typeof serviceForm>, priceValue: number) => {
      const alert = editor.getByRole('alert');
      expect(alert).toBeVisible();
      expect(alert).toHaveTextContent(unknownTitle);
      const price = inputIn(editor, '\u0426\u0435\u043d\u0430', 'spinbutton');
      expect(price).toBeEnabled();
      expect(price).toHaveValue(priceValue);
      const save = editor.getByText('\u0421\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c').closest('button') as HTMLButtonElement;
      expect(save).toBeDisabled();
      expect(save).toHaveAttribute('aria-busy', 'false');
      expect(save).toHaveAccessibleDescription(new RegExp(unknownTitle));
      expect(editor.getByText('\u041e\u0442\u043c\u0435\u043d\u0438\u0442\u044c').closest('button')).toBeEnabled();
      fireEvent.click(save);
      fireEvent.submit(save.closest('form') as HTMLFormElement);
      expect(editor.queryByRole('dialog')).not.toBeInTheDocument();
      return price;
    };

    it.each(['ECONNABORTED', 'ETIMEDOUT', 'ERR_NETWORK'])('blocks a service with unknown transport outcome (%s) and preserves its editable draft', async (code) => {
      vi.mocked(api.get).mockResolvedValueOnce({ data: [{ ...syntheticService, price: 100 }] });
      vi.mocked(api.put).mockRejectedValueOnce(new AxiosError('synthetic unknown transport outcome', code));
      await renderCatalog();
      const form = openEditor();
      fireEvent.change(inputIn(form, '\u0426\u0435\u043d\u0430', 'spinbutton'), { target: { value: '0' } });
      const confirmation1 = confirmationButton(form);
      await act(async () => fireEvent.click(confirmation1));
      const price = assertUnknown(form, 0);
      fireEvent.change(price, { target: { value: '25000' } });
      assertUnknown(form, 25000);
      expect(api.put).toHaveBeenCalledTimes(1);
      expect(within(serviceRow()).getByText('100 UZS')).toBeInTheDocument();
      expect(screen.queryByText('\u0423\u0441\u043b\u0443\u0433\u0430 \u043e\u0431\u043d\u043e\u0432\u043b\u0435\u043d\u0430')).not.toBeInTheDocument();

      cancelEditor(form);
      // Refresh reads a possibly different value but cannot prove the timed-out
      // request will never finish. Keep the per-ID block for this mount.
      const refresh = screen.getByText('\u041e\u0431\u043d\u043e\u0432\u0438\u0442\u044c').closest('button') as HTMLButtonElement;
      await act(async () => fireEvent.click(refresh));
      const reopened = openEditor();
      const reopenedPrice = inputIn(reopened, '\u0426\u0435\u043d\u0430', 'spinbutton');
      assertUnknown(reopened, Number((reopenedPrice as HTMLInputElement).value));
      expect(api.put).toHaveBeenCalledTimes(1);
      expect(api.post).not.toHaveBeenCalled();
    });

    it('warns the new same-ID editor when a cancelled older request has an unknown outcome, not the previous pending indicator', async () => {
      vi.mocked(api.get).mockResolvedValueOnce({ data: [{ ...syntheticService, price: 100 }] });
      let rejectOld!: (reason: Error) => void;
      vi.mocked(api.put).mockReturnValueOnce(new Promise((_, reject) => { rejectOld = reject; }));
      await renderCatalog();
      const oldForm = openEditor();
      fireEvent.change(inputIn(oldForm, '\u0426\u0435\u043d\u0430', 'spinbutton'), { target: { value: '0' } });
      fireEvent.click(confirmationButton(oldForm));
      cancelEditor(oldForm);
      const form = openEditor();
      fireEvent.change(inputIn(form, '\u0426\u0435\u043d\u0430', 'spinbutton'), { target: { value: '25000' } });
      expect(form.getByRole('status')).toBeVisible();
      await act(async () => rejectOld(new AxiosError('synthetic timeout', 'ECONNABORTED')));
      expect(form.queryByRole('status')).not.toBeInTheDocument();
      assertUnknown(form, 25000);
      expect(api.put).toHaveBeenCalledTimes(1);
    });

    it('isolates an unknown-outcome ID from an already pending save for a different service', async () => {
      const otherService = { ...syntheticService, id: 6, name: 'SYNTHETIC other service', code: 'K02', service_code: 'K02', price: 100 };
      vi.mocked(api.get).mockResolvedValueOnce({ data: [{ ...syntheticService, price: 100 }, otherService] });
      let rejectOld!: (reason: Error) => void;
      let resolveOther!: (response: Awaited<ReturnType<typeof api.put>>) => void;
      vi.mocked(api.put)
        .mockReturnValueOnce(new Promise((_, reject) => { rejectOld = reject; }))
        .mockReturnValueOnce(new Promise(resolve => { resolveOther = resolve; }));
      await renderCatalog();
      const oldForm = openEditor();
      fireEvent.change(inputIn(oldForm, '\u0426\u0435\u043d\u0430', 'spinbutton'), { target: { value: '0' } });
      fireEvent.click(confirmationButton(oldForm));
      cancelEditor(oldForm);
      const other = openEditor(otherService.name);
      fireEvent.change(inputIn(other, '\u0426\u0435\u043d\u0430', 'spinbutton'), { target: { value: '55' } });
      fireEvent.click(confirmationButton(other));
      expect(api.put).toHaveBeenNthCalledWith(2, '/services/6', expect.objectContaining({ price: 55 }));
      await act(async () => rejectOld(new AxiosError('synthetic missing transport response', 'ERR_NETWORK')));
      expect(other.queryByRole('alert')).not.toBeInTheDocument();
      const otherSave = other.getByText('\u0421\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c').closest('button') as HTMLButtonElement;
      expect(otherSave).toBeDisabled();
      await act(async () => resolveOther({ data: { ...otherService, price: 55, price_revision: 2 } } as never));
      expect(within(serviceRow(otherService.name)).getByText('55 UZS')).toBeInTheDocument();
      const reopened = openEditor();
      assertUnknown(reopened, 100);
      expect(api.put).toHaveBeenCalledTimes(2);
      expect(api.post).not.toHaveBeenCalled();
    });

    it('retains manual retry for a definite HTTP conflict response', async () => {
      vi.mocked(api.get).mockResolvedValueOnce({ data: [{ ...syntheticService, price: 100 }] });
      const conflict = new AxiosError('synthetic conflict', 'ERR_BAD_REQUEST', undefined, {}, {
        status: 409, statusText: 'Conflict', data: { detail: 'synthetic definite rejection' }, headers: {},
        config: {} as import('axios').InternalAxiosRequestConfig
      });
      vi.mocked(api.put).mockRejectedValueOnce(conflict).mockResolvedValueOnce({ data: { ...syntheticService, price: 0, price_revision: 2 } });
      await renderCatalog();
      const form = openEditor();
      fireEvent.change(inputIn(form, '\u0426\u0435\u043d\u0430', 'spinbutton'), { target: { value: '0' } });
      const confirmation2 = confirmationButton(form);
      await act(async () => fireEvent.click(confirmation2));
      expect(form.queryByRole('alert')).not.toBeInTheDocument();
      expect(form.getByText('\u0421\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c').closest('button')).toBeEnabled();
      expect(screen.getByText('synthetic definite rejection')).toBeInTheDocument();
      const confirmation3 = confirmationButton(form);
      await act(async () => fireEvent.click(confirmation3));
      expect(api.put).toHaveBeenCalledTimes(2);
      expect(within(serviceRow()).getByText('0 UZS')).toBeInTheDocument();
    });

    it('blocks a monetary edit when a legacy backend has no price revision, but permits sparse nonmonetary editing', async () => {
      vi.mocked(api.get).mockResolvedValueOnce({ data: [{ ...syntheticService, price_revision: undefined }] });
      await renderCatalog();
      const form = openEditor();
      const price = inputIn(form, 'Цена', 'spinbutton');
      fireEvent.change(price, { target: { value: '0' } });
      expect(form.getByRole('alert')).toHaveTextContent('Версия цены не подтверждена');
      const save = form.getByText('Сохранить').closest('button') as HTMLButtonElement;
      expect(save).toBeDisabled();
      fireEvent.submit(save.closest('form') as HTMLFormElement);
      expect(api.put).not.toHaveBeenCalled();
      fireEvent.change(price, { target: { value: '50000' } });
      fireEvent.change(inputIn(form, 'Длительность (мин)', 'spinbutton'), { target: { value: '60' } });
      expect(save).toBeEnabled();
      const confirm = confirmationButton(form);
      await act(async () => fireEvent.click(confirm));
      expect(api.put).toHaveBeenCalledTimes(1);
      const payload = vi.mocked(api.put).mock.calls[0][1];
      expect(payload).not.toHaveProperty('price');
      expect(payload).not.toHaveProperty('currency');
      expect(payload).not.toHaveProperty('expected_price_revision');
    });

    it('does not auto-rebase an open editor when the table refreshes, and requires explicit refresh and reconfirmation', async () => {
      vi.mocked(api.get).mockResolvedValueOnce({ data: [{ ...syntheticService, price: 100 }] });
      vi.mocked(api.put).mockRejectedValueOnce(priceConflict());
      await renderCatalog();
      const form = openEditor();
      const fresh = { ...syntheticService, price: 200, price_revision: 2 };
      let resolveTable!: (value: { data: typeof fresh[] }) => void;
      vi.mocked(api.get).mockImplementation(async (url: string) => {
        if (url === '/services/5') return { data: fresh } as never;
        if (url === '/services' && !resolveTable) return new Promise(resolve => { resolveTable = resolve; }) as never;
        if (url === '/services') return { data: [fresh] } as never;
        if (url === '/services/categories') return { data: syntheticCategories } as never;
        if (url === '/services/admin/doctors') return { data: syntheticDoctors } as never;
        if (url.startsWith('/queues/profiles')) return { data: { profiles: [] } } as never;
        return { data: { data: [] } } as never;
      });
      fireEvent.change(inputIn(form, 'Цена', 'spinbutton'), { target: { value: '25000' } });
      const refreshTable = screen.getByText('Обновить').closest('button') as HTMLButtonElement;
      fireEvent.click(refreshTable);
      expect(inputIn(form, 'Цена', 'spinbutton')).toHaveValue(25000);
      await act(async () => resolveTable({ data: [fresh] }));
      expect(inputIn(form, 'Цена', 'spinbutton')).toHaveValue(25000);
      let confirmation = confirmationButton(form);
      await act(async () => fireEvent.click(confirmation));
      expect(api.put).toHaveBeenNthCalledWith(1, '/services/5', expect.objectContaining({ price: 25000, expected_price_revision: 1 }));
      expect(form.getByRole('alert')).toHaveTextContent('Версия цены не подтверждена');
      expect(form.getByText('Сохранить').closest('button')).toBeDisabled();
      await act(async () => fireEvent.click(form.getByRole('button', { name: 'Обновить данные о цене' })));
      expect(api.put).toHaveBeenCalledTimes(1);
      expect(inputIn(form, 'Цена', 'spinbutton')).toHaveValue(25000);
      expect(form.getByText(/Актуальная цена: 200 UZS/)).toBeInTheDocument();
      confirmation = confirmationButton(form);
      await act(async () => fireEvent.click(confirmation));
      expect(api.put).toHaveBeenNthCalledWith(2, '/services/5', expect.objectContaining({ price: 25000, expected_price_revision: 2 }));
    });

    it('does not transfer a service draft to another row through keyboard navigation during price refresh', async () => {
      const user = userEvent.setup();
      const original = { ...syntheticService, price: 100, price_revision: 1 };
      const otherService = { ...syntheticService, id: 6, name: 'SYNTHETIC other service',
        code: 'K02', service_code: 'K02', price: 300, currency: 'USD', price_revision: 7 };
      const freshA = { ...original, price: 200, price_revision: 2 };
      vi.mocked(api.get).mockResolvedValueOnce({ data: [original, otherService] });
      // Only synthetic mock rejections: capture both request bodies without any writes.
      vi.mocked(api.put).mockRejectedValueOnce(priceConflict(2))
        .mockRejectedValueOnce(new Error('SYNTHETIC capture only'));
      await renderCatalog();
      let resolveA!: (value: { data: typeof freshA }) => void;
      vi.mocked(api.get).mockImplementation(async (url: string) => {
        if (url === '/services/5') return new Promise(resolve => { resolveA = resolve; }) as never;
        if (url === '/services') return { data: [original, otherService] } as never;
        if (url === '/services/categories') return { data: syntheticCategories } as never;
        if (url === '/services/admin/doctors') return { data: syntheticDoctors } as never;
        if (url.startsWith('/queues/profiles')) return { data: { profiles: [] } } as never;
        return { data: { data: [] } } as never;
      });

      // Follow real sequential focus; distinguish a full focus cycle from an
      // arbitrary timeout. No programmatic focus/click through the overlay.
      const seek = async (target: Element, shift = false) => {
        const seen = new Set<Element>();
        for (let i = 0; i < 120; i++) {
          const active = document.activeElement;
          if (active === target) return true;
          if (active && seen.has(active)) return false;
          if (active) seen.add(active);
          await user.tab({ shift });
        }
        throw new Error('Synthetic keyboard traversal exceeded guard before cycling');
      };
      const activate = async (target: Element, shift = false) => {
        expect(await seek(target, shift)).toBe(true);
        expect(target).toHaveFocus();
        await user.keyboard('{Enter}');
      };
      const aForm = openEditor();
      const priceA = inputIn(aForm, 'Цена', 'spinbutton');
      fireEvent.change(priceA, { target: { value: '7' } });
      const firstConfirm = confirmationButton(aForm);
      await act(async () => fireEvent.click(firstConfirm));
      const editB = within(serviceRow(otherService.name)).getByLabelText('Edit service ' + otherService.name, { selector: 'button' });
      expect(api.put).toHaveBeenNthCalledWith(1, '/services/5', expect.objectContaining({
        price: 7, expected_price_revision: 1
      }));
      expect(aForm.getByRole('alert')).toHaveTextContent('Версия цены не подтверждена');
      await user.click(aForm.getByRole('button', { name: 'Обновить данные о цене' }));
      expect(resolveA).toBeTypeOf('function');

      // Reverse Tab from the editor: the last table row is immediately before
      // the overlay. Either background focus is prevented, or switching must
      // initialize a completely new service draft.
      const backgroundReachable = await seek(editB, true);
      if (!backgroundReachable) {
        await activate(aForm.getByText('Отменить').closest('button') as HTMLButtonElement);
        expect(aForm.queryByText('Редактирование услуги')).not.toBeInTheDocument();
        await activate(editB);
      } else {
        expect(editB).toHaveFocus();
        await user.keyboard('{Enter}');
      }
      const bForm = serviceForm('Редактирование услуги');
      await act(async () => resolveA({ data: freshA }));
      expect(within(serviceRow(original.name)).getByText('100 UZS')).toBeInTheDocument();
      expect(api.put).toHaveBeenCalledTimes(1);
      const priceB = inputIn(bForm, 'Цена', 'spinbutton');
      const nameB = inputIn(bForm, 'Название услуги *', 'textbox') as HTMLInputElement;
      const codeB = inputIn(bForm, 'Код услуги (K01, D02...)', 'textbox') as HTMLInputElement;
      const captured = { price: (priceB as HTMLInputElement).value, name: nameB.value, code: codeB.value };
      fireEvent.change(priceB, { target: { value: '8' } });
      expect(priceB).toHaveValue(8);
      const secondConfirm = confirmationButton(bForm);
      await act(async () => fireEvent.click(secondConfirm));
      expect(api.put).toHaveBeenCalledTimes(2);
      expect(api.put).toHaveBeenNthCalledWith(2, '/services/6', expect.objectContaining({
        price: 8, expected_price_revision: 7
      }));
      // These two assertions differentiate correct B ownership from a stale
      // A draft carrying a valid B revision (CAS alone cannot prevent that).
      expect(captured).toEqual({ price: '300', name: otherService.name, code: otherService.code });
      expect(vi.mocked(api.put).mock.calls[1][1]).toEqual(expect.objectContaining({
        name: otherService.name, code: otherService.code, service_code: otherService.service_code
      }));
    });

    it.each(['price', 'currency', 'price_revision', 'id'] as const)(
      'keeps the draft blocked after an invalid price refresh (%s), until a valid explicit retry',
      async (invalidField) => {
        const original = { ...syntheticService, price: 100, currency: 'UZS' };
        const fresh = { ...original, price: 200, currency: 'USD', price_revision: 3 };
        const invalid: Partial<typeof fresh> = { ...fresh, price: 777, currency: 'EUR', price_revision: 9 };
        if (invalidField === 'id') invalid.id = 99;
        else delete invalid[invalidField]; // genuinely absent JSON key, not null/zero
        const detailGet = vi.fn()
          .mockRejectedValue(new Error('unexpected additional synthetic detail GET'))
          .mockResolvedValueOnce({ data: invalid })
          .mockResolvedValueOnce({ data: fresh });
        vi.mocked(api.get).mockResolvedValueOnce({ data: [original] });
        vi.mocked(api.put).mockRejectedValueOnce(priceConflict(2)).mockResolvedValueOnce({
          data: { ...fresh, price: 25000, price_revision: 4 }
        } as never);
        await renderCatalog();

        // Route the detail replies by URL, not global mockResolvedValueOnce:
        // ServiceForm also issues a debounced /services duplicate-code GET.
        vi.mocked(api.get).mockImplementation(async (url: string) => {
          if (url === '/services/5') return detailGet() as never;
          if (url === '/services') return { data: [original] } as never;
          if (url === '/services/categories') return { data: syntheticCategories } as never;
          if (url === '/services/admin/doctors') return { data: syntheticDoctors } as never;
          if (url.startsWith('/queues/profiles')) return { data: { profiles: [] } } as never;
          return { data: { data: [] } } as never;
        });
        const form = openEditor();
        fireEvent.change(inputIn(form, 'Цена', 'spinbutton'), { target: { value: '25000' } });
        const firstConfirm = confirmationButton(form);
        await act(async () => fireEvent.click(firstConfirm));
        expect(api.put).toHaveBeenCalledTimes(1);
        expect(api.put).toHaveBeenNthCalledWith(1, '/services/5', expect.objectContaining({
          price: 25000, expected_price_revision: 1
        }));
        expect(form.getByRole('alert')).toHaveTextContent('Версия цены не подтверждена');
        expect(form.getByRole('alert')).not.toHaveTextContent('Не удалось получить подтверждённую версию цены');
        expect(detailGet).not.toHaveBeenCalled();

        const refresh = () => form.getByRole('button', { name: 'Обновить данные о цене' });
        await act(async () => fireEvent.click(refresh()));
        expect(detailGet).toHaveBeenCalledTimes(1);
        expect(api.get).toHaveBeenCalledWith('/services/5');
        expect(form.getByRole('alert')).toHaveTextContent(
          'Не удалось получить подтверждённую версию цены. Сохранение денежного изменения заблокировано.'
        );
        expect(inputIn(form, 'Цена', 'spinbutton')).toHaveValue(25000);
        expect(form.getByText('UZS').closest('button')).toBeInTheDocument();
        expect(within(serviceRow()).getByText('100 UZS')).toBeInTheDocument();
        const save = form.getByText('Сохранить').closest('button') as HTMLButtonElement;
        expect(save).toBeDisabled();
        expect(refresh()).toBeEnabled();
        fireEvent.submit(save.closest('form') as HTMLFormElement);
        expect(form.queryByRole('dialog')).not.toBeInTheDocument();
        expect(api.put).toHaveBeenCalledTimes(1);
        expect(screen.queryByText('Услуга обновлена')).not.toBeInTheDocument();

        await act(async () => fireEvent.click(refresh()));
        expect(detailGet).toHaveBeenCalledTimes(2);
        expect(api.put).toHaveBeenCalledTimes(1);
        expect(form.queryByText(/Не удалось получить подтверждённую версию цены/)).not.toBeInTheDocument();
        expect(form.getByText(/Актуальная цена: 200 USD/)).toBeInTheDocument();
        expect(inputIn(form, 'Цена', 'spinbutton')).toHaveValue(25000);
        expect(form.getByText('USD').closest('button')).toBeInTheDocument();
        expect(save).toBeEnabled();
        expect(within(serviceRow()).getByText('200 USD')).toBeInTheDocument();
        const secondConfirm = confirmationButton(form);
        expect(api.put).toHaveBeenCalledTimes(1);
        await act(async () => fireEvent.click(secondConfirm));
        expect(api.put).toHaveBeenCalledTimes(2);
        expect(api.put).toHaveBeenNthCalledWith(2, '/services/5', expect.objectContaining({
          price: 25000, expected_price_revision: 3
        }));
        expect(vi.mocked(api.put).mock.calls[1][1]).not.toHaveProperty('currency');
        expect(within(serviceRow()).getByText(`${(25000).toLocaleString()} USD`)).toBeInTheDocument();
      }
    );

    it('ignores a delayed price GET from a cancelled editor while another service refreshes', async () => {
      const original = { ...syntheticService, price: 100 };
      const otherService = { ...syntheticService, id: 6, name: 'SYNTHETIC other service',
        code: 'K02', service_code: 'K02', price: 300 };
      const freshA = { ...original, price: 200, currency: 'EUR', price_revision: 2 };
      const freshB = { ...otherService, price: 400, currency: 'USD', price_revision: 2 };
      vi.mocked(api.get).mockResolvedValueOnce({ data: [original, otherService] });
      const conflictB = new AxiosError('SYNTHETIC stale revision', 'ERR_BAD_REQUEST', undefined, {}, {
        status: 409, statusText: 'Conflict', headers: {},
        config: {} as import('axios').InternalAxiosRequestConfig,
        data: { detail: { code: 'service_price_revision_conflict', service_id: 6, current_price_revision: 2 } }
      });
      vi.mocked(api.put).mockRejectedValueOnce(priceConflict()).mockRejectedValueOnce(conflictB);
      await renderCatalog();
      let resolveA!: (value: { data: typeof freshA }) => void;
      let resolveB!: (value: { data: typeof freshB }) => void;
      vi.mocked(api.get).mockImplementation(async (url: string) => {
        if (url === '/services/5') return new Promise(resolve => { resolveA = resolve; }) as never;
        if (url === '/services/6') return new Promise(resolve => { resolveB = resolve; }) as never;
        if (url === '/services') return { data: [original, otherService] } as never;
        if (url === '/services/categories') return { data: syntheticCategories } as never;
        if (url === '/services/admin/doctors') return { data: syntheticDoctors } as never;
        if (url.startsWith('/queues/profiles')) return { data: { profiles: [] } } as never;
        return { data: { data: [] } } as never;
      });
      const aForm = openEditor();
      fireEvent.change(inputIn(aForm, 'Цена', 'spinbutton'), { target: { value: '25000' } });
      const aConfirm = confirmationButton(aForm);
      await act(async () => fireEvent.click(aConfirm));
      fireEvent.click(aForm.getByRole('button', { name: 'Обновить данные о цене' }));
      expect(resolveA).toBeTypeOf('function');
      cancelEditor(aForm);
      const bForm = openEditor(otherService.name);
      expect(inputIn(bForm, 'Цена', 'spinbutton')).toHaveValue(300);
      fireEvent.change(inputIn(bForm, 'Цена', 'spinbutton'), { target: { value: '35000' } });
      const bConfirm = confirmationButton(bForm);
      await act(async () => fireEvent.click(bConfirm));
      expect(api.put).toHaveBeenNthCalledWith(2, '/services/6', expect.objectContaining({
        price: 35000, expected_price_revision: 1
      }));
      fireEvent.click(bForm.getByRole('button', { name: 'Обновить данные о цене' }));
      expect(resolveB).toBeTypeOf('function');
      const save = bForm.getByText('Сохранить').closest('button') as HTMLButtonElement;
      const refresh = bForm.getByRole('button', { name: 'Обновить данные о цене' });
      expect(refresh).toBeDisabled();
      await act(async () => resolveA({ data: freshA }));
      expect(refresh).toBeDisabled();
      expect(refresh).toHaveAttribute('aria-busy', 'true');
      expect(save).toBeDisabled();
      expect(inputIn(bForm, 'Цена', 'spinbutton')).toHaveValue(35000);
      expect(within(serviceRow()).getByText('100 UZS')).toBeInTheDocument();
      expect(api.put).toHaveBeenCalledTimes(2);

      await act(async () => resolveB({ data: freshB }));
      expect(save).toBeEnabled();
      expect(bForm.getByText(/Актуальная цена: 400 USD/)).toBeInTheDocument();
      expect(inputIn(bForm, 'Цена', 'spinbutton')).toHaveValue(35000);
      expect(api.put).toHaveBeenCalledTimes(2);
      // Cancelling B and reopening A requires a fresh explicit GET; late A did not clear its conflict.
      cancelEditor(bForm);
      const reopenedA = openEditor();
      expect(reopenedA.getByRole('alert')).toHaveTextContent('Версия цены не подтверждена');
      expect(inputIn(reopenedA, 'Цена', 'spinbutton')).toHaveValue(100);
      expect(reopenedA.getByText('Сохранить').closest('button')).toBeDisabled();
      expect(api.put).toHaveBeenCalledTimes(2);
    });

    it('keeps confirmed monetary row values while a cancelled PUT is in flight and reopens without phantom edits', async () => {
      const original = { ...syntheticService, price: 100, currency: 'UZS' };
      vi.mocked(api.get).mockResolvedValueOnce({ data: [original] });
      let rejectOld!: (reason: Error) => void;
      vi.mocked(api.put)
        .mockReturnValueOnce(new Promise((_, reject) => { rejectOld = reject; }))
        .mockResolvedValueOnce({ data: { ...original, duration_minutes: 60 } } as never);
      await renderCatalog();
      const oldForm = openEditor();
      fireEvent.change(inputIn(oldForm, 'Цена', 'spinbutton'), { target: { value: '0' } });
      fireEvent.click(oldForm.getByText('UZS').closest('button') as HTMLButtonElement);
      fireEvent.click(screen.getByRole('option', { name: 'USD' }));
      fireEvent.click(confirmationButton(oldForm));
      expect(api.put).toHaveBeenNthCalledWith(1, '/services/5',
        expect.objectContaining({ price: 0, currency: 'USD', expected_price_revision: 1 }));
      expect(within(serviceRow()).getByText('100 UZS')).toBeInTheDocument();
      cancelEditor(oldForm);
      const nextForm = openEditor();
      expect(inputIn(nextForm, 'Цена', 'spinbutton')).toHaveValue(100);
      expect(nextForm.getByText('UZS').closest('button')).toBeInTheDocument();
      expect(nextForm.getByText('Сохранить').closest('button')).toBeDisabled();
      await act(async () => rejectOld(new Error('synthetic definite rejection')));
      fireEvent.change(inputIn(nextForm, 'Длительность (мин)', 'spinbutton'), { target: { value: '60' } });
      const confirm = confirmationButton(nextForm);
      await act(async () => fireEvent.click(confirm));
      const payload = vi.mocked(api.put).mock.calls[1][1];
      expect(payload).toEqual(expect.objectContaining({ duration_minutes: 60 }));
      expect(payload).not.toHaveProperty('price');
      expect(payload).not.toHaveProperty('currency');
      expect(payload).not.toHaveProperty('expected_price_revision');
      expect(within(serviceRow()).getByText('100 UZS')).toBeInTheDocument();
      expect(api.put).toHaveBeenCalledTimes(2);
    });

    it.each([
      { edit: 'price', freshPrice: 100, freshCurrency: 'USD', draftPrice: 25000, draftCurrency: 'USD' },
      { edit: 'currency', freshPrice: 200, freshCurrency: 'UZS', draftPrice: 200, draftCurrency: 'USD' },
    ])('rebases only untouched monetary fields after an explicit conflict refresh ($edit)', async ({
      edit, freshPrice, freshCurrency, draftPrice, draftCurrency
    }) => {
      vi.mocked(api.get).mockResolvedValueOnce({ data: [{ ...syntheticService, price: 100, currency: 'UZS' }] });
      const fresh = { ...syntheticService, price: freshPrice, currency: freshCurrency, price_revision: 2 };
      vi.mocked(api.put).mockRejectedValueOnce(priceConflict()).mockResolvedValueOnce({
        data: { ...fresh, price: draftPrice, currency: draftCurrency, price_revision: 3 }
      } as never);
      await renderCatalog();
      const form = openEditor();
      if (edit === 'price') {
        fireEvent.change(inputIn(form, 'Цена', 'spinbutton'), { target: { value: '25000' } });
      } else {
        fireEvent.click(form.getByText('UZS').closest('button') as HTMLButtonElement);
        fireEvent.click(screen.getByRole('option', { name: 'USD' }));
      }
      const firstConfirm = confirmationButton(form);
      await act(async () => fireEvent.click(firstConfirm));
      vi.mocked(api.get).mockResolvedValueOnce({ data: fresh } as never);
      await act(async () => fireEvent.click(form.getByRole('button', { name: 'Обновить данные о цене' })));
      expect(api.put).toHaveBeenCalledTimes(1);
      expect(inputIn(form, 'Цена', 'spinbutton')).toHaveValue(draftPrice);
      expect(form.getByText(draftCurrency).closest('button')).toBeInTheDocument();
      const secondConfirm = confirmationButton(form);
      await act(async () => fireEvent.click(secondConfirm));
      const payload = vi.mocked(api.put).mock.calls[1][1];
      expect(payload).toEqual(expect.objectContaining({ expected_price_revision: 2 }));
      expect(payload).toEqual(expect.objectContaining(edit === 'price' ? { price: draftPrice } : { currency: draftCurrency }));
      expect(payload).not.toHaveProperty(edit === 'price' ? 'currency' : 'price');
      expect(api.put).toHaveBeenCalledTimes(2);
    });

    it('does not claim success if a monetary PUT reply lacks the revision contract', async () => {
      vi.mocked(api.get).mockResolvedValueOnce({ data: [{ ...syntheticService, price: 100 }] });
      vi.mocked(api.put).mockResolvedValueOnce({ data: { ...syntheticService, price: 0, price_revision: undefined } } as never);
      await renderCatalog();
      const form = openEditor();
      fireEvent.change(inputIn(form, 'Цена', 'spinbutton'), { target: { value: '0' } });
      const confirm = confirmationButton(form);
      await act(async () => fireEvent.click(confirm));
      assertUnknown(form, 0);
      expect(screen.queryByText('Услуга обновлена')).not.toBeInTheDocument();
      expect(api.put).toHaveBeenCalledTimes(1);
    });

    it('sends only the changed currency and its original price revision', async () => {
      await renderCatalog();
      const form = openEditor();
      fireEvent.click(form.getByText('UZS').closest('button') as HTMLButtonElement);
      fireEvent.click(screen.getByRole('option', { name: 'USD' }));
      const confirm = confirmationButton(form);
      await act(async () => fireEvent.click(confirm));
      expect(api.put).toHaveBeenCalledWith('/services/5', expect.objectContaining({ currency: 'USD', expected_price_revision: 1 }));
      expect(vi.mocked(api.put).mock.calls[0][1]).not.toHaveProperty('price');
    });

    it('freezes basic inputs and closes a pre-opened select while saving, then restores them on rejection', async () => {
      vi.mocked(api.get).mockResolvedValueOnce({ data: [{ ...syntheticService, price: 100 }] });
      let rejectSave!: (reason: Error) => void;
      vi.mocked(api.put).mockReturnValueOnce(new Promise((_, reject) => { rejectSave = reject; }));
      await renderCatalog();
      const form = openEditor();
      const price = inputIn(form, '\u0426\u0435\u043d\u0430', 'spinbutton');
      fireEvent.change(price, { target: { value: '0' } });
      const currency = form.getByText('UZS').closest('button') as HTMLButtonElement;
      fireEvent.click(currency);
      const listbox = document.querySelector('[role=listbox]');
      expect(listbox).not.toBeNull();
      const oldOption = within(listbox as HTMLElement).getByRole('option', { name: 'USD' });
      const confirmation = confirmationButton(form);
      fireEvent.click(confirmation);
      expect(api.put).toHaveBeenCalledTimes(1);
      expect(api.put).toHaveBeenCalledWith('/services/5', expect.objectContaining({ price: 0, expected_price_revision: 1 }));
      expect(vi.mocked(api.put).mock.calls[0][1]).not.toHaveProperty('currency');
      expect(price).toBeDisabled();
      const nativeForm = price.closest('form') as HTMLFormElement;
      const basicInputs = Array.from(nativeForm.querySelectorAll('input'));
      expect(basicInputs).toHaveLength(4);
      basicInputs.forEach((input) => expect(input).toBeDisabled());
      const selectors = Array.from(nativeForm.querySelectorAll('button[aria-haspopup=listbox]'));
      expect(selectors).toHaveLength(3);
      selectors.forEach((button) => expect(button).toBeDisabled());
      expect(document.querySelector('[role=listbox]')).not.toBeInTheDocument();
      fireEvent.click(oldOption);
      fireEvent.keyDown(oldOption, { key: 'Enter' });
      fireEvent.change(price, { target: { value: '25' } });

      await act(async () => rejectSave(new Error('synthetic pending save rejected')));
      expect(inputIn(form, '\u0426\u0435\u043d\u0430', 'spinbutton')).toBeEnabled();
      expect(inputIn(form, '\u0426\u0435\u043d\u0430', 'spinbutton')).toHaveValue(0);
      expect(form.getByText('UZS').closest('button')).toBeEnabled();
      expect(api.put).toHaveBeenCalledTimes(1);
    });

    it('freezes option toggles and queue selection while saving, leaving explicit cancel available', async () => {
      vi.mocked(api.get).mockResolvedValueOnce({ data: [{ ...syntheticService, price: 100 }] });
      let resolveSave!: (value: Awaited<ReturnType<typeof api.put>>) => void;
      vi.mocked(api.put).mockReturnValueOnce(new Promise((resolve) => { resolveSave = resolve; }));
      await renderCatalog();
      const form = openEditor();
      fireEvent.change(inputIn(form, '\u0426\u0435\u043d\u0430', 'spinbutton'), { target: { value: '0' } });
      fireEvent.click(confirmationButton(form));
      formAction(form, '\u041e\u043f\u0446\u0438\u0438');
      const options = form.getAllByRole('checkbox');
      expect(options).toHaveLength(4);
      const initial = options.map((option) => option.getAttribute('aria-checked'));
      options.forEach((option) => {
        expect(option).toHaveAttribute('aria-disabled', 'true');
        expect(option).toHaveAttribute('tabindex', '-1');
        fireEvent.click(option);
        fireEvent.keyDown(option, { key: ' ' });
        fireEvent.keyDown(option, { key: 'Enter' });
      });
      expect(options.map((option) => option.getAttribute('aria-checked'))).toEqual(initial);
      formAction(form, '\u041e\u0447\u0435\u0440\u0435\u0434\u044c');
      const queue = form.getAllByRole('button').filter((button) => button.getAttribute('aria-haspopup') === 'listbox');
      expect(queue).toHaveLength(1);
      expect(queue[0]).toBeDisabled();
      expect(form.getByText('\u041e\u0442\u043c\u0435\u043d\u0438\u0442\u044c').closest('button')).toBeEnabled();
      cancelEditor(form);
      await act(async () => resolveSave({ data: { ...syntheticService, price: 0, price_revision: 2 } } as never));
      expect(api.put).toHaveBeenCalledTimes(1);
    });

    it('blocks repeated native submits for direct service creation and allows explicit retry after rejection', async () => {
      let rejectCreate!: (reason: Error) => void;
      vi.mocked(api.post)
        .mockReturnValueOnce(new Promise((_, reject) => { rejectCreate = reject; }))
        .mockResolvedValueOnce({ data: { ...syntheticService, id: 9, price: 0 } });
      await renderCatalog();
      const form = openNewDraft();
      const name = inputIn(form, '\u041d\u0430\u0437\u0432\u0430\u043d\u0438\u0435 \u0443\u0441\u043b\u0443\u0433\u0438 *', 'textbox');
      const price = inputIn(form, '\u0426\u0435\u043d\u0430', 'spinbutton');
      fireEvent.change(name, { target: { value: 'Synthetic draft' } });
      fireEvent.change(price, { target: { value: '0' } });
      const nativeForm = name.closest('form') as HTMLFormElement;
      const save = form.getByText('\u0421\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c').closest('button') as HTMLButtonElement;
      fireEvent.submit(nativeForm);
      fireEvent.submit(nativeForm);
      fireEvent.click(save);
      expect(api.post).toHaveBeenCalledTimes(1);
      expect(api.post).toHaveBeenCalledWith('/services', expect.objectContaining({ price: 0, name: 'Synthetic draft' }));
      expect(save).toBeDisabled();
      await act(async () => rejectCreate(new Error('synthetic create rejected')));
      expect(save).toBeEnabled();
      expect(price).toHaveValue(0);
      expect(name).toHaveValue('Synthetic draft');
      await act(async () => fireEvent.submit(nativeForm));
      expect(api.post).toHaveBeenCalledTimes(2);
      expect(api.post).toHaveBeenNthCalledWith(2, '/services', expect.objectContaining({ price: 0, name: 'Synthetic draft' }));
      expect(api.put).not.toHaveBeenCalled();
    });
    it('preserves entered zero when a mocked save fails and sends zero on explicit retry', async () => {
      vi.mocked(api.get).mockResolvedValueOnce({ data: [{ ...syntheticService, price: 100 }] });
      vi.mocked(api.put).mockRejectedValueOnce(new Error('synthetic network unavailable'))
        .mockResolvedValueOnce({ data: { ...syntheticService, price: 0, price_revision: 2 } });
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
          expected_price_revision: 1,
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
    vi.mocked(api.put).mockResolvedValueOnce({ data: { ...syntheticService, price, duration_minutes: 60 } } as never);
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
        expect.objectContaining({ duration_minutes: 60 })
      );
    });
    const payload = vi.mocked(api.put).mock.calls[0][1];
    expect(payload).not.toHaveProperty('price');
    expect(payload).not.toHaveProperty('currency');
    expect(payload).not.toHaveProperty('expected_price_revision');
    expect(screen.getByText(display)).toBeInTheDocument();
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
