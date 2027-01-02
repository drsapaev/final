import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@/contexts/ThemeContext';
import AdminDoctors from '../AdminDoctors';

const transport = vi.hoisted(() => ({
  get: vi.fn(), put: vi.fn(), post: vi.fn(), delete: vi.fn(),
}));
vi.mock('../../../api/client', () => ({ api: transport, apiClient: transport, default: transport }));

const userA = { id: 88, full_name: 'SYNTHETIC A user', role: 'Doctor', is_active: true, linked_doctor_id: 54 };
const userB = { id: 89, full_name: 'SYNTHETIC B user', role: 'Doctor', is_active: true, linked_doctor_id: 55 };
const aName = 'SYNTHETIC A user';
const bName = 'SYNTHETIC B user';
const doctor = (id: number, user: typeof userA, years: number) => ({
  id, user_id: user.id, specialty: 'dentistry', active: true,
  experience_years: years, user: { ...user },
});
const rows = () => [doctor(54, userA, 4), doctor(55, userB, 9)];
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
  const bUsers = defer<UsersResponse>();
  let bUsersRequested = false;
  transport.get.mockImplementation((url: string, config?: { params?: { doctor_id?: number } }) => {
    if (url === '/admin/doctors') return Promise.resolve({ data: rows() });
    if (url === '/admin/departments') return Promise.resolve({ data: { data: [] } });
    if (url === '/admin/doctors/specialty-vocabulary') return Promise.resolve({ data: [] });
    if (url === '/admin/doctors/available-users') {
      const id = config?.params?.doctor_id;
      if (id === 55 && !bUsersRequested) {
        bUsersRequested = true;
        return bUsers.promise;
      }
      // As in the real endpoint, linked users are excluded from the
      // general list and only the edited doctor's own link is included.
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
  return { bUsers, isBUsersRequested: () => bUsersRequested };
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
  async function escape() {
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  }
  return { user, edit, escape };
}


it('does not let B select a user linked to A while B available-users is pending', async () => {
  const { bUsers, isBUsersRequested } = configureTransport();
  const { user, edit, escape } = await mountAdmin();
  const userSelect = (dialog: HTMLElement) => {
    const field = within(dialog).getByText('Пользователь').parentElement;
    if (!field) throw new Error('Expected user selector field');
    return within(field).getByRole('button');
  };

  const dialogA = await edit(aName);
  const selectA = userSelect(dialogA);
  await waitFor(() => expect(selectA).toHaveTextContent(aName));
  await user.click(selectA);
  const listA = await screen.findByRole('listbox');
  expect(within(listA).getByRole('option', { name: /SYNTHETIC A user/ })).toBeVisible();
  // Explicitly close the select before the normal parent Escape action.
  await user.click(within(listA).getByRole('option', { name: /SYNTHETIC A user/ }));
  await escape();

  const dialogB = await edit(bName);
  await waitFor(() => expect(isBUsersRequested()).toBe(true));
  expect(within(dialogB).getByLabelText('Стаж, лет')).toHaveValue(9);
  const selectB = userSelect(dialogB);
  // B's real scoped GET has not resolved. The invariant permits a temporarily
  // disabled selector; if enabled, inspect and attempt the actual option click.
  let staleChoiceAccepted = false;
  if (!selectB.hasAttribute('disabled')) {
    await user.click(selectB);
    const listB = await screen.findByRole('listbox');
    const oldOption = within(listB).queryByRole('option', { name: /SYNTHETIC A user/ });
    if (oldOption && oldOption.getAttribute('aria-disabled') !== 'true') {
      await user.click(oldOption);
      staleChoiceAccepted = selectB.textContent?.includes(aName) === true;
    }
  }

  // Positive control using the authoritative response for B: the selector
  // resumes, B can be chosen, and A is absent from the new scoped options.
  await act(async () => { bUsers.resolve({ data: [userB] }); await bUsers.promise; });
  await waitFor(() => expect(selectB).toBeEnabled());
  if (selectB.getAttribute('aria-expanded') !== 'true') await user.click(selectB);
  const currentList = await screen.findByRole('listbox');
  expect(within(currentList).queryByRole('option', { name: /SYNTHETIC A user/ })).not.toBeInTheDocument();
  await user.click(within(currentList).getByRole('option', { name: /SYNTHETIC B user/ }));
  expect(selectB).toHaveTextContent(bName);
  expect(transport.get.mock.calls.filter(([url]) => url === '/admin/doctors/available-users').map(([, config]) => config?.params?.doctor_id)).toEqual([undefined, 54, 55]);
  expect(transport.put).not.toHaveBeenCalled();
  expect(transport.post).not.toHaveBeenCalled();
  expect(staleChoiceAccepted, 'A user was actually selectable in B before B response').toBe(false);
});


it.each(['pending', 'failed'])('preserves B binding when options are %s and another field is saved', async (state) => {
  const { bUsers, isBUsersRequested } = configureTransport();
  const { user, edit, escape } = await mountAdmin();
  const dialogA = await edit(aName);
  const fieldA = within(dialogA).getByText('Пользователь').parentElement;
  if (!fieldA) throw new Error('Expected A user field');
  await waitFor(() => expect(within(fieldA).getByRole('button')).toHaveTextContent(aName));
  await escape();

  const dialogB = await edit(bName);
  await waitFor(() => expect(isBUsersRequested()).toBe(true));
  const fieldB = within(dialogB).getByText('Пользователь').parentElement;
  if (!fieldB) throw new Error('Expected B user field');
  const selectB = within(fieldB).getByRole('button');
  expect(selectB).toBeDisabled();
  expect(selectB).toHaveTextContent(bName);
  expect(selectB).not.toHaveTextContent(aName);
  expect(selectB).toHaveAttribute('aria-busy', 'true');
  if (state === 'failed') {
    await act(async () => {
      bUsers.reject(new Error('SYNTHETIC B options read failed'));
      await bUsers.promise.catch(() => undefined);
    });
    expect(selectB).toHaveAttribute('aria-busy', 'false');
    expect(selectB).toBeDisabled();
    expect(selectB).toHaveTextContent(bName);
    expect(selectB).not.toHaveTextContent(aName);
  }
  expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  expect(transport.put).not.toHaveBeenCalled();

  transport.put.mockResolvedValue({ data: doctor(55, userB, 23) });
  fireEvent.change(within(dialogB).getByLabelText('Стаж, лет'), { target: { value: '23' } });
  await user.click(within(dialogB).getByRole('button', { name: 'Сохранить изменения' }));
  await waitFor(() => expect(transport.put).toHaveBeenCalledExactlyOnceWith('/admin/doctors/55',
    expect.objectContaining({ user_id: 89, experience_years: 23 })));
  if (state === 'pending') {
    await act(async () => { bUsers.resolve({ data: [userB] }); await bUsers.promise; });
  }
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(transport.put).toHaveBeenCalledTimes(1);
  expect(transport.post).not.toHaveBeenCalled();
});
