import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@/contexts/ThemeContext';
import AdminDoctors from '../AdminDoctors';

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
  let aUsersHeld = false;
  transport.get.mockImplementation((url: string, config?: { params?: { doctor_id?: number } }) => {
    if (url === '/admin/doctors') return Promise.resolve({ data: rows(aCommitted) });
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
    if (url === '/admin/doctors/55') return bPut.promise;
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

describe('AdminDoctors real useDoctors — deferred follow-up ownership', () => {
  it('retains B from the refreshed list after committed A follow-up settles', async () => {
    const { aUsers, isAUsersHeld } = configureTransport();
    const { edit, save, escape } = await mountAdmin();
    const dialogA = await edit(aName);
    expect(within(dialogA).getByLabelText('Стаж, лет')).toHaveValue(4);
    await save(dialogA, '18');
    await waitFor(() => expect(transport.put).toHaveBeenCalledExactlyOnceWith('/admin/doctors/54',
      expect.objectContaining({ experience_years: 18 })));
    await waitFor(() => expect(isAUsersHeld()).toBe(true));
    // PUT A is already committed, the refresh GET replaced the doctor objects.
    // Only available-users for A is pending. The actual table is visible before
    // we close A and use a normal row action to open B.
    await waitFor(() => expect(transport.get.mock.calls.filter(([url]) => url === '/admin/doctors')).toHaveLength(2));
    await escape();
    const dialogB = await edit(bName);
    const yearsB = within(dialogB).getByLabelText('Стаж, лет');
    expect(yearsB).toHaveValue(11);
    fireEvent.change(yearsB, { target: { value: '23' } });
    await act(async () => { aUsers.resolve({ data: [userA] }); await aUsers.promise; });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
    expect(screen.getByRole('dialog')).toBeVisible();
    expect(within(screen.getByRole('dialog')).getByLabelText('Стаж, лет')).toHaveValue(23);
    expect(transport.put).toHaveBeenCalledTimes(1);
    expect(transport.post).not.toHaveBeenCalled();
  });

  it('retains B current rejection and draft when A follow-up rejects late', async () => {
    const { aUsers, bPut, isAUsersHeld } = configureTransport();
    const { edit, save, escape } = await mountAdmin();
    await save(await edit(aName), '18');
    await waitFor(() => expect(isAUsersHeld()).toBe(true));
    await escape();
    const dialogB = await edit(bName);
    expect(within(dialogB).getByLabelText('Стаж, лет')).toHaveValue(11);
    await save(dialogB, '23');
    await waitFor(() => expect(transport.put).toHaveBeenNthCalledWith(2, '/admin/doctors/55',
      expect.objectContaining({ experience_years: 23 })));
    await act(async () => { bPut.reject(new Error('SYNTHETIC current B error')); await bPut.promise.catch(() => undefined); });
    expect(within(dialogB).getByText('SYNTHETIC current B error')).toBeVisible();
    expect(within(dialogB).getByLabelText('Стаж, лет')).toHaveValue(23);
    await act(async () => { aUsers.reject(new Error('SYNTHETIC stale A follow-up error')); await aUsers.promise.catch(() => undefined); });
    expect(within(dialogB).getByText('SYNTHETIC current B error')).toBeVisible();
    expect(within(dialogB).queryByText('SYNTHETIC stale A follow-up error')).not.toBeInTheDocument();
    expect(within(dialogB).getByLabelText('Стаж, лет')).toHaveValue(23);
    expect(within(dialogB).getByRole('button', { name: 'Сохранить изменения' })).toBeEnabled();
    expect(transport.put).toHaveBeenCalledTimes(2);
    expect(transport.post).not.toHaveBeenCalled();
  });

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
});
