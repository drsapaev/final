// These are editable suggestions, never the source of staff access or routing.
const doctor = 'doctor';
const resource = 'resource';
export const clinicPresets = [
  { key: 'cardiology', kind: doctor, category: 'K' },
  { key: 'neurology', kind: doctor, category: '' },
  { key: 'endocrinology', kind: doctor, category: '' },
  { key: 'pediatrics', kind: doctor, category: '' },
  { key: 'ent', kind: doctor, category: '' },
  { key: 'gynecology', kind: doctor, category: '' },
  { key: 'xray', kind: resource, category: '' },
  { key: 'ultrasound', kind: resource, category: '' },
  { key: 'laboratory', kind: resource, category: 'L' },
  { key: 'physiotherapy', kind: resource, category: 'O' },
  { key: 'procedures', kind: resource, category: 'O' },
] as const;
export type ClinicPreset = (typeof clinicPresets)[number];

export const departmentEditor = '/admin/clinic-management?clinicTab=departments';
export function parseDepartmentLaunch(search: string) {
  const params = new URLSearchParams(search);
  const departments = params.getAll('clinicTab').length === 1 && params.get('clinicTab') === 'departments';
  const names = params.getAll('firstService');
  const preset = departments && names.length === 1 ? clinicPresets.find(item => item.key === names[0]) : undefined;
  return { departments, preset };
}
