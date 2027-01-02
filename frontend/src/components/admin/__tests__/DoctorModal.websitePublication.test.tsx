import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ThemeProvider } from '@/contexts/ThemeContext';
import DoctorModal from '../DoctorModal';
import AdminDoctors from '../AdminDoctors';
import { api } from '@/api/client';

const doctorAdminFixture = vi.hoisted(() => ({
  updateDoctor: vi.fn(),
  doctors: [
    { id: 54, user_id: 88, specialty: 'dentistry', active: true, experience_years: 4,
      user: { id: 88, full_name: 'SYNTHETIC Website Doctor', role: 'Doctor', is_active: true } },
    { id: 55, user_id: 89, specialty: 'dentistry', active: true, experience_years: 9,
      user: { id: 89, full_name: 'SYNTHETIC Other Website Doctor', role: 'Doctor', is_active: true } },
  ],
}));

vi.mock('../../../hooks/useDoctors', () => ({
  default: () => ({ doctors: doctorAdminFixture.doctors, availableUsers: [], loading: false,
    error: null, searchTerm: '', filterSpecialization: '', filterDepartment: '', filterStatus: '',
    setSearchTerm: vi.fn(), setFilterSpecialization: vi.fn(), setFilterDepartment: vi.fn(), setFilterStatus: vi.fn(),
    createDoctor: vi.fn(), updateDoctor: doctorAdminFixture.updateDoctor, deleteDoctor: vi.fn(),
    refresh: vi.fn(), refreshAvailableUsers: vi.fn(),
  }),
}));

const doctorWebsiteContent = vi.hoisted(() => ({
  id: 54,
  active: true,
  owner_active: true,
  display_name: 'SYNTHETIC Website Doctor',
  bio_ru: null,
  bio_uz: null,
  slug: null,
  show_on_website: false,
  website_first_published_at: null,
  slug_locked: false,
  missing_fields: ['bio_ru', 'bio_uz', 'slug'],
}));

vi.mock('../../../api/client', () => {
  const initialContent = { ...doctorWebsiteContent };
  const apiMock = {
    get: vi.fn((url: string) => {
      if (url === '/admin/doctors/specialty-vocabulary') return Promise.resolve({ data: [] });
      if (url === '/admin/doctors/54/website-content') return Promise.resolve({ data: initialContent });
      if (url === '/admin/doctors/55/website-content') {
        return Promise.resolve({
          data: {
            ...initialContent,
            id: 55,
            display_name: 'SYNTHETIC Other Website Doctor',
            bio_ru: 'SYNTHETIC biography B',
            bio_uz: 'SYNTHETIC biography B UZ',
            slug: 'synthetic-other-doctor',
            missing_fields: [],
          },
        });
      }
      return Promise.resolve({ data: [] });
    }),
    put: vi.fn((url: string, payload: Record<string, unknown>) => {
      const visible = payload.operation === 'publish' || payload.operation === 'republish' || payload.operation === 'save_published';
      const doctorId = Number(url.match(/\/admin\/doctors\/(\d+)\/website-content$/)?.[1] ?? initialContent.id);
      return Promise.resolve({
        data: {
          ...initialContent,
          id: doctorId,
          ...payload,
          show_on_website: visible,
          website_first_published_at: visible ? '2026-10-08T10:00:00Z' : null,
          slug_locked: visible,
          missing_fields: [],
        },
      });
    }),
    post: vi.fn(),
    delete: vi.fn(),
  };

  return { default: apiMock, api: apiMock, apiClient: apiMock };
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('DoctorModal website publication editor', () => {
  it('saves confirmed experience years in the operational doctor profile', async () => {
    const onSave = vi.fn();
    render(
      <ThemeProvider>
        <DoctorModal
          isOpen
          onClose={vi.fn()}
          doctor={{
            id: 54,
            user_id: 88,
            specialty: 'dentistry',
            active: true,
            experience_years: null,
            user: {
              id: 88,
              full_name: 'SYNTHETIC Website Doctor',
              role: 'Doctor',
              is_active: true,
            },
          }}
          onSave={onSave}
          availableUsers={[]}
        />
      </ThemeProvider>,
    );

    const experience = await screen.findByLabelText('Стаж, лет');
    fireEvent.change(experience, { target: { value: '18' } });
    fireEvent.submit(experience.closest('form') as HTMLFormElement);

    await waitFor(() => expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ experienceYears: '18' }),
    ));
  });

  it('rejects experience above 100 years before saving', async () => {
    const onSave = vi.fn();
    render(
      <ThemeProvider>
        <DoctorModal
          isOpen
          onClose={vi.fn()}
          doctor={{
            id: 54,
            user_id: 88,
            specialty: 'dentistry',
            active: true,
            experience_years: null,
            user: {
              id: 88,
              full_name: 'SYNTHETIC Website Doctor',
              role: 'Doctor',
              is_active: true,
            },
          }}
          onSave={onSave}
          availableUsers={[]}
        />
      </ThemeProvider>,
    );

    const experience = await screen.findByLabelText('Стаж, лет');
    expect(experience).toHaveAttribute('max', '100');
    fireEvent.change(experience, { target: { value: '101' } });
    fireEvent.submit(experience.closest('form') as HTMLFormElement);

    expect(await screen.findByText('Введите целое число лет от 0 до 100.')).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('saves the selected professional category in the working doctor profile', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(
      <ThemeProvider>
        <DoctorModal
          isOpen
          onClose={vi.fn()}
          doctor={{
            id: 54,
            user_id: 88,
            specialty: 'dentistry',
            active: true,
            professional_category: null,
            user: {
              id: 88,
              full_name: 'SYNTHETIC Website Doctor',
              role: 'Doctor',
              is_active: true,
            },
          }}
          onSave={onSave}
          availableUsers={[]}
        />
      </ThemeProvider>,
    );

    const category = await screen.findByRole('button', { name: 'Квалификационная категория' });
    await user.click(category);
    await user.click(await screen.findByRole('option', { name: 'Высшая категория' }));
    fireEvent.submit(category.closest('form') as HTMLFormElement);

    await waitFor(() => expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ professional_category: 'highest' }),
    ));
  });

  it('keeps website publication actions separate and locks the slug after first publish', async () => {
    const user = userEvent.setup();
    render(
      <ThemeProvider>
        <DoctorModal
          isOpen
          onClose={vi.fn()}
          doctor={{
            id: 54,
            user_id: 88,
            specialty: 'dentistry',
            active: true,
            user: {
              id: 88,
              full_name: 'SYNTHETIC Website Doctor',
              role: 'Doctor',
              is_active: true,
            },
          }}
          onSave={vi.fn()}
          availableUsers={[]}
        />
      </ThemeProvider>,
    );

    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/admin/doctors/54/website-content'));
    await screen.findByRole('textbox', { name: /Биография на русском/ });

    fireEvent.change(screen.getByRole('textbox', { name: /Биография на русском/ }), {
      target: { value: 'SYNTHETIC описание врача.' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: /Биография на узбекском/ }), {
      target: { value: 'SYNTHETIC shifokor tarjimai holi.' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: /Адрес страницы/ }), {
      target: { value: 'synthetic-doctor' },
    });

    await user.click(screen.getByRole('button', { name: 'Опубликовать' }));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith(
      '/admin/doctors/54/website-content',
      expect.objectContaining({ operation: 'publish', slug: 'synthetic-doctor' }),
    ));

    expect(await screen.findByText('Опубликовано')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /Адрес страницы/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Сохранить опубликованные изменения' })).toBeInTheDocument();
  });

  it('ignores a pending save after the modal switches to another doctor', async () => {
    const user = userEvent.setup();
    let resolveDoctorASave: ((response: Awaited<ReturnType<typeof api.put>>) => void) | undefined;
    vi.mocked(api.put).mockImplementationOnce(
      () => new Promise((resolve) => { resolveDoctorASave = resolve; }),
    );

    const renderDoctor = (id: number | string, name: string) => (
      <ThemeProvider>
        <DoctorModal
          isOpen
          onClose={vi.fn()}
          doctor={{
            id,
            user_id: 88,
            specialty: 'dentistry',
            active: true,
            user: {
              id: 88,
              full_name: name,
              role: 'Doctor',
              is_active: true,
            },
          }}
          onSave={vi.fn()}
          availableUsers={[]}
        />
      </ThemeProvider>
    );

    const { rerender } = render(renderDoctor(54, 'SYNTHETIC Website Doctor'));
    const bioRu = () => screen.getByLabelText(/Биография на русском/);
    const bioUz = () => screen.getByLabelText(/Биография на узбекском/);
    const slug = () => screen.getByLabelText(/Адрес страницы/);

    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/admin/doctors/54/website-content'));
    await waitFor(() => expect(bioRu()).toHaveValue(''));
    fireEvent.change(bioRu(), { target: { value: 'SYNTHETIC doctor A biography' } });
    fireEvent.change(bioUz(), { target: { value: 'SYNTHETIC doctor A biography UZ' } });
    fireEvent.change(slug(), { target: { value: 'synthetic-doctor-a' } });
    await user.click(screen.getByRole('button', { name: 'Сохранить черновик' }));

    await waitFor(() => expect(api.put).toHaveBeenCalledWith(
      '/admin/doctors/54/website-content',
      expect.objectContaining({
        operation: 'save_draft',
        bio_ru: 'SYNTHETIC doctor A biography',
      }),
    ));

    rerender(renderDoctor('55', 'SYNTHETIC Other Website Doctor'));
    await waitFor(() => expect(bioRu()).toHaveValue('SYNTHETIC biography B'));
    expect(screen.getByRole('button', { name: 'Сохранить черновик' })).toBeEnabled();

    fireEvent.change(bioRu(), { target: { value: 'SYNTHETIC doctor B updated biography' } });
    fireEvent.change(bioUz(), { target: { value: 'SYNTHETIC doctor B updated biography UZ' } });
    await user.click(screen.getByRole('button', { name: 'Сохранить черновик' }));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith(
      '/admin/doctors/55/website-content',
      expect.objectContaining({
        operation: 'save_draft',
        bio_ru: 'SYNTHETIC doctor B updated biography',
      }),
    ));
    expect(await screen.findByText('Профиль сайта сохранён.')).toBeInTheDocument();

    resolveDoctorASave?.({
      data: {
        ...doctorWebsiteContent,
        bio_ru: 'SYNTHETIC doctor A biography',
        bio_uz: 'SYNTHETIC doctor A biography UZ',
        slug: 'synthetic-doctor-a',
        operation: 'save_draft',
      },
    } as Awaited<ReturnType<typeof api.put>>);

    await waitFor(() => expect(bioRu()).toHaveValue('SYNTHETIC doctor B updated biography'));
    expect(bioUz()).toHaveValue('SYNTHETIC doctor B updated biography UZ');
    expect(api.put).toHaveBeenCalledTimes(2);
  });
});


describe('AdminDoctors operational editor ownership', () => {
  afterEach(() => {
    // A timed-out test may leave a queued mockReturnValueOnce for the next editor.
    doctorAdminFixture.updateDoctor.mockReset();
  });

  function dialogButton(dialog: HTMLElement, name: string) {
    const button = within(dialog).getByText(name).closest('button');
    if (!button) throw new Error('Expected a doctor editor button');
    expect(button).toHaveAccessibleName(name);
    return button;
  }

  it.each([
    ['different doctor', 'SYNTHETIC Other Website Doctor', 9, 55],
    ['same doctor', 'SYNTHETIC Website Doctor', 4, 54],
  ])('keeps %s open after A save settles following an actual Escape and row Edit', async (_case, nextDoctor, initialYears, nextId) => {
    let finishSave!: () => void;
    const pending = new Promise<void>(resolve => { finishSave = resolve; });
    doctorAdminFixture.updateDoctor.mockReturnValueOnce(pending);
    const user = userEvent.setup();
    render(<ThemeProvider><AdminDoctors /></ThemeProvider>);

    const editRow = async (name: string) => {
      const label = await screen.findByText(name);
      const row = label.closest('tr');
      if (!row) throw new Error('Expected synthetic doctor row');
      await user.click(within(row).getByRole('button', { name: 'Редактировать врача' }));
    };
    await editRow('SYNTHETIC Website Doctor');
    const dialogA = await screen.findByRole('dialog');
    const yearsA = within(dialogA).getByLabelText('Стаж, лет');
    expect(yearsA).toHaveValue(4);
    fireEvent.change(yearsA, { target: { value: '18' } });
    await user.click(dialogButton(dialogA, 'Сохранить изменения'));
    await waitFor(() => expect(doctorAdminFixture.updateDoctor).toHaveBeenCalledExactlyOnceWith(54,
      expect.objectContaining({ experienceYears: '18' })));
    expect(dialogButton(dialogA, 'Отмена')).toBeDisabled();
    expect(dialogButton(dialogA, 'Сохранить изменения')).toBeDisabled();

    // Escape is still an enabled native modal dismissal path while the form
    // footer is disabled. Only click the background row after the dialog's
    // actual delayed close, never behind an open overlay.
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await editRow(nextDoctor);
    const dialogB = await screen.findByRole('dialog');
    const yearsB = within(dialogB).getByLabelText('Стаж, лет');
    expect(yearsB).toHaveValue(initialYears);
    fireEvent.change(yearsB, { target: { value: '23' } });
    expect(yearsB).toHaveValue(23);
    expect(dialogButton(dialogB, 'Сохранить изменения')).toBeEnabled();

    await act(async () => { finishSave(); await pending; });
    // Wait past the hook's 300ms close deadline so a wrongly scheduled
    // close is observable rather than passing before its timer fires.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
    expect(screen.getByRole('dialog')).toBeVisible();
    expect(within(screen.getByRole('dialog')).getByLabelText('Стаж, лет')).toHaveValue(23);
    expect(doctorAdminFixture.updateDoctor).toHaveBeenCalledTimes(1);

    // The new editor still accepts its deliberate save; only that opening
    // closes and only its chosen doctor receives the second payload.
    doctorAdminFixture.updateDoctor.mockResolvedValueOnce(undefined);
    await user.click(dialogButton(screen.getByRole('dialog'), 'Сохранить изменения'));
    await waitFor(() => expect(doctorAdminFixture.updateDoctor).toHaveBeenNthCalledWith(2, nextId,
      expect.objectContaining({ experienceYears: '23' })));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(doctorAdminFixture.updateDoctor).toHaveBeenCalledTimes(2);
  });

  it('ignores a late A rejection without unlocking or showing an error in saving B', async () => {
    let rejectA!: (error: Error) => void;
    let rejectB!: (error: Error) => void;
    const pendingA = new Promise<void>((_, reject) => { rejectA = reject; });
    const pendingB = new Promise<void>((_, reject) => { rejectB = reject; });
    doctorAdminFixture.updateDoctor.mockReturnValueOnce(pendingA).mockReturnValueOnce(pendingB);
    const user = userEvent.setup();
    render(<ThemeProvider><AdminDoctors /></ThemeProvider>);

    const openDoctor = async (name: string, years: string) => {
      const row = (await screen.findByText(name)).closest('tr');
      if (!row) throw new Error('Expected synthetic doctor row');
      await user.click(within(row).getByRole('button', { name: 'Редактировать врача' }));
      const dialog = await screen.findByRole('dialog');
      fireEvent.change(within(dialog).getByLabelText('Стаж, лет'), { target: { value: years } });
      await user.click(dialogButton(dialog, 'Сохранить изменения'));
      return dialog;
    };

    await openDoctor('SYNTHETIC Website Doctor', '18');
    await waitFor(() => expect(doctorAdminFixture.updateDoctor).toHaveBeenNthCalledWith(1, 54,
      expect.objectContaining({ experienceYears: '18' })));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const dialogB = await openDoctor('SYNTHETIC Other Website Doctor', '23');
    await waitFor(() => expect(doctorAdminFixture.updateDoctor).toHaveBeenNthCalledWith(2, 55,
      expect.objectContaining({ experienceYears: '23' })));
    const saveB = dialogButton(dialogB, 'Сохранить изменения');
    expect(saveB).toBeDisabled();

    await act(async () => {
      rejectA(new Error('SYNTHETIC stale A error'));
      await pendingA.catch(() => undefined);
    });
    expect(dialogB).toBeVisible();
    expect(within(dialogB).getByLabelText('Стаж, лет')).toHaveValue(23);
    expect(saveB).toBeDisabled();
    expect(dialogButton(dialogB, 'Отмена')).toBeDisabled();
    expect(within(dialogB).queryByText('SYNTHETIC stale A error')).not.toBeInTheDocument();
    expect(doctorAdminFixture.updateDoctor).toHaveBeenCalledTimes(2);

    // Only B's own rejection may unlock its editor and display its error.
    await act(async () => {
      rejectB(new Error('SYNTHETIC current B error'));
      await pendingB.catch(() => undefined);
    });
    expect(within(dialogB).getByText('SYNTHETIC current B error')).toBeVisible();
    expect(saveB).toBeEnabled();
    expect(within(dialogB).getByLabelText('Стаж, лет')).toHaveValue(23);
    await user.click(dialogButton(dialogB, 'Отмена'));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(doctorAdminFixture.updateDoctor).toHaveBeenCalledTimes(2);
  });
});
