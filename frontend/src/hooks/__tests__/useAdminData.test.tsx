import { StrictMode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { api } from '@/api/client';
import useAdminData from '../useAdminData';

vi.mock('@/api/client', () => ({ api: { get: vi.fn() } }));
const get = vi.mocked(api.get);
beforeEach(() => { get.mockReset(); });

it('restarts after StrictMode cancels the initial request and ignores its late response', async () => {
  const pending: ((value: { data: number }) => void)[] = [];
  get.mockImplementation(() => new Promise<{ data: number }>(resolve => pending.push(resolve)) as never);
  const onSuccess = vi.fn();
  const { result, unmount } = renderHook(() => useAdminData('/admin/stats', { onSuccess }), {
    wrapper: StrictMode,
  });
  expect(get).toHaveBeenCalledTimes(2);
  expect(get.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await act(async () => pending[1]({ data: 2 }));
  expect(result.current.loading).toBe(false);
  expect(result.current.data).toBe(2);
  await act(async () => pending[0]({ data: 1 }));
  expect(onSuccess).toHaveBeenCalledTimes(1);
  expect(result.current.data).toBe(2);
  unmount();
  expect(get.mock.calls[1][1]?.signal?.aborted).toBe(true);
});

it('still supports manual refresh after effect cleanup', async () => {
  get.mockResolvedValue({ data: 1 } as never);
  const { result } = renderHook(() => useAdminData('/admin/stats'), { wrapper: StrictMode });
  await waitFor(() => expect(result.current.data).toBe(1));
  get.mockResolvedValue({ data: 2 } as never);
  act(() => result.current.refresh());
  await waitFor(() => expect(result.current.data).toBe(2));
});
