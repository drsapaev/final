import React from 'react';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useLocation } from 'react-router-dom';
import { renderWithProviders } from '@/test/renderWithProviders';
import i18n from '@/i18n';
import HeaderNew, { isThemeMenuInteraction } from '../HeaderNew';
import auth from '../../../stores/auth';

/**
 * HDR-FX-1 (header audit P2-7): the suite previously covered only the
 * theme-menu portal contract (3 tests). It now also pins: the banner
 * landmark (P2-1), the theme + profile menu keyboard/focus contracts
 * (P1-2/P1-3), the unread-badge live region (P2-2) and the registrar CTA
 * surface behavior (P2-4).
 */

const authState = {
  token: 'header-test-token',
  profile: {
    id: 1,
    username: 'admin',
    full_name: 'Admin User',
    role: 'Admin',
  } as Record<string, unknown> | null,
};

// Controllable unread count for the notification bell (P2-2 live region).
const unreadState = vi.hoisted(() => ({ count: 0, canonicalRole: 'admin' as string | null, requestedRole: null as string | null }));

vi.mock('../../../stores/auth.ts', () => ({
  getState: () => authState,
  subscribe: (callback: (state: typeof authState) => void) => {
    callback(authState);
    return () => {};
  },
  default: {
    getState: () => authState,
    subscribe: (callback: (state: typeof authState) => void) => {
      callback(authState);
      return () => {};
    },
    clearToken: vi.fn(),
  },
  setProfile: vi.fn(),
}));

vi.mock('../../../contexts/NotificationCenterContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/NotificationCenterContext')>();
  return {
    ...actual,
    useNotificationCenter: () => ({
      inboxOpen: false,
      setInboxOpen: vi.fn(),
      canonicalInboxRole: unreadState.canonicalRole,
      getUnreadCount: (role: string | null) => { unreadState.requestedRole = role; return unreadState.count; },
    }),
  };
});

vi.mock('../../../components/pwa/CompactConnectionStatus', () => ({
  default: () => <div data-testid="connection-status" />,
}));

vi.mock('../../../components/search/GlobalSearchBar', () => ({
  default: () => <div data-testid="global-search" />,
}));

vi.mock('../../../components/chat/ChatButton', () => ({
  default: () => <div data-testid="chat-button" />,
}));

vi.mock('../../../utils/logger', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    log: vi.fn(),
    debug: vi.fn(),
  },
}));

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-probe">{location.pathname}</div>;
}

function renderHeader(options: { role?: string; path?: string; profile?: Record<string, unknown> | null } = {}) {
  authState.profile = options.profile !== undefined
    ? options.profile
    : {
        id: 1,
        username: 'qa',
        full_name: 'QA User',
        role: options.role ?? 'Admin',
      };
  return renderWithProviders(
    <>
      <HeaderNew />
      <LocationProbe />
    </>,
    { routerProps: { initialEntries: [options.path ?? '/admin'] } },
  );
}

describe('HeaderNew theme menu', () => {
  beforeEach(() => {
    localStorage.clear();
    unreadState.count = 0;
    unreadState.canonicalRole = 'admin';
    unreadState.requestedRole = null;
    document.documentElement.removeAttribute('data-color-scheme');
    document.documentElement.setAttribute('data-theme', 'light');
    document.body.className = 'light-theme';
  });

  it('applies a selected theme from the portal menu', async () => {
    renderHeader();

    fireEvent.click(screen.getByRole('button', { name: 'Выбрать тему' }));
    // HDR-FX-1 (P1-3): scheme items are menuitemradio now, not bare buttons.
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Тёмная' }));

    await waitFor(() => {
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
      expect(document.body.classList.contains('dark-theme')).toBe(true);
      expect(screen.queryByRole('menuitemradio', { name: 'Тёмная' })).not.toBeInTheDocument();
    });
    // Codex round 4 (P2): selection unmounts the focused item - the trigger
    // must regain focus instead of dropping it to <body>.
    expect(screen.getByRole('button', { name: 'Выбрать тему' })).toHaveFocus();
  });

  it('treats clicks from a text node inside the portal menu as internal', () => {
    const triggerWrapper = document.createElement('div');
    const menuContainer = document.createElement('div');
    menuContainer.dataset.themeMenu = 'true';

    const label = document.createElement('span');
    const textNode = document.createTextNode('Тёмная');
    label.appendChild(textNode);
    menuContainer.appendChild(label);

    const event = {
      target: textNode,
      composedPath: () => [textNode, label, menuContainer, document.body, document],
    };

    expect(isThemeMenuInteraction(event, triggerWrapper)).toBe(true);
  });

  it('treats clicks outside both trigger and portal menu as external', () => {
    const triggerWrapper = document.createElement('div');
    const outside = document.createElement('button');

    const event = {
      target: outside,
      composedPath: () => [outside, document.body, document],
    };

    expect(isThemeMenuInteraction(event, triggerWrapper)).toBe(false);
  });
});

describe('HeaderNew chrome (HDR-FX-1)', () => {
  beforeEach(() => {
    localStorage.clear();
    unreadState.count = 0;
    unreadState.canonicalRole = 'admin';
    unreadState.requestedRole = null;
    document.documentElement.removeAttribute('data-color-scheme');
    document.documentElement.setAttribute('data-theme', 'light');
    document.body.className = 'light-theme';
  });

  it('renders the header as a banner landmark (P2-1)', () => {
    renderHeader();
    const banner = screen.getByRole('banner');
    expect(banner.tagName).toBe('HEADER');
  });

  it('marks the Admin header for the compact responsive layout without hiding its controls', () => {
    renderHeader({ role: 'Admin', path: '/admin/setup-directions' });

    expect(screen.getByRole('banner')).toHaveAttribute('data-role', 'admin');
    expect(screen.getByTestId('global-search')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Выбрать тему' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'QA User — Профиль пользователя' })).toHaveTextContent('QA User');
  });

  it.each([
    ['MacIntel', '⌘K'],
    ['Win32', 'Ctrl+K'],
  ])('uses the same visible and accessible palette shortcut on %s', (platform, shortcut) => {
    const platformSpy = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
    try {
      renderHeader();
      const button = screen.getByRole('button', { name: `${shortcut} — Открыть командную палитру` });
      expect(button).toHaveTextContent(shortcut);
    } finally {
      platformSpy.mockRestore();
    }
  });

  it.each([
    ['qa', 'qa'],
    ['', 'Профиль'],
  ])('keeps the profile name when the label collapses for username "%s"', (username, displayName) => {
    renderHeader({ profile: { role: 'Admin', full_name: '', username } });
    const name = `${displayName} — Профиль пользователя`;
    const button = screen.getByRole('button', { name });
    const label = screen.getByText(displayName);
    expect(button).toContainElement(label);
    // jsdom does not apply the narrow-screen media query.
    label.hidden = true;
    expect(button).toHaveAccessibleName(name);
  });

  it('overflow menu: Escape from a focused child closes it and restores trigger focus', () => {
    renderHeader({ role: 'Admin', path: '/admin' });
    const trigger = screen.getByRole('button', { name: 'Ещё' });

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    const child = screen.getByRole('button', { name: 'Выбрать тему' });
    child.focus();
    expect(child).toHaveFocus();

    fireEvent.keyDown(child, { key: 'Escape' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
  });

  it.each([
    ['Выбрать язык', 'option'],
    ['Выбрать тему', 'menuitemradio'],
  ])('Escape closes the nested %s menu before the overflow', async (label, itemRole) => {
    renderHeader();
    const more = screen.getByRole('button', { name: 'Ещё' });
    fireEvent.click(more);
    const child = screen.getByRole('button', { name: label });
    fireEvent.click(child);
    const item = screen.getByRole(itemRole, itemRole === 'option' ? { selected: true } : { checked: true });
    await waitFor(() => expect(item).toHaveFocus());

    fireEvent.keyDown(item, { key: 'Escape' });
    expect(child).toHaveFocus();
    expect(child).toHaveAttribute('aria-expanded', 'false');
    expect(more).toHaveAttribute('aria-expanded', 'true');

    fireEvent.keyDown(child, { key: 'Escape' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    expect(more).toHaveFocus();
  });

  it('theme menu: ArrowDown opens, items are menuitemradio with aria-checked, Escape closes and restores focus (P1-3)', async () => {
    renderHeader({ role: 'Admin', path: '/admin' });
    const trigger = screen.getByRole('button', { name: 'Выбрать тему' });

    // ArrowDown opens the menu from the trigger.
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const menu = screen.getByRole('menu', { name: 'Выбрать тему' });
    expect(menu).toBeInTheDocument();

    // The checked scheme (light, per beforeEach) is focused and aria-checked.
    const checked = screen.getByRole('menuitemradio', { name: 'Светлая' });
    expect(checked).toHaveAttribute('aria-checked', 'true');
    await waitFor(() => expect(checked).toHaveFocus());

    // Escape from inside the menu closes it and refocuses the trigger.
    fireEvent.keyDown(checked, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: 'Выбрать тему' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('theme menu: ArrowDown/ArrowUp cycle the scheme items with wrap-around (P1-3)', async () => {
    renderHeader({ role: 'Admin', path: '/admin' });
    const trigger = screen.getByRole('button', { name: 'Выбрать тему' });
    fireEvent.click(trigger);

    const names = ['Светлая', 'Тёмная', 'Авто'];
    const items = names.map((n) => screen.getByRole('menuitemradio', { name: n }));
    await waitFor(() => expect(items[0]).toHaveFocus());

    fireEvent.keyDown(items[0], { key: 'ArrowDown' });
    expect(items[1]).toHaveFocus();

    // Wrap-around from the first item backwards lands on the last.
    fireEvent.keyDown(items[1], { key: 'ArrowUp' });
    expect(items[0]).toHaveFocus();
    fireEvent.keyDown(items[0], { key: 'ArrowUp' });
    expect(items[items.length - 1]).toHaveFocus();
  });

  it('profile menu: opens with focus on the first item, arrows navigate, Escape closes and restores focus (P1-2)', async () => {
    renderHeader({ role: 'Admin', path: '/admin' });
    const trigger = screen.getByRole('button', { name: 'QA User — Профиль пользователя' });

    fireEvent.click(trigger);
    expect(screen.getByRole('menu', { name: 'Меню профиля' })).toHaveTextContent('QA User');
    const firstItem = await screen.findByRole('menuitem', { name: 'Профиль' });
    await waitFor(() => expect(firstItem).toHaveFocus());

    fireEvent.keyDown(firstItem, { key: 'ArrowDown' });
    const logoutItem = screen.getByRole('menuitem', { name: 'Выйти' });
    expect(logoutItem).toHaveFocus();

    // Codex round 5 (P2): Tab-out closes the menu while traversal proceeds —
    // no orphaned open menu with focus elsewhere.
    fireEvent.keyDown(logoutItem, { key: 'Tab' });
    expect(screen.queryByRole('menu', { name: 'Меню профиля' })).not.toBeInTheDocument();

    // Escape still closes and restores the trigger.
    fireEvent.click(trigger);
    const firstAgain = await screen.findByRole('menuitem', { name: 'Профиль' });
    await waitFor(() => expect(firstAgain).toHaveFocus());
    fireEvent.keyDown(firstAgain, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: 'Меню профиля' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('profile menu: logout clears the auth token (P1-2 surface)', () => {
    renderHeader({ role: 'Admin', path: '/admin' });
    fireEvent.click(screen.getByRole('button', { name: 'QA User — Профиль пользователя' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Выйти' }));
    expect(vi.mocked(auth.clearToken)).toHaveBeenCalled();
    expect(screen.queryByRole('menu', { name: 'Меню профиля' })).not.toBeInTheDocument();
  });

  it('unread badge announces the real count through a polite live region (P2-2)', () => {
    unreadState.count = 3;
    renderHeader({ role: 'Admin', path: '/admin' });
    expect(screen.getByRole('status')).toHaveTextContent('Непрочитанных: 3');

    // The visual badge is decorative for assistive tech and caps at 99+.
    unreadState.count = 150;
    renderHeader({ role: 'Admin', path: '/admin' });
    const status = screen.getAllByRole('status').find((el) => el.textContent === 'Непрочитанных: 150');
    expect(status).toBeDefined();
    expect(screen.getByText('99+')).toHaveAttribute('aria-hidden', 'true');
  });

  it('uses the canonical inbox role for a department-specific bell', () => {
    unreadState.count = 3;
    unreadState.canonicalRole = 'cardiologist';
    renderHeader({ role: 'Doctor', path: '/doctor' });
    expect(unreadState.requestedRole).toBe('cardiologist');
    expect(screen.getByRole('status')).toHaveTextContent('Непрочитанных: 3');
  });

  it('does not reuse a previous role count before the current inbox role is confirmed', () => {
    unreadState.count = 7;
    unreadState.canonicalRole = null;
    unreadState.requestedRole = null;
    renderHeader({ role: 'Doctor', path: '/doctor' });
    expect(unreadState.requestedRole).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Непрочитанных: 0');
  });

  it('unread badge renders nothing when the count is zero, but the live region stays mounted (P2-2, Codex round 3)', () => {
    unreadState.count = 0;
    unreadState.canonicalRole = 'admin';
    unreadState.requestedRole = null;
    renderHeader({ role: 'Admin', path: '/admin' });
    // The badge is gone...
    expect(screen.queryByText('99+')).not.toBeInTheDocument();
    // ...while the live region remains mounted and reports the zero count,
    // so 1 -> 0 transitions are announced (region insertion would not be).
    expect(screen.getByRole('status')).toHaveTextContent('Непрочитанных: 0');
  });

  it('registrar CTA renders on every registrar surface and dispatches the wizard event in place (P2-4)', () => {
    const seen: string[] = [];
    const listener = (event: Event) => seen.push(event.type);
    window.addEventListener('openAppointmentWizard', listener);

    try {
      for (const path of ['/registrar', '/registrar/welcome', '/registrar/queue']) {
        const { unmount } = renderHeader({ role: 'Registrar', path });
        expect(screen.getByTitle('Новая запись')).toBeInTheDocument();
        expect(screen.getByTestId('location-probe')).toHaveTextContent(path);
        fireEvent.click(screen.getByTitle('Новая запись'));
        expect(seen).toContain('openAppointmentWizard');
        // P2-4: no navigation — the current view is preserved.
        expect(screen.getByTestId('location-probe')).toHaveTextContent(path);
        unmount();
      }
    } finally {
      window.removeEventListener('openAppointmentWizard', listener);
    }
  });

  it('registrar CTA is hidden off-surface and for non-registrar roles (P2-4)', () => {
    const { unmount } = renderHeader({ role: 'Registrar', path: '/clinical/profile' });
    expect(screen.queryByTitle('Новая запись')).not.toBeInTheDocument();
    unmount();

    renderHeader({ role: 'Admin', path: '/registrar' });
    expect(screen.queryByTitle('Новая запись')).not.toBeInTheDocument();
  });
});

describe('HeaderNew brand navigation (HDR-POLISH-2, audit P3-3)', () => {
  beforeEach(() => {
    localStorage.clear();
    unreadState.count = 0;
    unreadState.canonicalRole = 'admin';
    unreadState.requestedRole = null;
  });

  it('authed user: brand navigates to the role home, not the public landing', () => {
    renderHeader({ role: 'Admin', path: '/admin/settings' });
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/admin/settings');
    fireEvent.click(screen.getByTitle('На главную'));
    // role home for Admin (routeRegistry homeForRoles) — the brand no longer
    // exits to the landing.
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/admin');
  });

  it('anonymous user: brand keeps navigating to the public landing', () => {
    renderHeader({ profile: null, path: '/login' });
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/login');
    fireEvent.click(screen.getByTitle('На главную'));
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/');
  });

  it('specialist doctor: brand resolves the home from the complete profile (Codex round 1 P2)', () => {
    renderHeader({
      path: '/clinical/patients',
      profile: {
        id: 7,
        username: 'doc',
        full_name: 'Doc Cardio',
        role: 'Doctor',
        specialty: 'cardiology',
      },
    });
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/clinical/patients');
    fireEvent.click(screen.getByTitle('На главную'));
    // getRoleHomeRoute(profile) honors Doctor.specialty — a cardiology
    // doctor must land on the dedicated panel, not the generic /doctor.
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/doctor/cardiology');
  });

  it('plain doctor without specialty: brand falls back to the generic doctor panel', () => {
    renderHeader({ role: 'Doctor', path: '/clinical/patients' });
    fireEvent.click(screen.getByTitle('На главную'));
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/doctor');
  });

  it('brand accessible name contains the visible brand text (WCAG 2.5.3 Label in Name)', async () => {
    // Deterministic language pin: the composite accessible name is asserted
    // as an exact string (repo convention, see Sidebar.navI18n.test.tsx).
    await act(async () => {
      await i18n.changeLanguage('ru');
    });
    renderHeader({ role: 'Admin', path: '/admin' });

    // The visible label "Управление клиникой" is the brand span inside the
    // button; it collapses to icon-only only at <=480px (hdr-hide-xs).
    const visibleText = screen.getByText('Управление клиникой');
    expect(visibleText).toBeInTheDocument();

    // The accessible name must CONTAIN that visible text (composite with the
    // tooltip title) — replacing it would break Label-in-Name speech-input
    // matching on every width where the brand text is visible.
    const brand = screen.getByRole('button', { name: 'Управление клиникой — На главную' });
    expect(brand).toContainElement(visibleText);
  });
});

describe('cashier access from registrar', () => {
  it('hides the shortcut for a registrar without cashier access', () => {
    renderHeader({ role: 'Registrar', path: '/registrar' });
    expect(screen.queryByTitle('Кассир')).toBeNull();
  });
  it('checks all roles before exposing the cashier shortcut', () => {
    renderHeader({ profile: { role: 'Registrar', roles: ['Cashier'] }, path: '/registrar' });
    fireEvent.click(screen.getByTitle('Кассир'));
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/cashier');
  });
});
