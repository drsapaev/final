import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@/contexts/ThemeContext';
import { api } from '@/api/client';
import DisplayMonitorEditor from '../DisplayMonitorEditor';

vi.mock('@/api/client', () => ({
  api: {
    get: vi.fn(async (url: string) => ({ data: url.endsWith('/devices')
      ? [{ id: 12, device_name: 'SYNTHETIC-hall', status: 'active', cabinets: null }]
      : ['101', '207'] })),
    post: vi.fn(async () => ({ data: { status: 'approved' } })),
    put: vi.fn(async () => ({ data: { cabinets: null } })),
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(api.get).mockReset();
  vi.clearAllMocks();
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

async function preparePairing(hasLoaded = true) {
  const onDevices = vi.fn();
  const view = render(<ThemeProvider><DisplayMonitorEditor board={5} devices={hasLoaded ? [
    { id: 12, device_name: 'SYNTHETIC-hall', status: 'active', cabinets: null },
  ] : []} onDevices={onDevices} /></ThemeProvider>);
  await screen.findByRole('checkbox', { name: '207' });
  fireEvent.change(screen.getByLabelText('Код из 6 цифр'), { target: { value: '012345' } });
  fireEvent.change(screen.getByLabelText('Название монитора'), { target: { value: 'SYNTHETIC-hall' } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Все кабинеты' }));
  return { onDevices, ...view };
}

async function approveDelayedMonitor(hasLoaded = true) {
  const view = await preparePairing(hasLoaded);
  vi.useFakeTimers();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Подключить монитор' })); });
  return view;
}

it('does not mistake an existing same-name monitor for a new one after an empty initial list', async () => {
  const { onDevices, unmount } = await approveDelayedMonitor(false);
  try {
    expect(api.post).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(screen.getByText(/Код принят/)).toBeInTheDocument();
    expect(onDevices).not.toHaveBeenCalled();
    const added = { id: 13, device_name: 'SYNTHETIC-hall', status: 'active', cabinets: null };
    vi.mocked(api.get).mockResolvedValueOnce({ data: [added] } as Awaited<ReturnType<typeof api.get>>);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(onDevices).toHaveBeenCalledWith([added]);
    expect(screen.getByText(/Монитор появился в списке/)).toBeInTheDocument();
  } finally {
    unmount();
  }
});

it.each(['failure', 'invalid list', 'missing ID'])('does not approve with an unknown device baseline (%s)', async (kind) => {
  await preparePairing(false);
  if (kind === 'failure') vi.mocked(api.get).mockRejectedValueOnce(new Error('SYNTHETIC-offline'));
  else vi.mocked(api.get).mockResolvedValueOnce({
    data: kind === 'invalid list' ? {} : [{ status: 'active', device_name: 'SYNTHETIC-hall', cabinets: null }],
  } as Awaited<ReturnType<typeof api.get>>);
  const submit = screen.getByRole('button', { name: 'Подключить монитор' });
  await act(async () => { fireEvent.click(submit); });
  expect(api.post).not.toHaveBeenCalled();
  expect(screen.getByLabelText('Код из 6 цифр')).toHaveValue('012345');
  await act(async () => { fireEvent.click(submit); });
  expect(api.post).toHaveBeenCalledTimes(1);
});

it('cancels approval if the profile is switched while fetching the device list', async () => {
  const { unmount } = await preparePairing(false);
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  vi.mocked(api.get).mockImplementationOnce(async () => {
    await pending;
    return { data: [] } as Awaited<ReturnType<typeof api.get>>;
  });
  fireEvent.click(screen.getByRole('button', { name: 'Подключить монитор' }));
  unmount();
  await act(async () => { finish(); });
  expect(api.post).not.toHaveBeenCalled();
});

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
