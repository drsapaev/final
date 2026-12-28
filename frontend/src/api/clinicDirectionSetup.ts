import { z } from 'zod';
import type { components } from '../types/api';
import { api } from './client';
import { fetchAdminQueueDirections } from './queueDirections';

type Schema = components['schemas'];
type Specialty = Schema['SpecialtyCatalogCreateIn'];
type DepartmentCreateDto = Schema['app__api__v1__endpoints__admin_departments___helpers__DepartmentCreate'];
export type CompletionPolicy = Specialty['completion_policy'];
const departments = '/admin/departments';
const specialties = '/admin/doctors-catalog';
const catalog = '/services';

const entity = z.object({ key: z.string().min(1), active: z.boolean() });
const service = z.object({
  code: z.string().nullish(), service_code: z.string().nullish(), department_key: z.string().nullish(),
  queue_tag: z.string().nullish(), active: z.boolean(),
});
const specialty = z.object({ code: z.string().min(1), active: z.boolean() });

async function readServices() {
  // Include archived rows. A hidden service is not an invitation to recreate it.
  const rows: z.infer<typeof service>[] = [];
  const limit = 1000;
  for (;;) {
    const response = await api.get<unknown>(catalog, { params: { limit, offset: rows.length } });
    const page = z.array(service).parse(response.data);
    rows.push(...page);
    if (page.length < limit) return rows;
  }
}

export async function readDirectionInventory() {
  const [departmentList, specialtyList, services, queue] = await Promise.all([
    api.get<unknown>(departments), api.get<unknown>(specialties), readServices(), fetchAdminQueueDirections(),
  ]);
  return {
    departments: z.object({ success: z.literal(true), data: z.array(entity) }).parse(departmentList.data).data,
    specialties: z.array(specialty).parse(specialtyList.data), services,
    directions: queue.directions,
  };
}

export type DirectionInventory = Awaited<ReturnType<typeof readDirectionInventory>>;

export interface DirectionProposal {
  key: string;
  title: string;
  kind: 'doctor' | 'resource';
  category: string;
  addDepartment: boolean;
  addSpecialty: boolean;
  code: string;
  name: string;
  price: string;
}

// Commands are intentionally additive. Never upsert, edit, or undo a previously
// committed command on failure. A retry starts from the actual catalogs.
export async function createDirection(row: DirectionProposal, currency: string, policy: CompletionPolicy) {
  const { key, title, code, name, price, kind } = row;
  if (row.addSpecialty) {
    const body: Specialty = { code: key, title_ru: title, active: true, completion_policy: policy, sort_order: 0 };
    const result = specialty.parse((await api.post<unknown>(specialties, body)).data);
    if (result.code !== key || !result.active) throw new Error('specialty');
  }
  if (row.addDepartment) {
    const body: DepartmentCreateDto = {
      key, name_ru: title, active: true, display_order: 999, icon: 'folder',
      integration: {
        queue_prefix: key.slice(0, 3).toUpperCase(),
        service_name: name, service_code: code, service_kind: kind, queue_tag: key,
        service_price: price, service_currency: currency, service_category_code: row.category,
      },
    };
    const result = z.object({
      success: z.literal(true), data: entity,
      integration: z.object({ default_service_created: z.literal(true), queue_profile_created: z.literal(true) }),
    }).parse((await api.post<unknown>(departments, body)).data);
    if (result.data.key !== key || !result.data.active) throw new Error('department');
    return;
  }
  // Baseline installations already provide e.g. cardiology and laboratory.
  const doctor = kind === 'doctor';
  const body: Schema['ServiceCreate'] = {
    department_key: key, queue_tag: key, code, service_code: code, category_code: row.category || null,
    requires_doctor: doctor, is_consultation: doctor, name, price, currency, active: true,
    duration_minutes: 30, allow_doctor_price_override: false,
  };
  const result = service.parse((await api.post<unknown>(catalog, body)).data);
  if (result.service_code?.toUpperCase() !== code || result.queue_tag !== key || !result.active) {
    throw new Error('service');
  }
}
