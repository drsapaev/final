import { useRoleAccess } from '../common/RoleGuard';

// Editing a registration opens the same wizard as creation. The general
// doctor permissions for editing a chart do not grant wizard access.
export function useAppointmentWizardAccess() {
  const { hasRole } = useRoleAccess();
  return { hasRole, hasRegistrarAccess: hasRole(['Admin', 'Registrar']) };
}
