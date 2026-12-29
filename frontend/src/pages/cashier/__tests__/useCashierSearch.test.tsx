import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { describe, it, expect, vi } from 'vitest';

import { getPatient } from '../../../api/patients';
import { useCashierSearch } from '../useCashierSearch';

vi.mock('../../../api/patients', () => ({ getPatient: vi.fn() }));
vi.mock('../../../utils/tokenManager', () => ({ default: { getAccessToken: () => 'DEV-DEMO' } }));

function mount(path: string) {
  return renderHook(() => ({ ...useCashierSearch(), go: useNavigate(), location: useLocation() }), {
    wrapper: ({ children }: { children: ReactNode }) =>
      <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>,
  }).result;
}

describe('cashier header links', () => {
  it('uses exact IDs immediately on arrival, repeated selection and Back without resolving names', () => {
    const result = mount('/cashier?patientId=421');
    expect(result.current.debouncedQuery).toBe('patient:421');
    for (const id of [42, 43, 43]) {
      act(() => { result.current.go('/cashier?patientId=' + id); });
      expect(result.current.query).toBe('patient:' + id);
      expect(result.current.debouncedQuery).toBe('patient:' + id);
    }
    act(() => { result.current.go(-2); });
    expect(result.current.debouncedQuery).toBe('patient:42');
    expect(getPatient).not.toHaveBeenCalled();
  });

  it('leaves patient mode on manual editing without saving the search text in the URL', async () => {
    const result = mount('/cashier?patientId=421&tab=history');
    act(() => { result.current.setQuery('SYNTHETIC'); });
    expect(result.current.location.search).toBe('?tab=history');
    expect(result.current.query).toBe('SYNTHETIC');
    await waitFor(() => expect(result.current.debouncedQuery).toBe('SYNTHETIC'));
  });

  it.each(['42x', '42&patientId=43', '9007199254740992'])('does not select a partial ID from %s', value => {
    const result = mount('/cashier?patientId=' + value);
    expect(result.current.debouncedQuery).toBe('patient:');
  });
});
