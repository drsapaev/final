import { z } from 'zod';
import type { VisitRecord } from '../../types/domain/clinic';

const id = z.number().int().positive().refine(Number.isSafeInteger);
const visitSchema = z.object({
  id,
  patient_id: id.nullable().optional(),
  doctor_id: id.nullable().optional(),
  planned_date: z.string().nullable().optional(),
  status: z.string().optional(),
  patient_name: z.string().nullable().optional(),
  patient_fio: z.string().nullable().optional(),
  patient_phone: z.string().nullable().optional(),
  patient_birth_year: z.number().int().nullable().optional(),
  address: z.string().nullable().optional(),
  doctor: z.object({
    id: id.nullable().optional(),
    specialty: z.string().nullable().optional(),
  }).nullable().optional(),
});

/** Validate the identity-bearing fields before exposing a visit to the UI. */
export function mapVisit(value: unknown): VisitRecord {
  const visit = visitSchema.parse(value);
  return {
    id: visit.id,
    patientId: visit.patient_id ?? null,
    doctorId: visit.doctor_id ?? null,
    plannedDate: visit.planned_date ?? null,
    status: visit.status ?? '',
    patientName: visit.patient_name ?? visit.patient_fio ?? null,
    patientPhone: visit.patient_phone ?? null,
    patientBirthYear: visit.patient_birth_year ?? null,
    address: visit.address ?? null,
    doctor: visit.doctor ? { id: visit.doctor.id ?? null, specialty: visit.doctor.specialty ?? null } : null,
  };
}
