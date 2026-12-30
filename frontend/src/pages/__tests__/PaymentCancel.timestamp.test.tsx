import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { ThemeProvider } from '../../contexts/ThemeContext';
import PaymentCancel from '../PaymentCancel';
import auth from '../../stores/auth';
import { tokenManager } from '../../utils/tokenManager';
import type { AuthState } from '../../types/domain/auth';

vi.mock('../../stores/auth', () => ({
  default: { getState: vi.fn() },
}));
vi.mock('../../utils/tokenManager', () => ({
  tokenManager: { isTokenValid: vi.fn() },
}));

vi.mock('../../api/client', () => ({
  default: { get: vi.fn(), put: vi.fn() },
  api: { get: vi.fn(), put: vi.fn() },
}));

beforeEach(async () => {
  vi.mocked(auth.getState).mockReturnValue({ token: null, profile: null });
  vi.mocked(tokenManager.isTokenValid).mockReturnValue(false);
  await i18n.changeLanguage('ru');
});

afterEach(() => {
  vi.useRealTimers();
});

function CurrentLocation() {
  return <output data-testid="current-location">{useLocation().pathname}</output>;
}

function renderCallback(query: string) {
  render(
    <MemoryRouter initialEntries={[`/payment/cancel${query}`]}>
      <ThemeProvider><PaymentCancel /><CurrentLocation /></ThemeProvider>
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

    // An anonymous callback must not advertise a staff-only cashier action.
    expect(screen.queryByRole('button', { name: 'Касса' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'На главную' })).toBeVisible();
  });

  it('does not invent payment details when the callback has no identifier', () => {
    renderCallback('?reason=timeout');
    expect(screen.getByText('Время ожидания истекло')).toBeVisible();
    expect(screen.queryByText('Информация о платеже')).not.toBeInTheDocument();
    expect(screen.queryByText('Время отмены')).not.toBeInTheDocument();
  });
});

describe('Payment cancellation return navigation', () => {
  it.each([
    ['Admin', '/cashier', 'Касса'],
    ['Cashier', '/cashier', 'Касса'],
    ['Patient', '/patient', 'На главную'],
    ['Registrar', '/registrar', 'На главную'],
    ['Nurse', '/nurse', 'На главную'],
    ['Unknown', '/ru', 'На главную'],
    ['Receptionist', '/ru', 'На главную'],
  ])('returns %s only to its canonical authorized destination', (role, destination, label) => {
    vi.mocked(auth.getState).mockReturnValue({ token: 'synthetic', profile: { role } });
    vi.mocked(tokenManager.isTokenValid).mockReturnValue(true);
    renderCallback('?reason=timeout&redirect=https://example.invalid&role=admin');
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(screen.getByTestId('current-location').textContent).toBe(destination);
    if (destination !== '/cashier') {
      expect(screen.queryByRole('button', { name: 'Касса' })).not.toBeInTheDocument();
    }
  });

  it.each([
    { token: null, profile: { role: 'Admin' } },
    { token: 'synthetic', profile: null },
    { token: 'synthetic', profile: { role: 'Admin' } },
  ] satisfies AuthState[])('uses localized public home without a usable session (%j)', (state) => {
    vi.mocked(auth.getState).mockReturnValue(state);
    renderCallback('?role=Admin&redirect=/cashier');
    expect(screen.queryByRole('button', { name: 'Касса' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'На главную' }));
    expect(screen.getByTestId('current-location')).toHaveTextContent('/ru');
  });

  it('defaults to Uzbek public home and ignores callback-controlled destinations', async () => {
    await i18n.changeLanguage('uz-Latn');
    renderCallback('?role=Cashier&redirect=/cashier');
    fireEvent.click(screen.getByRole('button', { name: i18n.getResource('uz-Latn', 'translation', 'misc.ps_go_home') as string }));
    expect(screen.getByTestId('current-location').textContent).toBe('/');
  });

  it('re-reads the session when an old cashier button is clicked', () => {
    vi.mocked(auth.getState).mockReturnValue({ token: 'synthetic', profile: { role: 'Cashier' } });
    vi.mocked(tokenManager.isTokenValid).mockReturnValue(true);
    renderCallback('');
    vi.mocked(auth.getState).mockReturnValue({ token: null, profile: null });
    fireEvent.click(screen.getByRole('button', { name: 'Касса' }));
    expect(screen.getByTestId('current-location')).toHaveTextContent('/ru');
  });
});
