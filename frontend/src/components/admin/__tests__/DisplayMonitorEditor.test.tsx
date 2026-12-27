import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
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

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(api.get).mockReset();
});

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

it('does not overwrite monitors of the next profile when a room save finishes after unmount', async () => {
  const user = userEvent.setup();
  const onDevices = vi.fn();
  const { unmount } = render(<ThemeProvider><DisplayMonitorEditor board={5} devices={[
    { id: 12, device_name: 'SYNTHETIC-TV', status: 'active', cabinets: ['207'] },
  ]} onDevices={onDevices} /></ThemeProvider>);
  await user.click(screen.getByRole('button', { name: 'Настройка монитора' }));
  await user.click(await screen.findByRole('option', { name: /SYNTHETIC-TV/ }));
  await user.click(screen.getByRole('checkbox', { name: 'Все кабинеты' }));
  let finish!: () => void;
  const waitForSave = new Promise<void>((resolve) => { finish = resolve; });
  const put = vi.mocked(api.put).mockClear();
  put.mockImplementationOnce(async () => {
    await waitForSave;
    return { data: { cabinets: null } } as Awaited<ReturnType<typeof api.put>>;
  });
  await user.click(screen.getByRole('button', { name: 'Сохранить кабинеты' }));
  expect(put).toHaveBeenLastCalledWith('/admin/display/boards/5/devices/12/cabinets', { cabinets: null });
  unmount();
  await act(async () => { finish(); });
  expect(onDevices).not.toHaveBeenCalled();
});

async function approveDelayedMonitor() {
  const onDevices = vi.fn();
  const view = render(<ThemeProvider><DisplayMonitorEditor board={5} devices={[
    { id: 12, device_name: 'SYNTHETIC-hall', status: 'active', cabinets: null },
  ]} onDevices={onDevices} /></ThemeProvider>);
  await screen.findByRole('checkbox', { name: '207' });
  fireEvent.change(screen.getByLabelText('Код из 6 цифр'), { target: { value: '012345' } });
  fireEvent.change(screen.getByLabelText('Название монитора'), { target: { value: 'SYNTHETIC-hall' } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Все кабинеты' }));
  vi.useFakeTimers();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Подключить монитор' })); });
  return { onDevices, ...view };
}

it('waits past five seconds for a new active device, then stops polling', async () => {
  const { onDevices, unmount } = await approveDelayedMonitor();
  const old = { id: 12, device_name: 'SYNTHETIC-hall', status: 'active', cabinets: null };
  const added = { ...old, id: 13 };
  const get = vi.mocked(api.get);
  try {
    get.mockResolvedValue({ data: [old] } as Awaited<ReturnType<typeof api.get>>);
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    get.mockResolvedValue({ data: [old, added] } as Awaited<ReturnType<typeof api.get>>);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(onDevices).toHaveBeenLastCalledWith([old, added]);
    expect(screen.getByText(/Монитор появился в списке/)).toBeInTheDocument();
    const count = get.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    expect(get).toHaveBeenCalledTimes(count);
  } finally {
    unmount();
  }
});

it('ends the pending message and stops retrying if the TV never connects', async () => {
  const { unmount } = await approveDelayedMonitor();
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    expect(screen.getByText(/Монитор пока не появился/)).toBeInTheDocument();
    const count = vi.mocked(api.get).mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    expect(api.get).toHaveBeenCalledTimes(count);
  } finally {
    unmount();
  }
});
