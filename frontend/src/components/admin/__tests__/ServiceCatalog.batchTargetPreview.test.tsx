import '@testing-library/jest-dom';
import { StrictMode } from 'react';
import { AxiosError } from 'axios';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ThemeProvider } from '@/contexts/ThemeContext';
import ServiceCatalog from '../ServiceCatalog';
import { api } from '@/api/client';

// Entirely synthetic catalogue; no backend or payment requests. This is a
// separate proposed safety acceptance test, not existing product policy.
const rows = [
  { id: 91, name: 'SYNTHETIC target A', category_id: 3, price: 50, currency: 'UZS', price_revision: 4, duration_minutes: 15, active: true },
  { id: 92, name: 'SYNTHETIC target B', category_id: 4, price: 75, currency: 'USD', price_revision: 8, duration_minutes: 15, active: true },
];
const categories = [
  { id: 3, name_ru: 'SYNTHETIC category A', specialty: 'cardiology' },
  { id: 4, name_ru: 'SYNTHETIC category B', specialty: 'dermatology' },
];

let currentRows = [...rows];

vi.mock('../../../api/client', () => {
  const client = {
    get: vi.fn((url: string) => {
      if (url === '/services') return Promise.resolve({ data: currentRows });
      if (url === '/services/categories') return Promise.resolve({ data: categories });
      if (url === '/services/admin/doctors') return Promise.resolve({ data: [] });
      if (url === '/admin/departments') return Promise.resolve({ data: { data: [] } });
      if (url.startsWith('/queues/profiles')) return Promise.resolve({ data: { profiles: [] } });
      return Promise.resolve({ data: [] });
    }),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  };
  return { default: client, api: client, apiClient: client };
});

beforeEach(() => {
  currentRows = [...rows];
  vi.clearAllMocks();
});
afterEach(() => {
  // No live mutation or hidden submit was made. All expected POSTs below
  // target the in-memory mock; PUT/DELETE are forbidden in these scenarios.
  expect(api.put).not.toHaveBeenCalled();
  expect(api.delete).not.toHaveBeenCalled();
});

type User = Pick<ReturnType<typeof userEvent.setup>, 'click'>;
const checkbox = (name: string) => {
  const row = screen.getByText(name, { exact: true }).closest('tr');
  expect(row).toHaveRole('row');
  const control = within(row as HTMLElement).getByRole('checkbox', { name: `Select service ${name}` });
  expect(control).toBeVisible();
  return control;
};
const allVisible = () => {
  const table = screen.getByRole('table');
  const control = within(table).getByRole('checkbox', { name: 'Select all filtered services' });
  expect(control).toBeVisible();
  return control;
};
const edit = () => screen.getByRole('button', { name: /Редактировать \(\d+\)/ });
const modal = () => document.querySelector<HTMLElement>('.admin-modal-body-catalog-700');
const opened = () => {
  const element = modal();
  if (!element) throw new Error('Batch editor not open');
  return within(element);
};

async function chooseFilter(user: User, from: string, to: string) {
  // The filter's own label scopes the accessible trigger lookup; its actual
  // aria-controls connects to the portaled listbox without scanning unrelated
  // table rows, cards and controls on every transition.
  const filter = screen.getByText('Специальность', { selector: 'label' }).parentElement;
  expect(filter).not.toBeNull();
  const trigger = within(filter as HTMLElement).getByRole('button', { name: from });
  expect(trigger).toBeVisible();
  expect(trigger).toBeEnabled();
  await user.click(trigger);
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  const listboxId = trigger.getAttribute('aria-controls');
  expect(listboxId).toBeTruthy();
  const listbox = document.getElementById(listboxId!);
  expect(listbox).toHaveRole('listbox');
  expect(listbox).toBeVisible();
  const option = await within(listbox as HTMLElement).findByRole('option', { name: to });
  expect(option).toBeVisible();
  await user.click(option);
}

async function selectAcrossEqualFilters(user: User, strict = false) {
  const panel = <ThemeProvider><ServiceCatalog /></ThemeProvider>;
  render(strict ? <StrictMode>{panel}</StrictMode> : panel);
  await screen.findByText(rows[0].name);
  await chooseFilter(user, 'Все специальности', 'Кардиология');
  expect(screen.queryByText(rows[1].name)).not.toBeInTheDocument();
  await user.click(checkbox(rows[0].name));
  await chooseFilter(user, 'Кардиология', 'Дерматология');
  expect(screen.queryByText(rows[0].name)).not.toBeInTheDocument();
  const selectVisible = allVisible();
  expect(selectVisible).toHaveAttribute('aria-checked', 'false');
  await user.click(selectVisible);
  expect(checkbox(rows[1].name)).toHaveAttribute('aria-checked', 'true');
  expect(edit()).toHaveAccessibleName(/Редактировать \(2\).*Скрыто фильтром: 1/);
}

async function refresh(user: User, nextRows: typeof rows) {
  currentRows = nextRows;
  const reads = vi.mocked(api.get).mock.calls.filter(([url]) => url === '/services').length;
  await user.click(screen.getByRole('button', { name: 'Обновить' }));
  await waitFor(() => {
    expect(vi.mocked(api.get).mock.calls.filter(([url]) => url === '/services')).toHaveLength(reads + 1);
    expect(screen.getByRole('button', { name: 'Обновить' })).toBeEnabled();
  });
}

// The currency must be associated with the same visible target, not merely
// appear elsewhere in the form as a currency option. No required markup
// layout is chosen: find the nearest ancestor with both tokens, avoiding the
// other service name, and stay within the batch editor itself.
function showsTargetWithCurrency(target: typeof rows[number], others: typeof rows) {
  const editor = modal();
  if (!editor) return false;
  const candidates = within(editor).queryAllByText(target.name, { exact: false });
  return candidates.some(candidate => {
    for (let element: HTMLElement | null = candidate; element && editor.contains(element); element = element.parentElement) {
      const text = element.textContent ?? '';
      if (others.some(other => other.id !== target.id && text.includes(other.name))) break;
      if (text.includes(target.name) && text.includes(target.currency)) {
        return within(element).queryAllByText(target.currency, { exact: false }).length > 0;
      }
      if (element === editor) break;
    }
    return false;
  });
}

async function enterDuration(user: User) {
  await user.click(opened().getByRole('button', { name: 'Длительность (мин)' }));
  fireEvent.change(opened().getByRole('spinbutton'), { target: { value: '30' } });
}

function mockDefiniteRejection() {
  vi.mocked(api.post).mockRejectedValueOnce(new Error('SYNTHETIC no-op rejection'));
}

describe('proposed batch target preview acceptance (test only; policy review pending)', () => {
  it('shows both selected targets and their currencies before first save, matching the mock target IDs', async () => {
    const user = userEvent.setup();
    await selectAcrossEqualFilters(user);
    await user.click(edit());
    expect(opened().getByText('Выбрано услуг: 2')).toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();

    // Soft assertions keep the diagnostic mock-wire proof independent from
    // the missing preview. Never submit a real monetary operation.
    expect.soft(showsTargetWithCurrency(rows[0], rows)).toBe(true);
    expect.soft(showsTargetWithCurrency(rows[1], rows)).toBe(true);

    // Exercise a nonmonetary draft: this test must not establish a new rule
    // permitting/disallowing price changes across differing currencies.
    await enterDuration(user);
    expect(api.post).not.toHaveBeenCalled();
    mockDefiniteRejection();
    await user.click(opened().getByRole('button', { name: 'Обновить 2 услуг' }));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/services/admin/batch-update', expect.objectContaining({
      service_ids: [91, 92], updates: { duration_minutes: 30 },
    }));
  });

  it('excludes the target that disappeared before opening and shows only the current service/currency', async () => {
    const user = userEvent.setup();
    await selectAcrossEqualFilters(user);
    await refresh(user, [rows[1]]);
    expect(edit()).toHaveAccessibleName('Редактировать (1)');
    await user.click(edit());
    expect(opened().getByText('Выбрано услуг: 1')).toBeInTheDocument();
    expect(opened().queryByText(rows[0].name, { exact: false })).not.toBeInTheDocument();
    expect.soft(showsTargetWithCurrency(rows[1], rows)).toBe(true);
    expect(api.post).not.toHaveBeenCalled();
    await enterDuration(user);
    mockDefiniteRejection();
    await user.click(opened().getByRole('button', { name: 'Обновить 1 услуг' }));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/services/admin/batch-update', expect.objectContaining({
      service_ids: [92], updates: { duration_minutes: 30 },
    }));
  });

  it('does not silently retarget an opened draft when one selected service disappears', async () => {
    const user = userEvent.setup();
    await selectAcrossEqualFilters(user);
    await user.click(edit());
    expect(opened().getByText('Выбрано услуг: 2')).toBeInTheDocument();
    await enterDuration(user);
    expect(opened().getByRole('spinbutton')).toHaveValue(30);
    expect(api.post).not.toHaveBeenCalled();
    await refresh(user, [rows[1]]);
    expect(api.post).not.toHaveBeenCalled();

    // Either explicitly close the obsolete form, or show an accessible
    // changed-target warning and block submission. No particular recovery UX
    // or draft preservation policy is prescribed in this test.
    if (modal()) {
      expect.soft(opened().queryByRole('alert')).not.toBeNull();
      const submit = opened().getByRole('button', { name: /Обновить \d+ услуг/ });
      expect(submit).toBeDisabled();
    }
    expect(api.post).not.toHaveBeenCalled();
  });

  // The ordering scenarios need both target IDs with A hidden. The full
  // equal-cardinality filter transition and real userEvent clicks are already
  // asserted by the other preview tests; select the same starting set directly.
  async function openPendingDraft() {
    const user: User = {
      click: async element => {
        expect(element).not.toBeDisabled();
        fireEvent.click(element);
      },
    };
    render(<ThemeProvider><ServiceCatalog /></ThemeProvider>);
    await screen.findByText(rows[0].name);
    const table = within(screen.getByRole('table'));
    await user.click(table.getByRole('checkbox', { name: 'Select all filtered services' }));
    expect(table.getByRole('checkbox', { name: `Select service ${rows[0].name}` })).toHaveAttribute('aria-checked', 'true');
    expect(table.getByRole('checkbox', { name: `Select service ${rows[1].name}` })).toHaveAttribute('aria-checked', 'true');
    // The real search filter produces exactly the same hidden/visible target
    // state without the unrelated dropdown open/close/accessibility scans.
    fireEvent.change(screen.getByPlaceholderText('Введите название услуги...'), { target: { value: rows[1].name } });
    expect(screen.queryByText(rows[0].name)).not.toBeInTheDocument();
    expect(within(screen.getByRole('table')).getByRole('checkbox', { name: `Select service ${rows[1].name}` })).toHaveAttribute('aria-checked', 'true');
    const editButton = edit();
    expect(editButton).toHaveAccessibleName(/Редактировать \(2\).*Скрыто фильтром: 1/);
    await user.click(editButton);
    await enterDuration(user);
    const submit = () => opened().getByRole('button', { name: /Обновить \d+ услуг/ });
    expect(submit()).toBeEnabled();
    const refreshDraft = async (nextRows: typeof rows) => {
      currentRows = nextRows;
      const reads = vi.mocked(api.get).mock.calls.filter(([url]) => url === '/services').length;
      const button = screen.getByRole('button', { name: 'Обновить' });
      // The mock GET settles immediately. Await React's update, verify the
      // same accessible control remains mounted, and avoid repeated global scans.
      await act(async () => { fireEvent.click(button); });
      expect(vi.mocked(api.get).mock.calls.filter(([url]) => url === '/services')).toHaveLength(reads + 1);
      expect(button).toBeInTheDocument();
      expect(button).toBeEnabled();
    };
    return { user, submit, refreshDraft };
  }

  it('retains the draft and blocks submission during a pending refresh and its changed-set response', async () => {
    const { user, submit } = await openPendingDraft();
    let resolveList!: (result: { data: typeof rows }) => void;
    vi.mocked(api.get).mockImplementationOnce(() => new Promise(resolve => { resolveList = resolve; }) as never);
    await user.click(screen.getByRole('button', { name: 'Обновить' }));
    expect(opened().getByRole('spinbutton')).toHaveValue(30);
    expect(submit()).toBeDisabled();
    fireEvent.click(submit());
    expect(api.post).not.toHaveBeenCalled();

    currentRows = [rows[1]];
    await act(async () => resolveList({ data: currentRows }));
    expect(opened().getByRole('alert')).toHaveTextContent(/Набор выбранных услуг изменился/);
    expect(opened().getByRole('spinbutton')).toHaveValue(30);
    expect(submit()).toBeDisabled();
    fireEvent.click(submit());
    expect(api.post).not.toHaveBeenCalled();
  });

  it('keeps the same changed-set draft blocked even when the original targets return, until reopening', async () => {
    const { user, submit, refreshDraft } = await openPendingDraft();
    await refreshDraft([rows[1]]);
    expect(opened().getByRole('alert')).toHaveTextContent(/Набор выбранных услуг изменился/);
    expect(opened().getByRole('spinbutton')).toHaveValue(30);
    expect(submit()).toBeDisabled();
    expect(api.post).not.toHaveBeenCalled();

    // Keep this A -> changed -> A sequence within ONE mounted editor. It
    // proves the sticky gate, not merely a second independently opened form.
    await refreshDraft(rows);
    expect(opened().getByRole('alert')).toHaveTextContent(/Набор выбранных услуг изменился/);
    expect(opened().getByRole('spinbutton')).toHaveValue(30);
    expect(submit()).toBeDisabled();
    fireEvent.click(submit());
    expect(api.post).not.toHaveBeenCalled();

    await user.click(opened().getByRole('button', { name: 'Отменить' }));
    await user.click(edit());
    expect(opened().queryByRole('alert')).toBeNull();
    expect(opened().queryByRole('spinbutton')).not.toBeInTheDocument();
    expect(submit()).toBeDisabled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('keeps the batch blocked after the services refresh fails and requires a successful explicit retry', async () => {
    // Reuse the same actionable A-hidden/B-visible draft fixture as the
    // pending ordering tests; unrelated equal-filter transitions remain covered
    // by the other real userEvent scenarios.
    const { user, refreshDraft } = await openPendingDraft();
    const submit = () => opened().getByRole('button', { name: 'Обновить 2 услуг' });
    expect(submit()).toBeEnabled();

    let rejectList!: (error: Error) => void;
    vi.mocked(api.get).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectList = reject; }) as never);
    const refreshButton = screen.getByRole('button', { name: 'Обновить' });
    await user.click(refreshButton);
    expect(submit()).toBeDisabled();
    await act(async () => rejectList(new Error('SYNTHETIC services GET failed')));
    expect(refreshButton).toBeInTheDocument();
    expect(refreshButton).toBeEnabled();

    // The retained rows are not evidence that the refresh succeeded.
    expect(opened().getByRole('spinbutton')).toHaveValue(30);
    expect.soft(opened().queryByRole('alert')).not.toBeNull();
    expect.soft(submit()).toBeDisabled();
    mockDefiniteRejection();
    // Use a native click event: userEvent rejects pointer-events:none before
    // reaching the disabled-button no-dispatch assertion.
    fireEvent.click(submit());
    expect(api.post).not.toHaveBeenCalled();
    vi.mocked(api.post).mockReset();

    // No automatic submit or retry. An explicit successful refresh of the
    // same target IDs may restore availability without silently saving.
    await refreshDraft(rows);
    expect(opened().queryByRole('alert')).toBeNull();
    expect(opened().getByRole('spinbutton')).toHaveValue(30);
    expect(submit()).toBeEnabled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('ignores an old successful StrictMode read after the latest failure; the modal retry is explicit', async () => {
    const user = userEvent.setup();
    let resolveOld!: (result: { data: typeof rows }) => void;
    vi.mocked(api.get).mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }) as never);
    await selectAcrossEqualFilters(user, true);
    expect(vi.mocked(api.get).mock.calls.filter(([url]) => url === '/services')).toHaveLength(2);
    await user.click(edit());
    await enterDuration(user);
    const submit = () => opened().getByRole('button', { name: 'Обновить 2 услуг' });

    vi.mocked(api.get).mockRejectedValueOnce(new Error('SYNTHETIC newest read failed'));
    await user.click(screen.getByRole('button', { name: 'Обновить' }));
    await waitFor(() => expect(opened().getByRole('alert')).toHaveTextContent(/Не удалось обновить выбранные услуги/));
    expect(submit()).toBeDisabled();

    // This is the first render's stale response, not the explicit retry.
    await act(async () => resolveOld({ data: rows }));
    expect(opened().getByRole('alert')).toHaveTextContent(/Не удалось обновить выбранные услуги/);
    expect(opened().getByRole('spinbutton')).toHaveValue(30);
    expect(submit()).toBeDisabled();
    expect(vi.mocked(api.get).mock.calls.filter(([url]) => url === '/services')).toHaveLength(3);
    expect(api.post).not.toHaveBeenCalled();

    await user.click(opened().getByRole('button', { name: 'Повторить обновление' }));
    await waitFor(() => expect(submit()).toBeEnabled());
    expect(opened().queryByRole('alert')).toBeNull();
    expect(opened().getByRole('spinbutton')).toHaveValue(30);
    expect(vi.mocked(api.get).mock.calls.filter(([url]) => url === '/services')).toHaveLength(4);
    expect(api.post).not.toHaveBeenCalled();
  });

  it('keeps changed-set blocking when the explicit retry finds a different set', async () => {
    const user = userEvent.setup();
    await selectAcrossEqualFilters(user);
    await user.click(edit());
    await enterDuration(user);

    vi.mocked(api.get).mockRejectedValueOnce(new Error('SYNTHETIC services GET failed'));
    await user.click(screen.getByRole('button', { name: 'Обновить' }));
    await waitFor(() => expect(opened().getByRole('alert')).toHaveTextContent(/Не удалось обновить выбранные услуги/));
    currentRows = [rows[1]];
    await user.click(opened().getByRole('button', { name: 'Повторить обновление' }));
    await waitFor(() => expect(opened().getByRole('alert')).toHaveTextContent(/Набор выбранных услуг изменился/));
    expect(opened().queryByRole('button', { name: 'Повторить обновление' })).not.toBeInTheDocument();
    expect(opened().getByRole('spinbutton')).toHaveValue(30);
    expect(opened().getByRole('button', { name: 'Обновить 2 услуг' })).toBeDisabled();
    expect(api.post).not.toHaveBeenCalled();
  });
});

it('uses the explicitly reviewed currency and revisions instead of silently rebasing to the table', async () => {
  render(<ThemeProvider><ServiceCatalog /></ThemeProvider>);
  await screen.findByText(rows[0].name);
  const table = within(screen.getByRole('table'));
  fireEvent.click(table.getByRole('checkbox', { name: 'Select all filtered services' }));
  fireEvent.change(screen.getByPlaceholderText('Введите название услуги...'), { target: { value: rows[0].name } });
  expect(screen.queryByText(rows[1].name)).not.toBeInTheDocument();
  expect(edit()).toHaveAccessibleName(/Редактировать \(2\).*Скрыто фильтром: 1/);
  fireEvent.click(edit());
  const list = () => opened().getByRole('list', { name: 'Выбранные услуги и валюты' });
  const rowA = () => within(list()).getAllByRole('listitem').find(item => item.textContent?.includes(rows[0].name))!;
  const rowB = () => within(list()).getAllByRole('listitem').find(item => item.textContent?.includes(rows[1].name))!;
  const submit = () => opened().getByRole('button', { name: 'Обновить 2 услуг' });
  expect(rowA()).toHaveTextContent('UZS');
  expect(rowB()).toHaveTextContent('USD');
  expect(within(list()).getAllByRole('listitem')).toHaveLength(2);
  fireEvent.click(opened().getByRole('button', { name: 'Цена' }));
  const price = opened().getAllByRole('textbox').find(input => input.getAttribute('inputmode') === 'decimal')!;
  expect(price).toBeInTheDocument();
  fireEvent.change(price, { target: { value: '12.30' } });

  // The list reload retains the same target IDs, but changes A's currency/revision.
  const liveRows = [{ ...rows[0], price: 55, currency: 'USD', price_revision: 5 }, rows[1]];
  let resolveList!: (value: { data: typeof rows }) => void;
  vi.mocked(api.get).mockImplementationOnce(() => new Promise(resolve => { resolveList = resolve; }) as never);
  fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
  expect(submit()).toBeDisabled();
  expect(price).toHaveValue('12.30');
  expect(api.post).not.toHaveBeenCalled();
  currentRows = liveRows;
  await act(async () => resolveList({ data: liveRows }));

  expect(table.getByText('55 USD')).toBeInTheDocument();
  expect(rowA()).toHaveTextContent('UZS'); // Captured, not silently rebased.
  expect(rowA()).not.toHaveTextContent('USD');
  expect(submit()).toBeEnabled();
  expect(price).toHaveValue('12.30');
  expect(api.post).not.toHaveBeenCalled();
  vi.mocked(api.post).mockRejectedValueOnce(new AxiosError('SYNTHETIC stale price revision', 'ERR_BAD_REQUEST', undefined, {}, {
    status: 409, statusText: 'Conflict', headers: {},
    config: {} as import('axios').InternalAxiosRequestConfig,
    data: { detail: { code: 'service_price_revision_conflict', service_id: 91, current_price_revision: 5 } },
  }));
  await act(async () => fireEvent.click(submit()));
  expect(api.post).toHaveBeenNthCalledWith(1, '/services/admin/batch-update', expect.objectContaining({
    service_ids: [91, 92], updates: { price: 12.3 }, expected_price_revisions: { '91': 4, '92': 8 },
  }));
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(submit()).toBeDisabled();
  expect(price).toHaveValue('12.30');

  // A further currency/revision change is visible only to the explicit price GETs.
  // The catalogue response still shows USD/5. The API price DTO accepts EUR.
  const reviewedA = { ...liveRows[0], price: 60, currency: 'EUR', price_revision: 6 };
  let resolveDetailA!: (value: { data: typeof rows[number] }) => void;
  const detailReads = vi.mocked(api.get).mock.calls.filter(([url]) => url === '/services/91' || url === '/services/92').length;
  vi.mocked(api.get)
    .mockImplementationOnce(() => new Promise(resolve => { resolveDetailA = resolve; }) as never)
    .mockResolvedValueOnce({ data: rows[1] } as never);
  fireEvent.click(opened().getByRole('button', { name: 'Обновить данные о цене' }));
  expect(api.get).toHaveBeenNthCalledWith(vi.mocked(api.get).mock.calls.length - 1, '/services/91');
  expect(api.get).toHaveBeenLastCalledWith('/services/92');
  expect(submit()).toBeDisabled();
  expect(price).toHaveValue('12.30');
  expect(api.post).toHaveBeenCalledTimes(1);
  await act(async () => resolveDetailA({ data: reviewedA }));
  expect(vi.mocked(api.get).mock.calls.filter(([url]) => url === '/services/91' || url === '/services/92')).toHaveLength(detailReads + 2);
  expect(opened().getByText(/Данные о текущих ценах обновлены/)).toBeInTheDocument();
  expect(rowA()).toHaveTextContent('60 EUR');
  expect(rowA()).not.toHaveTextContent('USD');
  expect(rowB()).toHaveTextContent('75 USD');
  expect(within(list()).getAllByRole('listitem')).toHaveLength(2);
  expect(table.getByText('55 USD')).toBeInTheDocument(); // No fabricated table refresh.
  expect(price).toHaveValue('12.30');
  expect(submit()).toBeEnabled();
  expect(api.post).toHaveBeenCalledTimes(1);

  // A second explicit click (definite synthetic refusal, no real mutation) uses
  // the reviewed revisions and never includes a currency write.
  vi.mocked(api.post).mockRejectedValueOnce(new AxiosError('SYNTHETIC definite refusal', 'ERR_BAD_REQUEST', undefined, {}, {
    status: 400, statusText: 'Bad Request', headers: {},
    config: {} as import('axios').InternalAxiosRequestConfig,
    data: { detail: 'SYNTHETIC definite refusal' },
  }));
  await act(async () => fireEvent.click(submit()));
  expect(api.post).toHaveBeenCalledTimes(2);
  expect(api.post).toHaveBeenNthCalledWith(2, '/services/admin/batch-update', expect.objectContaining({
    service_ids: [91, 92], updates: { price: 12.3 }, expected_price_revisions: { '91': 6, '92': 8 },
  }));
  expect(vi.mocked(api.post).mock.calls[1][1]).toMatchObject({ updates: { price: 12.3 } });
  expect((vi.mocked(api.post).mock.calls[1][1] as { updates: Record<string, unknown> }).updates).not.toHaveProperty('currency');
});

it.each(['manual', 'automatic'] as const)(
  'completes a successful batch exactly once (%s) without closing a newer draft', async closeMode => {
    render(<ThemeProvider><ServiceCatalog /></ThemeProvider>);
    await screen.findByText(rows[0].name);
    vi.useFakeTimers();
    try {
      const priceField = () => opened().getAllByRole('textbox').find(
        input => input.getAttribute('inputmode') === 'decimal'
      )!;
      const listReads = () => vi.mocked(api.get).mock.calls.filter(([url]) => url === '/services').length;
      fireEvent.click(checkbox(rows[0].name));
      fireEvent.click(edit());
      fireEvent.click(opened().getByRole('button', { name: 'Цена' }));
      fireEvent.change(priceField(), { target: { value: '60' } });
      const savedA = { ...rows[0], price: 60, price_revision: 5 };
      vi.mocked(api.post).mockImplementationOnce(async () => {
        currentRows = [savedA, rows[1]];
        vi.mocked(api.get).mockResolvedValueOnce({ data: savedA } as never);
        return { data: { updated_count: 1, failed_count: 0, updated_services: [91], failed_services: [] } } as never;
      });
      await act(async () => fireEvent.click(opened().getByRole('button', { name: 'Обновить 1 услуг' })));
      expect(opened().getByText('Успешно обновлено')).toBeInTheDocument();
      expect(api.post).toHaveBeenCalledExactlyOnceWith('/services/admin/batch-update', expect.objectContaining({
        service_ids: [91], updates: { price: 60 }, expected_price_revisions: { '91': 4 },
      }));
      expect(api.get).toHaveBeenCalledWith('/services/91');
      const readsBeforeCompletion = listReads();
      if (closeMode === 'automatic') {
        await act(async () => vi.advanceTimersByTimeAsync(1999));
        expect(opened().getByText('Успешно обновлено')).toBeInTheDocument();
        await act(async () => vi.advanceTimersByTimeAsync(1));
        expect(modal()).toBeNull();
        expect(listReads()).toBe(readsBeforeCompletion + 1);
        await act(async () => vi.advanceTimersByTimeAsync(2000));
        expect(listReads()).toBe(readsBeforeCompletion + 1);
        return;
      }

      // Explicit close A refreshes the list. B is a different target and draft.
      await act(async () => fireEvent.click(opened().getByRole('button', { name: 'Закрыть' })));
      expect(modal()).toBeNull();
      expect(listReads()).toBe(readsBeforeCompletion + 1);
      fireEvent.click(checkbox(rows[1].name));
      fireEvent.click(edit());
      fireEvent.click(opened().getByRole('button', { name: 'Цена' }));
      fireEvent.change(priceField(), { target: { value: '88.50' } });
      fireEvent.change(opened().getByPlaceholderText('Причина массового изменения...'), {
        target: { value: 'SYNTHETIC second draft' },
      });
      expect(opened().getByRole('list', { name: 'Выбранные услуги и валюты' })).toHaveTextContent(rows[1].name);
      expect(priceField()).toHaveValue('88.50');
      expect(api.post).toHaveBeenCalledTimes(1);

      // A's former automatic-close deadline may not clear B, refresh the list,
      // or send B's operation. B remains an explicit independent submission.
      await act(async () => vi.advanceTimersByTimeAsync(2000));
      expect(modal()).not.toBeNull();
      expect(within(screen.getByRole('table')).getByRole('checkbox', { name: `Select service ${rows[1].name}` })).toHaveAttribute('aria-checked', 'true');
      expect(priceField()).toHaveValue('88.50');
      expect(opened().getByPlaceholderText('Причина массового изменения...')).toHaveValue('SYNTHETIC second draft');
      expect(listReads()).toBe(readsBeforeCompletion + 1);
      expect(api.post).toHaveBeenCalledTimes(1);
      mockDefiniteRejection();
      await act(async () => fireEvent.click(opened().getByRole('button', { name: 'Обновить 1 услуг' })));
      expect(api.post).toHaveBeenNthCalledWith(2, '/services/admin/batch-update', expect.objectContaining({
        service_ids: [92], updates: { price: 88.5 }, expected_price_revisions: { '92': 8 },
        comment: 'SYNTHETIC second draft',
      }));
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  }
);
