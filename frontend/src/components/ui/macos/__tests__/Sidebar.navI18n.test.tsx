import '@testing-library/jest-dom';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Brain, Building2, Compass, List, Users } from 'lucide-react';
import i18n from '@/i18n';
import Sidebar from '../Sidebar';
import { SIDEBAR_PRESETS } from '@/routing/routeRegistry';
import { getAdminNavSections } from '@/routing/routeSelectors';

vi.mock('@/contexts/ThemeContext', () => ({
  useTheme: () => ({
    theme: 'light',
    resolvedTheme: 'light',
    setTheme: () => {},
    toggleTheme: () => {},
  }),
}));

/**
 * PR-UI-19 (C-6): Sidebar resolves navigation labels through i18n.
 *
 * Architectural constraint (see plan §7 PR-UI-19): App.tsx computes
 * getRouteChromeState() without an i18n subscription, so translation MUST
 * happen at render time inside Sidebar (the only useTranslation() subscriber
 * in the chrome flow). These tests pin that contract:
 *  - labelKey items render through t() in the active language;
 *  - switching the language re-renders the sidebar reactively (no navigation
 *    action, no reload);
 *  - a key missing in every locale falls back to the item's fallback label
 *    (navigation never breaks).
 */
describe('PR-UI-19 (C-6): Sidebar labelKey i18n resolution', () => {
  afterEach(async () => {
    await act(async () => {
      await i18n.changeLanguage('ru');
    });
  });

  it.each([
    { locale: 'en', collapse: 'Collapse sidebar', expand: 'Expand sidebar' },
    { locale: 'ru', collapse: 'Свернуть боковую панель', expand: 'Развернуть боковую панель' },
    { locale: 'kk', collapse: 'Бүйірлік тақтаны жию', expand: 'Бүйірлік тақтаны жаю' },
    { locale: 'uz-Latn', collapse: 'Yon panelni yig‘ish', expand: 'Yon panelni kengaytirish' },
    { locale: 'uz-Cyrl', collapse: 'Ён панелни йиғиш', expand: 'Ён панелни кенгайтириш' },
  ])('localizes both Sidebar toggle render paths in %s', async ({ locale, collapse, expand }) => {
    await act(async () => {
      await i18n.changeLanguage(locale);
    });

    for (const withHeader of [false, true]) {
      const header = withHeader ? <span>Sidebar</span> : undefined;
      const { rerender, unmount } = render(
        <Sidebar items={[]} header={header} collapsible collapsed={false} />
      );
      expect(screen.getByRole('button', { name: collapse })).toHaveAttribute('aria-expanded', 'true');

      rerender(<Sidebar items={[]} header={header} collapsible collapsed />);
      expect(screen.getByRole('button', { name: expand })).toHaveAttribute('aria-expanded', 'false');
      unmount();
    }
  });

  it('renders a labelKey item through t() and switches language reactively', async () => {
    await act(async () => {
      await i18n.changeLanguage('ru');
    });
    render(<Sidebar items={[{ id: 'queue', labelKey: 'nav.queue', icon: Users }]} activeItem="queue" />);

    expect(screen.getByRole('button', { name: 'Очередь' })).toBeInTheDocument();

    await act(async () => {
      await i18n.changeLanguage('en');
    });

    expect(screen.getByRole('button', { name: 'Queue' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Очередь' })).not.toBeInTheDocument();
  });

  it('keeps English and Uzbek nav translations distinct from ru', async () => {
    await act(async () => {
      await i18n.changeLanguage('en');
    });
    const { unmount } = render(
      <Sidebar items={[{ id: 'patients', labelKey: 'nav.patients', icon: Users }]} />
    );
    expect(screen.getByRole('button', { name: 'Patients' })).toBeInTheDocument();
    unmount();

    await act(async () => {
      await i18n.changeLanguage('uz-Latn');
    });
    render(<Sidebar items={[{ id: 'patients', labelKey: 'nav.patients', icon: Users }]} />);
    expect(screen.getByRole('button', { name: 'Bemorlar' })).toBeInTheDocument();
  });

  it('renders the queue navigation labels for setup, shared rules and today queues', async () => {
    const items = [
      { id: 'setup', labelKey: 'nav.setup_directions', icon: Compass },
      { id: 'rules', labelKey: 'nav.queue_settings', icon: List },
      { id: 'today', labelKey: 'nav.queue_today', icon: Building2 },
    ];

    await act(async () => {
      await i18n.changeLanguage('ru');
    });
    const { unmount } = render(<Sidebar items={items} activeItem="setup" />);
    expect(screen.getByRole('button', { name: 'Направления и очереди' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Общие правила очереди' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Очереди сегодня' })).toBeInTheDocument();
    unmount();

    await act(async () => {
      await i18n.changeLanguage('en');
    });
    render(<Sidebar items={items} activeItem="setup" />);
    expect(screen.getByRole('button', { name: 'Directions & Queues' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'General Queue Rules' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Queues Today' })).toBeInTheDocument();
  });

  it('falls back to the fallback label when the key is missing everywhere', async () => {
    await act(async () => {
      await i18n.changeLanguage('ru');
    });
    render(<Sidebar items={[{ id: 'legacy', labelKey: 'nav.nonexistent_key_for_test', label: 'Резерв' }]} />);
    expect(screen.getByRole('button', { name: 'Резерв' })).toBeInTheDocument();
  });

  it('renders plain-label items unchanged (backwards compatibility)', () => {
    render(<Sidebar items={[{ id: 'plain', label: 'Обычный пункт' }]} />);
    expect(screen.getByRole('button', { name: 'Обычный пункт' })).toBeInTheDocument();
  });

  it('keeps active labels readable against the active background, including hover', () => {
    render(<Sidebar items={[{ id: 'queue', labelKey: 'nav.queue', icon: Users }]} activeItem="queue" />);

    const activeButton = screen.getByRole('button', { name: 'Очередь' });
    expect(activeButton).toHaveClass('mac-sidebar-item--active');
    expect(activeButton).toHaveAttribute('aria-current', 'page');
    expect(activeButton.querySelector('span')).toHaveStyle({
      color: 'var(--mac-nav-item-active-text)',
    });

    const sidebarStyles = Array.from(document.querySelectorAll('style'))
      .map((style) => style.textContent || '')
      .join('\n');
    expect(sidebarStyles).toContain(
      '.mac-sidebar-item--active:hover {\n          background: var(--mac-nav-item-active) !important;'
    );
  });

  it('localizes the AI disclaimer badge and screen-reader name (Codex round 1)', async () => {
    await act(async () => {
      await i18n.changeLanguage('ru');
    });
    const aiItem = {
      id: 'ai',
      labelKey: 'nav.ai_assistant',
      icon: Brain,
      badgeKey: 'nav.ai_disclaimer_badge',
      tooltipKey: 'nav.ai_disclaimer_aria',
      ariaLabelKey: 'nav.ai_disclaimer_aria',
    };
    const { unmount } = render(<Sidebar items={[aiItem]} activeItem="ai" />);
    const ruButton = screen.getByRole('button', { name: 'AI-помощник Черновик · не диагноз' });
    expect(ruButton).toHaveAccessibleDescription(i18n.t('nav.ai_disclaimer_aria'));
    expect(ruButton).toBeInTheDocument();
    const ruBadge = screen.getByText(/Черновик · не диагноз/i);
    expect(ruBadge).toBeInTheDocument();
    expect(ruBadge).toHaveAttribute('style', expect.stringContaining('background-color: transparent'));
    expect(ruBadge).toHaveAttribute('style', expect.stringContaining('color: var(--mac-nav-item-active-text)'));
    unmount();

    await act(async () => {
      await i18n.changeLanguage('en');
    });
    const { unmount: unmountEn } = render(<Sidebar items={[aiItem]} activeItem="ai" />);
    expect(screen.getByRole('button', { name: 'AI Assistant Draft · not a diagnosis' })).toHaveAccessibleDescription(i18n.t('nav.ai_disclaimer_aria'));
    expect(screen.getByText(/Draft · not a diagnosis/i)).toBeInTheDocument();
    unmountEn();

    await act(async () => {
      await i18n.changeLanguage('uz-Latn');
    });
    render(<Sidebar items={[aiItem]} />);
    expect(screen.getByRole('button', { name: 'AI yordamchi Qoralama · tashxis emas' })).toHaveAccessibleDescription(i18n.t('nav.ai_disclaimer_aria'));
    expect(screen.getByText(/Qoralama · tashxis emas/i)).toBeInTheDocument();
  });

  it.each(['ru', 'en', 'uz-Latn', 'uz-Cyrl', 'kk'])(
    'uses the natural AI label/badge with a separate localized safety description (%s)',
    async (locale) => {
      await act(async () => { await i18n.changeLanguage(locale); });
      const admin = getAdminNavSections({ role: 'Admin' }).flatMap(section => section.items).find(item => item.id === 'admin-ai-settings');
      const doctor = SIDEBAR_PRESETS.doctor.items.find(item => item.id === 'ai');
      for (const [item, labelKey] of [[admin, 'nav.ai_tools'], [doctor, 'nav.ai_assistant']] as const) {
        expect(item).toBeDefined();
        const label = i18n.t(labelKey as never);
        const badge = i18n.t('nav.ai_disclaimer_badge');
        const disclaimer = i18n.t('nav.ai_disclaimer_aria');
        const { unmount, rerender } = render(<Sidebar items={[{ ...item! }]} collapsed={false} />);
        expect(screen.getByRole('button', { name: `${label} ${badge}` })).toHaveAccessibleDescription(disclaimer);
        expect(screen.getByText(label)).toBeVisible();
        expect(screen.getByText(badge)).toBeVisible();
        rerender(<Sidebar items={[{ ...item! }]} collapsed />);
        expect(screen.getByRole('button', { name: label })).toHaveAccessibleDescription(disclaimer);
        expect(screen.queryByText(badge)).not.toBeInTheDocument();
        unmount();
      }
    },
  );

  it('localizes section headings through titleKey (Codex round 1)', async () => {
    await act(async () => {
      await i18n.changeLanguage('ru');
    });
    const sections = [{ titleKey: 'nav.section_clinic_queue', items: [{ id: 'queue', labelKey: 'nav.queue' }] }];
    const { unmount } = render(<Sidebar sections={sections} />);
    expect(screen.getByRole('heading', { name: 'Клиника и очередь' })).toBeInTheDocument();
    unmount();

    await act(async () => {
      await i18n.changeLanguage('en');
    });
    render(<Sidebar sections={sections} />);
    expect(screen.getByRole('heading', { name: 'Clinic & Queue' })).toBeInTheDocument();
  });
});
