import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import EMRHelpDialog from '../EMRHelpDialog';

vi.mock('../../../i18n/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
});

describe('EMRHelpDialog', () => {
  it('portals an accessible dialog above its parent and closes with Escape', async () => {
    const mount = document.createElement('div');
    document.body.appendChild(mount);
    const trigger = document.createElement('button');
    trigger.textContent = 'Open help';
    document.body.appendChild(trigger);
    trigger.focus();
    const onClose = vi.fn();

    const view = render(<EMRHelpDialog isOpen onClose={onClose} />, { container: mount });
    const dialog = screen.getByRole('dialog', { name: '🛡️ AI-ассистент: Важная информация' });
    const overlay = dialog.parentElement;

    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(overlay?.parentElement).toBe(document.body);
    expect(overlay).toHaveClass('emr-v2-help-overlay');
    expect(dialog).toHaveClass('emr-v2-help-dialog');
    const closeButton = screen.getByRole('button', { name: 'common.close' });
    const confirmButton = screen.getByRole('button', { name: 'Всё понятно' });
    await waitFor(() => expect(closeButton).toHaveFocus());

    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(confirmButton).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(closeButton).toHaveFocus();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();

    view.rerender(<EMRHelpDialog isOpen={false} onClose={onClose} />);
    await waitFor(() => expect(trigger).toHaveFocus());
    trigger.remove();
    mount.remove();
  });

  it('keeps dismissal explicit and provides working close controls', () => {
    const onClose = vi.fn();
    render(<EMRHelpDialog isOpen onClose={onClose} />);
    const dialog = screen.getByRole('dialog');
    const closeButton = screen.getByRole('button', { name: 'common.close' });
    const confirmButton = screen.getByRole('button', { name: 'Всё понятно' });
    const overlay = dialog.parentElement;

    fireEvent.click(dialog);
    fireEvent.click(overlay!);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(closeButton);
    expect(onClose).toHaveBeenCalledOnce();

    fireEvent.click(confirmButton);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
