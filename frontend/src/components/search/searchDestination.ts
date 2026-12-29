import { generatePath } from 'react-router-dom';
import { getCanonicalRouteById, getRoleHomeRoute, hasRouteAccess } from '../../routing/routeSelectors';
import auth from '../../stores/auth';
import { canReadLabReports, canUseGlobalSearch } from './globalSearchAccess';

const clinicalPickupPath = getCanonicalRouteById('clinical-pickup')?.path || '/clinical/pickup/:patientId';

export type SearchResultType = 'patient' | 'visit' | 'lab';

function routeWithQuery(path: string, params: Record<string, string | number | undefined>) {
  const searchParams = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null) {
      searchParams.append(key, String(value));
    }
  });
  return `${path}?${searchParams.toString()}`;
}

function patientPickupRoute(patientId: string | number) {
  return generatePath(clinicalPickupPath, { patientId: String(patientId) });
}

export const validId = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;

export function destination(
  type: SearchResultType, item: { id: unknown; patient_id?: unknown }, user = auth.getState().profile,
) {
  const profile = user && {
    ...user,
    roles: Array.isArray(user.roles) ? user.roles.filter(role => typeof role === 'string') : [],
    is_superuser: user.is_superuser === true,
    is_admin: user.is_admin === true,
    admin: user.admin === true,
  };
  if (!validId(item.id) || !profile || !canUseGlobalSearch(profile)) return null;
  if (type === 'patient' && item.patient_id != null && item.patient_id !== item.id) return null;
  const home = getRoleHomeRoute(profile);
  const patientId = type === 'patient' ? item.id : item.patient_id;
  if (!validId(patientId)) return null;
  const specialist = ['/doctor/cardiology', '/doctor/dermatology', '/doctor/dentistry'].includes(home);
  // Only these panels consume and validate the patient + visit pair. A
  // patient-only fallback would silently open a different clinical context.
  if (type === 'visit') {
    return specialist && hasRouteAccess(profile, home)
      ? routeWithQuery(home, { patientId, visitId: item.id }) : null;
  }
  if (type === 'patient' && (specialist || ['/doctor', '/cashier', '/registrar'].includes(home))) {
    return hasRouteAccess(profile, home) ? routeWithQuery(home, { patientId }) : null;
  }
  if (type === 'lab' && !canReadLabReports(profile)) return null;
  const pickup = patientPickupRoute(patientId);
  if (!hasRouteAccess(profile, pickup)) return null;
  return type === 'lab' ? routeWithQuery(pickup, { tab: 'lab', orderId: item.id }) : pickup;
}
