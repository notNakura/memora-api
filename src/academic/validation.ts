// Request bodies of Gestión académica (35); limits follow database/memora_postgresql.sql.
import { z } from 'zod';
import { localTime } from '../sync/local-day.js';

/** Trimmed text with inner spaces collapsed, required and at most `max` characters. */
const text = (required: string, max: number, tooLong: string) =>
  z
    .string({ error: required })
    .transform((v) => v.trim().replace(/\s+/g, ' '))
    .pipe(z.string().min(1, required).max(max, tooLong));

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isRealDate = (v: string) => {
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};
const date = (message: string) =>
  z.string({ error: message }).regex(DATE, message).refine(isRealDate, message);

const END_AFTER_START = 'La fecha de cierre debe ser posterior a la de inicio.';

const termName = text('Escribe el nombre del lapso.', 10, 'El nombre del lapso no puede tener más de 10 caracteres.');
const startsOn = date('Escribe la fecha de inicio como AAAA-MM-DD.');
const endsOn = date('Escribe la fecha de cierre como AAAA-MM-DD.');

export const createTermSchema = z
  .object({ name: termName, startsOn, endsOn })
  .refine((t) => t.endsOn > t.startsOn, { message: END_AFTER_START, path: ['endsOn'] });

export const updateTermSchema = z.object({
  name: termName.optional(),
  startsOn: startsOn.optional(),
  endsOn: endsOn.optional(),
  status: z.enum(['open', 'closed'], { error: 'Elige abierto o cerrado.' }).optional(),
});
export { END_AFTER_START };

const subjectCode = z
  .string({ error: 'Escribe el código de la materia.' })
  .transform((v) => v.trim().toUpperCase().replace(/\s+/g, ''))
  .pipe(
    z
      .string()
      .min(1, 'Escribe el código de la materia.')
      .max(15, 'El código de la materia no puede tener más de 15 caracteres.'),
  );
const subjectName = text('Escribe el nombre de la materia.', 100, 'El nombre no puede tener más de 100 caracteres.');

export const createSubjectSchema = z.object({ code: subjectCode, name: subjectName });
export const updateSubjectSchema = z.object({ code: subjectCode.optional(), name: subjectName.optional() });

const unitNumber = z
  .number({ error: 'Escribe el número de la unidad.' })
  .int('Escribe el número de la unidad.')
  .min(1, 'El número de la unidad debe ser 1 o mayor.')
  .max(999, 'El número de la unidad debe ser menor que 1000.');
const unitName = text('Escribe el nombre de la unidad.', 100, 'El nombre no puede tener más de 100 caracteres.');

export const createUnitSchema = z.object({ number: unitNumber, name: unitName });
export const updateUnitSchema = z.object({ number: unitNumber.optional(), name: unitName.optional() });

const sectionName = text('Escribe el nombre de la sección.', 20, 'El nombre no puede tener más de 20 caracteres.');
const joinMode = z.enum(['open', 'approval', 'roster'], { error: 'Elige abierto, con aprobación o solo inscritos.' });
const capacity = z
  .number({ error: 'Escribe el cupo como un número entero.' })
  .int('Escribe el cupo como un número entero.')
  .min(1, 'El cupo debe ser 1 o mayor.')
  .max(32_767, 'El cupo es demasiado grande.')
  .nullable();
const EXPIRY_MESSAGE = 'Escribe la fecha de vencimiento como AAAA-MM-DD.';
/** "2026-09-30" means the end of that day; "2026-09-30T18:00" keeps the time. */
const codeExpiresAt = z
  .string({ error: EXPIRY_MESSAGE })
  .regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/, EXPIRY_MESSAGE)
  .refine((v) => isRealDate(v.slice(0, 10)), EXPIRY_MESSAGE)
  .transform((v) => (v.length === 10 ? `${v}T23:59:59` : v.length === 16 ? `${v}:00` : v))
  .nullable();
const teacherId = z.number({ error: 'Elige un profesor activo de la institución.' }).int().positive().nullable();

export const createSectionSchema = z.object({
  termId: z.number({ error: 'Elige el lapso.' }).int().positive(),
  name: sectionName,
  joinMode: joinMode.optional(),
  capacity: capacity.optional(),
  codeExpiresAt: codeExpiresAt
    .refine((v) => v === null || v > localTime(new Date()), 'La fecha de vencimiento no puede estar en el pasado.')
    .optional(),
  teacherId: teacherId.optional(),
});

export const updateSectionSchema = z.object({
  name: sectionName.optional(),
  joinMode: joinMode.optional(),
  capacity: capacity.optional(),
  codeExpiresAt: codeExpiresAt.optional(),
  teacherId: teacherId.optional(),
  isArchived: z.boolean({ error: 'Elige archivar o restaurar.' }).optional(),
});

export type CreateTerm = z.output<typeof createTermSchema>;
export type UpdateTerm = z.output<typeof updateTermSchema>;
export type CreateSubject = z.output<typeof createSubjectSchema>;
export type UpdateSubject = z.output<typeof updateSubjectSchema>;
export type CreateUnit = z.output<typeof createUnitSchema>;
export type UpdateUnit = z.output<typeof updateUnitSchema>;
export type CreateSection = z.output<typeof createSectionSchema>;
export type UpdateSection = z.output<typeof updateSectionSchema>;
