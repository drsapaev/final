import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ThemeProvider } from '@/contexts/ThemeContext';
import AllFreeApproval from '../AllFreeApproval';

const apiMocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../../api/client', () => ({ api: apiMocks }));
vi.mock('../../../i18n/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key, language: 'ru' }),
}));

const url = (status: string) => `/admin/all-free-requests?status_filter=${status}&limit=100`;

describe('AllFreeApproval status filter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.get.mockResolvedValue({ data: [] });
  });

  it.each(['approved', 'rejected', 'all', 'pending'])('requests the selected %s status without an approval mutation', async (status) => {
    render(<ThemeProvider><AllFreeApproval /></ThemeProvider>);
    await waitFor(() => expect(apiMocks.get).toHaveBeenCalledWith(url('pending')));
    await waitFor(() => expect(apiMocks.get).toHaveBeenCalledWith(url('all')));
    const select = screen.getByRole('button', { name: 'admin2.af_filter_aria' });
    const choose = (value: string) => {
      fireEvent.click(select);
      fireEvent.click(screen.getByRole('option', { name: `admin2.af_filter_${value}` }));
    };
    if (status === 'pending') {
      choose('approved');
      await waitFor(() => expect(apiMocks.get).toHaveBeenCalledWith(url('approved')));
      expect(select).toHaveTextContent('admin2.af_filter_approved');
    }
    apiMocks.get.mockClear();
    choose(status);
    await waitFor(() => expect(apiMocks.get).toHaveBeenCalledWith(url(status)));
    expect(select).toHaveTextContent(`admin2.af_filter_${status}`);
    expect(apiMocks.get.mock.calls.every(([path]) => path === url(status) || path === url('all'))).toBe(true);
    expect(apiMocks.post).not.toHaveBeenCalled();
  });
});
