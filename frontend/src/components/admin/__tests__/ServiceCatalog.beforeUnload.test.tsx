import '@testing-library/jest-dom';
import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { AxiosError } from 'axios';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';

import { ThemeProvider } from '@/contexts/ThemeContext';
import ServiceCatalog from '../ServiceCatalog';
import ServiceBatchEdit from '../ServiceBatchEdit';
import { LabDirtyGuardProvider, useLabDirtyGuard } from '../../laboratory/LabDirtyGuardContext';
import { api } from '@/api/client';
import { catalogAction, registerCatalogFixtureIsolation, serviceForm, syntheticService } from './serviceCatalog.syntheticFixtures';

// Each isolated Vitest file uses the identical in-memory API fixture factory.
vi.mock('../../../api/client', async () => (await import('./serviceCatalog.syntheticFixtures')).createCatalogApiMock());

registerCatalogFixtureIsolation(api);

// No real navigation or service: dispatch the cancelable browser event and,
// only when it is not prevented, simulate a document reload by remounting.
describe('price editor unsaved draft beforeunload protection', () => {
  const GuardedAdmin = ({ children }: { children: ReactNode }) => (
    <ThemeProvider>
      <MemoryRouter initialEntries={['/admin']}>
        <LabDirtyGuardProvider>{children}</LabDirtyGuardProvider>
      </MemoryRouter>
    </ThemeProvider>
  );
  const beforeUnload = () => {
    const event = new Event('beforeunload', { cancelable: true });
    const allowed = window.dispatchEvent(event);
    expect(allowed).toBe(!event.defaultPrevented);
    return event.defaultPrevented;
  };

  it('positive control: actual provider prevents unload for registered dirty and pending sources, not clean state', () => {
    const { result } = renderHook(() => useLabDirtyGuard(), { wrapper: GuardedAdmin });
    expect(result.current.isProvided).toBe(true);
    expect(beforeUnload()).toBe(false);
    let dirty = true;
    act(() => {
      result.current.registerDirtySource({ id: 'synthetic-positive-control', isDirty: () => dirty, save: vi.fn().mockResolvedValue(undefined) });
    });
    expect(beforeUnload()).toBe(true);
    dirty = false;
    expect(beforeUnload()).toBe(false);
    act(() => result.current.setPendingOperationSources(['synthetic-pending-control']));
    expect(beforeUnload()).toBe(true);
    act(() => result.current.setPendingOperationSources([]));
    expect(beforeUnload()).toBe(false);
  });

  const mountPriceEditor = async (editor: 'single' | 'batch') => {
    if (editor === 'single') {
      const view = render(<GuardedAdmin><ServiceCatalog /></GuardedAdmin>);
      await screen.findByText(syntheticService.name);
      fireEvent.click(catalogAction('Edit service Синтетическая консультация'));
      const form = serviceForm('Редактирование услуги');
      const field = form.getByText('Цена', { selector: 'label' }).closest('div');
      expect(field).not.toBeNull();
      return { view, price: within(field as HTMLElement).getByRole('spinbutton'), initial: 50000, changed: 65000 };
    }
    const view = render(<GuardedAdmin><ServiceBatchEdit selectedServices={[syntheticService]} categories={[]} onComplete={vi.fn()} onCancel={() => view.unmount()} /></GuardedAdmin>);
    fireEvent.click(screen.getByRole('button', { name: 'Цена' }));
    const field = screen.getByText('Цена', { selector: 'label' }).closest('div');
    expect(field).not.toBeNull();
    return { view, price: within(field as HTMLElement).getByRole('textbox'), initial: '', changed: '65000' };
  };

  it.each(['single', 'batch'] as const)('blocks beforeunload after unsaved text input in actual %s editor', async (editor) => {
    const original = await mountPriceEditor(editor);
    expect(original.price).toHaveValue(original.initial);
    fireEvent.change(original.price, { target: { value: '65000' } });
    expect(original.price).toHaveValue(original.changed);
    expect(api.put).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();

    const blocked = beforeUnload();
    if (!blocked) {
      // Characterize the consequence of the unguarded event without calling
      // location.reload: the real editor's in-memory state is lost on remount.
      original.view.unmount();
      const reopened = await mountPriceEditor(editor);
      expect(reopened.price).toHaveValue(reopened.initial);
      expect(reopened.price).not.toHaveValue(original.changed);
      expect(api.put).not.toHaveBeenCalled();
      expect(api.post).not.toHaveBeenCalled();
    }
    // Desired product invariant, deliberately RED if the event escaped.
    expect(blocked, `${editor}: unsaved price input must prevent document unload`).toBe(true);
  });

  const submitButton = (editor: 'single' | 'batch') => {
    if (editor === 'batch') return screen.getByRole('button', { name: 'Обновить 1 услуг' });
    const form = serviceForm('Редактирование услуги');
    fireEvent.click(form.getByRole('button', { name: 'Сохранить' }));
    return within(form.getByRole('dialog')).getByLabelText(/Подтвердить \d+ изменений/, { selector: 'button' });
  };
  const cancelEditor = (editor: 'single' | 'batch') => {
    const view = editor === 'single' ? serviceForm('Редактирование услуги') : screen;
    fireEvent.click(view.getByRole('button', { name: 'Отменить' }));
  };
  const rejection = () => new AxiosError('SYNTHETIC definite refusal', 'ERR_BAD_REQUEST', undefined, {}, {
    status: 400, statusText: 'Bad Request', headers: {},
    config: {} as import('axios').InternalAxiosRequestConfig,
    data: { detail: 'SYNTHETIC definite refusal' },
  });
  const committedService = { ...syntheticService, price: 65000, price_revision: 2 };

  it.each(['single', 'batch'] as const)('allows clean %s, protects zero, and releases the guard on reverting or explicit cancellation', async (editor) => {
    const { price, initial } = await mountPriceEditor(editor);
    expect(beforeUnload()).toBe(false);
    fireEvent.change(price, { target: { value: '0' } });
    expect(price).toHaveValue(editor === 'single' ? 0 : '0');
    expect(beforeUnload()).toBe(true);
    fireEvent.change(price, { target: { value: String(initial) } });
    expect(price).toHaveValue(initial);
    expect(beforeUnload()).toBe(false);
    fireEvent.change(price, { target: { value: '65000' } });
    expect(beforeUnload()).toBe(true);
    cancelEditor(editor);
    expect(price).not.toBeInTheDocument();
    expect(beforeUnload()).toBe(false);
    expect(api.put).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it.each(['single', 'batch'] as const)('retains typed %s draft after a definite refusal and releases on acknowledged save', async (editor) => {
    const { price, changed } = await mountPriceEditor(editor);
    fireEvent.change(price, { target: { value: '65000' } });
    expect(beforeUnload()).toBe(true);
    const write = editor === 'single' ? vi.mocked(api.put) : vi.mocked(api.post);
    write.mockRejectedValueOnce(rejection());
    const first = submitButton(editor);
    await act(async () => fireEvent.click(first));
    expect(write).toHaveBeenCalledTimes(1);
    expect(price).toBeInTheDocument();
    expect(price).toHaveValue(changed);
    expect(beforeUnload()).toBe(true);
    if (editor === 'single') {
      vi.mocked(api.put).mockResolvedValueOnce({ data: committedService } as never);
    } else {
      vi.mocked(api.post).mockResolvedValueOnce({ data: { updated_count: 1, failed_count: 0, updated_services: [5], failed_services: [] } } as never);
      vi.mocked(api.get).mockResolvedValueOnce({ data: committedService } as never);
    }
    const second = submitButton(editor);
    await act(async () => fireEvent.click(second));
    expect(write).toHaveBeenCalledTimes(2);
    expect(price).not.toBeInTheDocument();
    expect(screen.getByText(editor === 'single' ? 'Услуга обновлена' : 'Успешно обновлено')).toBeInTheDocument();
    expect(beforeUnload()).toBe(false);
  });

  it('retains an unsaved monetary draft when the keyboard reaches a background Edit for another service', async () => {
    const otherService = { ...syntheticService, id: 6, name: 'SYNTHETIC unrelated service', code: 'K02', service_code: 'K02', price: 100, price_revision: 7 };
    vi.mocked(api.get).mockResolvedValueOnce({ data: [syntheticService, otherService] } as never);
    const user = userEvent.setup();
    render(<GuardedAdmin><ServiceCatalog /></GuardedAdmin>);
    await screen.findByText(syntheticService.name);
    const editA = catalogAction('Edit service ' + syntheticService.name);
    const editB = catalogAction('Edit service ' + otherService.name);
    expect(editB).toBeEnabled(); // Positive control: B is reachable when no editor owns the form.
    await user.click(editA);

    const priceField = (form: ReturnType<typeof serviceForm>) => {
      const field = form.getByText('Цена', { selector: 'label' }).closest('div');
      expect(field).not.toBeNull();
      return within(field as HTMLElement).getByRole('spinbutton');
    };
    const nameField = (form: ReturnType<typeof serviceForm>) => {
      const field = form.getByText('Название услуги *').closest('div');
      expect(field).not.toBeNull();
      return within(field as HTMLElement).getByRole('textbox');
    };
    const formA = serviceForm('Редактирование услуги');
    const priceA = priceField(formA);
    expect(priceA).toHaveValue(50000);
    expect(nameField(formA)).toHaveValue(syntheticService.name);
    await user.click(priceA);
    fireEvent.change(priceA, { target: { value: '65000' } });
    expect(priceA).toHaveValue(65000);
    expect(beforeUnload()).toBe(true);

    // Only exercise real sequential keyboard focus. Accept a disabled background
    // action or focus containment. Never force focus/click through a modal.
    if (!(editB as HTMLButtonElement).disabled) {
      const seen = new Set<Element>();
      for (let i = 0; document.activeElement !== editB && i < 120; i++) {
        const active = document.activeElement;
        if (active && seen.has(active)) break;
        if (active) seen.add(active);
        await user.tab({ shift: true });
        if (i === 119 && document.activeElement !== editB && !seen.has(document.activeElement as Element)) {
          throw new Error('Synthetic keyboard traversal exceeded guard before cycling');
        }
      }
      if (document.activeElement === editB) {
        expect(editB).toHaveFocus();
        await user.keyboard('{Enter}');
      }
    }

    // Re-query the mounted editor, not stale detached references to A.
    const retained = serviceForm('Редактирование услуги');
    expect(nameField(retained)).toHaveValue(syntheticService.name);
    expect(priceField(retained)).toHaveValue(65000);
    expect(beforeUnload()).toBe(true);
    expect(api.put).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();

    // Explicit Cancel must still retire A and release the clean form guard.
    const retainedPrice = priceField(retained);
    cancelEditor('single');
    expect(retainedPrice).not.toBeInTheDocument();
    expect(beforeUnload()).toBe(false);
    expect(editB).toBeEnabled();
    await user.click(editB);
    const formB = serviceForm('Редактирование услуги');
    expect(nameField(formB)).toHaveValue(otherService.name);
    expect(priceField(formB)).toHaveValue(100);
    expect(beforeUnload()).toBe(false);
    expect(api.put).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('keeps unknown monetary batch outcome protected after closing batch and opening an unrelated clean service', async () => {
    const otherService = { ...syntheticService, id: 6, name: 'SYNTHETIC unrelated service', code: 'K02', service_code: 'K02', price: 100 };
    vi.mocked(api.get).mockResolvedValueOnce({ data: [syntheticService, otherService] } as never);
    vi.mocked(api.post).mockRejectedValueOnce(new AxiosError('SYNTHETIC timeout', 'ECONNABORTED'));
    const { container } = render(<GuardedAdmin><ServiceCatalog /></GuardedAdmin>);
    await screen.findByText(syntheticService.name);
    expect(beforeUnload()).toBe(false);
    const currentTable = () => {
      const tables = container.querySelectorAll('table');
      expect(tables).toHaveLength(1);
      expect(tables[0].isConnected).toBe(true);
      expect(tables[0]).toHaveRole('table');
      return within(tables[0]);
    };
    const selectedRow = currentTable().getByText(syntheticService.name, { exact: true }).closest('tr');
    expect(selectedRow).toHaveRole('row');
    const select = within(selectedRow as HTMLElement).getByLabelText('Select service ' + syntheticService.name, { exact: true });
    expect(select.isConnected).toBe(true);
    expect(select).toHaveRole('checkbox');
    expect(select).toBeVisible();
    expect(select).toHaveAccessibleName('Select service ' + syntheticService.name);
    expect(select).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(select);
    expect(select).toHaveAttribute('aria-checked', 'true');
    // Exact visible button text plus explicit role/name assertions preserves
    // accessibility while avoiding repeated whole-page ARIA role scans.
    const buttonWithText = (scope: ReturnType<typeof within>, name: string) => {
      const label = scope.getByText(name, { exact: true, selector: 'button, button *' });
      const button = label.closest('button');
      expect(button).not.toBeNull();
      expect(button?.isConnected).toBe(true);
      expect(button).toHaveRole('button');
      expect(button).toBeVisible();
      expect(button).toHaveAccessibleName(name);
      expect(button).toBeEnabled();
      return button!;
    };
    fireEvent.click(buttonWithText(within(container), 'Редактировать (1)'));
    const modal = within(container).getByText('Массовое редактирование', { exact: true }).closest('.admin-modal-overlay');
    expect(modal).not.toBeNull();
    expect(modal?.isConnected).toBe(true);
    const batch = within(modal as HTMLElement);
    fireEvent.click(buttonWithText(batch, 'Цена'));
    const field = batch.getByText('Цена', { selector: 'label' }).closest('div');
    expect(field).not.toBeNull();
    const price = within(field as HTMLElement).getByRole('textbox');
    fireEvent.change(price, { target: { value: '65000' } });
    await act(async () => fireEvent.click(buttonWithText(batch, 'Обновить 1 услуг')));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(batch.getByText('Результат сохранения неизвестен')).toBeInTheDocument();
    expect(beforeUnload()).toBe(true);
    fireEvent.click(buttonWithText(batch, 'Отменить'));
    expect(price).not.toBeInTheDocument();
    expect(beforeUnload()).toBe(true);
    const editB = currentTable().getByLabelText('Edit service ' + otherService.name, { selector: 'button', exact: true });
    expect(editB.isConnected).toBe(true);
    expect(editB).toHaveRole('button');
    expect(editB).toBeVisible();
    expect(editB).toHaveAccessibleName('Edit service ' + otherService.name);
    fireEvent.click(editB);
    const form = serviceForm('Редактирование услуги');
    const otherPriceField = form.getByText('Цена', { selector: 'label' }).closest('div');
    expect(within(otherPriceField as HTMLElement).getByRole('spinbutton')).toHaveValue(100);
    expect(form.queryByText('Результат сохранения неизвестен')).not.toBeInTheDocument();
    expect(beforeUnload()).toBe(true);
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.put).not.toHaveBeenCalled();
  });

  it.each(['overlap', 'disjoint', 'metadata-only', 'price-only-origin'] as const)(
    'protects mixed catalog reopen scope after a monetary batch HTTP 500 (%s)',
    async (scenario) => {
      const other = { ...syntheticService, id: 6, name: 'SYNTHETIC unrelated service',
        code: 'K02', service_code: 'K02', price: 100, price_revision: 7 };
      vi.mocked(api.get).mockResolvedValueOnce({ data: [syntheticService, other] } as never);
      vi.mocked(api.post).mockRejectedValueOnce(new AxiosError('SYNTHETIC ambiguous batch response', 'ERR_BAD_RESPONSE', undefined, {}, {
        status: 500, statusText: 'Internal Server Error', headers: {},
        config: {} as import('axios').InternalAxiosRequestConfig, data: {},
      })).mockRejectedValueOnce(rejection()); // explicit mock refusal of any permitted new request
      const { container } = render(<GuardedAdmin><ServiceCatalog /></GuardedAdmin>);
      await screen.findByText(syntheticService.name);
      // Resolve a unique exact label within its current container, then check
      // its actual button semantics. Avoid recomputing every other accessible
      // name in the large catalog and modal for each click.
      const namedButton = (scope: ReturnType<typeof within>, name: string) => {
        const label = scope.getByText(name, { exact: true, selector: 'button, button *' });
        const button = label.closest('button');
        expect(button).not.toBeNull();
        expect(button?.isConnected).toBe(true);
        expect(button).toHaveRole('button');
        expect(button).toHaveAccessibleName(name);
        expect(button).toBeVisible();
        return button!;
      };
      const select = (name: string, checked: boolean) => {
        // Re-resolve the actual current table on every selection, not a stale
        // element cached across any render.
        const tables = container.querySelectorAll('table');
        expect(tables).toHaveLength(1);
        const tableElement = tables[0];
        expect(tableElement.isConnected).toBe(true);
        expect(tableElement).toHaveRole('table');
        const table = within(tableElement);
        const row = table.getByText(name, { exact: true }).closest('tr');
        expect(row).toHaveRole('row');
        const checkbox = within(row as HTMLElement).getByLabelText('Select service ' + name, { exact: true });
        expect(checkbox.isConnected).toBe(true);
        expect(checkbox).toHaveRole('checkbox');
        expect(checkbox).toHaveAccessibleName('Select service ' + name);
        expect(checkbox).toBeVisible();
        if (checkbox.getAttribute('aria-checked') !== String(checked)) fireEvent.click(checkbox);
        expect(checkbox).toHaveAttribute('aria-checked', String(checked));
      };
      const openBatch = (count: number) => {
        fireEvent.click(namedButton(within(container), 'Редактировать (' + count + ')'));
        const modal = within(container).getByText('Массовое редактирование', { exact: true }).closest('.admin-modal-overlay');
        expect(modal).not.toBeNull();
        expect(modal?.isConnected).toBe(true);
        return within(modal as HTMLElement);
      };
      const chooseBatchPrice = (batch: ReturnType<typeof serviceForm>) => {
        fireEvent.click(namedButton(batch, 'Цена'));
        const field = batch.getByText('Цена', { selector: 'label' }).closest('div');
        expect(field).not.toBeNull();
        return within(field as HTMLElement).getByRole('textbox');
      };
      select(syntheticService.name, true);
      const first = openBatch(1);
      const firstPrice = chooseBatchPrice(first);
      fireEvent.change(firstPrice, { target: { value: '50000' } });
      const mixed = scenario !== 'price-only-origin';
      if (mixed) fireEvent.click(namedButton(first, 'Длительность (мин)'));
      const firstDuration = mixed ? first.getByRole('spinbutton') : null;
      if (firstDuration) fireEvent.change(firstDuration, { target: { value: '30' } });
      const firstComment = first.getByPlaceholderText('Причина массового изменения...');
      fireEvent.change(firstComment, { target: { value: 'SYNTHETIC original draft' } });
      await act(async () => fireEvent.click(namedButton(first, 'Обновить 1 услуг')));
      expect(api.post).toHaveBeenCalledTimes(1);
      expect(api.post).toHaveBeenCalledWith('/services/admin/batch-update', expect.objectContaining({
        service_ids: [5], updates: mixed ? { price: 50000, duration_minutes: 30 } : { price: 50000 },
        comment: 'SYNTHETIC original draft', expected_price_revisions: { '5': 1 }
      }));
      expect(first.getByText('Результат сохранения неизвестен')).toBeInTheDocument();
      expect(firstPrice).toHaveValue('50000');
      if (firstDuration) expect(firstDuration).toHaveValue(30);
      expect(firstComment).toHaveValue('SYNTHETIC original draft');
      expect(beforeUnload()).toBe(true);
      fireEvent.click(namedButton(first, 'Отменить'));
      expect(firstPrice).not.toBeInTheDocument();
      if (firstDuration) expect(firstDuration).not.toBeInTheDocument();
      expect(firstComment).not.toBeInTheDocument();
      expect(beforeUnload()).toBe(true); // catalog-level unknown ID remains protected
      expect(api.post).toHaveBeenCalledTimes(1);

      select(syntheticService.name, scenario !== 'disjoint');
      select(other.name, scenario === 'overlap' || scenario === 'disjoint');
      const count = scenario === 'overlap' ? 2 : 1;
      const reopened = openBatch(count);
      const newPrice = chooseBatchPrice(reopened);
      // Explicitly closing the in-memory editor discarded its local draft;
      // protect the unresolved ID, not claim that a draft survives remount.
      expect(newPrice).toHaveValue('');
      expect(reopened.getByPlaceholderText('Причина массового изменения...')).toHaveValue('');
      expect(reopened.queryByRole('spinbutton')).not.toBeInTheDocument();
      fireEvent.change(newPrice, { target: { value: '150' } });
      const submit = () => namedButton(reopened, 'Обновить ' + count + ' услуг');
      const mixedBlockedMessage = 'Сохранение заблокировано: по одной из выбранных услуг не подтверждён результат массового изменения цены и других полей. Уточните результат у ответственного администратора перед повторным изменением этих услуг.';
      const priceBlockedMessage = 'Изменение цен заблокировано: у одной из выбранных услуг есть незавершённое или неопределённое сохранение.';
      const blockedMessage = mixed ? mixedBlockedMessage : priceBlockedMessage;
      if (scenario !== 'disjoint') {
        expect(reopened.getByText(blockedMessage)).toBeInTheDocument();
        const blockedSubmit = submit();
        expect(blockedSubmit).toBeDisabled();
        expect(blockedSubmit.isConnected).toBe(true);
        fireEvent.click(blockedSubmit);
        expect(api.post).toHaveBeenCalledTimes(1);
      }
      if (scenario === 'overlap') {
        expect(beforeUnload()).toBe(true);
        return;
      }
      if (scenario === 'disjoint') {
        expect(reopened.queryByText(blockedMessage)).not.toBeInTheDocument();
        const allowedSubmit = submit();
        expect(allowedSubmit).toBeEnabled();
        expect(allowedSubmit.isConnected).toBe(true);
        await act(async () => fireEvent.click(allowedSubmit));
        expect(api.post).toHaveBeenNthCalledWith(2, '/services/admin/batch-update', expect.objectContaining({
          service_ids: [6], updates: { price: 150 }, expected_price_revisions: { '6': 7 }
        }));
      } else {
        fireEvent.click(namedButton(reopened, 'Цена'));
        fireEvent.click(namedButton(reopened, 'Длительность (мин)'));
        const newDuration = reopened.getByRole('spinbutton');
        fireEvent.change(newDuration, { target: { value: '45' } });
        if (mixed) {
          // The captured mixed outcome still fences the affected target even
          // after deselecting the money field and explicitly reopening.
          expect(reopened.getByText(mixedBlockedMessage)).toBeInTheDocument();
          expect(reopened.queryByRole('button', { name: 'Обновить данные о цене' })).not.toBeInTheDocument();
          const blockedSubmit = submit();
          expect(blockedSubmit).toBeDisabled();
          expect(blockedSubmit.isConnected).toBe(true);
          await act(async () => fireEvent.click(blockedSubmit));
          expect(api.post).toHaveBeenCalledTimes(1);
          expect(newDuration).toHaveValue(45);
          expect(beforeUnload()).toBe(true);
          expect(api.put).not.toHaveBeenCalled();
          return;
        }
        // Pure price-only unknown outcomes retain the existing metadata-only
        // contract; this is not a blanket global write freeze.
        expect(reopened.queryByText(mixedBlockedMessage)).not.toBeInTheDocument();
        expect(reopened.queryByText(priceBlockedMessage)).not.toBeInTheDocument();
        const allowedSubmit = submit();
        expect(allowedSubmit).toBeEnabled();
        expect(allowedSubmit.isConnected).toBe(true);
        await act(async () => fireEvent.click(allowedSubmit));
        expect(api.post).toHaveBeenNthCalledWith(2, '/services/admin/batch-update', expect.objectContaining({
          service_ids: [5], updates: { duration_minutes: 45 }
        }));
        expect(vi.mocked(api.post).mock.calls[1][1]).not.toHaveProperty('expected_price_revisions');
      }
      expect(api.post).toHaveBeenCalledTimes(2);
      expect(api.put).not.toHaveBeenCalled();
      expect(beforeUnload()).toBe(true);
    },
  );

  it('keeps the single write protected even after its editor is explicitly closed, until the pending response settles', async () => {
    const { price } = await mountPriceEditor('single');
    fireEvent.change(price, { target: { value: '65000' } });
    let resolveSave!: (value: Awaited<ReturnType<typeof api.put>>) => void;
    vi.mocked(api.put).mockReturnValueOnce(new Promise(resolve => { resolveSave = resolve; }));
    fireEvent.click(submitButton('single'));
    expect(api.put).toHaveBeenCalledTimes(1);
    expect(beforeUnload()).toBe(true);
    cancelEditor('single');
    expect(price).not.toBeInTheDocument();
    expect(beforeUnload()).toBe(true);
    await act(async () => resolveSave({ data: committedService } as never));
    expect(api.put).toHaveBeenCalledTimes(1);
    expect(beforeUnload()).toBe(false);
  });
});
