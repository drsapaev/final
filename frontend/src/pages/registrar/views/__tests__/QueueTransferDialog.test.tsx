import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import QueueTransferForm from '../QueueTransferForm';
import { fetchQueueEntryTransferTargets, transferQueueEntry } from '../../../../api/queue';

vi.mock('../../../../api/queue', () => ({
  fetchQueueEntryTransferTargets: vi.fn(),
  transferQueueEntry: vi.fn(),
}));
vi.mock('../../../../services/notify', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../../components/ui/macos', () => ({
  Button: ({ children, loading: _loading, ...props }: Record<string, unknown>) => <button {...props}>{children as ReactNode}</button>,
}));

const tI18n = (key: string) => key;

describe('QueueTransferForm', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchQueueEntryTransferTargets).mockResolvedValue({
      entry_id: 102,
      queue_id: 4,
      number: 13,
      doctor_id: 7,
      doctor_name: 'Исходный врач',
      queue_tag: 'cardiology_common',
      targets: [{ queue_id: 5, doctor_id: 9, doctor_name: 'Новый врач', cabinet: '302' }],
    });
    vi.mocked(transferQueueEntry).mockResolvedValue({
      entry_id: 102,
      source_queue_id: 4,
      target_queue_id: 5,
      source_doctor_id: 7,
      target_doctor_id: 9,
      source_number: 13,
      target_number: 4,
    });
  });

  it('sends once during a double activation and allows an explicit retry after failure', async () => {
    vi.mocked(transferQueueEntry).mockRejectedValueOnce(new Error('SYNTHETIC-FAILURE'));
    const onTransferred = vi.fn();
    render(
      <QueueTransferForm
        row={{ queue_entry_id: 102, daily_queue_id: 4, number: 13, available_actions: ['transfer_queue'] }}
        onClose={vi.fn()}
        onTransferred={onTransferred}
        tI18n={tI18n}
      />,
    );
    await screen.findByRole('option', { name: /Новый врач/ });
    fireEvent.change(screen.getByLabelText('registrarPanel.rp_transfer_target_label'), {
      target: { value: '5' },
    });
    const button = screen.getByRole('button', { name: 'registrarPanel.rp_transfer_confirm' });
    // Both activations arrive before React commits the disabled state.
    await act(async () => {
      button.click();
      button.click();
    });
    expect(transferQueueEntry).toHaveBeenCalledTimes(1);
    expect(onTransferred).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toBeVisible();
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await waitFor(() => expect(onTransferred).toHaveBeenCalledOnce());
    expect(transferQueueEntry).toHaveBeenCalledTimes(2);
  });

  it('requires one explicit ticket and target queue before transfer', async () => {
    const onTransferred = vi.fn();
    render(
      <QueueTransferForm
        row={{
          queue_numbers: [
            { queue_entry_id: 101, daily_queue_id: 3, number: 12, queue_name: 'Кардиология', queue_doctor_name: 'Исходный врач', available_actions: ['transfer_queue'] },
            { queue_entry_id: 102, daily_queue_id: 4, number: 13, queue_name: 'Кардиология', queue_doctor_name: 'Другой врач', available_actions: ['transfer_queue'] },
          ],
        }}
        onClose={vi.fn()}
        onTransferred={onTransferred}
        tI18n={tI18n}
      />,
    );

    const entrySelect = screen.getByLabelText('registrarPanel.rp_transfer_entry_label');
    fireEvent.change(entrySelect, { target: { value: '102' } });
    await waitFor(() => expect(fetchQueueEntryTransferTargets).toHaveBeenCalledWith(102));
    await screen.findByRole('option', { name: /Новый врач/ });
    const transferButton = screen.getByRole('button', { name: 'registrarPanel.rp_transfer_confirm' });
    expect(transferButton).toBeDisabled();

    fireEvent.change(screen.getByLabelText('registrarPanel.rp_transfer_target_label'), {
      target: { value: '5' },
    });
    expect(transferButton).toBeEnabled();
    fireEvent.click(transferButton);

    await waitFor(() => expect(transferQueueEntry).toHaveBeenCalledWith(102, 5, expect.objectContaining({ queue_id: 4, number: 13 }), 'doctor_replacement'));
    expect(onTransferred).toHaveBeenCalledOnce();
  });
});
