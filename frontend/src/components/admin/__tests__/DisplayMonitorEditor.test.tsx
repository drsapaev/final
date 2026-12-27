import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { ThemeProvider } from '@/contexts/ThemeContext';
import { api } from '@/api/client';
import DisplayMonitorEditor from '../DisplayMonitorEditor';

vi.mock('@/api/client', () => ({
  api: {
    get: vi.fn(async () => ({ data: ['101', '207'] })),
    post: vi.fn(async () => ({ data: { status: 'approved' } })),
    put: vi.fn(async () => ({ data: { cabinets: null } })),
  },
}));

it('requires an explicit scope and edits the selected device by id', async () => {
  const user = userEvent.setup();
  const onDevices = vi.fn();
  render(<ThemeProvider><DisplayMonitorEditor board={5} devices={[
    { id: 12, device_name: 'SYNTHETIC-TV', status: 'active', cabinets: ['207'] },
  ]} onDevices={onDevices} /></ThemeProvider>);
  await user.type(screen.getByLabelText('Код из 6 цифр'), '012 345');
  await user.type(screen.getByLabelText('Название монитора'), 'SYNTHETIC-hall');
  const submit = screen.getByRole('button', { name: 'Подключить монитор' });
  expect(submit).toBeDisabled();
  await user.click(await screen.findByRole('checkbox', { name: '207' }));
  await user.click(submit);
  expect(api.post).toHaveBeenCalledWith('/admin/display/boards/5/devices/pair',
    { verification_code: '012345', device_name: 'SYNTHETIC-hall', cabinets: ['207'] });
  await user.click(screen.getByRole('button', { name: 'Настройка монитора' }));
  await user.click(await screen.findByRole('option', { name: /SYNTHETIC-TV/ }));
  expect(screen.getByRole('checkbox', { name: '207' })).toBeChecked();
  await user.click(screen.getByRole('checkbox', { name: 'Все кабинеты' }));
  await user.click(screen.getByRole('button', { name: 'Сохранить кабинеты' }));
  expect(api.put).toHaveBeenCalledWith('/admin/display/boards/5/devices/12/cabinets', { cabinets: null });
});
