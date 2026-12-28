import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RegistrarBreadcrumb from '../RegistrarBreadcrumb';
import { useRegistrarToolbar } from '../RegistrarToolbar';

vi.mock('../../../../i18n/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(() => {
  cleanup();
  localStorage.removeItem('registrar.classic');
});

function renderPanel(isMobile = false, currentView: string | null = null) {
  const navigate = vi.fn();
  const onNew = vi.fn();
  const setSearchParams = vi.fn();
  function Panel() {
    const { navigation, toolbar, appliedSearch } = useRegistrarToolbar({
      currentView, isMobile, activeDoctorId: 8, navigate, onNew, setSearchParams,
      selectedDate: '2026-12-28', searchParams: new URLSearchParams('doctor_id=8&status=due&date=2026-12-28'),
      searchQuery: '', statusFilter: 'due', patientPrefillError: false, retryPatientPrefill: vi.fn(),
    });
    return <>
      <RegistrarBreadcrumb navigation={navigation} queueProfiles={[]} activeTab={null}
        searchQuery="" showWizard={false} wizardEditMode={false} tI18n={key => key}
        onNavigateToWelcome={vi.fn()} onNavigateToAppointments={vi.fn()}
        onNavigateToPatients={vi.fn()} onNavigateToQueue={vi.fn()} />
      {toolbar}
      <output>{appliedSearch}</output>
    </>;
  }
  render(<Panel />);
  return { navigate, setSearchParams, onNew };
}

describe('registrar navigation and worklist controls', () => {
  it('keeps one link per destination and carries the selected doctor to the queue', () => {
    const { navigate } = renderPanel();
    const nav = within(screen.getByRole('navigation'));
    expect(nav.getAllByRole('button')).toHaveLength(6);
    fireEvent.click(nav.getByRole('button', { name: 'nav.queue' }));
    expect(navigate).toHaveBeenCalledWith('/registrar/queue?doctor_id=8&status=due&date=2026-12-28&doctor=8');
    fireEvent.click(nav.getByRole('button', { name: 'nav.appointments' }));
    expect(navigate).toHaveBeenCalledWith('/clinical/appointments');
    fireEvent.click(nav.getByRole('button', { name: 'nav.patients' }));
    expect(navigate).toHaveBeenCalledWith('/clinical/search');
    expect(screen.getByRole('button', { name: 'registrarPanel.due' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'registrarPanel.classic' }));
    expect(within(screen.getByRole('navigation')).getAllByRole('button')).toHaveLength(4);
    expect(screen.getByRole('button', { name: 'nav.appointments' })).toBeVisible();
  });

  it('keeps search, date and all payment filters available on mobile', () => {
    const { setSearchParams } = renderPanel(true);
    const status = screen.getByRole('combobox', { name: 'registrarPanel.rp_field_status' });
    expect(status).toHaveValue('due');
    expect(within(status).getAllByRole('option')).toHaveLength(7);
    fireEvent.change(status, { target: { value: 'partial' } });
    expect(setSearchParams.mock.calls[0][0].toString()).toBe('doctor_id=8&status=partial&date=2026-12-28');
    fireEvent.click(screen.getByRole('button', { name: 'registrarPanel.today' }));
    expect(setSearchParams.mock.calls[1][0].toString()).toBe('doctor_id=8&status=due');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'SYNTHETIC' } });
    expect(screen.getByRole('status')).toHaveTextContent('synthetic');
  });

  it('keeps creation reachable on the queue route', () => {
    const { onNew } = renderPanel(true, 'queue');
    fireEvent.click(screen.getByRole('button', { name: 'registrarPanel.new_appointment' }));
    expect(onNew).toHaveBeenCalledOnce();
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
  });
});
