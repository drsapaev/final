import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '../../../contexts/ThemeContext';
import type { LabSpecimen } from '../../../types/features/labWorkspace';
import LabSpecimenWorkbench from '../LabSpecimenWorkbench';

const api = vi.hoisted(() => ({ list: vi.fn(), createForVisit: vi.fn(), scan: vi.fn(), addEvent: vi.fn() }));
vi.mock('../../../api/labSpecimens', () => ({ labSpecimensApi: api }));

const specimen: LabSpecimen = {
  id: 701, order_id: 502, visit_id: 91, barcode: 'SP-0123456789ABCDEF',
  material_code: 'blood', container_code: 'tube', status: 'received', revision: 3,
  collected_at: null, received_at: null, accepted_at: null, latest_reason: null,
  parent_specimen_id: null, replaces_specimen_id: null,
  visit_service_ids: [43], report_instance_ids: [], events: [], available_actions: ['hold'],
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('matchMedia', vi.fn(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })));
});

afterEach(() => vi.unstubAllGlobals());

describe('Lab v2 specimen workbench', () => {
  it('promotes the server-exposed specimen acceptance action', async () => {
    api.list.mockResolvedValue({
      items: [{ ...specimen, available_actions: ['accept', 'hold'] }],
      data_status: 'known',
    });
    render(<ThemeProvider><LabSpecimenWorkbench orderId={502} visitId={91} activeReportId={null} services={[]}
      onChanged={vi.fn()} onPendingChange={vi.fn()} onOrderEstablished={vi.fn()} /></ThemeProvider>);

    const accept = await screen.findByRole('button', { name: 'Принять пробу' });
    expect(accept.style.boxShadow).toContain('0 2px 8px');
  });

  it('blocks stale specimen actions after same-order refresh fails and restores them only after a fresh read', async () => {
    const initial = { ...specimen, available_actions: ['accept', 'hold'] };
    const accepted = { ...specimen, status: 'accepted', revision: 4, available_actions: ['hold'] };
    const held = { ...specimen, status: 'held', revision: 5, available_actions: ['accept'] };
    api.list.mockResolvedValueOnce({ items: [initial], data_status: 'known' })
      .mockRejectedValueOnce({ status: 503 })
      .mockResolvedValueOnce({ items: [accepted], data_status: 'known' })
      .mockResolvedValueOnce({ items: [held], data_status: 'known' });
    api.addEvent.mockResolvedValueOnce(accepted).mockResolvedValueOnce(held);
    const onPendingChange = vi.fn();
    render(<ThemeProvider><LabSpecimenWorkbench orderId={502} visitId={91} activeReportId={null} services={[]}
      onChanged={vi.fn()} onPendingChange={onPendingChange} onOrderEstablished={vi.fn()} /></ThemeProvider>);

    const accept = await screen.findByRole('button', { name: 'Принять пробу' });
    expect(accept).toBeEnabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Штрихкод пробы этого заказа' }), {
      target: { value: specimen.barcode },
    });
    expect(screen.getByRole('button', { name: 'Найти пробу' })).toBeEnabled();
    fireEvent.click(accept);
    await screen.findByText(/не удалось загрузить данные о пробах/i);
    await waitFor(() => expect(onPendingChange).toHaveBeenLastCalledWith(false));
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(api.addEvent).toHaveBeenCalledTimes(1);
    expect(api.addEvent).toHaveBeenCalledWith(701, {
      action: 'accept', expected_revision: 3, request_id: expect.any(String),
    });

    // Deliberately do not require the old rows to be hidden. The policy under
    // test is that neither a retained nor an undisplayed stale snapshot can
    // enable another operation. Soft assertions let recovery run even on RED.
    for (const name of ['Принять пробу', 'Удержать пробу', 'Зарегистрировать пробу', 'Найти пробу']) {
      const button = screen.queryByRole<HTMLButtonElement>('button', { name });
      expect.soft(button === null || button.disabled, `stale action: ${name}`).toBe(true);
    }
    expect(api.scan).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    const hold = await screen.findByRole('button', { name: 'Удержать пробу' });
    await waitFor(() => expect(hold).toBeEnabled());
    expect(screen.queryByRole('button', { name: 'Принять пробу' })).not.toBeInTheDocument();
    expect(screen.queryByText(/не удалось загрузить данные о пробах/i)).not.toBeInTheDocument();
    expect(api.list).toHaveBeenCalledTimes(3);
    expect(api.list).toHaveBeenLastCalledWith(502, expect.any(AbortSignal));

    fireEvent.click(hold);
    fireEvent.change(screen.getByRole('textbox', { name: 'Причина' }), { target: { value: 'SYNTHETIC-RETRY' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(api.addEvent).toHaveBeenLastCalledWith(701, {
      action: 'hold', expected_revision: 4, reason: 'SYNTHETIC-RETRY', request_id: expect.any(String),
    }));
    await waitFor(() => expect(onPendingChange).toHaveBeenLastCalledWith(false));
    expect(api.addEvent).toHaveBeenCalledTimes(2);
  });

  it('keeps list retry available after an older scan fails and blocks native scan submission on stale data', async () => {
    const initial = { ...specimen, available_actions: ['accept', 'hold'] };
    const accepted = { ...specimen, status: 'accepted', revision: 4, available_actions: ['hold'] };
    let rejectScan: (reason: unknown) => void = () => { throw new Error('scan not started'); };
    api.scan.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectScan = reject; }));
    api.list.mockResolvedValueOnce({ items: [initial], data_status: 'known' })
      .mockRejectedValueOnce({ status: 503 })
      .mockResolvedValueOnce({ items: [accepted], data_status: 'known' });
    api.addEvent.mockResolvedValueOnce(accepted);
    const onPendingChange = vi.fn();
    render(<ThemeProvider><LabSpecimenWorkbench orderId={502} visitId={91} activeReportId={null} services={[]}
      onChanged={vi.fn()} onPendingChange={onPendingChange} onOrderEstablished={vi.fn()} /></ThemeProvider>);

    const barcode = await screen.findByRole('textbox', { name: 'Штрихкод пробы этого заказа' });
    fireEvent.change(barcode, { target: { value: specimen.barcode } });
    fireEvent.click(screen.getByRole('button', { name: 'Найти пробу' }));
    expect(api.scan).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Принять пробу' }));
    await screen.findByText(/не удалось загрузить данные о пробах/i);
    await waitFor(() => expect(onPendingChange).toHaveBeenLastCalledWith(false));
    expect(screen.getByRole('button', { name: 'Обновить' })).toBeEnabled();
    expect(api.list).toHaveBeenCalledTimes(2);

    await act(async () => { rejectScan({ status: 404 }); });
    // Direct submit represents the native form pathway (e.g. Enter), not a
    // click on the already-disabled scan button. No real keyboard/browser.
    const scanForm = barcode.closest('form');
    expect(scanForm).not.toBeNull();
    fireEvent.submit(scanForm!);
    expect(api.scan).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Найти пробу' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Принять пробу' })).toBeDisabled();
    expect(api.addEvent).toHaveBeenCalledTimes(1);

    const retry = screen.getByRole('button', { name: 'Обновить' });
    expect(retry).toBeEnabled();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Удержать пробу' })).toBeEnabled());
    expect(screen.queryByRole('button', { name: 'Принять пробу' })).not.toBeInTheDocument();
    expect(api.list).toHaveBeenCalledTimes(3);
  });

  it('keeps actual list 404 distinct from a failed refresh of an existing order', async () => {
    const initial = { ...specimen, available_actions: ['accept'] };
    api.list.mockResolvedValueOnce({ items: [initial], data_status: 'known' }).mockRejectedValueOnce({ status: 404 });
    api.addEvent.mockResolvedValueOnce({ ...specimen, status: 'accepted', revision: 4, available_actions: [] });
    render(<ThemeProvider><LabSpecimenWorkbench orderId={502} visitId={91} activeReportId={null} services={[]}
      onChanged={vi.fn()} onPendingChange={vi.fn()} onOrderEstablished={vi.fn()} /></ThemeProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Принять пробу' }));
    await screen.findByText(/данные о пробах сейчас недоступны/i);
    expect(screen.queryByText(specimen.barcode)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Принять пробу' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Обновить' })).not.toBeInTheDocument();
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('establishes an order against an explicitly selected visit test before a report exists', async () => {
    api.createForVisit.mockResolvedValue(specimen);
    const onOrderEstablished = vi.fn();
    const onPendingChange = vi.fn();
    render(<ThemeProvider><LabSpecimenWorkbench orderId={null} visitId={91} activeReportId={null}
      services={[{ id: 43, label: 'SYNTHETIC-TEST' }]} onChanged={vi.fn()}
      onPendingChange={onPendingChange} onOrderEstablished={onOrderEstablished} /></ThemeProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Зарегистрировать пробу' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Код материала' }), { target: { value: 'blood' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Код контейнера' }), { target: { value: 'tube' } });
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'SYNTHETIC-TEST #43' }));
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));

    await waitFor(() => expect(onOrderEstablished).toHaveBeenCalledWith(502, 91));
    expect(api.createForVisit).toHaveBeenCalledWith(91, {
      visit_service_ids: [43], report_instance_ids: [], material_code: 'blood', container_code: 'tube', request_id: expect.any(String),
    });
    expect(api.list).not.toHaveBeenCalled();
    expect(onPendingChange.mock.calls).toEqual([[true], [false]]);
  });

  it('keeps a scanned specimen from a different order out of the current order', async () => {
    api.list.mockResolvedValue({ items: [specimen], data_status: 'known' });
    api.scan.mockResolvedValue({ ...specimen, id: 702, order_id: 503 });
    render(<ThemeProvider><LabSpecimenWorkbench orderId={502} visitId={91} activeReportId={null} services={[]}
      onChanged={vi.fn()} onPendingChange={vi.fn()} onOrderEstablished={vi.fn()} /></ThemeProvider>);
    const barcode = await screen.findByRole('textbox', { name: 'Штрихкод пробы этого заказа' });
    fireEvent.change(barcode, { target: { value: specimen.barcode } });
    fireEvent.click(screen.getByRole('button', { name: 'Найти пробу' }));

    expect(await screen.findByText(/проба не найдена в этом заказе/i)).toBeInTheDocument();
    expect(api.scan).toHaveBeenCalledWith(502, specimen.barcode, expect.any(AbortSignal));
    expect(screen.queryByText(/выбрана проба/)).toBeNull();
  });

  it('submits the selected rejection category separately from its custody note', async () => {
    api.list.mockResolvedValue({ items: [{ ...specimen, available_actions: ['reject'] }], data_status: 'known' });
    api.addEvent.mockResolvedValue({ ...specimen, status: 'rejected', available_actions: [] });
    render(<ThemeProvider><LabSpecimenWorkbench orderId={502} visitId={91} activeReportId={null} services={[]}
      onChanged={vi.fn()} onPendingChange={vi.fn()} onOrderEstablished={vi.fn()} /></ThemeProvider>);

    fireEvent.click(await screen.findByRole('button', { name: 'Отклонить пробу' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Категория отклонения' }), { target: { value: 'label_mismatch' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Причина' }), { target: { value: 'SYNTHETIC-CUSTODY-NOTE' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));

    await waitFor(() => expect(api.addEvent).toHaveBeenCalledWith(701, {
      action: 'reject', expected_revision: 3, reason: 'SYNTHETIC-CUSTODY-NOTE',
      reason_code: 'label_mismatch', request_id: expect.any(String),
    }));
  });
});
