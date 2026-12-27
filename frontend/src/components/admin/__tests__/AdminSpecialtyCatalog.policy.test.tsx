import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@/contexts/ThemeContext';
import i18n from '@/i18n';
import { api } from '@/api/client';
import notify from '@/services/notify';
import AdminSpecialtyCatalog from '../AdminSpecialtyCatalog';

vi.mock('@/api/client', () => ({ api: { get: vi.fn(), put: vi.fn(), post: vi.fn() } }));
vi.mock('@/services/notify', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

const row = {
  code: 'neurology', title_ru: 'SYNTHETIC-Neurology', active: true,
  sort_order: 10, completion_policy: 'saved', policy_version: 2,
};
const selector = 'ЭМК для завершения приёма — SYNTHETIC-Neurology';

async function open() {
  render(<ThemeProvider><AdminSpecialtyCatalog /></ThemeProvider>);
  return screen.findByRole('button', { name: selector });
}

describe('Specialty completion settings', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('ru');
    vi.clearAllMocks();
    vi.mocked(api.get).mockResolvedValue({ data: [row] } as never);
  });

  it('creates specialties with saved EMR as the visible default', async () => {
    vi.mocked(api.post).mockResolvedValue({ data: { ...row, code: 'ent' } } as never);
    await open();
    expect(screen.getByRole('button', { name: 'ЭМК для завершения приёма' }))
      .toHaveTextContent('Сохранить ЭМК');
    fireEvent.change(screen.getByLabelText('Код (латиница)'), { target: { value: 'ent' } });
    fireEvent.change(screen.getByLabelText('Название (RU)'), { target: { value: 'SYNTHETIC-ENT' } });
    fireEvent.click(screen.getByRole('button', { name: 'Добавить специальность' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/admin/doctors-catalog', {
      code: 'ent', title_ru: 'SYNTHETIC-ENT', title_en: null, completion_policy: 'saved',
    }));
  });

  it('changes only the selected rule, with its original version and explicit save', async () => {
    vi.mocked(api.put).mockResolvedValue({
      data: { ...row, completion_policy: 'signed', policy_version: 3 },
    } as never);
    const button = await open();
    fireEvent.click(button);
    fireEvent.click(screen.getByRole('option', { name: 'Подписать ЭМК' }));
    expect(api.put).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить изменения' }));
    await waitFor(() => expect(notify.success).toHaveBeenCalled());
    expect(api.put).toHaveBeenCalledWith('/admin/doctors-catalog/neurology', {
      completion_policy: 'signed', policy_version: 2,
    });
    expect(button).toHaveTextContent('Подписать ЭМК');
  });

  it('does not silently retry an obsolete choice with a newer version', async () => {
    vi.mocked(api.put).mockRejectedValue({ response: { status: 409 } });
    fireEvent.click(await open());
    fireEvent.click(screen.getByRole('option', { name: 'ЭМК необязательна' }));
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить изменения' }));
    await waitFor(() => expect(notify.error).toHaveBeenCalledWith(expect.stringContaining('Обновите каталог')));
    expect(api.put).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    expect(await screen.findByRole('button', { name: selector })).toHaveTextContent('Сохранить ЭМК');
  });
});
