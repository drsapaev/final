import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ThemeProvider } from '@/contexts/ThemeContext';
import ClinicSettings from '../ClinicSettings';

const settingsMocks = vi.hoisted(() => ({
  fetchClinicSettings: vi.fn(),
  saveClinicSettings: vi.fn(),
  fetchTicketPrintSettings: vi.fn(),
  saveTicketPrintSettings: vi.fn(),
  uploadLogo: vi.fn(),
}));

vi.mock('../../../hooks/useClinicSettings', () => ({
  useClinicSettings: () => settingsMocks,
  TICKET_PRINT_SETTINGS_DEFINITIONS: [],
  TICKET_PRINT_SETTINGS_DEFAULTS: {},
}));

describe('ClinicSettings public hours', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settingsMocks.fetchClinicSettings.mockResolvedValue([]);
    settingsMocks.saveClinicSettings.mockResolvedValue([]);
    settingsMocks.fetchTicketPrintSettings.mockResolvedValue({});
    settingsMocks.saveTicketPrintSettings.mockResolvedValue({});
    settingsMocks.uploadLogo.mockResolvedValue('/unused-logo.png');
  });

  it('lets an administrator edit the hours used by the public contacts page', async () => {
    render(
      <ThemeProvider>
        <ClinicSettings />
      </ThemeProvider>,
    );

    const opening = await screen.findByLabelText('Начало работы');
    const closing = screen.getByLabelText('Окончание работы');
    expect(opening).toHaveValue('09:00');
    expect(closing).toHaveValue('17:00');

    fireEvent.change(opening, { target: { value: '08:30' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Сохранить' })[0]);

    await waitFor(() => expect(settingsMocks.saveClinicSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        settings: expect.objectContaining({
          clinic_working_hours_start: '08:30',
          clinic_working_hours_end: '17:00',
        }),
      }),
    ));
  });

  it('announces the selected timezone and saves the selected IANA identifier', async () => {
    settingsMocks.fetchClinicSettings.mockResolvedValue([{ key: 'clinic_timezone', value: 'Europe/Moscow' }]);
    render(<ThemeProvider><ClinicSettings /></ThemeProvider>);
    const select = await screen.findByRole('combobox', { name: 'Москва (UTC+3) — Часовой пояс клиники' });
    expect(select).toHaveValue('Europe/Moscow');
    expect(screen.getByRole('option', { name: 'UTC (UTC+0)' })).toBeInTheDocument();
    fireEvent.change(select, { target: { value: 'UTC' } });
    expect(await screen.findByRole('combobox', { name: 'UTC (UTC+0) — Часовой пояс клиники' })).toHaveValue('UTC');
    fireEvent.click(screen.getAllByRole('button', { name: 'Сохранить' })[0]);
    await waitFor(() => expect(settingsMocks.saveClinicSettings).toHaveBeenCalledWith(
      expect.objectContaining({ settings: expect.objectContaining({ clinic_timezone: 'UTC' }) }),
    ));
  });

  it('shows a configured IANA timezone outside the preset list without replacing it', async () => {
    settingsMocks.fetchClinicSettings.mockResolvedValue([{ key: 'clinic_timezone', value: 'America/New_York' }]);
    render(<ThemeProvider><ClinicSettings /></ThemeProvider>);
    expect(await screen.findByRole('combobox', { name: 'America/New_York — Часовой пояс клиники' })).toHaveValue('America/New_York');
    fireEvent.click(screen.getAllByRole('button', { name: 'Сохранить' })[0]);
    await waitFor(() => expect(settingsMocks.saveClinicSettings).toHaveBeenCalledWith(
      expect.objectContaining({ settings: expect.objectContaining({ clinic_timezone: 'America/New_York' }) }),
    ));
  });

  it('filters and explicitly selects a worldwide IANA zone instead of the five presets', async () => {
    const supportedValuesOf = vi.spyOn(Intl, 'supportedValuesOf').mockReturnValue([
      'America/New_York', 'Europe/Berlin', 'Asia/Katmandu',
    ]);
    settingsMocks.fetchClinicSettings.mockResolvedValue([{ key: 'clinic_timezone', value: 'America/New_York' }]);
    try {
      render(<ThemeProvider><ClinicSettings /></ThemeProvider>);
      const search = await screen.findByLabelText('Поиск — Часовой пояс клиники');
      const select = screen.getByRole('combobox', { name: 'America/New_York — Часовой пояс клиники' });
      expect(select).toHaveValue('America/New_York');
      fireEvent.change(search, { target: { value: 'Berlin' } });
      expect(screen.getByRole('option', { name: 'Europe/Berlin' })).toBeInTheDocument();
      expect(screen.queryByRole('option', { name: 'Asia/Katmandu' })).not.toBeInTheDocument();
      expect(select).toHaveValue('America/New_York');
      expect(settingsMocks.saveClinicSettings).not.toHaveBeenCalled();
      fireEvent.change(select, { target: { value: 'Europe/Berlin' } });
      expect(select).toHaveValue('Europe/Berlin');
      expect(settingsMocks.saveClinicSettings).not.toHaveBeenCalled();
      fireEvent.click(screen.getAllByRole('button', { name: 'Сохранить' })[0]);
      await waitFor(() => expect(settingsMocks.saveClinicSettings).toHaveBeenCalledWith(
        expect.objectContaining({ settings: expect.objectContaining({ clinic_timezone: 'Europe/Berlin' }) }),
      ));
    } finally {
      supportedValuesOf.mockRestore();
    }
  });

  it('validates an exact IANA search when enumeration is unavailable without changing the stored alias', async () => {
    const supportedValuesOf = vi.spyOn(Intl, 'supportedValuesOf').mockImplementation(() => {
      throw new RangeError('Enumeration unavailable in this synthetic browser');
    });
    const canonical = new Intl.DateTimeFormat('en', { timeZone: 'Asia/Kathmandu' }).resolvedOptions().timeZone;
    settingsMocks.fetchClinicSettings.mockResolvedValue([{ key: 'clinic_timezone', value: 'US/Eastern' }]);
    try {
      render(<ThemeProvider><ClinicSettings /></ThemeProvider>);
      const search = await screen.findByLabelText('Поиск — Часовой пояс клиники');
      const select = screen.getByRole('combobox', { name: 'US/Eastern — Часовой пояс клиники' });
      expect(select).toHaveValue('US/Eastern');
      fireEvent.click(screen.getAllByRole('button', { name: 'Сохранить' })[0]);
      await waitFor(() => expect(settingsMocks.saveClinicSettings).toHaveBeenCalledWith(
        expect.objectContaining({ settings: expect.objectContaining({ clinic_timezone: 'US/Eastern' }) }),
      ));
      settingsMocks.saveClinicSettings.mockClear();
      fireEvent.change(search, { target: { value: 'Invalid/TimeZone' } });
      expect(screen.queryByRole('option', { name: 'Invalid/TimeZone' })).not.toBeInTheDocument();
      expect(select).toHaveValue('US/Eastern');
      fireEvent.change(search, { target: { value: '+05:30' } });
      expect(screen.queryByRole('option', { name: '+05:30' })).not.toBeInTheDocument();
      expect(settingsMocks.saveClinicSettings).not.toHaveBeenCalled();
      fireEvent.change(search, { target: { value: 'Asia/Kathmandu' } });
      expect(screen.getByRole('option', { name: canonical })).toBeInTheDocument();
      expect(select).toHaveValue('US/Eastern');
      expect(settingsMocks.saveClinicSettings).not.toHaveBeenCalled();
      fireEvent.change(select, { target: { value: canonical } });
      expect(select).toHaveValue(canonical);
      fireEvent.click(screen.getAllByRole('button', { name: 'Сохранить' })[0]);
      await waitFor(() => expect(settingsMocks.saveClinicSettings).toHaveBeenCalledWith(
        expect.objectContaining({ settings: expect.objectContaining({ clinic_timezone: canonical }) }),
      ));
    } finally {
      supportedValuesOf.mockRestore();
    }
  });

});
