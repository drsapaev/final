import '@testing-library/jest-dom';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
const rows = (fresh: boolean) => [doctor(54, userA, fresh ? 18 : 4), doctor(55, userB, fresh ? 11 : 9)];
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

function configureTransport(delayOnEdit = false) {
  const aUsers = defer<UsersResponse>();
  const bPut = defer<{ data: unknown }>();
  let aCommitted = false;
  let bCommitted = false;
  let aUsersHeld = false;
  transport.get.mockImplementation((url: string, config?: { params?: { doctor_id?: number } }) => {
    if (url === '/admin/doctors') return Promise.resolve({ data: rows(aCommitted).map(row => row.id === 55 && bCommitted ? { ...row, experience_years: 23 } : row) });
    if (url === '/admin/departments') return Promise.resolve({ data: { data: [] } });
    if (url === '/admin/doctors/specialty-vocabulary') return Promise.resolve({ data: [] });
    if (url === '/admin/doctors/available-users') {
      const id = config?.params?.doctor_id;
      if (id === 54 && (delayOnEdit || aCommitted) && !aUsersHeld) {
        aUsersHeld = true;
        return aUsers.promise;
      }
      return Promise.resolve({ data: id === 54 ? [userA] : id === 55 ? [userB] : [userA, userB] });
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
    if (url === '/admin/doctors/55') return bPut.promise.then(response => { bCommitted = true; return response; });
    throw new Error(`Unexpected synthetic PUT: ${url}`);
  });
  return { aUsers, bPut, isAUsersHeld: () => aUsersHeld };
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

describe('AdminDoctors available user selection ownership', () => {
  it('keeps B available-user options when an earlier A edit read resolves late (no saves)', async () => {
    const { aUsers, isAUsersHeld } = configureTransport(true);
    const { user, edit, escape } = await mountAdmin();
    await edit(aName);
    await waitFor(() => expect(isAUsersHeld()).toBe(true));
    await escape();
    const dialogB = await edit(bName);
    const userField = within(dialogB).getByText('Пользователь').parentElement;
    if (!userField) throw new Error('Expected user selector field');
    await waitFor(() => expect(within(userField).getByRole('button', { name: /SYNTHETIC B user/ })).toBeVisible());
    await act(async () => { aUsers.resolve({ data: [userA] }); await aUsers.promise; });
    // Inspect the actual current select options rather than the read-only
    // fallback user summary, which can still look correct despite stale data.
    const select = within(userField).getByRole('button');
    await user.click(select);
    const list = await screen.findByRole('listbox');
    expect(within(list).getByRole('option', { name: /SYNTHETIC B user/ })).toBeVisible();
    expect(within(list).queryByRole('option', { name: /SYNTHETIC A user/ })).not.toBeInTheDocument();
    expect(transport.put).not.toHaveBeenCalled();
    expect(transport.post).not.toHaveBeenCalled();
  });

  it('preserves latest B options when older A fails, but clears on current failure', async () => {
    const pendingA = defer<UsersResponse>();
    const currentFailure = defer<UsersResponse>();
    let bReads = 0;
    transport.get.mockImplementation((url: string, config?: { params?: { doctor_id?: number } }) => {
      if (url === '/admin/doctors') return Promise.resolve({ data: rows(false) });
      const id = config?.params?.doctor_id;
      if (id === 54) return pendingA.promise;
      if (id === 55 && ++bReads === 2) return currentFailure.promise;
      return Promise.resolve({ data: id === 55 ? [userB] : [userA, userB] });
    });
    const { result } = renderHook(() => useDoctors());
    await waitFor(() => expect(result.current.availableUsers).toEqual([userA, userB]));
    let oldA!: Promise<unknown>;
    await act(async () => {
      oldA = result.current.refreshAvailableUsers(54).catch(error => error);
      await result.current.refreshAvailableUsers(55);
    });
    expect(result.current.availableUsers).toEqual([userB]);
    await act(async () => {
      pendingA.reject(new Error('SYNTHETIC stale A'));
      expect(await oldA).toEqual(new Error('SYNTHETIC stale A'));
    });
    expect(result.current.availableUsers).toEqual([userB]);

    let currentB!: Promise<unknown>;
    await act(async () => {
      currentB = result.current.refreshAvailableUsers(55).catch(error => error);
      currentFailure.reject(new Error('SYNTHETIC current B'));
      expect(await currentB).toEqual(new Error('SYNTHETIC current B'));
    });
    expect(result.current.availableUsers).toEqual([]);
    expect(transport.put).not.toHaveBeenCalled();
  });

  it('does not let an old PUT A start a new owner after explicit B refresh', async () => {
    const aPut = defer<{ data: unknown }>();
    const aFollowup = defer<UsersResponse>();
    let aReads = 0;
    transport.put.mockReturnValue(aPut.promise);
    transport.get.mockImplementation((url: string, config?: { params?: { doctor_id?: number } }) => {
      if (url === '/admin/doctors') return Promise.resolve({ data: rows(false) });
      const id = config?.params?.doctor_id;
      if (id === 54 && ++aReads === 2) return aFollowup.promise;
      return Promise.resolve({ data: id === 54 ? [userA] : id === 55 ? [userB] : [userA, userB] });
    });
    const { result } = renderHook(() => useDoctors());
    await waitFor(() => expect(result.current.availableUsers).toEqual([userA, userB]));
    let saveA!: Promise<unknown>;
    await act(async () => {
      await result.current.refreshAvailableUsers(54);
      saveA = result.current.updateDoctor(54, { specialty: 'dentistry' });
      await result.current.refreshAvailableUsers(55);
    });
    expect(result.current.availableUsers).toEqual([userB]);
    await act(async () => { aPut.resolve({ data: doctor(54, userA, 18) }); await aPut.promise; });
    await waitFor(() => expect(aReads).toBe(2));
    await act(async () => {
      aFollowup.resolve({ data: [userA] });
      expect(await saveA).toEqual(doctor(54, userA, 18));
    });
    expect(result.current.availableUsers).toEqual([userB]);
    expect(transport.put).toHaveBeenCalledTimes(1);
    expect(transport.get).toHaveBeenCalledWith('/admin/doctors/available-users', { params: { doctor_id: 54 } });
  });

  it('retains normal follow-up refresh and latest same-doctor request', async () => {
    const oldB = defer<UsersResponse>();
    const newB = { ...userB, full_name: 'SYNTHETIC B updated user' };
    let bReads = 0;
    transport.get.mockImplementation((url: string, config?: { params?: { doctor_id?: number } }) => {
      if (url === '/admin/doctors') return Promise.resolve({ data: rows(false) });
      if (config?.params?.doctor_id === 55) {
        bReads += 1;
        if (bReads === 3) return oldB.promise;
        return Promise.resolve({ data: bReads === 1 ? [userB] : [newB] });
      }
      return Promise.resolve({ data: [userA, userB] });
    });
    transport.put.mockResolvedValue({ data: doctor(55, userB, 11) });
    const { result } = renderHook(() => useDoctors());
    await waitFor(() => expect(result.current.availableUsers).toEqual([userA, userB]));
    await act(async () => { await result.current.refreshAvailableUsers(55); });
    expect(result.current.availableUsers).toEqual([userB]);
    await act(async () => { await result.current.updateDoctor(55, { specialty: 'dentistry' }); });
    expect(result.current.availableUsers).toEqual([newB]);
    let older!: Promise<unknown>;
    await act(async () => {
      older = result.current.refreshAvailableUsers(55);
      await result.current.refreshAvailableUsers(55);
    });
    await act(async () => { oldB.resolve({ data: [userB] }); await older; });
    expect(result.current.availableUsers).toEqual([newB]);
    expect(bReads).toBe(4);
  });
});


describe('AdminDoctors shared requestState ownership (real useDoctors)', () => {
  it('keeps the refreshed doctor table visible after B succeeds and older committed A follow-up fails', async () => {
    const { aUsers, bPut, isAUsersHeld } = configureTransport();
    const { edit, save, escape } = await mountAdmin();
    await save(await edit(aName), '18');
    await waitFor(() => expect(transport.put).toHaveBeenCalledExactlyOnceWith('/admin/doctors/54',
      expect.objectContaining({ experience_years: 18 })));
    await waitFor(() => expect(isAUsersHeld()).toBe(true));
    await waitFor(() => expect(screen.getByRole('table', { name: 'Таблица врачей' })).toBeVisible());
    await escape();

    await save(await edit(bName), '23');
    await waitFor(() => expect(transport.put).toHaveBeenNthCalledWith(2, '/admin/doctors/55',
      expect.objectContaining({ experience_years: 23 })));
    await act(async () => {
      bPut.resolve({ data: doctor(55, userB, 23) });
      await bPut.promise;
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const table = await screen.findByRole('table', { name: 'Таблица врачей' });
    expect(table).toBeVisible();
    const bRow = within(table).getByText(bName).closest('tr');
    if (!bRow) throw new Error('Expected refreshed B row');
    expect(within(bRow).getByText(/23/)).toBeVisible();
    expect(screen.queryByText('Ошибка загрузки врачей')).not.toBeInTheDocument();

    // A was already committed; only its older available-users GET failed.
    // B's own PUT and both follow-up GETs completed successfully.
    await act(async () => {
      aUsers.reject(new Error('SYNTHETIC stale A follow-up error'));
      await aUsers.promise.catch(() => undefined);
    });
    expect(transport.put).toHaveBeenCalledTimes(2);
    expect(transport.post).not.toHaveBeenCalled();
    expect.soft(screen.queryByText('Ошибка загрузки врачей')).not.toBeInTheDocument();
    expect.soft(screen.queryByRole('table', { name: 'Таблица врачей' })).toBeVisible();
  });

  it('still exposes the current operation rejection to its real editor', async () => {
    const { bPut } = configureTransport();
    const { edit, save } = await mountAdmin();
    const dialog = await edit(bName);
    await save(dialog, '23');
    await waitFor(() => expect(transport.put).toHaveBeenCalledExactlyOnceWith('/admin/doctors/55',
      expect.objectContaining({ experience_years: 23 })));
    await act(async () => {
      bPut.reject(new Error('SYNTHETIC current B error'));
      await bPut.promise.catch(() => undefined);
    });
    expect(within(dialog).getByText('SYNTHETIC current B error')).toBeVisible();
    expect(within(dialog).getByLabelText('Стаж, лет')).toHaveValue(23);
    expect(within(dialog).getByRole('button', { name: 'Сохранить изменения' })).toBeEnabled();
    expect(transport.put).toHaveBeenCalledTimes(1);
  });

  it('does not let a pending sibling list GET erase the current mutation follow-up error', async () => {
    const pendingList = defer<{ data: ReturnType<typeof rows> }>();
    const pendingUsers = defer<UsersResponse>();
    let listReads = 0;
    let bReads = 0;
    transport.get.mockImplementation((url: string, config?: { params?: { doctor_id?: number } }) => {
      if (url === '/admin/doctors') {
        return ++listReads === 2 ? pendingList.promise : Promise.resolve({ data: rows(false) });
      }
      if (config?.params?.doctor_id === 55) {
        return ++bReads === 2 ? pendingUsers.promise : Promise.resolve({ data: [userB] });
      }
      return Promise.resolve({ data: [userA, userB] });
    });
    transport.put.mockResolvedValue({ data: doctor(55, userB, 23) });
    const { result } = renderHook(() => useDoctors());
    await waitFor(() => expect(result.current.allDoctors).toEqual(rows(false)));
    let operation!: Promise<unknown>;
    await act(async () => {
      await result.current.refreshAvailableUsers(55);
      operation = result.current.updateDoctor(55, { specialty: 'dentistry' }).catch(error => error);
    });
    await waitFor(() => expect(listReads).toBe(2));
    expect(bReads).toBe(2);
    await act(async () => {
      pendingUsers.reject(new Error('SYNTHETIC current follow-up error'));
      expect(await operation).toEqual(new Error('SYNTHETIC current follow-up error'));
    });
    expect(result.current.error).toContain('SYNTHETIC current follow-up error');
    await act(async () => {
      pendingList.resolve({ data: rows(true) });
      await pendingList.promise;
    });
    // The read may still refresh data, but cannot erase the operation error.
    expect(result.current.allDoctors).toEqual(rows(true));
    expect(result.current.error).toContain('SYNTHETIC current follow-up error');
    expect(transport.put).toHaveBeenCalledTimes(1);
    await act(async () => { await result.current.refresh(); });
    expect(result.current.error).toBeNull();
  });
});
