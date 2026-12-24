import { describe, expect, it } from 'vitest';
import { formatLoginErrorMessage } from './loginErrorUtils';

describe('Login storage outage', () => {
  it('distinguishes a temporary service failure from a credential rejection', () => {
    const message = formatLoginErrorMessage({
      responseStatus: 503,
      responseDetail: 'Login temporarily unavailable',
    });
    expect(message).toContain('временно недоступен');
    expect(message).not.toContain('пароль');
    expect(formatLoginErrorMessage({ responseStatus: 401 })).toContain('Неверный логин или пароль');
  });
});
