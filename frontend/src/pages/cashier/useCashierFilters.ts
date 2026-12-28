import { useState } from 'react';
import { useClinicDay } from '../../hooks/useClinicDay';
import { DATE_PRESETS } from './cashierPaymentContracts';

export const useCashierFilters = () => {
  const clinic = useClinicDay();
  const [status, setStatus] = useState('all');
  const [dateMode, setMode] = useState('single');
  const [presetId, setPresetId] = useState('today');
  const [dates, setDates] = useState({ from: '', to: '' });

  // Relative dates follow the clinic clock. Manually entered dates stay fixed.
  const preset = DATE_PRESETS.find(item => item.id === presetId);
  const range = preset?.getRange(clinic.day) ?? dates;
  const setFixed = (from: string, to: string) => {
    setPresetId('');
    setDates({ from, to });
  };
  const selectPreset = (id: string) => {
    setPresetId(id);
    setMode(id === 'today' || id === 'yesterday' ? 'single' : 'range');
  };
  return {
    clinic, status, setStatus, dateMode, selectPreset,
    setDateMode: (mode: string) => {
      if (mode !== dateMode) setFixed(mode === 'single' ? range.to : range.from, range.to);
      setMode(mode);
    },
    selectedDate: range.to,
    setSelectedDate: (value: string) => setFixed(value, value),
    dateFrom: range.from,
    setDateFrom: (value: string) => setFixed(value, range.to),
    dateTo: range.to,
    setDateTo: (value: string) => setFixed(range.from, value),
  };
};
