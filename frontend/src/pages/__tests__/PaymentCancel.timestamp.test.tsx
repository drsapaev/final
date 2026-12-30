import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { ThemeProvider } from '../../contexts/ThemeContext';
import PaymentCancel from '../PaymentCancel';

vi.mock('../../api/client', () => ({
  default: { get: vi.fn(), put: vi.fn() },
  api: { get: vi.fn(), put: vi.fn() },
}));

beforeEach(async () => {
  await i18n.changeLanguage('ru');
});

afterEach(() => {
  vi.useRealTimers();
});

function renderCallback(query: string) {
  render(
    <MemoryRouter initialEntries={[`/payment/cancel${query}`]}>
      <ThemeProvider><PaymentCancel /></ThemeProvider>
    </MemoryRouter>,
  );
}

describe('PATCANC-FE-001 — unbacked cancellation timestamp', () => {
  it.each([
    '2026-12-01T04:05:06Z',
    '2026-12-02T17:18:19Z',
  ])('does not pass off page-open time as cancellation time (%s)', (pageOpened) => {
    // The callback supplies a synthetic payment identifier and a reason only.
    // Opening it at different times must not invent an event timestamp.
    vi.setSystemTime(new Date(pageOpened));
    renderCallback('?payment_id=123&reason=user_cancelled');

    expect(screen.getByText('#123')).toBeVisible();
    expect(screen.getByText('Вы отменили платеж')).toBeVisible();
    expect(screen.queryByText('Время отмены')).not.toBeInTheDocument();
    expect(screen.queryByText(new Date(pageOpened).toLocaleString('ru-RU'))).not.toBeInTheDocument();

    // Preserve the existing callback actions; no navigation or payment is performed.
    expect(screen.getByRole('button', { name: 'К оплате в кассе' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'На главную' })).toBeVisible();
  });

  it('does not invent payment details when the callback has no identifier', () => {
    renderCallback('?reason=timeout');
    expect(screen.getByText('Время ожидания истекло')).toBeVisible();
    expect(screen.queryByText('Информация о платеже')).not.toBeInTheDocument();
    expect(screen.queryByText('Время отмены')).not.toBeInTheDocument();
  });
});
