import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ThemeProvider } from '@/contexts/ThemeContext';
import ServiceCatalog from '../ServiceCatalog';
import { api } from '@/api/client';

// RQ-06.c — SYNTHETIC/DEV-DEMO fixtures only: service/category/department values
// are synthetic domain identifiers ("Синтетический …"), no PHI/PII values anywhere.
const syntheticCategories = [
  { id: 3, name_ru: 'Синтетическая категория', specialty: 'cardiology' },
  { id: 4, name_ru: 'Синтетическая категория Б', specialty: 'dermatology' }
];

const syntheticServices = [
  {
    id: 1,
    name: 'Синтетическая услуга А',
    category_id: 3,
    department_key: 'cardio_dept',
    active: true
  },
  {
    id: 2,
    name: 'Синтетическая услуга Б',
    category_id: 4,
    department_key: 'derma_dept',
    active: true
  }
];

const syntheticDepartments = [
  { key: 'cardio_dept', name_ru: 'Синтетическое отделение А' },
  { key: 'derma_dept', name_ru: 'Синтетическое отделение Б' }
];

vi.mock('../../../api/client', () => {
  const apiMock = {
    get: vi.fn((url: string) => {
      if (url === '/services') {
        return Promise.resolve({ data: syntheticServices });
      }

      if (url === '/services/categories') {
        return Promise.resolve({ data: syntheticCategories });
      }

      if (url === '/services/admin/doctors') {
        return Promise.resolve({ data: [] });
      }

      if (url === '/admin/departments') {
        return Promise.resolve({ data: { data: syntheticDepartments } });
      }

      if (url.startsWith('/queues/profiles')) {
        return Promise.resolve({ data: { profiles: [] } });
      }

      return Promise.resolve({ data: [] });
    }),
    post: vi.fn(),
    put: vi.fn(),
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
  render(
    <ThemeProvider>
      <ServiceCatalog />
    </ThemeProvider>
  );

  await waitFor(() => {
    expect(api.get).toHaveBeenCalledTimes(5);
  });

  await new Promise((resolve) => setTimeout(resolve, 300));

  // Both synthetic services are listed while every filter is on "all".
  expect(screen.getByText('Синтетическая услуга А')).toBeInTheDocument();
  expect(screen.getByText('Синтетическая услуга Б')).toBeInTheDocument();
};

const pickFilterOption = async (
  user: ReturnType<typeof userEvent.setup>,
  triggerName: string | RegExp,
  optionName: string | RegExp
) => {
  await user.click(screen.getByRole('button', { name: triggerName }));

  await waitFor(() => {
    expect(screen.getByRole('listbox')).toBeInTheDocument();
  });

  await user.click(screen.getByRole('option', { name: optionName }));
};

describe('ServiceCatalog list filters deliver real values (RQ-06.c)', () => {
  it('specialty filter keeps only matching services (not [object Object] empty list)', async () => {
    const user = userEvent.setup();
    await renderCatalog();

    await pickFilterOption(user, 'Все специальности', 'Кардиология');

    // Selected value must reach the filter state as a real specialty string,
    // so the cardiology service stays and the other one is filtered out.
    expect(screen.getByText('Синтетическая услуга А')).toBeInTheDocument();
    expect(screen.queryByText('Синтетическая услуга Б')).not.toBeInTheDocument();
  });

  it('category filter keeps only matching services (not [object Object] empty list)', async () => {
    const user = userEvent.setup();
    await renderCatalog();

    await pickFilterOption(user, 'Все категории', 'Синтетическая категория');

    expect(screen.getByText('Синтетическая услуга А')).toBeInTheDocument();
    expect(screen.queryByText('Синтетическая услуга Б')).not.toBeInTheDocument();
  });

  it('department filter keeps only matching services (not [object Object] empty list)', async () => {
    const user = userEvent.setup();
    await renderCatalog();

    await pickFilterOption(user, 'Все отделения', 'Синтетическое отделение А');

    expect(screen.getByText('Синтетическая услуга А')).toBeInTheDocument();
    expect(screen.queryByText('Синтетическая услуга Б')).not.toBeInTheDocument();
  });

  it('returns the full list when the specialty filter is reset to "all"', async () => {
    const user = userEvent.setup();
    await renderCatalog();

    await pickFilterOption(user, 'Все специальности', 'Кардиология');
    expect(screen.queryByText('Синтетическая услуга Б')).not.toBeInTheDocument();

    await pickFilterOption(user, 'Кардиология', 'Все специальности');

    expect(screen.getByText('Синтетическая услуга А')).toBeInTheDocument();
    expect(screen.getByText('Синтетическая услуга Б')).toBeInTheDocument();
  });

  it('selects exactly the visible services and preserves the hidden selection when clearing them', async () => {
    const user = userEvent.setup();
    await renderCatalog();

    const header = () => screen.getByRole('checkbox', { name: 'Select all filtered services' });
    const rowA = () => screen.getByRole('checkbox', { name: 'Select service Синтетическая услуга А' });
    const rowB = () => screen.getByRole('checkbox', { name: 'Select service Синтетическая услуга Б' });

    await user.click(rowA());
    expect(rowA()).toHaveAttribute('aria-checked', 'true');
    expect(header()).toHaveAttribute('aria-checked', 'false');

    // One hidden selection and one visible row must not look like a full selection.
    await pickFilterOption(user, 'Все специальности', 'Дерматология');
    expect(screen.queryByRole('checkbox', { name: 'Select service Синтетическая услуга А' })).not.toBeInTheDocument();
    expect(rowB()).toHaveAttribute('aria-checked', 'false');
    expect(header()).toHaveAttribute('aria-checked', 'false');
    await user.click(header());
    expect(rowB()).toHaveAttribute('aria-checked', 'true');
    expect(header()).toHaveAttribute('aria-checked', 'true');

    // Restore all and confirm both exact IDs remain selected.
    await pickFilterOption(user, 'Дерматология', 'Все специальности');
    expect(rowA()).toHaveAttribute('aria-checked', 'true');
    expect(rowB()).toHaveAttribute('aria-checked', 'true');
    expect(header()).toHaveAttribute('aria-checked', 'true');

    // Clearing only the filtered row leaves the hidden selection untouched.
    await pickFilterOption(user, 'Все специальности', 'Дерматология');
    expect(header()).toHaveAttribute('aria-checked', 'true');
    header().focus();
    await user.keyboard(' ');
    expect(rowB()).toHaveAttribute('aria-checked', 'false');
    expect(header()).toHaveAttribute('aria-checked', 'false');
    await pickFilterOption(user, 'Дерматология', 'Все специальности');
    expect(rowA()).toHaveAttribute('aria-checked', 'true');
    expect(rowB()).toHaveAttribute('aria-checked', 'false');
    expect(header()).toHaveAttribute('aria-checked', 'false');
    expect(api.post).not.toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();
    expect(api.delete).not.toHaveBeenCalled();
  });

  it('shows how many selected services are hidden by the current filter', async () => {
    const user = userEvent.setup();
    await renderCatalog();
    await user.click(screen.getByRole('checkbox', { name: 'Select service Синтетическая услуга А' }));
    expect(screen.getByRole('button', { name: 'Редактировать (1)' })).toBeInTheDocument();
    expect(screen.queryByText('Скрыто фильтром: 1', { exact: false })).not.toBeInTheDocument();

    await pickFilterOption(user, 'Все специальности', 'Дерматология');
    expect(screen.getByRole('button', { name: /Редактировать \(1\).*Скрыто фильтром: 1/ })).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: 'Select all filtered services' }));
    expect(screen.getByRole('button', { name: /Редактировать \(2\).*Скрыто фильтром: 1/ })).toBeInTheDocument();

    await pickFilterOption(user, 'Дерматология', 'Все специальности');
    expect(screen.getByRole('button', { name: 'Редактировать (2)' })).toBeInTheDocument();
    expect(screen.queryByText('Скрыто фильтром: 1', { exact: false })).not.toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();
  });

  it('counts only services still present after refresh, preserving selections if they return', async () => {
    const user = userEvent.setup();
    await renderCatalog();
    const editButton = (count: number) => screen.getByRole('button', { name: `Редактировать (${count})` });

    await user.click(screen.getByRole('checkbox', { name: 'Select all filtered services' }));
    expect(editButton(2)).toBeInTheDocument();

    const refresh = async (rows: typeof syntheticServices) => {
      vi.mocked(api.get).mockResolvedValueOnce({ data: rows } as never);
      await user.click(screen.getByRole('button', { name: 'Обновить' }));
      await screen.findByRole('button', { name: 'Обновить' });
    };

    // A is missing, not merely hidden by an active filter. B remains selected.
    await refresh([syntheticServices[1]]);
    await waitFor(() => expect(editButton(1)).toBeInTheDocument());
    expect(screen.queryByText('Синтетическая услуга А')).not.toBeInTheDocument();
    expect(screen.queryByText(/Скрыто фильтром:/)).not.toBeInTheDocument();
    await user.click(editButton(1));
    expect(screen.getByText('Выбрано услуг: 1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Обновить 1 услуг' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Отменить' }));

    // None of the selected services are actionable: no empty batch can be opened.
    await refresh([]);
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'Select service Синтетическая услуга Б' })).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /Редактировать \(\d+\)/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/Скрыто фильтром:/)).not.toBeInTheDocument();

    // Refresh does not rewrite the underlying Set; returning services remain selected.
    await refresh(syntheticServices);
    await waitFor(() => expect(editButton(2)).toBeInTheDocument());
    expect(screen.getByRole('checkbox', { name: 'Select service Синтетическая услуга А' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('checkbox', { name: 'Select service Синтетическая услуга Б' })).toHaveAttribute('aria-checked', 'true');
    expect(api.post).not.toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();
    expect(api.delete).not.toHaveBeenCalled();
  });
});
