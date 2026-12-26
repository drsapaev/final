/**
 * NURSE-V2 N2-5 (owner review P2) — the Command Palette quick actions
 * must pass the SAME canonical route gate as the palette's route items.
 *
 * The pin scenario: a Nurse opens Cmd+K on the tablet workspace and
 * sees «Поиск пациента» — but its target /clinical/search is
 * role-scoped WITHOUT Nurse, so the jump landed on /forbidden. The
 * quick-action list must derive from isRouteAccessibleToProfile of the
 * TARGET ROUTE, not from a hardcoded role shortcut.
 */

import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { CommandPalette } from '../CommandPalette';
import { renderWithProviders } from '@/test/renderWithProviders';

function openPalette() {
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
}

describe('CommandPalette quick actions — canonical route gate', () => {
  it.each([{ isComposing: true }, { keyCode: 229 }])('leaves IME keys to the input method (%o)', (ime) => {
    const navigate = vi.fn();
    renderWithProviders(<CommandPalette profile={{ role: 'Doctor' }} navigate={navigate} />);
    openPalette();
    const input = screen.getByRole('textbox', { name: 'Поиск команд' });
    fireEvent.change(input, { target: { value: 'Поиск пациента' } });
    const option = screen.getByRole('option', { selected: true });
    for (const target of [input, option]) {
      expect(fireEvent.keyDown(target, { key: 'Enter', ...ime })).toBe(true);
      expect(navigate).not.toHaveBeenCalled();
      expect(option).toBeInTheDocument();
    }
    fireEvent.keyDown(input, { key: 'Escape', ...ime });
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/clinical/search');
  });

  it('Nurse: no «Поиск пациента» and no «Новая запись» (targets are role-scoped without Nurse)', async () => {
    renderWithProviders(
      <CommandPalette profile={{ role: 'Nurse' }} navigate={vi.fn()} />,
    );
    openPalette();
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: 'Панель команд' })).toBeInTheDocument();
    });
    expect(screen.queryByText('Поиск пациента')).not.toBeInTheDocument();
    expect(screen.queryByText('Новая запись')).not.toBeInTheDocument();
  });

  it('Doctor: «Поиск пациента» stays (clinical-search allows Doctor)', async () => {
    renderWithProviders(
      <CommandPalette profile={{ role: 'Doctor' }} navigate={vi.fn()} />,
    );
    openPalette();
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: 'Панель команд' })).toBeInTheDocument();
    });
    expect(screen.getByText('Поиск пациента')).toBeInTheDocument();
    // the registrar-only quick action stays hidden for a Doctor
    expect(screen.queryByText('Новая запись')).not.toBeInTheDocument();
  });

  it('Registrar: both quick actions stay (registrar + clinical-search allow it)', async () => {
    renderWithProviders(
      <CommandPalette profile={{ role: 'Registrar' }} navigate={vi.fn()} />,
    );
    openPalette();
    await waitFor(() => {
      expect(screen.getByText('Поиск пациента')).toBeInTheDocument();
    });
    expect(screen.getByText('Новая запись')).toBeInTheDocument();
  });

  it('cycles focus through the active option and the input, including empty results', async () => {
    renderWithProviders(
      <><button>Open</button><CommandPalette profile={{ role: 'Doctor' }} navigate={vi.fn()} /></>,
    );
    const trigger = screen.getByRole('button', { name: 'Open' });
    trigger.focus();
    openPalette();
    const input = await screen.findByRole('textbox', { name: 'Поиск команд' });
    expect(screen.getByRole('dialog')).toHaveAttribute('aria-modal', 'true');
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    const active = screen.getByRole('option', { selected: true });
    fireEvent.keyDown(input, { key: 'Tab', shiftKey: true });
    expect(active).toHaveFocus();
    fireEvent.keyDown(active, { key: 'Tab' });
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: 'SYNTHETIC-NO-MATCH' } });
    expect(screen.queryByRole('option')).toBeNull();
    expect(fireEvent.keyDown(input, { key: 'Tab' })).toBe(false);
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(trigger).toHaveFocus();
  });

  it('a closed native dialog does not block the global shortcut', async () => {
    renderWithProviders(
      <>
        <dialog aria-modal="true" aria-label="Session warning" />
        <CommandPalette profile={{ role: 'Registrar' }} navigate={vi.fn()} />
      </>,
    );
    openPalette();
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: 'Панель команд' })).toBeInTheDocument();
    });
  });

  it('an open modal still keeps the global shortcut from stealing keyboard control', () => {
    renderWithProviders(
      <>
        <dialog open aria-modal="true" aria-label="Session warning" />
        <CommandPalette profile={{ role: 'Registrar' }} navigate={vi.fn()} />
      </>,
    );
    openPalette();
    expect(screen.queryByRole('dialog', { name: 'Панель команд' })).not.toBeInTheDocument();
  });
});
