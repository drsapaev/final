import '@testing-library/jest-dom';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import RegistrarTabsManager, { type RegistrarTabsManagerHandle } from '../RegistrarTabsManager';
import type { AdminRegistrarTabsResponse, ResolvedRegistrarTab } from '../../../api/registrarTabs';

const apiMocks = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn() }));
const ownerState = vi.hoisted(() => ({
  profile: { id: 1, clinic_id: 1 } as { id: number; clinic_id: number } | null,
  sequence: 0,
}));

vi.mock('../../../stores/auth', () => ({
  getProfileFromStorage: () => ownerState.profile,
  subscribeAuth: () => () => {},
}));

vi.mock('../../../api/registrarTabs', () => ({
  getAdminRegistrarTabs: apiMocks.load,
  saveRegistrarTabs: apiMocks.save,
  registrarTabIdentity: (tab: { target_kind: string; target_id: number }) => `${tab.target_kind}:${tab.target_id}`,
}));

vi.mock('../../../i18n/useTranslation', () => ({
  useTranslation: () => ({
    language: 'en',
    t: (key: string, options?: { name?: string }) => options?.name ? `${key} ${options.name}` : key,
  }),
}));

vi.mock('../QueueProfilesManager', () => ({ default: () => <div>profile-editor</div> }));

const direction: ResolvedRegistrarTab = {
  target_kind: 'profile', target_id: 7, custom_title: null, title: 'SYNTHETIC Direction', title_ru: null,
  profile_key: 'synthetic', queue_tags: ['synthetic'], icon: 'Heart', color: null,
  visible: true, available: true, reason_code: null,
};
const doctor: ResolvedRegistrarTab = {
  target_kind: 'doctor', target_id: 7, custom_title: null, title: 'SYNTHETIC Doctor', title_ru: null,
  profile_key: null, queue_tags: [], icon: null, color: null,
  visible: true, available: true, reason_code: null,
};
const otherDoctor: ResolvedRegistrarTab = { ...doctor, target_id: 9, title: 'SYNTHETIC Other Doctor' };
const newProfile: ResolvedRegistrarTab = {
  ...direction, target_id: 8, profile_key: 'synthetic-new', title: 'SYNTHETIC New Profile',
};

const configuration = (tabs = [direction, doctor], mode: 'legacy' | 'configured' = 'legacy', layout: 'one_level' | 'two_level' = 'one_level'): AdminRegistrarTabsResponse => ({
  mode, version: mode === 'legacy' ? 0 : 2, tabs: tabs.map((tab) => ({ ...tab })),
  layout,
  profile_filters: [{ key: 'synthetic', queue_tags: ['synthetic'], title: 'SYNTHETIC Direction', title_ru: null }],
  options: [direction, doctor, otherDoctor].map((tab) => ({ ...tab })),
});

beforeEach(() => {
  ownerState.profile = { id: ++ownerState.sequence, clinic_id: 1 };
  apiMocks.load.mockReset().mockResolvedValue(configuration());
  apiMocks.save.mockReset().mockImplementation(async (request: { layout?: 'one_level' | 'two_level'; tabs: Array<{ target_kind: string; target_id: number; parent_profile_id?: number | null; title: string | null; visible: boolean }> }) => {
    const options = [direction, doctor, otherDoctor];
    return {
      ...configuration([], 'configured'),
      layout: request.layout ?? 'one_level',
      tabs: request.tabs.map((tab) => {
        const target = options.find((option) => option.target_kind === tab.target_kind && option.target_id === tab.target_id);
        if (!target) throw new Error('Unknown synthetic tab');
        return { ...target, parent_profile_id: tab.parent_profile_id ?? null, visible: tab.visible, custom_title: tab.title, title: tab.title || target.title };
      }),
    };
  });
});

describe('RegistrarTabsManager', () => {
  it('edits and saves one mixed ordered list without changing target identity', async () => {
    const user = userEvent.setup();
    render(<RegistrarTabsManager />);
    expect(await screen.findByText('registrarPanel.rt_legacy_notice')).toBeInTheDocument();
    expect(screen.getByText('registrarPanel.rt_all_departments')).toBeInTheDocument();
    await user.clear(screen.getByRole('textbox', { name: 'registrarPanel.rt_name_label SYNTHETIC Direction — registrarPanel.rt_profile · #7' }));
    await user.type(screen.getByRole('textbox', { name: 'registrarPanel.rt_name_label SYNTHETIC Direction — registrarPanel.rt_profile · #7' }), 'SYNTHETIC Front Desk');
    await user.click(screen.getByRole('checkbox', { name: 'registrarPanel.rt_visible_label SYNTHETIC Doctor — registrarPanel.rt_doctor · #7' }));
    await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_move_up_label SYNTHETIC Doctor — registrarPanel.rt_doctor · #7' }));
    expect(screen.getAllByRole('textbox').map((input) => (input as HTMLInputElement).value)).toEqual(['SYNTHETIC Doctor', 'SYNTHETIC Front Desk']);
    await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_save' }));
    await waitFor(() => expect(apiMocks.save).toHaveBeenCalledWith({
      expected_version: 0,
      layout: 'one_level',
      reason: 'configure_registrar_tabs',
      tabs: [
        { target_kind: 'doctor', target_id: 7, title: null, visible: false },
        { target_kind: 'profile', target_id: 7, title: 'SYNTHETIC Front Desk', visible: true },
      ],
    }));
    expect(await screen.findByText('registrarPanel.rt_saved')).toBeInTheDocument();
  });

  it('saves an explicitly empty list after removing every configured tab', async () => {
    const user = userEvent.setup();
    render(<RegistrarTabsManager />);
    await screen.findByDisplayValue('SYNTHETIC Direction');
    await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_remove_label SYNTHETIC Direction — registrarPanel.rt_profile · #7' }));
    await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_remove_label SYNTHETIC Doctor — registrarPanel.rt_doctor · #7' }));
    expect(screen.getByText('registrarPanel.rt_empty')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_save' }));
    await waitFor(() => expect(apiMocks.save).toHaveBeenCalledWith({ expected_version: 0, layout: 'one_level', tabs: [], reason: 'configure_registrar_tabs' }));
    expect(await screen.findByText('registrarPanel.rt_saved')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('adds only an available unused typed target through the single selector', async () => {
    const user = userEvent.setup();
    render(<RegistrarTabsManager />);
    await screen.findByDisplayValue('SYNTHETIC Direction');
    await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_add_target' }));
    expect(screen.queryByRole('option', { name: 'SYNTHETIC Doctor · #7 — registrarPanel.rt_doctor' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: 'SYNTHETIC Other Doctor · #9 — registrarPanel.rt_doctor' }));
    await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_add' }));
    expect(screen.getAllByRole('textbox')).toHaveLength(3);
    await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_save' }));
    await waitFor(() => expect(apiMocks.save).toHaveBeenCalledWith(expect.objectContaining({
      tabs: expect.arrayContaining([{ target_kind: 'doctor', target_id: 9, title: null, visible: true }]),
    })));
  });

  it('preserves the draft on a stale save and reloads only after an explicit discard action', async () => {
    const user = userEvent.setup();
    apiMocks.save.mockRejectedValue({ response: { status: 409 } });
    render(<RegistrarTabsManager />);
    const input = await screen.findByDisplayValue('SYNTHETIC Direction');
    fireEvent.change(input, { target: { value: 'SYNTHETIC Draft' } });
    await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('registrarPanel.rt_conflict');
    expect(screen.getByDisplayValue('SYNTHETIC Draft')).toBeInTheDocument();
    expect(screen.queryByText('registrarPanel.rt_saved')).not.toBeInTheDocument();
    apiMocks.load.mockResolvedValue(configuration([otherDoctor], 'configured'));
    await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_discard_reload' }));
    expect(await screen.findByDisplayValue('SYNTHETIC Other Doctor')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('SYNTHETIC Draft')).not.toBeInTheDocument();
  });

  it('refreshes profile targets without replacing the draft or its original save version', async () => {
    const user = userEvent.setup();
    const initial = { ...configuration([direction, doctor], 'configured'), options: [direction, doctor] };
    apiMocks.load.mockResolvedValue(initial);
    apiMocks.save.mockRejectedValueOnce({ response: { status: 409 } });
    render(<RegistrarTabsManager />);

    fireEvent.change(await screen.findByDisplayValue('SYNTHETIC Direction'), { target: { value: 'SYNTHETIC Draft' } });
    const targetSelect = screen.getByRole('button', { name: 'registrarPanel.rt_add_target' });
    expect(targetSelect).toBeDisabled();

    apiMocks.load.mockResolvedValue({ ...initial, version: 3, options: [...initial.options, newProfile] });
    act(() => window.dispatchEvent(new CustomEvent('queue-profiles:updated')));
    await waitFor(() => expect(targetSelect).toBeEnabled());
    expect(screen.getByDisplayValue('SYNTHETIC Draft')).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('registrarPanel.rt_conflict');

    await user.click(targetSelect);
    await user.click(screen.getByRole('option', { name: 'SYNTHETIC New Profile · #8 — registrarPanel.rt_profile' }));
    await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_add' }));
    await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_save' }));

    expect(apiMocks.save).toHaveBeenCalledWith({
      expected_version: 2,
      layout: 'one_level',
      tabs: [
        { target_kind: 'profile', target_id: 7, title: 'SYNTHETIC Draft', visible: true },
        { target_kind: 'doctor', target_id: 7, title: null, visible: true },
        { target_kind: 'profile', target_id: 8, title: null, visible: true },
      ],
      reason: 'configure_registrar_tabs',
    });
  });

  it('omits unknown fields from old responses instead of sending a detach', async () => {
    const user = userEvent.setup();
    const legacy = configuration();
    delete legacy.layout;
    apiMocks.load.mockResolvedValue(legacy);
    render(<RegistrarTabsManager />);
    await screen.findByDisplayValue('SYNTHETIC Direction');
    await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_save' }));
    await waitFor(() => expect(apiMocks.save).toHaveBeenCalledTimes(1));
    const body = JSON.parse(JSON.stringify(apiMocks.save.mock.calls[0][0]));
    expect(body).not.toHaveProperty('layout');
    expect(body.tabs[1].target_kind).toBe('doctor');
    expect(body.tabs[1]).not.toHaveProperty('parent_profile_id');
  });

  it('requires saving a deliberate detach before deleting a linked target', async () => {
    const user = userEvent.setup();
    apiMocks.load.mockResolvedValue(configuration(
      [direction, { ...doctor, parent_profile_id: direction.target_id }], 'configured', 'two_level',
    ));
    render(<RegistrarTabsManager />);
    await screen.findByDisplayValue('SYNTHETIC Direction');
    const remove = () => screen.getAllByRole('button', { name: /rt_remove_label/ });
    expect(remove()).toHaveLength(2);
    for (const button of remove()) expect(button).toBeDisabled();
    await user.click(screen.getByRole('button', { name: /rt_parent_profile_label/ }));
    await user.click(screen.getByRole('option', { name: 'registrarPanel.rt_no_parent' }));
    for (const button of remove()) expect(button).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_save' }));
    await waitFor(() => expect(remove()[0]).toBeEnabled());
    expect(apiMocks.save).toHaveBeenCalledWith(expect.objectContaining({
      tabs: expect.arrayContaining([expect.objectContaining({ target_kind: 'doctor', parent_profile_id: null })]),
    }));
  });

  it('saves a two-level layout with an explicit doctor-to-direction parent', async () => {
    const user = userEvent.setup();
    apiMocks.load.mockResolvedValue(configuration([direction, doctor], 'configured', 'one_level'));
    render(<RegistrarTabsManager />);
    await screen.findByDisplayValue('SYNTHETIC Direction');

    await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_layout' }));
    await user.click(screen.getByRole('option', { name: 'registrarPanel.rt_layout_two_level' }));
    await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_parent_profile_label SYNTHETIC Doctor — registrarPanel.rt_doctor · #7' }));
    await user.click(screen.getByRole('option', { name: 'SYNTHETIC Direction' }));
    await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_save' }));

    await waitFor(() => expect(apiMocks.save).toHaveBeenCalledWith({
      expected_version: 2,
      layout: 'two_level',
      reason: 'configure_registrar_tabs',
      tabs: [
        { target_kind: 'profile', target_id: 7, title: null, visible: true },
        { target_kind: 'doctor', target_id: 7, parent_profile_id: 7, title: null, visible: true },
      ],
    }));
  });

  it('waits for a save in flight before reloading profile targets', async () => {
    const user = userEvent.setup();
    const initial = { ...configuration([direction, doctor], 'configured'), options: [direction, doctor] };
    const savedDirection = { ...direction, custom_title: 'SYNTHETIC Saved', title: 'SYNTHETIC Saved' };
    const saved = { ...initial, version: 3, tabs: [savedDirection, doctor] };
    let resolveSave!: (response: AdminRegistrarTabsResponse) => void;
    apiMocks.load.mockResolvedValue(initial);
    apiMocks.save.mockReturnValueOnce(new Promise<AdminRegistrarTabsResponse>((resolve) => { resolveSave = resolve; }));
    render(<RegistrarTabsManager />);

    fireEvent.change(await screen.findByDisplayValue('SYNTHETIC Direction'), { target: { value: 'SYNTHETIC Saved' } });
    await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_save' }));
    act(() => window.dispatchEvent(new CustomEvent('queue-profiles:updated')));
    expect(apiMocks.load).toHaveBeenCalledTimes(1);

    apiMocks.load.mockResolvedValue({ ...saved, options: [...initial.options, newProfile] });
    await act(async () => { resolveSave(saved); });

    expect(await screen.findByText('registrarPanel.rt_saved')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'registrarPanel.rt_add_target' })).toBeEnabled());
    expect(apiMocks.load).toHaveBeenCalledTimes(2);
    expect(screen.getByDisplayValue('SYNTHETIC Saved')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'registrarPanel.rt_save' })).toBeDisabled();
  });

  it('distinguishes a failed read from an empty configuration and can retry', async () => {
    const user = userEvent.setup();
    apiMocks.load.mockRejectedValueOnce(new Error('Synthetic network failure'));
    render(<RegistrarTabsManager />);
    expect(await screen.findByRole('alert')).toHaveTextContent('registrarPanel.rt_load_error');
    expect(screen.queryByText('registrarPanel.rt_empty')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'registrarPanel.rt_save' })).toBeDisabled();
    apiMocks.load.mockResolvedValue(configuration([], 'configured'));
    await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_retry' }));
    expect(await screen.findByText('registrarPanel.rt_empty')).toBeInTheDocument();
  });

  it('keeps unavailable configured targets visible to the administrator for repair', async () => {
    apiMocks.load.mockResolvedValue(configuration([{ ...doctor, available: false, reason_code: 'target_missing' }], 'configured'));
    render(<RegistrarTabsManager />);
    expect(await screen.findByText('registrarPanel.rt_unavailable')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'registrarPanel.rt_remove_label SYNTHETIC Doctor — registrarPanel.rt_doctor · #7' })).toBeEnabled();
  });

  it('restores an owner draft after route remount with its original expected version', async () => {
    apiMocks.load.mockResolvedValue(configuration([direction, doctor], 'configured'));
    const first = render(<RegistrarTabsManager />);
    fireEvent.change(await screen.findByDisplayValue('SYNTHETIC Direction'), { target: { value: 'SYNTHETIC Retained Draft' } });
    first.unmount();

    apiMocks.load.mockResolvedValue({ ...configuration([otherDoctor], 'configured'), version: 3 });
    render(<RegistrarTabsManager />);
    expect(await screen.findByDisplayValue('SYNTHETIC Retained Draft')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('registrarPanel.rt_conflict');
    await userEvent.setup().click(screen.getByRole('button', { name: 'registrarPanel.rt_save' }));
    await waitFor(() => expect(apiMocks.save).toHaveBeenCalledWith(expect.objectContaining({
      expected_version: 2,
      tabs: expect.arrayContaining([{ target_kind: 'profile', target_id: 7, title: 'SYNTHETIC Retained Draft', visible: true }]),
    })));
  });

  it('does not reveal a retained draft until a current-owner read succeeds', async () => {
    const first = render(<RegistrarTabsManager />);
    fireEvent.change(await screen.findByDisplayValue('SYNTHETIC Direction'), { target: { value: 'SYNTHETIC Private Draft' } });
    first.unmount();

    apiMocks.load.mockRejectedValueOnce({ response: { status: 403 } });
    render(<RegistrarTabsManager />);
    expect(await screen.findByRole('alert')).toHaveTextContent('registrarPanel.rt_load_error');
    expect(screen.queryByDisplayValue('SYNTHETIC Private Draft')).not.toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'registrarPanel.rt_retry' }));
    expect(await screen.findByDisplayValue('SYNTHETIC Private Draft')).toBeInTheDocument();
  });

  it.each(['user', 'clinic', 'unknown'] as const)('does not restore a draft for a different or unknown %s owner', async (change) => {
    const first = render(<RegistrarTabsManager />);
    fireEvent.change(await screen.findByDisplayValue('SYNTHETIC Direction'), { target: { value: 'SYNTHETIC Owner Draft' } });
    first.unmount();

    if (change === 'user') ownerState.profile = { id: 100000, clinic_id: 1 };
    if (change === 'clinic') ownerState.profile = { id: ownerState.sequence, clinic_id: 2 };
    if (change === 'unknown') ownerState.profile = null;
    render(<RegistrarTabsManager />);
    expect(await screen.findByDisplayValue('SYNTHETIC Direction')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('SYNTHETIC Owner Draft')).not.toBeInTheDocument();
  });

  it('never caches a draft while the authenticated owner is unknown', async () => {
    ownerState.profile = null;
    const first = render(<RegistrarTabsManager />);
    fireEvent.change(await screen.findByDisplayValue('SYNTHETIC Direction'), { target: { value: 'SYNTHETIC Unknown Draft' } });
    first.unmount();
    render(<RegistrarTabsManager />);
    expect(await screen.findByDisplayValue('SYNTHETIC Direction')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('SYNTHETIC Unknown Draft')).not.toBeInTheDocument();
  });

  it.each(['reload', 'discard', 'save'] as const)('clears the retained draft after explicit %s', async (action) => {
    const handle = React.createRef<RegistrarTabsManagerHandle>();
    const first = render(<RegistrarTabsManager ref={handle} />);
    fireEvent.change(await screen.findByDisplayValue('SYNTHETIC Direction'), { target: { value: 'SYNTHETIC Cleared Draft' } });
    const user = userEvent.setup();
    if (action === 'reload') {
      await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_discard_reload' }));
      await screen.findByDisplayValue('SYNTHETIC Direction');
    } else if (action === 'discard') {
      act(() => handle.current?.discardDraft());
    } else {
      await user.click(screen.getByRole('button', { name: 'registrarPanel.rt_save' }));
      await screen.findByText('registrarPanel.rt_saved');
    }
    first.unmount();

    apiMocks.load.mockResolvedValue({ ...configuration([otherDoctor], 'configured'), version: 9 });
    render(<RegistrarTabsManager />);
    expect(await screen.findByDisplayValue('SYNTHETIC Other Doctor')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('SYNTHETIC Cleared Draft')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
