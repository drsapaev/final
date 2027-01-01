import { screen, fireEvent, act, waitFor, within } from '@testing-library/react';
import { useLocation, useNavigate } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '@/test/renderWithProviders';
import GlobalSearchBar from '../GlobalSearchBar';
import { canUseGlobalSearch } from '../globalSearchAccess';
import { api } from '../../../api/client';

/**
 * NURSE-V2 N2-2 (review P2 round 3 — PR 3333 + codex round): the global
 * search bar self-gates on the frontend mirror of the backend
 * GLOBAL_SEARCH_ROLES allowlist. Before the gate, the bar rendered
 * unconditionally inside HeaderNew — on the nurse home (/clinical/profile,
 * the N2-2 login landing) every typed query fired GET /global-search, hit
 * the backend role gate (Nurse is not in the allowlist) and the 403 was
 * swallowed into an empty "nothing found" list: a clinical control that is
 * guaranteed dead on that surface.
 *
 * The grant computation mirrors require_roles EXACTLY (codex finding):
 * is_superuser bypasses, otherwise the SINGLE primary role is compared
 * case-insensitively — profile.roles / role_name are never consulted,
 * because the backend never consults them either. The backend boundary
 * stays the source of truth for PHI; this gate only stops shipping the
 * dead control.
 */

const authState = {
  token: 'gsb-test-token',
  profile: null as Record<string, unknown> | null,
};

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

vi.mock('../../../utils/logger', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    log: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

const apiGet = vi.spyOn(api, 'get').mockResolvedValue({
  data: { patients: [], visits: [], labResults: [] },
});

function renderSearchBar(profile: Record<string, unknown> | null) {
  authState.profile = profile;
  return renderWithProviders(<GlobalSearchBar />, {
    routerProps: { initialEntries: ['/clinical/profile'] },
  });
}

beforeEach(() => {
  apiGet.mockClear();
});

describe('canUseGlobalSearch (backend GLOBAL_SEARCH_ROLES mirror)', () => {
  // Every spelling the backend tuple carries must pass, case-insensitively
  // (the backend lowercases both sides before comparing).
  const backendAllowlist = [
    'Admin', 'Registrar', 'Doctor', 'Cashier', 'Lab', 'Laboratory',
    'cardio', 'cardiology', 'Cardiologist', 'derma', 'Dermatologist',
    'dentist', 'Dentist',
  ];
  it.each(backendAllowlist)('allows the backend spelling %s', (role) => {
    expect(canUseGlobalSearch({ role })).toBe(true);
    expect(canUseGlobalSearch({ role: role.toLowerCase() })).toBe(true);
  });

  it.each(['Nurse', 'nurse', 'Patient', 'patient', 'manager', ''])(
    'denies the non-search role %s',
    (role) => {
      expect(canUseGlobalSearch({ role })).toBe(false);
    },
  );

  it('denies a missing profile (fail closed) and empty payloads', () => {
    expect(canUseGlobalSearch(null)).toBe(false);
    expect(canUseGlobalSearch(undefined)).toBe(false);
    expect(canUseGlobalSearch({})).toBe(false);
    expect(canUseGlobalSearch({ role: null })).toBe(false);
  });

  it('mirrors the require_roles superuser bypass (codex: under-inclusive)', () => {
    // A superuser is admitted by the backend regardless of the stored
    // role — the gate must not hide a working control from them.
    expect(canUseGlobalSearch({ role: 'Patient', is_superuser: true })).toBe(true);
    expect(canUseGlobalSearch({ role: 'Nurse', is_superuser: true })).toBe(true);
    expect(canUseGlobalSearch({ role: 'Admin', is_superuser: false })).toBe(true);
    expect(canUseGlobalSearch({ role: 'nurse', is_superuser: false })).toBe(false);
  });

  it('consults ONLY the single primary role — never roles/role_name (codex: over-inclusive)', () => {
    // require_roles reads current_user.role alone; GET /auth/me exposes
    // exactly role + is_superuser. A roles array must not resurrect the
    // bar for a primary role the backend would 403.
    expect(canUseGlobalSearch({ role: 'Nurse', roles: ['Registrar'] })).toBe(false);
    expect(canUseGlobalSearch({ role: 'nurse', roles: ['nurse', 'doctor'] })).toBe(false);
    expect(canUseGlobalSearch({ role_name: 'Registrar' })).toBe(false);
    expect(canUseGlobalSearch({ role: 'Registrar', role_name: 'nurse' })).toBe(true);
  });
});

describe('GlobalSearchBar role gate (NURSE-V2 N2-2)', () => {
  it('renders nothing for a Nurse profile and never calls the API', () => {
    const { container } = renderSearchBar({
      id: 7,
      username: 'nurse_a',
      role: 'Nurse',
    });
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(container.textContent).toBe('');
    expect(apiGet).not.toHaveBeenCalled();
  });

  it('renders nothing without a profile (fail closed)', () => {
    renderSearchBar(null);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(apiGet).not.toHaveBeenCalled();
  });

  it('renders the search combobox for a search-capable role (Doctor)', () => {
    renderSearchBar({ id: 3, username: 'doc_a', role: 'Doctor' });
    expect(screen.getByRole('combobox')).toBeTruthy();
  });

  it('renders nothing when only a roles array claims a granted role (codex pin)', () => {
    // {role:'Nurse', roles:['Registrar']} — the backend checks the single
    // role column and would answer 403; the bar must not ship here.
    renderSearchBar({ id: 9, username: 'multi', role: 'nurse', roles: ['nurse', 'registrar'] });
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(apiGet).not.toHaveBeenCalled();
  });

  it('renders for a superuser regardless of the stored role (codex pin)', () => {
    renderSearchBar({ id: 11, username: 'root', role: 'Patient', is_superuser: true });
    expect(screen.getByRole('combobox')).toBeTruthy();
  });
});

describe('search result identity', () => {
  it('keeps only one history entry for repeated selection of a pending patient', async () => {
    const post = vi.spyOn(api, 'post').mockResolvedValue({ data: {} });
    function HistoryProbe() {
      const location = useLocation();
      const navigate = useNavigate();
      return (
        <>
          <output>{location.pathname + location.search}</output>
          <button onClick={() => navigate('/doctor?tab=patients', { replace: true })}>Close</button>
          <button onClick={() => navigate(-1)}>Back</button>
        </>
      );
    }
    try {
      authState.profile = { role: 'Doctor' };
      renderWithProviders(<><GlobalSearchBar /><HistoryProbe /></>, {
        routerProps: { initialEntries: ['/doctor?tab=queue'] },
      });
      for (const mode of ['mouse', 'keyboard']) {
        apiGet.mockResolvedValueOnce({ data: { patients: [{ id: 98462 }] } });
        const input = screen.getByRole('combobox');
        fireEvent.change(input, { target: { value: '98' } });
        const option = await screen.findByRole('option');
        if (mode === 'mouse') fireEvent.click(option);
        else {
          fireEvent.keyDown(input, { key: 'ArrowDown' });
          fireEvent.keyDown(input, { key: 'Enter' });
        }
        expect(screen.getByText('/doctor?patientId=98462')).toBeInTheDocument();
      }
      fireEvent.click(screen.getByText('Close'));
      fireEvent.click(screen.getByText('Back'));
      expect(screen.getByText('/doctor?tab=queue')).toBeInTheDocument();
    } finally {
      post.mockRestore();
    }
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])('does not activate a result during IME composition (%o)', async (ime) => {
    apiGet.mockResolvedValueOnce({ data: { patients: [{ id: 98462 }] } });
    const post = vi.spyOn(api, 'post').mockResolvedValue({ data: {} });
    try {
      renderSearchBar({ role: 'Doctor' });
      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: '98' } });
      const option = await screen.findByRole('option');
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      for (const target of [input, option]) {
        expect(fireEvent.keyDown(target, { key: 'Enter', ...ime })).toBe(true);
        expect(post).not.toHaveBeenCalled();
        expect(option).toBeInTheDocument();
      }
      fireEvent.keyDown(input, { key: 'ArrowUp', ...ime });
      expect(input.getAttribute('aria-activedescendant')).toBe(option.id);
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(post).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('option')).toBeNull();
    } finally {
      post.mockRestore();
    }
  });

  it('ignores late results and clears selection immediately', async () => {
    let resolveOld!: (value: { data: unknown }) => void;
    const old = new Promise<{data: unknown}>(resolve => { resolveOld = resolve; });
    apiGet.mockImplementationOnce(() => old as ReturnType<typeof api.get>)
      .mockResolvedValueOnce({ data: { patients: [{ id: 98212, last_name: 'SYNTHETIC-NEW' }] } });
    renderSearchBar({ role: 'Doctor' });
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'OLD' } });
    await waitFor(() => expect(apiGet).toHaveBeenCalled());
    fireEvent.change(input, { target: { value: 'NEW' } });
    await screen.findByText(/SYNTHETIC-NEW/);
    await act(async () => resolveOld({ data: { patients: [{ id: 98211, last_name: 'SYNTHETIC-OLD' }] } }));
    expect(screen.queryByText(/SYNTHETIC-OLD/)).toBeNull();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe('global-search-option-0');
    fireEvent.change(input, { target: { value: '' } });
    expect(input.hasAttribute('aria-activedescendant')).toBe(false);
    expect(screen.queryByRole('option')).toBeNull();
  });

  it('skips unlinked orders for both clicks and keyboard selection', async () => {
    const post = vi.spyOn(api, 'post').mockResolvedValue({ data: {} });
    apiGet.mockResolvedValueOnce({ data: { labResults: [
      { id: 98455, patient_id: null }, { id: 98456, patient_id: 98461 }
    ] } });
    renderSearchBar({ role: 'Lab' });
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: '98' } });
    const [blocked, linked] = await screen.findAllByRole('option');
    expect(blocked.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(blocked);
    expect(post).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(linked.id);
    post.mockRestore();
  });

  it.each(['Registrar', 'Cashier', 'Laboratory'])('blocks links to inaccessible reports for %s', async role => {
    apiGet.mockResolvedValueOnce({ data: { labResults: [{ id: 98901, patient_id: 98461 }] } });
    renderSearchBar({ role, roles: ['Lab'] });
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: '98' } });
    expect((await screen.findByRole('option')).getAttribute('aria-disabled')).toBe('true');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.hasAttribute('aria-activedescendant')).toBe(false);
  });

  it('scrolls the active result into view and keeps the search focused after Escape', async () => {
    apiGet.mockResolvedValueOnce({ data: { patients: [{ id: 98462 }] } });
    renderSearchBar({ role: 'Doctor' });
    const input = screen.getByRole('combobox');
    act(() => input.focus());
    fireEvent.change(input, { target: { value: '98' } });
    const option = await screen.findByRole('option');
    option.scrollIntoView = vi.fn();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(option.scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: 'nearest' }));
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('aria-expanded')).toBe('false');
  });

  it.each(['button', 'Enter'])('retries via %s after an outage and keeps keyboard control', async method => {
    apiGet.mockRejectedValueOnce(new Error('503')).mockResolvedValueOnce({ data: { patients: [] } });
    renderSearchBar({ role: 'Cashier' });
    const input = screen.getByRole('combobox');
    act(() => input.focus());
    fireEvent.change(input, { target: { value: 'QA' } });
    const retry = within(await screen.findByRole('alert')).getByRole('button');
    if (method === 'button') {
      act(() => retry.focus());
      fireEvent.click(retry);
    } else {
      fireEvent.keyDown(input, { key: 'Enter' });
    }
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('returns focus to the input on Escape from the retry button without resubmitting', async () => {
    apiGet.mockRejectedValueOnce(new Error('503'));
    renderSearchBar({ role: 'Doctor' });
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'QA' } });
    const retry = within(await screen.findByRole('alert')).getByRole('button');
    act(() => retry.focus());
    fireEvent.keyDown(retry, { key: 'Escape' });
    expect(document.activeElement).toBe(input);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(apiGet).toHaveBeenCalledTimes(1);
  });
});

describe('visit targets', () => {
  it('rejects ambiguous or unsafe patient and visit ids on the specialist panel', async () => {
    apiGet.mockResolvedValueOnce({ data: {
      patients: [{ id: 98462, patient_id: 98555 }],
      visits: [{ id: 98480, patient_id: 0 }, { id: '98480x', patient_id: 98462 }],
    } });
    renderSearchBar({ role: 'Doctor', specialty: 'dentist' });
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: '98' } });
    const options = await screen.findAllByRole('option');
    expect(options).toHaveLength(3);
    expect(options.every(option => option.getAttribute('aria-disabled') === 'true')).toBe(true);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.hasAttribute('aria-activedescendant')).toBe(false);
  });

  it.each(['Lab', 'Cashier', 'Registrar', 'Doctor'])('keeps visits readable without a false link for %s', async role => {
    apiGet.mockResolvedValueOnce({ data: { visits: [{ id: 98480, patient_id: 98462, visit_date: '2025-01-23' }] } });
    renderSearchBar({ role });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '98' } });
    const option = await screen.findByRole('option');
    expect(option.getAttribute('aria-disabled')).toBe('true');
    expect(option.textContent).toContain('2025-01-23');
    expect(option.textContent).toContain('98480');
  });
  it.each(['cardiology', 'dermatology', 'dentistry', 'dentist'])('enables visit deep links for %s', async specialty => {
    apiGet.mockResolvedValueOnce({ data: { visits: [{ id: 98480, patient_id: 98462 }] } });
    renderSearchBar({ role: 'Doctor', specialty });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '98' } });
    expect((await screen.findByRole('option')).getAttribute('aria-disabled')).toBe('false');
  });
});
