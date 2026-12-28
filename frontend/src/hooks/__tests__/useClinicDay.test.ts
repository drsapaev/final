import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useClinicDay } from '../useClinicDay';

const get = vi.hoisted(() => vi.fn());
vi.mock('../../api/client', () => ({ api: { get } }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  get.mockReset();
});

it('uses the server day at midnight, deduplicates focus and stops on unmount', async () => {
  vi.useFakeTimers();
  const day = (n: number) => ({ data: {
    day: `2037-02-0${n}`, timezone: 'America/New_York', refresh_after_seconds: n === 1 ? 2 : 86400,
  } });
  get.mockResolvedValueOnce(day(1)).mockResolvedValue(day(2));
  const { result, unmount } = renderHook(useClinicDay);
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(result.current.day).toBe('2037-02-01');
  expect(result.current.timezone).toBe('America/New_York');
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(result.current.day).toBe('2037-02-02');
  await act(() => vi.advanceTimersByTimeAsync(5100));
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('focus'));
  });
  expect(get).toHaveBeenCalledTimes(3);
  unmount();
  await vi.advanceTimersByTimeAsync(86400000);
  expect(get).toHaveBeenCalledTimes(3);
});
