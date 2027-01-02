import { ThemeProvider } from '../../../contexts/ThemeContext';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { VisitIdentity } from '../../common/VisitIdentity';
import DoctorPatientInfo from '../../../pages/doctor/views/DoctorPatientInfo';

vi.mock('@/i18n/useTranslation', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => [key, ...Object.values(values ?? {})].join(' '),
  }),
}));

describe('Shared physician identity', () => {
  const context = { name: 'SYNTHETIC-A', patientId: 72, phone: 'SYNTHETIC-contact', visitId: 14 };

  it.each(['cardiology', 'dermatology', 'dentistry'])('distinguishes patient and visit for %s', specialty => {
    const { rerender } = render(<VisitIdentity {...context} specialty={specialty} date="2026-12-24" visitStatus="open" />);
    expect(screen.getByRole('heading', { name: context.name })).toBeVisible();
    expect(screen.getByText('misc.emr_patient 72')).toBeVisible();
    expect(screen.getByText(/emr_workspace.visit_number 14 · 24.12.2026/)).toBeVisible();
    expect(screen.getByText('emr_workspace.visit_open')).toBeVisible();
    expect(screen.getByText(`emr_workspace.specialty_${specialty}`)).toBeVisible();
    expect(screen.queryByText(context.phone)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'emr_workspace.show_contact' }));
    expect(screen.getByText(context.phone)).toBeVisible();
    rerender(<VisitIdentity {...context} visitId={15} visitStatus="completed" />);
    expect(screen.queryByText(context.phone)).toBeNull();
    expect(screen.getByText('emr_workspace.visit_closed')).toBeVisible();
    expect(screen.queryByText('emr_workspace.visit_open')).toBeNull();
    expect(screen.getByRole('button')).toHaveAttribute('aria-expanded', 'false');
  });

  it.each(['neurology', 'endocrinology', 'pediatrics', 'ent', 'gynecology'])(
    'keeps the real consultation specialty when %s uses a general chart', specialty => {
      render(<VisitIdentity {...context} specialty={specialty} />);
      expect(screen.getByText(`clinicWizard.${specialty}`)).toBeVisible();
      expect(screen.queryByText('emr_workspace.specialty_general')).toBeNull();
    },
  );

  it('recognizes the closed visit status from the visit API', () => {
    render(<VisitIdentity {...context} visitStatus="closed" />);
    expect(screen.getByText('emr_workspace.visit_closed')).toBeVisible();
    expect(screen.queryByText('emr_workspace.visit_open')).toBeNull();
  });

  it('resets contact disclosure in a general doctor dialog without inventing a visit', () => {
    const props = { t: (key: string) => key, onClose: vi.fn() };
    const person = { id: 1, name: context.name, phone: context.phone, age: 0 };
    const { rerender } = render(<DoctorPatientInfo {...props} patient={person} />, { wrapper: ThemeProvider });
    expect(screen.getByText('emr_workspace.patient_age 0')).toBeVisible();
    expect(screen.queryByText(/emr_workspace.visit_number/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'emr_workspace.show_contact' }));
    expect(screen.getByText(person.phone)).toBeVisible();
    rerender(<DoctorPatientInfo {...props} patient={{ ...person, id: 2, name: 'SYNTHETIC-B', phone: 'SYNTHETIC-other' }} />);
    expect(screen.queryByText(person.phone)).toBeNull();
    expect(screen.queryByText('SYNTHETIC-other')).toBeNull();
    expect(screen.queryByText(context.name)).toBeNull();
  });
});
