import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedRegistrarTab, RegistrarTabsResponse } from '../../../api/registrarTabs';
import { toDoctorId } from '../../../types/domain/branded';

vi.mock('../../../api/registrarTabs', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../api/registrarTabs')>(), getRegistrarTabs: vi.fn(),
}));
vi.mock('../../../i18n/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../../utils/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() } }));
import Tabs, { doctorTabButtonIdFor, tabButtonIdFor } from '../Tabs';
import { getRegistrarTabs } from '../../../api/registrarTabs';

const profile = (id: number, key: string, title: string, tags = [key]): ResolvedRegistrarTab => ({
  target_kind: 'profile', target_id: id, custom_title: null, title, title_ru: title,
  profile_key: key, queue_tags: tags, icon: 'Heart', color: 'var(--mac-accent)',
  visible: true, available: true, reason_code: null,
});
const doctor = (id: number, title: string, parentProfileId: number | null = null): ResolvedRegistrarTab => ({
  target_kind: 'doctor', target_id: id, custom_title: null, title, title_ru: title,
  parent_profile_id: parentProfileId,
  profile_key: null, queue_tags: [], icon: 'UserCheck', color: null,
  visible: true, available: true, reason_code: null,
});
const standard = [profile(1, 'cardiology', 'SYNTHETIC Cardiology'), profile(2, 'ecg', 'SYNTHETIC ECG')];
const response = (tabs: ResolvedRegistrarTab[] = standard, layout: 'one_level' | 'two_level' = 'one_level'): RegistrarTabsResponse => ({
  mode: 'configured', version: 1, tabs,
  layout,
  profile_filters: tabs.filter((tab) => tab.target_kind === 'profile').map((tab) => ({
    key: tab.profile_key!, queue_tags: tab.queue_tags, title: tab.title, title_ru: tab.title_ru,
  })),
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getRegistrarTabs).mockResolvedValue(response());
});
afterEach(() => cleanup());

describe('unified configured registrar strip', () => {
  it('jumps between 25 configured profiles and doctors without relying on names or array offsets', async () => {
    const profiles = Array.from({ length: 23 }, (_, index) =>
      profile(index + 1, `dept-${index + 1}`, `SYNTHETIC Profile ${index + 1}`));
    vi.mocked(getRegistrarTabs).mockResolvedValue(response([
      ...profiles, doctor(7, 'SYNTHETIC Neuro'), doctor(8, 'SYNTHETIC Neuro'),
      { ...doctor(9, 'SYNTHETIC Hidden'), visible: false },
    ]));
    const onDoctorChange = vi.fn();
    const onTabChange = vi.fn();
    render(<Tabs quickSelect activeDoctorId={8} doctorStats={{ 8: { todayCount: 3, hasPendingPayments: true } }}
      onDoctorChange={onDoctorChange} onTabChange={onTabChange} />);
    const picker = await screen.findByRole('combobox', { name: 'registrarPanel.rt_add_target' });
    expect(picker).toHaveValue('doctor:8');
    expect(within(picker).getAllByRole('option')).toHaveLength(26);
    expect(within(picker).getByRole('option', { selected: true })).toHaveTextContent(
      'SYNTHETIC Neuro · #8 · registrarPanel.pending_payments, registrarPanel.today: 3');
    expect(screen.queryByText('SYNTHETIC Hidden')).not.toBeInTheDocument();
    expect(screen.getAllByRole('tab')).toHaveLength(25);
    fireEvent.change(picker, { target: { value: 'doctor:7' } });
    expect(onDoctorChange).toHaveBeenCalledWith(7);
    fireEvent.change(picker, { target: { value: 'profile:7' } });
    expect(onTabChange).toHaveBeenCalledWith('dept-7');
    fireEvent.click(screen.getByRole('button', { name: 'queue.all_departments' }));
    expect(onDoctorChange).toHaveBeenLastCalledWith(null);
  });

  it('keeps the specific doctor selected in the picker when its parent tab is active', async () => {
    const doctors = Array.from({ length: 7 }, (_, i) => doctor(i + 1, 'SYNTHETIC Doctor', 1));
    vi.mocked(getRegistrarTabs).mockResolvedValue(response([...standard, ...doctors], 'two_level'));
    const onDoctorChange = vi.fn();
    render(<Tabs quickSelect activeDoctorId={3} onDoctorChange={onDoctorChange} />);
    const picker = await screen.findByRole('combobox', { name: 'registrarPanel.rt_add_target' });
    expect(picker).toHaveValue('doctor:3');
    expect(screen.getByRole('tab', { name: 'SYNTHETIC Cardiology' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.change(picker, { target: { value: 'doctor:5' } });
    expect(onDoctorChange).toHaveBeenCalledWith(5);
    fireEvent.click(screen.getByRole('button', { name: 'queue.all_departments' }));
    expect(onDoctorChange).toHaveBeenLastCalledWith(null);
  });

  it('keeps a saved empty list empty instead of appending doctors from the catalog', async () => {
    const onProfilesLoaded = vi.fn();
    vi.mocked(getRegistrarTabs).mockResolvedValue(response([]));
    render(<Tabs doctors={[{ id: toDoctorId(42), full_name: 'SYNTHETIC Doctor' }]} onProfilesLoaded={onProfilesLoaded} />);
    await waitFor(() => expect(onProfilesLoaded).toHaveBeenCalledWith([]));
    expect(screen.queryAllByRole('tab')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'queue.all_departments' })).toBeVisible();
  });

  it('preserves configured mixed order and invokes existing typed selection callbacks', async () => {
    vi.mocked(getRegistrarTabs).mockResolvedValue(response([
      doctor(7, 'SYNTHETIC First doctor'), standard[0], doctor(8, 'SYNTHETIC Last doctor'), standard[1],
    ]));
    const onDoctorChange = vi.fn();
    const onTabChange = vi.fn();
    render(<Tabs activeDoctorId={7} onDoctorChange={onDoctorChange} onTabChange={onTabChange} />);
    const first = await screen.findByRole('tab', { name: 'SYNTHETIC First doctor' });
    const tabs = within(screen.getByRole('tablist')).getAllByRole('tab');
    expect(tabs.map((tab) => tab.getAttribute('aria-label'))).toEqual([
      'SYNTHETIC First doctor', 'SYNTHETIC Cardiology', 'SYNTHETIC Last doctor', 'SYNTHETIC ECG',
    ]);
    expect(first.id).toBe(doctorTabButtonIdFor(7));
    expect(first).toHaveAttribute('aria-selected', 'true');
    expect(tabs[1].id).toBe(tabButtonIdFor('cardiology'));
    fireEvent.click(tabs[1]);
    expect(onTabChange).toHaveBeenCalledWith('cardiology');
    fireEvent.click(tabs[2]);
    expect(onDoctorChange).toHaveBeenCalledWith(8);
    fireEvent.click(first);
    expect(onDoctorChange).toHaveBeenCalledWith(null);
  });

  it('groups only explicitly assigned doctors below their direction and keeps unassigned doctors on the first level', async () => {
    vi.mocked(getRegistrarTabs).mockResolvedValue(response([
      standard[0], doctor(7, 'SYNTHETIC Assigned doctor', 1), doctor(9, 'SYNTHETIC Colleague', 1), doctor(8, 'SYNTHETIC Unassigned doctor'), standard[1],
    ], 'two_level'));
    const onDoctorChange = vi.fn();
    render(<Tabs activeTab="cardiology" onDoctorChange={onDoctorChange} />);

    const profileTab = await screen.findByRole('tab', { name: 'SYNTHETIC Cardiology' });
    const tablists = screen.getAllByRole('tablist');
    expect(tablists).toHaveLength(2);
    expect(within(tablists[0]).getAllByRole('tab').map((tab) => tab.getAttribute('aria-label'))).toEqual([
      'SYNTHETIC Cardiology', 'SYNTHETIC Unassigned doctor', 'SYNTHETIC ECG',
    ]);
    expect(within(tablists[1]).getAllByRole('tab').map((tab) => tab.getAttribute('aria-label'))).toEqual([
      'SYNTHETIC Assigned doctor', 'SYNTHETIC Colleague',
    ]);
    expect(profileTab).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(within(tablists[1]).getByRole('tab', { name: 'SYNTHETIC Assigned doctor' }));
    expect(onDoctorChange).toHaveBeenCalledWith(7);
  });

  it('keeps the parent direction selected when a nested doctor is the active worklist', async () => {
    vi.mocked(getRegistrarTabs).mockResolvedValue(response([
      standard[0], doctor(7, 'SYNTHETIC Assigned doctor', 1), doctor(9, 'SYNTHETIC Colleague', 1), standard[1],
    ], 'two_level'));
    render(<Tabs activeDoctorId={7} />);
    expect(await screen.findByRole('tab', { name: 'SYNTHETIC Cardiology' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'SYNTHETIC Assigned doctor' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'SYNTHETIC Assigned doctor' })).toHaveAttribute('id', doctorTabButtonIdFor(7));
  });

  it('keeps keyboard navigation inside each row without changing the worklist', async () => {
    vi.mocked(getRegistrarTabs).mockResolvedValue(response([
      standard[0], doctor(7, 'SYNTHETIC First', 1), doctor(9, 'SYNTHETIC Second', 1), standard[1],
    ], 'two_level'));
    const onDoctorChange = vi.fn();
    const onTabChange = vi.fn();
    render(<Tabs activeDoctorId={7} onDoctorChange={onDoctorChange} onTabChange={onTabChange} />);
    await screen.findByRole('tab', { name: 'SYNTHETIC First' });
    const groups = screen.getAllByRole('tablist');
    expect(groups).toHaveLength(2);
    for (const group of groups) {
      const [first, last] = within(group).getAllByRole('tab');
      first.focus();
      fireEvent.keyDown(first, { key: 'ArrowLeft' });
      expect(last).toHaveFocus();
      fireEvent.keyDown(last, { key: 'ArrowRight' });
      expect(first).toHaveFocus();
      expect(first).toHaveAttribute('aria-selected', 'true');
    }
    expect(onTabChange).not.toHaveBeenCalled();
    expect(onDoctorChange).not.toHaveBeenCalled();
  });

  it.each([null, 8])('keeps profile and doctor accessible for other queue owners (%s)', async (exclusiveDoctorId) => {
    vi.mocked(getRegistrarTabs).mockResolvedValue(response([
      standard[0], doctor(7, 'SYNTHETIC Assigned doctor', 1),
    ], 'two_level'));
    const props = {
      onTabChange: vi.fn(), onDoctorChange: vi.fn(),
      departmentStats: { cardiology: { todayCount: 1, exclusiveDoctorId } },
    };
    const { rerender } = render(<Tabs {...props} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'SYNTHETIC Cardiology' }));
    expect(props.onTabChange).toHaveBeenCalledWith('cardiology');
    expect(props.onDoctorChange).not.toHaveBeenCalled();
    rerender(<Tabs {...props} activeTab="cardiology" />);
    fireEvent.click(screen.getByRole('tab', { name: 'SYNTHETIC Assigned doctor' }));
    expect(props.onDoctorChange).toHaveBeenCalledWith(7);
    rerender(<Tabs {...props} activeDoctorId={7} />);
    expect(document.querySelectorAll(`[id="${doctorTabButtonIdFor(7)}"]`)).toHaveLength(1);
    props.onTabChange.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'registrarPanel.allDoctors' }));
    expect(props.onTabChange).toHaveBeenCalledWith('cardiology');
  });

  it('opens the only assigned doctor without a second row of tabs', async () => {
    vi.mocked(getRegistrarTabs).mockResolvedValue(response([
      standard[0], doctor(7, 'SYNTHETIC Assigned doctor', 1), standard[1],
    ], 'two_level'));
    const onDoctorChange = vi.fn();
    const { rerender } = render(<Tabs onDoctorChange={onDoctorChange} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'SYNTHETIC Cardiology' }));
    expect(onDoctorChange).toHaveBeenCalledWith(7);
    rerender(<Tabs activeDoctorId={7} onDoctorChange={onDoctorChange} />);
    expect(screen.getAllByRole('tablist')).toHaveLength(1);
    expect(screen.getByRole('tab', { name: 'SYNTHETIC Cardiology' })).toHaveAttribute('aria-selected', 'true');
  });

  it('filters a large doctor list and offers search on narrow screens', async () => {
    const width = window.innerWidth;
    const doctors = Array.from({ length: 7 }, (_, i) => doctor(i + 10, `SYNTHETIC Doctor ${i + 1}`, 1));
    try {
      window.innerWidth = 1280;
      vi.mocked(getRegistrarTabs).mockResolvedValue(response([standard[0], ...doctors], 'two_level'));
      const { unmount } = render(<Tabs activeTab="cardiology" />);
      const search = await screen.findByRole('searchbox', { name: 'registrarPanel.findDoctor' });
      fireEvent.change(search, { target: { value: 'Doctor 7' } });
      expect(screen.getByRole('tab', { name: 'SYNTHETIC Doctor 7' })).toBeVisible();
      expect(screen.queryByRole('tab', { name: 'SYNTHETIC Doctor 1' })).toBeNull();
      unmount();
      vi.mocked(getRegistrarTabs).mockResolvedValue(response([standard[0], ...doctors.slice(0, 3)], 'two_level'));
      const wide = render(<Tabs activeTab="cardiology" />);
      await screen.findByRole('tab', { name: 'SYNTHETIC Doctor 3' });
      expect(screen.queryByRole('searchbox')).toBeNull();
      wide.unmount();
      window.innerWidth = 375;
      render(<Tabs activeTab="cardiology" />);
      expect(await screen.findByRole('searchbox', { name: 'registrarPanel.findDoctor' })).toBeVisible();
    } finally {
      window.innerWidth = width;
    }
  });

  for (const layout of ['one_level', 'two_level'] as const) {
    for (const width of [375, 768, 1280]) {
      it.each([1, 3, 6])(`keeps ordered, unique doctor tabs and keyboard focus in ${layout} at ${width}px for %i doctors`, async count => {
        const originalWidth = window.innerWidth;
        try {
          window.innerWidth = width;
          const doctors = Array.from({ length: count }, (_, index) =>
            doctor(10 + index, 'SYNTHETIC Doctor ' + index, 1));
          vi.mocked(getRegistrarTabs).mockResolvedValue(response([standard[0], ...doctors, standard[1]], layout));
          render(<Tabs activeDoctorId={10} />);
          const parent = await screen.findByRole('tab', { name: 'SYNTHETIC Cardiology' });
          expect(parent).toHaveAttribute('aria-selected', String(layout === 'two_level'));
          const groups = screen.getAllByRole('tablist');
          const grouped = layout === 'two_level' && count > 1;
          expect(groups).toHaveLength(grouped ? 2 : 1);
          const labels = screen.queryAllByRole('tab', { name: /^SYNTHETIC Doctor/ });
          const expected = layout === 'two_level' && count === 1 ? [] : doctors.map(d => d.title);
          expect(labels.map(item => item.getAttribute('aria-label'))).toEqual(expected);
          const ids = screen.getAllByRole('tab').map(item => item.id);
          expect(new Set(ids).size).toBe(ids.length);
          for (const group of groups) {
            const buttons = within(group).getAllByRole('tab');
            fireEvent.keyDown(buttons[0], { key: 'End' });
            expect(buttons.at(-1)).toHaveFocus();
            fireEvent.keyDown(buttons.at(-1)!, { key: 'ArrowRight' });
            expect(buttons[0]).toHaveFocus();
          }
          if (grouped && (count > 5 || width < 768)) {
            fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'doctor 1' } });
            expect(within(groups[1]).getAllByRole('tab')).toHaveLength(1);
            expect(screen.getByRole('tab', { name: 'SYNTHETIC Doctor 1' })).toHaveAttribute('tabindex', '0');
          }
        } finally {
          window.innerWidth = originalWidth;
        }
      });
    }
  }

  it('keeps a unique accessible name aligned with visible text', async () => {
    vi.mocked(getRegistrarTabs).mockResolvedValue(response([doctor(7, 'SYNTHETIC Same'), doctor(8, 'SYNTHETIC Same')]));
    render(<Tabs />);
    await screen.findByRole('tab', { name: 'SYNTHETIC Same · #7' });
    for (const tab of screen.getAllByRole('tab')) {
      expect(tab).toHaveAttribute('aria-label', tab.querySelector('.tab-label')?.textContent);
      expect(tab).toHaveAttribute('aria-controls', 'main-content');
      expect(tab.id).not.toMatch(/\s/);
    }
    expect(screen.getByRole('button', { name: 'queue.all_departments' })).toHaveTextContent('queue.all_departments');
  });

  it('announces operational statuses as descriptions, including doctor counts', async () => {
    vi.mocked(getRegistrarTabs).mockResolvedValue(response([standard[0], doctor(7, 'SYNTHETIC Doctor')]));
    render(<Tabs departmentStats={{ cardiology: { todayCount: 4, hasActiveQueue: true, hasPendingPayments: true } }}
      doctorStats={{ '7': { todayCount: 2, hasActiveQueue: true } }} doctorCountLabel="SYNTHETIC historical count" />);
    const cardiology = await screen.findByRole('tab', { name: 'SYNTHETIC Cardiology' });
    expect(cardiology).toHaveAccessibleDescription('final.tgs_active_queue, registrarPanel.pending_payments, registrarPanel.today: 4');
    expect(cardiology.querySelector('.status-indicator.queue')).toHaveAttribute('title', 'final.tgs_active_queue');
    expect(cardiology.querySelector('.status-indicator.pending')).toHaveAttribute('title', 'registrarPanel.pending_payments');
    expect(screen.getByRole('tab', { name: 'SYNTHETIC Doctor' })).toHaveAccessibleDescription(
      'final.tgs_active_queue, SYNTHETIC historical count: 2',
    );
  });

  it('encodes whitespace keys in IDs and keeps status descriptions resolvable', async () => {
    vi.mocked(getRegistrarTabs).mockResolvedValue(response([profile(9, 'general medicine', 'SYNTHETIC General')]));
    render(<Tabs departmentStats={{ 'general medicine': { todayCount: 2 } }} />);
    const tab = await screen.findByRole('tab', { name: 'SYNTHETIC General' });
    expect(tab.id).toBe(tabButtonIdFor('general medicine'));
    const descriptionId = tab.getAttribute('aria-describedby')!;
    expect(descriptionId).not.toMatch(/\s/);
    expect(tab.contains(document.getElementById(descriptionId))).toBe(true);
    expect(tab).toHaveAccessibleDescription('registrarPanel.today: 2');
  });

  it('has no dangling status description for rows with no statistics', async () => {
    render(<Tabs />);
    await screen.findByRole('tab', { name: 'SYNTHETIC Cardiology' });
    screen.getAllByRole('tab').forEach((tab) => expect(tab).not.toHaveAttribute('aria-describedby'));
  });

  it('supports manual keyboard navigation through mixed targets without changing selection', async () => {
    vi.mocked(getRegistrarTabs).mockResolvedValue(response([standard[0], doctor(7, 'SYNTHETIC Doctor'), standard[1]]));
    const onDoctorChange = vi.fn();
    const onTabChange = vi.fn();
    render(<Tabs activeTab="cardiology" onDoctorChange={onDoctorChange} onTabChange={onTabChange} />);
    await screen.findByRole('tab', { name: 'SYNTHETIC Doctor' });
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.getAttribute('tabindex'))).toEqual(['0', '-1', '-1']);
    tabs[0].focus();
    fireEvent.keyDown(tabs[0], { key: 'ArrowRight' });
    expect(tabs[1]).toHaveFocus();
    fireEvent.keyDown(tabs[1], { key: 'End' });
    expect(tabs[2]).toHaveFocus();
    fireEvent.keyDown(tabs[2], { key: 'ArrowRight' });
    expect(tabs[0]).toHaveFocus();
    fireEvent.keyDown(tabs[0], { key: 'ArrowLeft' });
    expect(tabs[2]).toHaveFocus();
    fireEvent.keyDown(tabs[2], { key: 'Home' });
    expect(tabs[0]).toHaveFocus();
    expect(onDoctorChange).not.toHaveBeenCalled();
    expect(onTabChange).not.toHaveBeenCalled();
    expect(document.querySelector('.tab-indicator')).toHaveAttribute('aria-hidden', 'true');
  });

  it('keeps all unselected tabs tabbable for the all-departments view', async () => {
    render(<Tabs />);
    await screen.findByRole('tab', { name: 'SYNTHETIC ECG' });
    screen.getAllByRole('tab').forEach((tab) => expect(tab).toHaveAttribute('tabindex', '0'));
  });

  it.each(['profile', 'doctor'] as const)('offers a keyboard entry point with a hidden %s filter', async (kind) => {
    const user = userEvent.setup();
    const onTabChange = vi.fn();
    const onDoctorChange = vi.fn();
    render(<Tabs activeTab={kind === 'profile' ? 'hidden' : null} activeDoctorId={kind === 'doctor' ? 42 : null}
      onTabChange={onTabChange} onDoctorChange={onDoctorChange} />);

    expect(await screen.findByText('registrarPanel.rt_hidden_filter')).toBeVisible();
    const tabs = within(screen.getByRole('tablist')).getAllByRole('tab');
    expect(tabs.map((tab) => tab.getAttribute('tabindex'))).toEqual(['0', '-1']);
    tabs.forEach((tab) => expect(tab).toHaveAttribute('aria-selected', 'false'));
    screen.getByRole('button', { name: 'queue.all_departments' }).focus();
    await user.tab();
    expect(tabs[0]).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(tabs[1]).toHaveFocus();
    expect(onTabChange).not.toHaveBeenCalled();
    expect(onDoctorChange).not.toHaveBeenCalled();
  });

  it('notifies the parent with metadata for hidden profile deep links without rendering it', async () => {
    const onProfilesLoaded = vi.fn();
    const payload = response([standard[1], doctor(7, 'SYNTHETIC Doctor')]);
    payload.profile_filters.push({ key: 'hidden', queue_tags: ['alias'], title: 'SYNTHETIC Hidden', title_ru: null });
    vi.mocked(getRegistrarTabs).mockResolvedValue(payload);
    render(<Tabs onProfilesLoaded={onProfilesLoaded} />);
    await screen.findByRole('tab', { name: 'SYNTHETIC ECG' });
    expect(onProfilesLoaded).toHaveBeenLastCalledWith(expect.arrayContaining([
      expect.objectContaining({ key: 'hidden', queue_tags: ['alias'] }),
    ]));
    expect(screen.queryByRole('tab', { name: 'SYNTHETIC Hidden' })).toBeNull();
    expect(onProfilesLoaded.mock.calls[0][0]).not.toEqual(expect.arrayContaining([expect.objectContaining({ key: 'doctor:7' })]));
  });

  it.each(['profile', 'doctor'] as const)('preserves a hidden %s filter until the user explicitly clears it', async (kind) => {
    vi.mocked(getRegistrarTabs).mockResolvedValue(response([]));
    const onTabChange = vi.fn();
    const onDoctorChange = vi.fn();
    const selectedLabelId = kind === 'profile' ? tabButtonIdFor('hidden') : doctorTabButtonIdFor(7);
    render(<>
      <Tabs activeTab={kind === 'profile' ? 'hidden' : null} activeDoctorId={kind === 'doctor' ? 7 : null}
        onTabChange={onTabChange} onDoctorChange={onDoctorChange} />
      <div role="tabpanel" aria-labelledby={selectedLabelId}>SYNTHETIC historical worklist</div>
    </>);
    const hiddenFilterLabel = await screen.findByText('registrarPanel.rt_hidden_filter');
    expect(hiddenFilterLabel).toBeVisible();
    expect(hiddenFilterLabel).toHaveAttribute('id', selectedLabelId);
    expect(screen.getByRole('tabpanel')).toHaveAccessibleName('registrarPanel.rt_hidden_filter');
    expect(screen.queryAllByRole('tab')).toHaveLength(0);
    expect(screen.getByRole('tablist')).not.toContainElement(hiddenFilterLabel);
    expect(onTabChange).not.toHaveBeenCalled();
    expect(onDoctorChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'registrarPanel.rt_clear_filter' }));
    if (kind === 'profile') expect(onTabChange).toHaveBeenCalledWith(null);
    else expect(onDoctorChange).toHaveBeenCalledWith(null);
  });

  it('does not assert that a filter is hidden before the initial response or after initial failure', async () => {
    vi.mocked(getRegistrarTabs).mockRejectedValue(new Error('offline'));
    render(<Tabs activeDoctorId={7} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('registrarPanel.rt_load_error');
    expect(screen.queryByText('registrarPanel.rt_hidden_filter')).toBeNull();
    expect(screen.getByRole('button', { name: 'registrarPanel.rt_retry' })).toBeVisible();
  });

  it('status keys resolve in the existing locale resources for all five locales', () => {
    const fs = require('node:fs') as typeof import('node:fs');
    const path = require('node:path') as typeof import('node:path');
    for (const locale of ['ru', 'en', 'kk', 'uz-Cyrl', 'uz-Latn']) {
      const src = fs.readFileSync(path.resolve(__dirname, `../../../i18n/locales/${locale}.ts`), 'utf8');
      for (const key of ['tgs_active_queue', 'pending_payments', 'today', 'allDoctors', 'findDoctor', 'previewTabs',
        'rt_layout', 'rt_layout_one_level', 'rt_layout_two_level', 'rt_no_parent', 'rt_parent_profile_label', 'rt_detach_first']) {
        expect(src).toMatch(new RegExp(`\\b${key}: ['"]`));
      }
    }
  });
});
