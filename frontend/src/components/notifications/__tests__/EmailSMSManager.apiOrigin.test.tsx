import '@testing-library/jest-dom';
import { render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ThemeProvider } from '@/contexts/ThemeContext';
import EmailSMSManager from '../EmailSMSManager';

vi.mock('../../../i18n/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const fetchMock = vi.fn();

describe('EmailSMSManager API origin', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_API_BASE_URL', 'https://api.example.test');
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({
      json: async () => ({
        success: true,
        statistics: {},
        templates: { email: [], sms: [] },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('loads statistics and templates from the configured API origin with /api/v1 prefix', async () => {
    render(
      <ThemeProvider>
        <EmailSMSManager />
      </ThemeProvider>,
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const requestedUrls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(requestedUrls).toEqual(
      expect.arrayContaining([
        'https://api.example.test/api/v1/email-sms/statistics',
        'https://api.example.test/api/v1/email-sms/templates',
      ]),
    );
  });
});
