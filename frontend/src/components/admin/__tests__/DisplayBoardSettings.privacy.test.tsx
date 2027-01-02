import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ThemeProvider } from '@/contexts/ThemeContext';
import DisplayBoardSettings from '../DisplayBoardSettings';
import { api } from '@/api/client';

// QR-FE-013 — every legal patient-name privacy choice (full/initials/none)
// must reach PUT /admin/display/boards/{id} as its exact STRING value.
// Previously all three choices were coerced to boolean false
// (value.target.value === 'true'), which the backend string field rejects
// (422) and a privacy downgrade silently never happens. SYNTHETIC fixtures
// only — no real patient names or boards.

const syntheticBoard = {
  id: 'main_board',
  name: 'main_board',
  display_name: 'Синтетическое табло',
  location: 'Synthetic Hall',
  theme: 'light',
  show_patient_names: 'full',
  queue_display_count: 5,
  sound_enabled: true,
  voice_announcements: false,
  show_doctor_photos: false,
  show_announcements: true,
  show_banners: false,
  show_videos: false,
  call_display_duration: 30,
  voice_language: 'ru',
};

vi.mock('@/api/client', () => {
  const apiMock = {
    get: vi.fn((url: string) => {
      if (url === '/admin/display/boards') {
        return Promise.resolve({ status: 200, data: [
          syntheticBoard,
          { ...syntheticBoard, id: 2, name: 'synthetic-room', display_name: 'Синтетический кабинет' },
        ] });
      }
      if (url === '/admin/display/themes') {
        return Promise.resolve({ status: 200, data: [] });
      }
      if (url === '/admin/display/stats') {
        return Promise.resolve({ status: 200, data: { total_boards: 2, total_calls_today: null, uptime_percentage: null } });
      }
      if (url === '/admin/display/cabinets') return Promise.resolve({ status: 200, data: ['207', '208'] });
      if (url === '/admin/display/boards/2/devices') {
        return Promise.resolve({ status: 200, data: [
          { id: 51, device_name: 'Синтетический монитор', status: 'active', cabinets: ['207', '208'] },
          { id: 52, device_name: 'Отозванный монитор', status: 'revoked' },
          { id: 53, device_name: 'Синтетический монитор', status: 'active', cabinets: null },
        ] });
      }
      return Promise.resolve({ status: 200, data: [] });
    }),
    put: vi.fn(() => Promise.resolve({ status: 200, data: { message: 'ok' } })),
    post: vi.fn(() => Promise.resolve({ status: 200, data: {} })),
    delete: vi.fn(),
  };
  return {
    default: apiMock,
    api: apiMock,
    apiClient: apiMock,
  };
});

const renderScreen = async () => {
  const view = render(
    <ThemeProvider>
      <DisplayBoardSettings />
    </ThemeProvider>
  );
  await waitFor(() => {
    expect(api.get).toHaveBeenCalledWith('/admin/display/boards');
  });
  // Board loaded → the settings form (incl. the privacy select) is rendered.
  await screen.findByText('Отображение пациентов');
  return view;
};

const choosePrivacy = async (optionText: string) => {
  const fieldLabel = screen.getByText('Отображение пациентов');
  const fieldDiv = fieldLabel.closest('div');
  expect(fieldDiv).not.toBeNull();
  const trigger = within(fieldDiv as HTMLElement).getByRole('button');
  await userEvent.click(trigger);
  // Options render in a portal (document.body) as role="option".
  const option = await screen.findByRole('option', { name: (name) => name.includes(optionText) });
  await userEvent.click(option);
};

describe('DisplayBoardSettings privacy contract (QR-FE-013)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['none', 'Только номер'],
    ['initials', 'Инициалы'],
    ['full', 'Полное ФИО'],
  ])('saves privacy choice %s as a string, not boolean false', async (value, optionText) => {
    await renderScreen();
    await choosePrivacy(optionText);

    const saveButton = screen.getByRole('button', { name: /Сохранить/ });
    await userEvent.click(saveButton);

    await waitFor(() => {
      expect(api.put).toHaveBeenCalledWith(
        '/admin/display/boards/main_board',
        expect.any(Object)
      );
    });
    const putCalls = (api.put as ReturnType<typeof vi.fn>).mock.calls;
    const boardPut = putCalls.find((call) => call[0] === '/admin/display/boards/main_board');
    expect(boardPut).toBeDefined();
    const body = boardPut![1] as Record<string, unknown>;
    // The exact string value must survive; the legacy coercion produced
    // boolean false for every choice and the backend rejects booleans (422).
    expect(body.show_patient_names).toBe(value);
    expect(body.show_patient_names).not.toBe(false);
  });

  it.each(['before', 'after'])('discards an acknowledgment received %s a cabinet change for the same device', async (timing) => {
    await renderScreen();
    fireEvent.click(screen.getByLabelText('Профиль табло'));
    fireEvent.click(await screen.findByRole('option', { name: 'Синтетический кабинет' }));
    await waitFor(() => expect(screen.getByLabelText('Монитор для теста')).toBeEnabled());
    fireEvent.click(screen.getByLabelText('Монитор для теста'));
    fireEvent.click(await screen.findByRole('option', { name: /#51 · 207, 208/ }));
    let acknowledge!: () => void;
    const reply = new Promise<void>((resolve) => { acknowledge = resolve; });
    vi.mocked(api.post).mockImplementationOnce(async () => {
      await reply;
      return { data: { status: 'displayed', audio_status: 'blocked' } } as Awaited<ReturnType<typeof api.post>>;
    });
    fireEvent.click(screen.getByText('Тест вызова'));
    expect(api.post).toHaveBeenCalledWith('/admin/display/boards/2/test', { device_id: 51, test_type: 'call' });
    if (timing === 'before') {
      await act(async () => { acknowledge(); });
      expect(screen.getByText('Показ подтверждён')).toBeInTheDocument();
    }

    fireEvent.click(screen.getByLabelText('Настройка монитора'));
    fireEvent.click(await screen.findByRole('option', { name: /#51/ }));
    fireEvent.click(screen.getByLabelText('207'));
    fireEvent.click(screen.getByText('Сохранить кабинеты'));
    expect(api.put).toHaveBeenCalledWith('/admin/display/boards/2/devices/51/cabinets', { cabinets: ['208'] });
    expect(await screen.findByText(/#51 · 208/)).toBeInTheDocument();
    if (timing === 'after') await act(async () => { acknowledge(); });
    expect(screen.queryByText('Показ подтверждён')).not.toBeInTheDocument();
    expect(screen.queryByText('Браузер заблокировал звук')).not.toBeInTheDocument();

    vi.mocked(api.post).mockResolvedValueOnce({ data: { status: 'displayed' } });
    fireEvent.click(screen.getByText('Тест вызова'));
    expect(await screen.findByText('Показ подтверждён')).toBeInTheDocument();
  });

  it('distinguishes same-name monitors by ID and rooms, tests the chosen ID and reports its acknowledgment', async () => {
    await renderScreen();
    expect(screen.getAllByText('Данные пока не собираются')).toHaveLength(2);
    await userEvent.click(screen.getByRole('button', { name: 'Профиль табло' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Синтетический кабинет' }));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/admin/display/boards/2/devices'));
    await userEvent.click(screen.getByRole('button', { name: 'Монитор для теста' }));
    expect(screen.queryByRole('option', { name: /Отозванный монитор/ })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Синтетический монитор · #53 · Все кабинеты/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('option', { name: /Синтетический монитор · #51 · 207, 208/ }));

    vi.mocked(api.post).mockResolvedValueOnce({ data: { status: 'unconfirmed' } });
    await userEvent.click(screen.getByRole('button', { name: 'Тест вызова' }));
    expect(api.post).toHaveBeenCalledWith('/admin/display/boards/2/test', {
      device_id: 51, test_type: 'call',
    });
    expect(await screen.findByText('Подтверждение не получено')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Монитор для теста' }));
    await userEvent.click(screen.getByRole('option', { name: /Синтетический монитор · #53 · Все кабинеты/ }));
    expect(screen.queryByText('Подтверждение не получено')).not.toBeInTheDocument();
    vi.mocked(api.post).mockResolvedValueOnce({ data: { status: 'displayed', audio_status: 'blocked' } });
    await userEvent.click(screen.getByRole('button', { name: 'Тест вызова' }));
    expect(api.post).toHaveBeenLastCalledWith('/admin/display/boards/2/test', {
      device_id: 53, test_type: 'call',
    });
    expect(await screen.findByText('Показ подтверждён')).toBeInTheDocument();
    expect(screen.getByText('Браузер заблокировал звук')).toBeInTheDocument();
  });
});
