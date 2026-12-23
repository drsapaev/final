import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import LabWorklistFilters from '../LabWorklistFilters';

const counts = { actionable: 61, today: 39, overdue: 15, awaiting_specimen: 12, in_review: 8, ready: 24 };

describe('Lab v2 worklist controls', () => {
  it('forwards search, quick views, and sort to the server query', async () => {
    const onChange = vi.fn();
    render(<LabWorklistFilters counts={counts} onChange={onChange} />);

    const search = screen.getByRole('searchbox', { name: /пациент, заказ/i });
    fireEvent.change(search, { target: { value: 'SYNTHETIC-' } });
    fireEvent.change(search, { target: { value: 'SYNTHETIC-61' } });
    expect(screen.getByRole('button', { name: /требуют действий/i })).toHaveTextContent('61');
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange).toHaveBeenLastCalledWith({ view: 'actionable', sort: 'oldest', q: 'SYNTHETIC-61' });

    fireEvent.click(screen.getByRole('button', { name: /просрочено/i }));
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ view: 'overdue' })));

    fireEvent.change(screen.getByRole('combobox', { name: /сортировать/i }), { target: { value: 'newest' } });
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ sort: 'newest' })));
  });

  it('submits an exact barcode and restores the regular search when cleared', async () => {
    const onChange = vi.fn();
    render(<LabWorklistFilters counts={counts} onChange={onChange} />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'SYNTHETIC-QUEUE' } });
    await waitFor(() => expect(onChange).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('button', { name: 'Сканировать' }));
    expect(screen.getByRole('textbox', { name: 'Штрихкод пробы' })).toHaveFocus();
    fireEvent.change(screen.getByRole('textbox', { name: 'Штрихкод пробы' }), { target: { value: '  SP-0123456789ABCDEF  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Найти пробу' }));
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith({
      view: 'actionable', sort: 'oldest', q: '', barcode: 'SP-0123456789ABCDEF',
    }));

    fireEvent.click(screen.getByRole('button', { name: 'Очистить поиск' }));
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      q: 'SYNTHETIC-QUEUE', barcode: undefined,
    })));
  });

  it('restores search when scanner mode is canceled and clears all filters explicitly', async () => {
    const onChange = vi.fn();
    render(<LabWorklistFilters counts={counts} onChange={onChange} />);
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'SYNTHETIC-QUEUE' } });
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ q: 'SYNTHETIC-QUEUE' })));

    fireEvent.click(screen.getByRole('button', { name: 'Сканировать' }));
    fireEvent.click(screen.getByRole('button', { name: /назад/i }));
    expect(screen.getByRole('searchbox')).toHaveValue('SYNTHETIC-QUEUE');

    fireEvent.click(screen.getByRole('button', { name: 'Сбросить фильтры' }));
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith({ view: 'actionable', sort: 'oldest', q: '' }));
  });
});
