import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { ThemeProvider } from '../../contexts/ThemeContext';
import { useDentalHotkeys } from '../../hooks/useDentalHotkeys';
import LanguageSwitcher from '../LanguageSwitcher';

it('closes the language popup without clearing the dental visit', async () => {
  const clearSelection = vi.fn();
  function Visit() {
    useDentalHotkeys({ clearSelection });
    return <LanguageSwitcher />;
  }
  const user = userEvent.setup();
  render(<ThemeProvider><Visit /></ThemeProvider>);
  const trigger = screen.getByRole('button');
  await user.click(trigger);
  expect(await screen.findByRole('option', { selected: true })).toHaveFocus();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  expect(trigger).toHaveFocus();
  expect(clearSelection).not.toHaveBeenCalled();
});
