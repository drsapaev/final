/**
 * Round-2 review P2 (PR 3455): the DepartmentManagement create form must
 * mirror the server-side DepartmentCreate.key contract — lowercase latin
 * identifier `^[a-z][a-z0-9_]*$`, min 1 char (a single letter is a valid
 * key — round-5 review P2), max 50 chars — so a value the UI presents
 * as valid always survives the API boundary (instead of a post-submit 422
 * with no inline format guidance).
 *
 * The update path deliberately does NOT enforce the pattern: the server
 * update schema has no key field (immutable server-side), and legacy keys
 * created before the unified contract must stay savable.
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@/contexts/ThemeContext';
import DepartmentManagement from '../DepartmentManagement';
import { parseDepartmentLaunch } from '../clinicWizardPresets';
import { api } from '@/api/client';
import { toast } from 'react-toastify';

vi.mock('@/api/client', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock('react-toastify', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

const mockedGet = vi.mocked(api.get);
const mockedPost = vi.mocked(api.post);
const mockedToastError = vi.mocked(toast.error);

const departmentsFixture = [
  {
    id: 1,
    key: 'cardiology',
    name_ru: 'Кардиология SYNTH',
    name_uz: 'Kardiologiya SYNTH',
    active: true,
    display_order: 1,
    color: '#ffffff',
    icon: '🏥',
    description: '',
    stats: {},
    integrations: {},
  },
  {
    id: 2,
    key: 'dermatology',
    name_ru: 'Дерматология SYNTH',
    name_uz: 'Dermatologiya SYNTH',
    active: false,
    display_order: 2,
    color: '#ffffff',
    icon: '🏥',
    description: '',
    stats: {},
    integrations: {},
  },
];

const renderPanel = () =>
  render(
    <ThemeProvider>
      <DepartmentManagement />
    </ThemeProvider>,
  );

const openAddForm = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(
    await screen.findByRole('button', { name: 'Добавить отделение' }),
  );
};

/** Fill the create form so the KEY is the only field under test. */
const fillCreateForm = async (
  user: ReturnType<typeof userEvent.setup>,
  key: string,
) => {
  await user.type(
    screen.getByPlaceholderText('Название (русский)'),
    'Синтетика',
  );
  await user.type(
    screen.getByPlaceholderText('Ключ (например, cardio)'),
    key,
  );
};

describe('DepartmentManagement create-form key contract (rounds 2 and 5 review P2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedGet.mockImplementation(async (url: string) => {
      if (String(url).startsWith('/admin/departments/overview')) {
        return { data: { data: { departments: [], totals: {} } } } as never;
      }
      if (String(url).startsWith('/admin/departments')) {
        return { data: { data: departmentsFixture, count: 2 } } as never;
      }
      return { data: {} } as never;
    });
    mockedPost.mockResolvedValue({ data: { success: true } } as never);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['cardio-2', 'hyphen'],
    ['Cardio', 'uppercase letter'],
    ['2cardio', 'leading digit'],
    ['cardio lab', 'embedded space'],
    ['c'.repeat(51), 'over the 50-char limit'],
  ])(
    'rejects key "%s" (%s) inline and never calls the API',
    async (key: string) => {
      const user = userEvent.setup();
      renderPanel();
      await openAddForm(user);
      await fillCreateForm(user, key);
      await user.click(screen.getByRole('button', { name: 'Сохранить' }));

      // Inline format guidance (the round-2 P2 ask), not a post-submit 422.
      expect(
        await screen.findByText(/только строчные латинские буквы/),
      ).toBeInTheDocument();
      expect(mockedPost).not.toHaveBeenCalled();
      expect(mockedToastError).toHaveBeenCalledWith('Исправьте ошибки в форме');
    },
  );


  it.each([
    ['xray', 'Рентген', 'Кабинет с общей очередью', ''],
    ['ent', 'ЛОР', 'Консультация врача', 'Консультация врача · ЛОР'],
  ])('starts an editable %s draft without creating records', async (key, name, kind, service) => {
    const { preset } = parseDepartmentLaunch('?clinicTab=departments&firstService=' + key);
    render(<ThemeProvider><DepartmentManagement preset={preset} /></ThemeProvider>);
    expect(await screen.findByPlaceholderText('Название (русский)')).toHaveValue(name);
    expect(screen.getByPlaceholderText('Ключ (например, cardio)')).toHaveValue(key);
    expect(screen.getByLabelText('Кто оказывает услугу')).toHaveTextContent(kind);
    expect(screen.getByLabelText('Название услуги')).toHaveValue(service);
    expect(screen.getByLabelText('Тег направления')).toHaveAttribute('placeholder', key);
    expect(screen.getByLabelText(/Цена услуги/)).toHaveValue(null);
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it('asks for the service owner and sends exactly one department request with the service', async () => {
    const user = userEvent.setup();
    renderPanel();
    await openAddForm(user);
    await fillCreateForm(user, 'syn_room');
    await user.click(screen.getByRole('checkbox', { name: /Указать свою услугу/ }));
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Выберите исполнителя');
    expect(mockedPost).not.toHaveBeenCalled();
    await user.click(screen.getByLabelText('Кто оказывает услугу'));
    await user.click(await screen.findByText('Кабинет с общей очередью'));
    await user.type(screen.getByLabelText('Название услуги'), 'SYNTHETIC exam');
    await user.click(screen.getByLabelText('Категория услуги'));
    await user.click(await screen.findByText('Процедуры (O)'));
    await user.type(screen.getByLabelText('Код услуги'), 'syn_exam');
    await user.type(screen.getByLabelText(/Цена услуги/), '18000.25');
    await user.type(screen.getByLabelText('Тег направления'), 'syn_exam');
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(mockedPost).toHaveBeenCalledTimes(1));
    expect(mockedPost).toHaveBeenCalledWith('/admin/departments', expect.objectContaining({
      key: 'syn_room',
      integration: {
        service_kind: 'resource', queue_tag: 'syn_exam', service_name: 'SYNTHETIC exam',
        service_code: 'SYN_EXAM', service_category_code: 'O', service_price: 18000.25,
        service_currency: 'UZS',
      },
    }));
  });

  it('omits the custom fields after opting out', async () => {
    const user = userEvent.setup();
    renderPanel();
    await openAddForm(user);
    await fillCreateForm(user, 'syn_legacy');
    const toggle = screen.getByRole('checkbox', { name: /Указать свою услугу/ });
    await user.click(toggle);
    await user.type(screen.getByLabelText('Название услуги'), 'SYNTHETIC exam');
    await user.click(toggle);
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(mockedPost).toHaveBeenCalledTimes(1));
    expect(mockedPost).toHaveBeenCalledWith('/admin/departments',
      expect.objectContaining({ integration: { service_currency: 'UZS' } }));
  });

  it('accepts a contract-conforming key and submits it to the API', async () => {
    const user = userEvent.setup();
    const { container } = renderPanel();
    await openAddForm(user);
    const colorInput = container.querySelector<HTMLInputElement>('input[type="color"]');
    expect(colorInput?.value).toBe('#007aff');
    await fillCreateForm(user, 'cardio_lab2');
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));

    await waitFor(() => expect(mockedPost).toHaveBeenCalledTimes(1));
    expect(mockedPost.mock.calls[0][0]).toBe('/admin/departments');
    expect(mockedPost.mock.calls[0][1]).toMatchObject({
      key: 'cardio_lab2',
      color: '#007aff',
    });
  });

  it('uses a valid color fallback when editing a department with no stored color', async () => {
    const user = userEvent.setup();
    mockedGet.mockImplementation(async (url: string) => {
      if (String(url).startsWith('/admin/departments/overview')) {
        return { data: { data: { departments: [], totals: {} } } } as never;
      }
      if (String(url).startsWith('/admin/departments')) {
        return {
          data: {
            data: departmentsFixture.map((department) =>
              department.id === 2 ? { ...department, color: null } : department,
            ),
            count: 2,
          },
        } as never;
      }
      return { data: {} } as never;
    });

    const { container } = renderPanel();
    await user.click(
      await screen.findByRole('button', {
        name: 'Edit department Дерматология SYNTH',
      }),
    );

    const colorInput = container.querySelector<HTMLInputElement>('input[type="color"]');
    expect(colorInput?.value).toBe('#007aff');
  });

  it('accepts a single-character key — the server contract is min_length=1 (round-5 review P2)', async () => {
    // The form used to require 2 characters and blocked a value the
    // server accepts (e.g. `a`) before the API call — the mirror must
    // follow the server's min_length=1, not a stricter local guess.
    const user = userEvent.setup();
    renderPanel();
    await openAddForm(user);
    await fillCreateForm(user, 'a');
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));

    await waitFor(() => expect(mockedPost).toHaveBeenCalledTimes(1));
    expect(mockedPost.mock.calls[0][0]).toBe('/admin/departments');
    expect(mockedPost.mock.calls[0][1]).toMatchObject({ key: 'a' });
    expect(mockedToastError).not.toHaveBeenCalled();
  });

  it('still rejects an empty key inline and never calls the API (round-5 review P2)', async () => {
    // Behavior-preservation leg: whitespace-only was rejected before the
    // min-length change and must stay rejected — only the required
    // message is shown, never the pattern message, and no API call.
    const user = userEvent.setup();
    renderPanel();
    await openAddForm(user);
    await fillCreateForm(user, ' ');
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));

    expect(
      await screen.findByText(/Ключ обязателен/),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/только строчные латинские буквы/),
    ).not.toBeInTheDocument();
    expect(mockedPost).not.toHaveBeenCalled();
    expect(mockedToastError).toHaveBeenCalledWith('Исправьте ошибки в форме');
  });
});
