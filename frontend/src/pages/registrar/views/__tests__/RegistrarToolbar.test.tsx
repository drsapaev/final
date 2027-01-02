import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { useRegistrarNavigation } from '../../useRegistrarNavigation';
import QueueView from '../QueueView';
import RegistrarBreadcrumb from '../RegistrarBreadcrumb';
import { useRegistrarToolbar } from '../RegistrarToolbar';

vi.mock('../../../../i18n/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(() => {
  cleanup();
  localStorage.removeItem('registrar.classic');
});

function renderPanel(isMobile = false, currentView: string | null = null,
  selection: { activeDoctorId: number | null; activeTab: string | null } = { activeDoctorId: 8, activeTab: null }) {
  const navigate = vi.fn();
  const onNew = vi.fn();
  const setSearchParams = vi.fn();
  function Panel() {
    const { navigation, toolbar, appliedSearch } = useRegistrarToolbar({
      currentView, isMobile, ...selection, navigate, onNew, setSearchParams,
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
  it.each([
    { activeDoctorId: 12, activeTab: null, expected: 'doctor_id=12' },
    { activeDoctorId: null, activeTab: 'xray', expected: 'dept=xray' },
    { activeDoctorId: null, activeTab: null, expected: '' },
  ])('applies a rapid filter change to the visible selection "$expected" before the router catches up',
    ({ activeDoctorId, activeTab, expected }) => {
      // The controls still receive the previous URL (?doctor_id=8) for one render.
      const { setSearchParams } = renderPanel(true, null, { activeDoctorId, activeTab });
      fireEvent.change(screen.getByRole('combobox'), { target: { value: 'done' } });
      const params = setSearchParams.mock.calls[0][0];
      expect(params.get('date')).toBe('2026-12-28');
      expect(params.get('status')).toBe('done');
      expect(params.get('doctor_id')).toBe(new URLSearchParams(expected).get('doctor_id'));
      expect(params.get('dept')).toBe(new URLSearchParams(expected).get('dept'));
    });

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

vi.mock('@/components/ui/macos', () => ({ Card: 'div', CardHeader: 'header', CardContent: 'section' }));
vi.mock('@/components/ui', () => ({ AnimatedTransition: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/components/queue/ModernQueueManager', () => ({
  default: ({ onDoctorChange, selectedDoctor }: {
    onDoctorChange: (id: string) => void; selectedDoctor: string;
  }) => <>
    <button onClick={() => onDoctorChange('12')}>Select {selectedDoctor}</button>
    <button onClick={() => onDoctorChange('')}>Clear</button>
  </>,
}));

function QueueNavigation() {
  const router = useRegistrarNavigation({
    showWizard: false, setShowWizard: vi.fn(), setWizardEditMode: vi.fn(), setWizardInitialData: vi.fn(),
  });
  const location = useLocation();
  const { navigation } = useRegistrarToolbar({ ...router, isMobile: false, onNew: vi.fn(), selectedDate: '2026-12-28' });
  const constant = () => '1px';
  return <>
    {navigation}
    <button onClick={() => router.navigate(-1)}>Back</button>
    <button onClick={() => router.setActiveTab(null)}>All departments</button>
    <output>{location.pathname + location.search}</output>
    {location.pathname === '/registrar/queue' && <QueueView {...router} doctors={[]} loadAppointments={vi.fn()}
      language="ru" theme="light" getColor={constant} getSpacing={constant} getFontSize={constant} />}
  </>;
}

it('returns to the doctor selected in the queue and restores each choice with Back', () => {
  render(<MemoryRouter initialEntries={['/registrar?doctor_id=8']}><QueueNavigation /></MemoryRouter>);
  const click = (label: string) => fireEvent.click(screen.getByText(label));
  click('nav.queue');
  click('Select 8');
  expect(screen.getByText('Select 12')).toBeVisible();
  click('nav.registrar_worklist');
  expect(screen.getByRole('status').textContent).toBe('/registrar?doctor_id=12');
  click('Back');
  expect(screen.getByText('Select 12')).toBeVisible();
  click('Back');
  expect(screen.getByText('Select 8')).toBeVisible();
  click('Clear');
  click('nav.registrar_worklist');
  expect(screen.getByRole('status').textContent).toBe('/registrar');
});

it('recovers a legacy queue selection and clears both ids on all departments', () => {
  render(<MemoryRouter initialEntries={['/registrar/queue?doctor_id=8&doctor=12&q=test']}><QueueNavigation /></MemoryRouter>);
  fireEvent.click(screen.getByText('nav.registrar_worklist'));
  expect(screen.getByRole('status').textContent).toBe('/registrar?doctor_id=12&q=test');
  fireEvent.click(screen.getByText('nav.queue'));
  fireEvent.click(screen.getByText('All departments'));
  expect(screen.getByRole('status').textContent).toBe('/registrar/queue?q=test');
});

it.each([
  ['?q=test', 'Select'],
  ['?doctor_id=8&q=test', 'Select 8'],
  ['?doctor=12&doctor_id=8&q=test', 'Select 12'],
  ['?doctor=&doctor_id=8&q=test', 'Select'],
])('respects explicit doctor selection and clearing in a queue link %s', (search, selection) => {
  render(<MemoryRouter initialEntries={['/registrar/queue' + search]}><QueueNavigation /></MemoryRouter>);
  expect(screen.getByRole('button', { name: selection })).toBeVisible();
  fireEvent.click(screen.getByText('Clear'));
  expect(screen.getByRole('status').textContent).toBe('/registrar/queue?q=test');
  expect(screen.getByRole('button', { name: 'Select' })).toBeVisible();
});
