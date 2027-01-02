import { z } from 'zod';
import type { components } from '../types/api';
import { api } from './client';

const count = z.number().int().nonnegative();
const profile = z.object({
  key: z.string().min(1), title: z.string(), kind: z.enum(['doctor', 'resource', 'unresolved']),
  active: z.boolean(), doctors: count, resources: count, nurses: count, services: count, bookable: count,
  registration_ready: z.boolean(), service_ready: z.boolean(), result_ready: z.boolean().nullable(),
  qr_ready: z.boolean(), issues: z.array(z.string()),
  service_issues: z.record(z.string(), z.array(z.string())).optional(),
});
const nameCandidate = z.object({
  doctor_id: z.number().int().positive(), user_id: z.number().int().positive(),
  username: z.string(), name: z.string().min(1), specialty: z.string(),
});
export type NameCandidate = z.infer<typeof nameCandidate>;
export async function repairName(candidate: NameCandidate) {
  await api.put('/users/users/' + candidate.user_id, {
    repair_doctor_name: candidate.doctor_id, full_name: candidate.name,
  });
}

const snapshot = z.object({
  names: z.array(nameCandidate).optional(),
  version: count, mode: z.enum(['new', 'existing', 'add']), step: z.number().int().min(1).max(6),
  selected: z.array(z.string()), profiles: z.array(profile),
  clinic: z.object({ name: z.string(), timezone: z.string(), currency: z.string() }),
  tabs_mode: z.string(),
  checks: z.array(z.object({ code: z.string(), status: z.enum(['ok', 'warning', 'blocked']), count })),
});
const report = z.object({
  ready: z.boolean(), profiles: z.array(profile), service_count: count, bookable_count: count,
});
export type ClinicSnapshot = z.infer<typeof snapshot>;
export type ClinicSelection = Pick<ClinicSnapshot, 'mode' | 'step' | 'selected'>;
export type ClinicReport = z.infer<typeof report>;
export type ClinicProfile = z.infer<typeof profile>;

const path = '/admin/clinic-wizard';
export async function readClinicSetup() {
  return snapshot.parse((await api.get<unknown>(path)).data);
}
export async function saveClinicProgress(expectedVersion: number, progress: ClinicSelection) {
  return snapshot.parse((await api.put<unknown>(path, {
    expected_version: expectedVersion, mode: progress.mode, step: progress.step, selected: progress.selected,
  })).data);
}
export async function checkClinicSetup(selected: string[]) {
  return report.parse((await api.post<unknown>(path + '/check', { selected })).data);
}

type Schemas = components['schemas'];
export type Assignment = Schemas['NurseWorkplaceAssignmentResponse'];
type Nurse = Pick<Schemas['UserResponse'], 'id' | 'username'>;
const workplaces = '/admin/nurse-workplace-assignments';

export async function readNurses() {
  const nurses: Nurse[] = [];
  for (let page = 1; ; page++) {
    const { data } = await api.get<Schemas['UserListResponse']>('/users/users', {
      params: { role: 'Nurse', is_active: true, per_page: 100, page },
    });
    for (const user of data.users) {
      if (user.is_active && user.role === 'Nurse') nurses.push({ id: user.id, username: user.username });
    }
    if (page >= data.total_pages || !data.users.length) return nurses;
  }
}
export async function readAssignments(resource: number) {
  const assignments: Assignment[] = [];
  for (;;) {
    const { data } = await api.get<Schemas['NurseWorkplaceAssignmentListResponse']>(workplaces, {
      params: { queue_resource_id: resource, active: true, limit: 100, offset: assignments.length },
    });
    assignments.push(...data.items);
    if (!data.items.length || assignments.length >= data.total) return assignments;
  }
}
export const assignNurse = (body: Schemas['NurseWorkplaceAssignmentCreateRequest']) =>
  api.post<Assignment>(workplaces, body);
export const unassignNurse = (id: number) => api.post<Assignment>(workplaces + '/' + id + '/deactivate');

export function writeFailure(error: unknown) {
  const status = (error as { response?: { status?: number } })?.response?.status;
  if (status === 409) return 'clinicWizard.conflict';
  if (status === 403) return 'clinicWizard.forbidden';
  return 'clinicWizard.failed';
}

const diagnosticAssignments = z.object({
  doctors: z.array(z.object({ id: count, name: z.string() })),
  rooms: z.array(z.object({ id: count, name: z.string(), doctor_ids: z.array(count) })),
});
const diagnosticPath = '/diagnostics/assignments';

export async function readDiagnosticAssignments() {
  return diagnosticAssignments.parse((await api.get<unknown>(diagnosticPath)).data);
}
export async function updateDiagnosticAssignment(room: number, doctor: number, active: boolean) {
  const result = await api.put<unknown>(diagnosticPath, {
    doctor_id: doctor, queue_resource_id: room, active,
  });
  return diagnosticAssignments.parse(result.data);
}

const physician = z.object({
  id: z.number().int().positive(), specialty: z.string(),
  user: z.object({ username: z.string(), full_name: z.string().nullish(), is_active: z.boolean() }).nullish(),
  schedules: z.array(z.object({ weekday: z.number().int(), active: z.boolean() })),
});
export async function readShiftOptions() {
  const doctors: z.infer<typeof physician>[] = [];
  for (;;) {
    const result = await api.get('/admin/doctors', {
      params: { skip: doctors.length, limit: 100, active_only: true },
    });
    const batch = z.array(physician).parse(result.data);
    if (batch.some(row => doctors.some(prev => prev.id === row.id))) throw new Error('Duplicate staff page');
    doctors.push(...batch);
    if (batch.length < 100) return doctors;
  }
}

export const saveFirstWeek = (id: number, days: number[], start: string, end: string) =>
  api.put('/admin/doctors/' + id + '/schedule', {
    only_if_empty: true,
    schedules: days.map(weekday => ({ weekday, start_time: start, end_time: end, active: true })),
  });
