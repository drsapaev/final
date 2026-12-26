import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
    const selected = await screen.findByText('Москва (UTC+3)', { selector: '.mac-select-trigger span' });
    const trigger = selected.closest('button')!;
    expect(trigger).toHaveAccessibleName('Москва (UTC+3) — Часовой пояс клиники');
    fireEvent.click(trigger);
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: 'UTC (UTC+0)' }));
    expect(await screen.findByRole('button', { name: 'UTC (UTC+0) — Часовой пояс клиники' })).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Сохранить' })[0]);
    await waitFor(() => expect(settingsMocks.saveClinicSettings).toHaveBeenCalledWith(
      expect.objectContaining({ settings: expect.objectContaining({ clinic_timezone: 'UTC' }) }),
    ));
  });

  it('shows a configured IANA timezone outside the preset list without replacing it', async () => {
    settingsMocks.fetchClinicSettings.mockResolvedValue([{ key: 'clinic_timezone', value: 'America/New_York' }]);
    render(<ThemeProvider><ClinicSettings /></ThemeProvider>);
    expect(await screen.findByRole('button', { name: 'America/New_York — Часовой пояс клиники' })).toHaveTextContent('America/New_York');
    fireEvent.click(screen.getAllByRole('button', { name: 'Сохранить' })[0]);
    await waitFor(() => expect(settingsMocks.saveClinicSettings).toHaveBeenCalledWith(
      expect.objectContaining({ settings: expect.objectContaining({ clinic_timezone: 'America/New_York' }) }),
    ));
  });

});
