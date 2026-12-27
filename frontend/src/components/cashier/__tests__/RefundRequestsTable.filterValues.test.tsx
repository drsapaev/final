import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import RefundRequestsTable from '../RefundRequestsTable';

const apiMocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../../api/client', () => ({ api: apiMocks }));

const statuses = [
  ['pending', 'Ожидают'], ['approved', 'Одобренные'],
  ['completed', 'Завершённые'], ['rejected', 'Отклонённые'],
] as const;
const allRows = statuses.map(([status], idx) => ({
  id: 500 + idx, patient_name: `Synthetic-${status}`, refund_amount: 100,
  status, available_actions: [],
}));
const choose = (option: string) => {
  fireEvent.click(screen.getByRole('button', { name: 'Фильтр заявок на возврат' }));
  fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: option }));
};

describe('RefundRequestsTable filter values through real read-only hook', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('ru');
    vi.clearAllMocks();
    apiMocks.get.mockImplementation(async (_path, { params }) => ({
      data: params.status_filter ? allRows.filter(row => row.status === params.status_filter) : allRows,
    }));
  });

  it.each(statuses)('requests status %s and resets to unfiltered list without a process command', async (status, label) => {
    render(<RefundRequestsTable />);
    await waitFor(() => expect(apiMocks.get).toHaveBeenCalledWith('/force-majeure/refund-requests', { params: {} }));
    await screen.findByText('Synthetic-pending');
    choose(label);
    await waitFor(() => expect(apiMocks.get).toHaveBeenLastCalledWith('/force-majeure/refund-requests', { params: { status_filter: status } }));
    expect(await screen.findByText(`Synthetic-${status}`)).toBeInTheDocument();
    for (const [other] of statuses) {
      if (other !== status) expect(screen.queryByText(`Synthetic-${other}`)).not.toBeInTheDocument();
    }
    choose('Все');
    await waitFor(() => expect(apiMocks.get).toHaveBeenLastCalledWith('/force-majeure/refund-requests', { params: {} }));
    for (const [other] of statuses) expect(await screen.findByText(`Synthetic-${other}`)).toBeInTheDocument();
    expect(apiMocks.post).not.toHaveBeenCalled();
  });
});
