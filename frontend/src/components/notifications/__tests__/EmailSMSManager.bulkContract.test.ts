import { beforeEach, describe, expect, it, vi } from 'vitest';

const { ensureCSRFTokenMock } = vi.hoisted(() => ({
  ensureCSRFTokenMock: vi.fn<() => Promise<string | null>>(),
}));

vi.mock('../../../api/client', () => ({
  ensureCSRFToken: () => ensureCSRFTokenMock(),
}));

import {
  buildBulkQuery,
  buildBulkRecipients,
  buildMutationHeaders,
} from '../EmailSMSManager';

describe('EmailSMSManager bulk contract', () => {
  beforeEach(() => {
    ensureCSRFTokenMock.mockReset();
  });

  it('maps bulk recipient strings to backend RecipientData objects', () => {
    expect(buildBulkRecipients('email', ['a@example.com'])).toEqual([
      { email: 'a@example.com' },
    ]);
    expect(buildBulkRecipients('sms', ['+998901234567'])).toEqual([
      { phone: '+998901234567' },
    ]);
  });

  it('sends batch controls as query parameters', () => {
    expect(buildBulkQuery(50, 1)).toBe(
      'batch_size=50&delay_between_batches=1'
    );
  });

  it('adds the CSRF token to mutation headers when available', async () => {
    ensureCSRFTokenMock.mockResolvedValue('csrf-token');

    const headers = await buildMutationHeaders();

    expect(headers['X-CSRF-Token']).toBe('csrf-token');
    expect(headers['Content-Type']).toBe('application/json');
  });

  it('omits the CSRF header when no token is available', async () => {
    ensureCSRFTokenMock.mockResolvedValue(null);

    const headers = await buildMutationHeaders();

    expect(headers['X-CSRF-Token']).toBeUndefined();
  });
});
