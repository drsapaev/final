import '@testing-library/jest-dom';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@/contexts/ThemeContext';
import AdminDoctors from '../AdminDoctors';
import useDoctors from '../../../hooks/useDoctors';

const transport = vi.hoisted(() => ({
  get: vi.fn(), put: vi.fn(), post: vi.fn(), delete: vi.fn(),
}));
vi.mock('../../../api/client', () => ({ api: transport, apiClient: transport, default: transport }));

const userA = { id: 88, full_name: 'SYNTHETIC A user', role: 'Doctor', is_active: true };
const userB = { id: 89, full_name: 'SYNTHETIC B user', role: 'Doctor', is_active: true };
const aName = 'SYNTHETIC A user';
const bName = 'SYNTHETIC B user';
const doctor = (id: number, user: typeof userA, years: number) => ({
  id, user_id: user.id, specialty: 'dentistry', active: true,
  experience_years: years, user: { ...user },
});
const rows = (fresh: boolean) => [doctor(54, userA, fresh ? 18 : 4), doctor(55, userB, 9)];
const defer = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
};
type UsersResponse = { data: Array<typeof userA> };

beforeEach(() => {
  // Preserve the global setup matchMedia and other browser mocks.
  Object.values(transport).forEach(mock => mock.mockReset());
});

function configureTransport() {
  const oldList = defer<{ data: ReturnType<typeof rows> }>();
  const aUsers = defer<UsersResponse>();
  const staleSnapshot = rows(true);
  let aCommitted = false;
  let bCommitted = false;
  let listReads = 0;
  let aUsersRequested = false;
  transport.get.mockImplementation((url: string, config?: { params?: { doctor_id?: number } }) => {
    if (url === '/admin/doctors') {
      // Capture the snapshot before B changes and hold only delivery of A's
      // follow-up GET. Later explicit refresh and B's follow-up use new data.
      if (++listReads === 2) return oldList.promise;
      return Promise.resolve({ data: rows(aCommitted).map(row =>
        row.id === 55 && bCommitted ? { ...row, experience_years: 23 } : row) });
    }
    if (url === '/admin/departments') return Promise.resolve({ data: { data: [] } });
    if (url === '/admin/doctors/specialty-vocabulary') return Promise.resolve({ data: [] });
    if (url === '/admin/doctors/available-users') {
      const id = config?.params?.doctor_id;
      if (id === 54 && aCommitted && !aUsersRequested) {
        aUsersRequested = true;
        return aUsers.promise;
      }
      return Promise.resolve({ data: id === 54 ? [userA] : id === 55 ? [userB] : [] });
    }
    if (/^\/admin\/doctors\/(54|55)\/website-content$/.test(url)) {
      return Promise.resolve({ data: {
        id: Number(url.split('/')[3]), active: true, owner_active: true, display_name: 'SYNTHETIC profile',
        bio_ru: null, bio_uz: null, slug: null, show_on_website: false, website_first_published_at: null,
        slug_locked: false, missing_fields: ['bio_ru', 'bio_uz', 'slug'],
      } });
    }
    if (url === '/admin/doctors-catalog') return Promise.resolve({ data: [] });
    throw new Error(`Unexpected synthetic GET: ${url}`);
  });
  transport.put.mockImplementation((url: string) => {
    if (url === '/admin/doctors/54') {
      aCommitted = true;
      return Promise.resolve({ data: doctor(54, userA, 18) });
    }
    if (url === '/admin/doctors/55') {
      bCommitted = true;
      return Promise.resolve({ data: doctor(55, userB, 23) });
    }
    throw new Error(`Unexpected synthetic PUT: ${url}`);
  });
  return { oldList, aUsers, staleSnapshot, getListReads: () => listReads, isAUsersRequested: () => aUsersRequested };
}

async function mountAdmin() {
  const user = userEvent.setup();
  render(<ThemeProvider><AdminDoctors /></ThemeProvider>);
  async function edit(name: string) {
    const label = await screen.findByText(name);
    const row = label.closest('tr');
    if (!row) throw new Error('Expected synthetic doctor table row');
    await user.click(within(row).getByRole('button', { name: 'Редактировать врача' }));
    return screen.findByRole('dialog');
  }
  async function save(dialog: HTMLElement, years: string) {
    fireEvent.change(within(dialog).getByLabelText('Стаж, лет'), { target: { value: years } });
    await user.click(within(dialog).getByRole('button', { name: 'Сохранить изменения' }));
  }
  async function escape() {
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  }
  return { user, edit, save, escape };
}


it('keeps the new B table row when an older A list response arrives after error recovery and B save', async () => {
  const { oldList, aUsers, staleSnapshot, getListReads, isAUsersRequested } = configureTransport();
  const { user, edit, save, escape } = await mountAdmin();
  const dialogA = await edit(aName);
  expect(within(dialogA).getByLabelText('Стаж, лет')).toHaveValue(4);
  await save(dialogA, '18');
  await waitFor(() => expect(transport.put).toHaveBeenCalledExactlyOnceWith('/admin/doctors/54',
    expect.objectContaining({ experience_years: 18 })));
  await waitFor(() => expect(isAUsersRequested()).toBe(true));
  expect(getListReads()).toBe(2);
  // A is already committed. Its list GET is pending, but the independent
  // available-users GET fails. Promise.all ends and the real error UI appears.
  await act(async () => {
    aUsers.reject(new Error('SYNTHETIC A options failed'));
    await aUsers.promise.catch(() => undefined);
  });
  expect(within(dialogA).getByText('SYNTHETIC A options failed')).toBeVisible();
  await escape();
  expect(await screen.findByText('Ошибка загрузки врачей')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Обновить' }));
  const table = await screen.findByRole('table', { name: 'Таблица врачей' });
  expect(table).toBeVisible();
  expect(getListReads()).toBe(3);

  // Only after the ordinary Refresh restores the table, edit B and save a
  // new value. No background row click or direct hook invocation.
  const dialogB = await edit(bName);
  expect(within(dialogB).getByLabelText('Стаж, лет')).toHaveValue(9);
  await save(dialogB, '23');
  await waitFor(() => expect(transport.put).toHaveBeenNthCalledWith(2, '/admin/doctors/55',
    expect.objectContaining({ experience_years: 23 })));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(getListReads()).toBe(4);
  const bRow = () => {
    const current = screen.getByRole('table', { name: 'Таблица врачей' });
    const row = within(current).getByText(bName).closest('tr');
    if (!row) throw new Error('Expected B table row');
    return within(row);
  };
  expect(bRow().getByText('23 лет')).toBeVisible();
  // Deliver the previously captured response from A, not a synthetic edit.
  await act(async () => { oldList.resolve({ data: staleSnapshot }); await oldList.promise; });
  expect(getListReads()).toBe(4);
  expect(transport.put).toHaveBeenCalledTimes(2);
  expect(transport.post).not.toHaveBeenCalled();
  expect(transport.delete).not.toHaveBeenCalled();
  expect(bRow().queryByText('9 лет')).not.toBeInTheDocument();
  expect(bRow().getByText('23 лет')).toBeVisible();
});

it('retains the last accepted rows if the newest list read fails and an older snapshot arrives', async () => {
  const older = defer<{ data: ReturnType<typeof rows> }>();
  const current = defer<{ data: ReturnType<typeof rows> }>();
  const latestRows = rows(true).map(row => row.id === 55 ? { ...row, experience_years: 23 } : row);
  let reads = 0;
  transport.get.mockImplementation((url: string) => {
    if (url === '/admin/doctors') {
      reads += 1;
      if (reads === 2) return older.promise;
      if (reads === 3) return current.promise;
      return Promise.resolve({ data: reads === 1 ? rows(false) : latestRows });
    }
    if (url === '/admin/doctors/available-users') return Promise.resolve({ data: [] });
    throw new Error(`Unexpected synthetic GET: ${url}`);
  });
  const { result } = renderHook(() => useDoctors());
  await waitFor(() => expect(result.current.allDoctors).toEqual(rows(false)));
  let oldRead!: Promise<void>;
  let currentRead!: Promise<void>;
  await act(async () => {
    oldRead = result.current.refresh();
    currentRead = result.current.refresh();
  });
  expect(reads).toBe(3);
  await act(async () => {
    current.reject(new Error('SYNTHETIC latest list unavailable'));
    await currentRead;
  });
  expect(result.current.error).toContain('SYNTHETIC latest list unavailable');
  await act(async () => {
    older.resolve({ data: rows(true) });
    await oldRead;
  });
  expect(result.current.allDoctors).toEqual(rows(false));
  expect(result.current.error).toContain('SYNTHETIC latest list unavailable');
  await act(async () => { await result.current.refresh(); });
  expect(result.current.allDoctors).toEqual(latestRows);
  expect(result.current.error).toBeNull();
  expect(reads).toBe(4);
  expect(transport.put).not.toHaveBeenCalled();
});

it.each([
  'A fails, then B succeeds',
  'A succeeds, then B succeeds',
  'B succeeds, then A succeeds',
  'B fails, then A succeeds',
] as const)('reconciles recovery-link list reads: %s', async (order) => {
  const aPut = defer<{ data: unknown }>();
  const bList = defer<{ data: ReturnType<typeof rows> }>();
  const aList = defer<{ data: ReturnType<typeof rows> }>();
  const initialRows = [doctor(54, userA, 4)];
  // B has an existing user account, but no linked doctor until the POST.
  const createdB = doctor(55, userB, 23);
  const capturedBList = [...initialRows, createdB];
  const capturedAList = [doctor(54, userA, 18), createdB];
  let listReads = 0;
  let bCreated = false;

  transport.get.mockImplementation((url: string, config?: { params?: { doctor_id?: number } }) => {
    if (url === '/admin/doctors') {
      listReads += 1;
      if (listReads === 1) return Promise.resolve({ data: initialRows });
      if (listReads === 2 && bCreated) return bList.promise;
      if (listReads === 3) return aList.promise;
      throw new Error(`Unexpected synthetic doctor-list GET: ${listReads}`);
    }
    if (url === '/admin/doctors/available-users') {
      const id = config?.params?.doctor_id;
      return Promise.resolve({ data: id === 54
        ? (bCreated ? [userA] : [userA, userB])
        : bCreated ? [] : [userB] });
    }
    if (url === '/admin/departments') return Promise.resolve({ data: { data: [] } });
    if (url === '/admin/doctors/specialty-vocabulary') {
      return Promise.resolve({ data: [{ code: 'dentistry', title_ru: 'Стоматология' }] });
    }
    if (url === '/admin/doctors/54/website-content') {
      return Promise.resolve({ data: {
        id: 54, active: true, owner_active: true, display_name: 'SYNTHETIC profile A',
        bio_ru: null, bio_uz: null, slug: null, show_on_website: false,
        website_first_published_at: null, slug_locked: false, missing_fields: ['bio_ru', 'bio_uz', 'slug'],
      } });
    }
    if (url === '/admin/doctors-catalog') return Promise.resolve({ data: [] });
    throw new Error(`Unexpected synthetic GET: ${url}`);
  });
  transport.put.mockImplementation((url: string) => {
    if (url !== '/admin/doctors/54') throw new Error(`Unexpected synthetic PUT: ${url}`);
    return aPut.promise;
  });
  transport.post.mockImplementation((url: string) => {
    if (url !== '/admin/doctors') throw new Error(`Unexpected synthetic POST: ${url}`);
    bCreated = true;
    return Promise.resolve({ data: createdB });
  });

  const { user, edit, save, escape } = await mountAdmin();
  await save(await edit(aName), '18');
  await waitFor(() => expect(transport.put).toHaveBeenCalledExactlyOnceWith('/admin/doctors/54',
    expect.objectContaining({ experience_years: 18 })));
  expect(listReads).toBe(1); // A PUT remains pending; its follow-up has not started.
  expect(screen.queryByRole('table', { name: 'Таблица врачей' })).not.toBeInTheDocument();
  await escape();
  expect(screen.queryByRole('table', { name: 'Таблица врачей' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Обновить' })).not.toBeInTheDocument();

  // The advanced recovery action is independent of table loading. Use its
  // actual visible menu and the actual creation form, never force row clicks.
  await user.click(screen.getByRole('button', { name: 'Дополнительно' }));
  await user.click(screen.getByRole('menuitem', { name: 'Привязать существующего пользователя' }));
  const dialogB = await screen.findByRole('dialog');
  const userField = within(dialogB).getByText('Пользователь').parentElement;
  if (!userField) throw new Error('Expected new doctor user field');
  const userSelect = within(userField).getByRole('button');
  await waitFor(() => expect(userSelect).toBeEnabled());
  await user.click(userSelect);
  const userList = await screen.findByRole('listbox');
  expect(within(userList).queryByRole('option', { name: /SYNTHETIC A user/ })).not.toBeInTheDocument();
  await user.click(within(userList).getByRole('option', { name: /SYNTHETIC B user/ }));
  const specialtyField = within(dialogB).getByText('Специальность').parentElement;
  if (!specialtyField) throw new Error('Expected new doctor specialty field');
  const specialtySelect = await within(specialtyField).findByRole('button');
  await user.click(specialtySelect);
  await user.click(within(await screen.findByRole('listbox')).getByRole('option', { name: 'Стоматология' }));
  fireEvent.change(within(dialogB).getByLabelText('Стаж, лет'), { target: { value: '23' } });
  await user.click(within(dialogB).getByRole('button', { name: 'Добавить врача' }));
  await waitFor(() => expect(transport.post).toHaveBeenCalledExactlyOnceWith('/admin/doctors',
    expect.objectContaining({ user_id: 89, specialty: 'dentistry', experience_years: 23 })));
  await waitFor(() => expect(listReads).toBe(2)); // B committed, B GET pending.

  await act(async () => {
    aPut.resolve({ data: doctor(54, userA, 18) });
    await aPut.promise;
  });
  await waitFor(() => expect(listReads).toBe(3));
  const finishA = async () => {
    await act(async () => {
      if (order === 'A fails, then B succeeds') aList.reject(new Error('SYNTHETIC older A follow-up list failed'));
      else aList.resolve({ data: capturedAList });
      await aList.promise.catch(() => undefined);
    });
  };
  const finishB = async () => {
    await act(async () => {
      if (order === 'B fails, then A succeeds') bList.reject(new Error('SYNTHETIC current B list failed'));
      else bList.resolve({ data: capturedBList });
      await bList.promise.catch(() => undefined);
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  };
  if (order.startsWith('A')) {
    await finishA();
    expect(dialogB).toBeVisible(); // A is no longer the current opening.
    await finishB();
  } else {
    await finishB();
    if (order === 'B fails, then A succeeds') {
      expect(screen.getByText('Ошибка загрузки врачей')).toBeVisible();
    } else {
      const table = await screen.findByRole('table', { name: 'Таблица врачей' });
      expect(within(table).getByText(bName)).toBeVisible();
    }
    await finishA();
  }

  expect(transport.put).toHaveBeenCalledTimes(1);
  expect(transport.post).toHaveBeenCalledTimes(1);
  expect(transport.delete).not.toHaveBeenCalled();
  expect(listReads).toBe(3);
  if (order === 'B fails, then A succeeds') {
    // Newer operation's real error must not be hidden by obsolete A success.
    expect(screen.getByText('Ошибка загрузки врачей')).toBeVisible();
    expect(screen.queryByRole('table', { name: 'Таблица врачей' })).not.toBeInTheDocument();
  } else {
    expect(screen.queryByText('Ошибка загрузки врачей')).not.toBeInTheDocument();
    const table = await screen.findByRole('table', { name: 'Таблица врачей' });
    expect(within(table).getByText(bName)).toBeVisible();
    expect(within(table).getByText('23 лет')).toBeVisible();
    if (order !== 'A fails, then B succeeds') {
      // Successful fresher A read includes its actually committed PUT and B.
      expect(within(table).getByText('18 лет')).toBeVisible();
      expect(within(table).queryByText('4 лет')).not.toBeInTheDocument();
    }
  }
});
