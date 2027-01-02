import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useCashierFilters } from '../useCashierFilters';

const clinic = vi.hoisted(() => ({ day: '2037-03-01', timezone: 'Asia/Tashkent', ready: true }));
vi.mock('../../../hooks/useClinicDay', () => ({ useClinicDay: () => clinic }));

it('rolls relative periods at clinic midnight and preserves manual choices', () => {
  const { result, rerender } = renderHook(useCashierFilters);
  expect(result.current.selectedDate).toBe('2037-03-01');
  clinic.day = '2037-03-02';
  rerender();
  expect(result.current.selectedDate).toBe('2037-03-02');
  act(() => result.current.selectPreset('week'));
  expect(result.current.dateFrom).toBe('2037-02-24');
  clinic.day = '2037-03-03';
  rerender();
  expect(result.current.dateFrom).toBe('2037-02-25');
  expect(result.current.dateTo).toBe('2037-03-03');
  act(() => result.current.setDateFrom('2037-02-20'));
  clinic.day = '2037-03-04';
  rerender();
  expect(result.current.dateFrom).toBe('2037-02-20');
  expect(result.current.dateTo).toBe('2037-03-03');
  act(() => result.current.selectPreset('today'));
  expect(result.current.selectedDate).toBe('2037-03-04');
});
