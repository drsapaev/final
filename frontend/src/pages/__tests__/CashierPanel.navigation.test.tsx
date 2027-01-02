import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { ThemeProvider } from '@/contexts/ThemeContext';
import CashierPanel from '../CashierPanel';
import { DATE_PRESETS } from '../cashier/cashierPaymentContracts';

const exportPayments = vi.fn();
vi.mock('../../hooks/useClinicDay', () => ({
  useClinicDay: () => ({ day: DATE_PRESETS[0].getRange().to, timezone: 'Asia/Tashkent', ready: true }),
}));
vi.mock('../../hooks/usePayments', () => ({ usePayments: () => ({ exportPayments }) }));
vi.mock('../cashier/useCashierSessionWarning', () => ({ useCashierSessionWarning: () => ({}) }));
vi.mock('../cashier/useCashierWorklistData', () => ({
  useCashierWorklistData: () => ({
    payments: [], appointments: [], pendingTotalItems: 32, totalItems: 41,
    setCurrentPage: vi.fn(), setPendingPage: vi.fn(), getDateParams: () => ({}),
  }),
}));
vi.mock('../cashier/views/CashierDialogsLayer', () => ({ default: () => null }));
vi.mock('../cashier/views/CashierPendingTable', () => ({ default: () => null }));
vi.mock('../cashier/views/CashierHistoryTable', () => ({ default: () => null }));
vi.mock('../../components/cashier/RefundRequestsTable', () => ({ default: () => <div>Refund requests</div> }));

beforeEach(async () => {
  await i18n.changeLanguage('ru');
  render(<MemoryRouter><ThemeProvider><CashierPanel /></ThemeProvider></MemoryRouter>);
});

it('keeps the worklist controls out of refunds and restores search when returning', () => {
  const pending = screen.getByRole('tab', { name: /Ожидающие оплаты.*32/ });
  const history = screen.getByRole('tab', { name: /История платежей.*41/ });
  const refunds = screen.getByRole('tab', { name: /Возвраты/ });
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'patient:123' } });
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  fireEvent.keyDown(pending, { key: 'ArrowRight' });
  expect(history).toHaveFocus();
  expect(history).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('combobox')).toBeVisible();
  fireEvent.keyDown(history, { key: 'End' });
  expect(refunds).toHaveFocus();
  expect(screen.getByText('Refund requests')).toBeVisible();
  expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
  expect(screen.queryByText('Экспорт')).not.toBeInTheDocument();
  fireEvent.keyDown(document, { key: 'e', ctrlKey: true });
  expect(exportPayments).not.toHaveBeenCalled();
  fireEvent.keyDown(refunds, { key: 'Home' });
  expect(screen.getByRole('searchbox')).toHaveValue('patient:123');
});

it.each([['Неделя', 'week'], ['Месяц', 'month']])('applies both bounds for %s, then restores single-day tools', (label, id) => {
  const dates = () => Array.from(document.querySelectorAll<HTMLInputElement>('input[type="date"]'), input => input.value);
  const { from, to } = DATE_PRESETS.find(item => item.id === id)!.getRange();
  fireEvent.click(screen.getByRole('button', { name: label }));
  expect(dates()).toEqual([from, to]);
  expect(screen.queryByText('Аналитика')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Сегодня' }));
  expect(dates()).toEqual([to]);
  expect(screen.getByText('Аналитика')).toBeVisible();
});
