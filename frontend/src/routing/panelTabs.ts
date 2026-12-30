import { DENTIST_VALID_TABS, DENTIST_TAB_ALIASES } from '../pages/dentist/dentistTabs';
import { DERMATOLOGY_PANEL_TABS, getDermatologyTabAliases } from '../pages/dermatologyTabAliases';
import { DOCTOR_PANEL_TABS } from '../pages/doctor/doctorStatus';

export const CARDIOLOGY_TABS = ['queue', 'visit', 'patients', 'ai', 'appointments', 'history', 'blood', 'ecg', 'services'];

export function readPatientLink(params: URLSearchParams) {
  const patients = params.getAll('patientId');
  const visits = [...params.getAll('visitId'), ...params.getAll('visit_id')];
  const valid = (ids: string[]) => !ids.length || (
    ids.length === 1 && /^[1-9]\d*$/.test(ids[0]) && Number.isSafeInteger(Number(ids[0]))
  );
  // Never degrade a malformed pair to a single-ID lookup.
  if (!valid(patients) || !valid(visits)) return [null, null, true] as const;
  return [patients.length ? Number(patients[0]) : null, visits.length ? Number(visits[0]) : null, false] as const;
}

export function resolveSpecialistTab(
  params: URLSearchParams,
  validTabs: readonly string[] | null,
  aliases: Record<string, string>,
  defaultTab = 'queue',
  visitTab = 'visit',
  patientTab = 'patients',
) {
  const explicit = params.get('tab');
  if (explicit) {
    const tab = Object.hasOwn(aliases, explicit) ? aliases[explicit] : explicit;
    return !validTabs || validTabs.includes(tab) ? tab : defaultTab;
  }
  const [patient, visit] = readPatientLink(params);
  return visit ? visitTab : patient ? patientTab : defaultTab;
}

export function resolveDoctorTab(params: URLSearchParams) {
  const tab = params.get('tab');
  return tab && DOCTOR_PANEL_TABS.has(tab) ? tab : params.get('patientId') ? 'patients' : 'dashboard';
}

export function currentPanelTab(preset: string, params: URLSearchParams) {
  switch (preset) {
    case 'doctor': return resolveDoctorTab(params);
    case 'cardiology': return resolveSpecialistTab(params, CARDIOLOGY_TABS, {});
    case 'dentistry': return resolveSpecialistTab(params, DENTIST_VALID_TABS, DENTIST_TAB_ALIASES);
    case 'dermatology': return resolveSpecialistTab(params, DERMATOLOGY_PANEL_TABS, getDermatologyTabAliases(params.toString()));
    default: return params.get('tab');
  }
}

export function clearPatientLinkParams(params: URLSearchParams) {
  params.delete('patientId');
  params.delete('visitId');
  params.delete('visit_id');
}

export function sidebarTabSearch(preset: string, search: string, next: string): string | null {
  const params = new URLSearchParams(search);
  if (currentPanelTab(preset, params) === next) return null;
  // The general doctor's patient link opens a modal. Specialists instead
  // share a verified visit across tabs, including the photo archive.
  if (preset === 'doctor' || readPatientLink(params)[2]) clearPatientLinkParams(params);
  params.set('tab', next);
  return params.toString();
}
