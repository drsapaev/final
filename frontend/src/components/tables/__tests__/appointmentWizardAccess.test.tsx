import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ThemeProvider } from '../../../contexts/ThemeContext';
import { AppointmentsTab } from '../../cardiology/AppointmentsTab';
import EnhancedAppointmentsTable from '../EnhancedAppointmentsTable';

vi.mock('../../../i18n/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key, language: 'ru' }),
}));

const row = {
  id: 42, patient_id: 77, patient_name: 'SYNTHETIC', record_date: '2099-11-23',
  available_actions: ['view_emr', 'complete', 'schedule_next', 'edit'],
};

afterEach(() => {
  cleanup();
  sessionStorage.removeItem('auth_profile');
});

it.each(['cardiology', 'dermatology'])('keeps clinical actions but hides registration editing for %s', specialty => {
  sessionStorage.setItem('auth_profile', JSON.stringify({
    role: 'Doctor', specialty, permissions: ['edit_patients', 'edit_appointments'],
  }));
  const onActionClick = vi.fn();
  render(<MemoryRouter><ThemeProvider>
    {specialty === 'cardiology'
      ? <AppointmentsTab appointments={[row]} onRefresh={vi.fn()} onActionClick={onActionClick} />
      : <EnhancedAppointmentsTable view="doctor" data={[row]} showCheckboxes={false} onActionClick={onActionClick} />}
  </ThemeProvider></MemoryRouter>);

  expect(screen.queryByLabelText('misc.eat_edit')).toBeNull();
  fireEvent.click(screen.getByLabelText('misc.eat_view'));
  fireEvent.click(screen.getByLabelText('misc.eat_view_emr'));
  fireEvent.click(screen.getByText('misc.eat_schedule_next'));
  expect(onActionClick.mock.calls.map(([action]) => action)).toEqual(['view', 'view_emr', 'schedule_next']);
});

it.each([
  { role: 'Registrar', view: 'registrar', compact: true },
  { role: 'Admin', view: 'doctor', compact: false },
  { role: 'Registrar', view: 'doctor', compact: false },
  { role: 'Admin', view: 'registrar', compact: false },
])('keeps the dated edit action for $role in $view view', ({ role, view, compact }) => {
  sessionStorage.setItem('auth_profile', JSON.stringify({ role }));
  const onActionClick = vi.fn();
  render(<MemoryRouter><ThemeProvider>
    <EnhancedAppointmentsTable data={[row]} view={view} compactRegistrarWorklist={compact} onActionClick={onActionClick} />
  </ThemeProvider></MemoryRouter>);

  if (compact) fireEvent.click(screen.getByLabelText('misc.eat_more'));
  fireEvent.click(compact ? screen.getByText('misc.eat_edit') : screen.getByLabelText('misc.eat_edit'));
  expect(onActionClick).toHaveBeenCalledExactlyOnceWith('edit', expect.objectContaining(row), expect.anything());
});

it('does not leave a registration action on screen after a profile change', () => {
  const table = () => <MemoryRouter><ThemeProvider>
    <EnhancedAppointmentsTable view="doctor" data={[row]} onActionClick={vi.fn()} />
  </ThemeProvider></MemoryRouter>;
  sessionStorage.setItem('auth_profile', JSON.stringify({ roles: ['Doctor', 'Registrar'] }));
  const { rerender } = render(table());
  expect(screen.getByLabelText('misc.eat_edit')).toBeInTheDocument();
  sessionStorage.removeItem('auth_profile');
  rerender(table());
  expect(screen.queryByLabelText('misc.eat_edit')).toBeNull();
  expect(screen.getByLabelText('misc.eat_view')).toBeInTheDocument();
});
