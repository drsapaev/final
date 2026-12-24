import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../api/client';
import { useRoles } from '../useRoles';

vi.mock('../../api/client', () => ({ api: { get: vi.fn() } }));
vi.mock('../../utils/logger', () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

const get = vi.mocked(api.get);
const role = {
  id: 1, name: 'Registrar', display_name: 'Registrar', description: '',
  level: 1, is_active: true, is_system: true,
};

describe('useRoles canonical role-list contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    get.mockImplementation(async (url) => {
      if (url === '/roles/options') return { data: { options: [] } } as never;
      if (url === '/roles/') return { data: { roles: [role] } } as never;
      throw new Error('noncanonical path');
    });
  });

  it('loads all roles directly from /roles/ without redirect', async () => {
    const { result } = renderHook(() => useRoles());
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => { await result.current.fetchAllRoles(); });
    expect(get).toHaveBeenCalledWith('/roles/');
    expect(result.current.roles).toEqual([role]);
  });
});
