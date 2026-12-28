import { z } from 'zod';
import type { components } from '../types/api';
import { api } from './client';

type Schema = components['schemas'];
export type LabEmployee = Schema['LabPhysicianOption'];
const employee = z.object({ id: z.number().int().positive(), username: z.string().min(1), full_name: z.string().nullable() });
const permissions = '/admin/permissions';
const codes = ['lab:qc', 'lab:review', 'lab:release'] as const;
const id = z.number().int().positive();
const permissionList = z.array(z.object({
  id, codename: z.string(), name: z.string().min(1), category: z.string().nullable(), is_active: z.boolean(),
}));
const userAccess = z.object({
  user_id: id, username: z.string(), permissions: z.array(z.string()),
  lab_grants: z.array(z.object({ permission_id: id, override_id: id })),
});

export async function readLabEmployees(): Promise<LabEmployee[]> {
  return z.array(employee).parse((await api.get<unknown>('/clinic/lab-physicians')).data);
}

export async function readLabAccess(person: LabEmployee) {
  const [list, access] = await Promise.all([
    api.get<unknown>(permissions + '/permissions', { params: { category: 'lab', active_only: true, limit: 200 } }),
    api.get<unknown>(permissions + '/users/' + person.id + '/permissions', { params: { use_cache: false } }),
  ]);
  const catalog = permissionList.parse(list.data);
  const current = userAccess.parse(access.data);
  if (current.user_id !== person.id || current.username !== person.username) throw new Error('wrong_employee');
  return codes.flatMap(code => {
    const matches = catalog.filter(item => item.codename === code && item.category === 'lab' && item.is_active);
    if (matches.length !== 1) return [];
    const permission = matches[0];
    const direct = current.lab_grants.filter(grant => grant.permission_id === permission.id);
    if (direct.length > 1) throw new Error('conflicting_lab_grants');
    return [{
      code, permissionId: permission.id, name: permission.name, effective: current.permissions.includes(code),
      overrideId: direct[0]?.override_id ?? null,
    }];
  });
}
export type LabAccess = Awaited<ReturnType<typeof readLabAccess>>[number];

export async function changeLabAccess(person: LabEmployee, choice: LabAccess) {
  // Recheck identity, eligibility and the exact operation after confirmation.
  // A role-derived permission has no removable wizard grant.
  const [employees, before] = await Promise.all([readLabEmployees(), readLabAccess(person)]);
  const item = before.find(row => row.code === choice.code);
  if (!employees.some(p => p.id === person.id && p.username === person.username && p.full_name === person.full_name) ||
      !item || item.permissionId !== choice.permissionId || item.overrideId !== choice.overrideId ||
      item.effective !== choice.effective || (!item.overrideId && item.effective)) throw new Error('changed_lab_access');

  let createdId: number | undefined;
  if (item.overrideId) {
    const path = permissions + '/users/' + person.id + '/permission-override/' + item.overrideId;
    const result = await api.delete<unknown>(path, { params: { permission_id: item.permissionId } });
    z.object({ success: z.literal(true) }).parse(result.data);
  } else {
    const body: Schema['PermissionOverrideRequest'] = {
      user_id: person.id, permission_id: item.permissionId, override_type: 'grant', reason: 'clinic_wizard_lab',
    };
    const result = await api.post<unknown>(permissions + '/users/permission-override', body);
    createdId = z.object({ success: z.literal(true), override_type: z.literal('grant'), override_id: id })
      .parse(result.data).override_id;
  }
  const after = await readLabAccess(person);
  const updated = after.find(row => row.code === item.code && row.permissionId === item.permissionId);
  if (!updated || (item.overrideId ? updated.overrideId !== null : updated.overrideId !== createdId || !updated.effective)) {
    throw new Error('lab_access_not_confirmed');
  }
  return after;
}

// Standard catalog initialization has side effects even on GET. Only call this
// after the administrator has confirmed the clinic-wide scope. The template
// fields reference the catalog and must exist before resolving bindings.
export async function prepareLabTemplates(serviceCodes: string[]) {
  if (!serviceCodes.length) throw new Error('missing_lab_codes');
  const templates = await api.get<unknown>('/lab/templates');
  z.array(z.object({ code: z.string() })).min(1).parse(templates.data);
  const body: Schema['LabTemplateResolutionIn'] = { service_codes: serviceCodes };
  const resolution = await api.post<unknown>('/lab/template-resolutions/resolve', body);
  return z.object({ unmapped_service_codes: z.array(z.string()) }).parse(resolution.data).unmapped_service_codes;
}
