import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@/contexts/ThemeContext';
import i18n from '@/i18n';
import { api } from '../../../api/client';
import AdminFinanceOverview from '../AdminFinanceOverview';

vi.mock('../../../api/client', () => {
  const client = { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() };
  return { api: client, default: client };
});
vi.mock('../../../hooks/useDoctors', () => ({ default: () => ({ doctors: [], allDoctors: [] }) }));
vi.mock('../../../hooks/usePatients', () => ({ default: () => ({ patients: [] }) }));
vi.mock('../FinanceModal', () => ({ default: () => null }));

async function choose(current: string, next: string) {
  fireEvent.click(screen.getByRole('button', { name: current }));
  fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: next }));
}

describe('Admin finance actual hook and Select filter contract', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('ru');
    localStorage.clear();
    vi.clearAllMocks();
    vi.mocked(api.get).mockResolvedValue({ data: [
      { id: 1001, type: 'income', amount: 100, category: 'Консультация врача', description: 'Synthetic income row', status: 'completed', transaction_date: new Date().toISOString() },
      { id: 1002, type: 'expense', amount: 50, category: 'Медикаменты', description: 'Synthetic expense row', status: 'pending', transaction_date: '2000-01-01T12:00:00Z' },
    ] } as never);
  });

  it.each([
    ['Все типы', 'Доходы'],
    ['Все категории', 'Консультация врача'],
    ['Все время', 'Сегодня'],
    ['Все статусы', 'Завершена'],
  ])('selects %s → %s and resets to both original rows without writes', async (all, selected) => {
    render(<ThemeProvider><AdminFinanceOverview /></ThemeProvider>);
    expect(await screen.findByText('Synthetic income row')).toBeInTheDocument();
    expect(screen.getByText('Synthetic expense row')).toBeInTheDocument();
    await choose(all, selected);
    expect(screen.getByText('Synthetic income row')).toBeInTheDocument();
    expect(screen.queryByText('Synthetic expense row')).not.toBeInTheDocument();
    await choose(selected, all);
    expect(screen.getByText('Synthetic income row')).toBeInTheDocument();
    expect(screen.getByText('Synthetic expense row')).toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();
    expect(api.delete).not.toHaveBeenCalled();
  });
});
