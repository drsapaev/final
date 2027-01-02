import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import useModal from '../useModal';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('keeps a reopened modal open past the previous close deadline', () => {
  const { result } = renderHook(() => useModal());
  act(() => result.current.openModal());
  act(() => result.current.closeModal());
  act(() => { vi.advanceTimersByTime(100); });
  act(() => result.current.openModal());
  act(() => { vi.advanceTimersByTime(500); });
  expect(result.current).toMatchObject({ isOpen: true, isAnimating: true });
});

it('runs only the latest 300ms exit animation and clears the pending timer on unmount', () => {
  const { result, unmount } = renderHook(() => useModal(false, 'latest'));
  act(() => result.current.openModal());
  act(() => result.current.closeModal());
  act(() => { vi.advanceTimersByTime(100); });
  act(() => result.current.closeModal());
  act(() => { vi.advanceTimersByTime(299); });
  expect(result.current).toMatchObject({ isOpen: true, isAnimating: false });
  act(() => { vi.advanceTimersByTime(1); });
  expect(result.current.isOpen).toBe(false);

  act(() => result.current.openModal());
  act(() => result.current.closeModal());
  expect(vi.getTimerCount()).toBe(1);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});
