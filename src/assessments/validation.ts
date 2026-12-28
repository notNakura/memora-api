// Input of the assessment form (screen 30, RF-18) and of the review of its questions (screen 31, RF-40).
import { z } from 'zod';

export const MAX_QUESTIONS = 200;

export const id = (message: string) => z.coerce.number(message).int(message).positive(message).max(2_147_483_647, message);
/** PostgreSQL cannot store the null character. */
export const storable = (v: string) => !v.includes('\0');
export const NOT_STORABLE = 'Hay un carácter que no se puede guardar: escribe el texto de nuevo.';

const integer = (message: string, min: number, max: number) => z.number(message).int(message).min(min, message).max(max, message);
const BAD_DATE = 'La fecha y la hora no son válidas.';
/** ISO 8601 with its time zone; it is stored and returned in UTC without the zone, like every date of /sync. */
export const moment = z.iso
  .datetime({ offset: true, error: BAD_DATE })
  .transform((v) => new Date(v))
  .refine((d) => d.getUTCFullYear() >= 2000 && d.getUTCFullYear() < 2100, BAD_DATE)
  .transform((d) => d.toISOString().slice(0, -1));

/** Milliseconds of a date as it is stored, to compare one that arrives with one already saved. */
export const timeOf = (stored: string) => Date.parse(`${stored}Z`);
export const isPast = (stored: string) => timeOf(stored) <= Date.now();
export const CLOSE_IN_THE_PAST = 'La fecha de cierre ya pasó: elige una posterior.';
export const CLOSES_BEFORE_OPENING = 'El cierre debe ser posterior a la apertura.';
export const closesAfterOpening = (v: { opensAt?: string | null; closesAt?: string | null }) =>
  !v.opensAt || !v.closesAt || timeOf(v.closesAt) > timeOf(v.opensAt);

const effect = z.boolean('Elige activado o desactivado.');
const fields = {
  title: z
    .string('Escribe el título de la evaluación.')
    .trim()
    .min(1, 'Escribe el título de la evaluación.')
    .max(120, 'El título no puede tener más de 120 caracteres.')
    .refine(storable, NOT_STORABLE),
  /** Percentage. */
  minMastery: integer('El dominio mínimo debe ser un número entero entre 50 y 100.', 50, 100),
  totalTimeMin: integer('El tiempo total debe estar entre 1 y 600 minutos.', 1, 600).nullable(),
  timePerQuestionSec: integer('El tiempo por pregunta debe estar entre 5 y 3600 segundos.', 5, 3600).nullable(),
  opensAt: moment.nullable(),
  closesAt: moment.nullable(),
  updatesCards: effect,
  createsPlan: effect,
  allowsRetake: effect,
  showGrade: effect,
};

export const createAssessmentSchema = z
  .object({
    sectionId: id('Elige una sección.'),
    deckId: id('Elige un mazo.'),
    questionCount: integer(`Elige entre 1 y ${MAX_QUESTIONS} preguntas.`, 1, MAX_QUESTIONS),
    title: fields.title,
    minMastery: fields.minMastery.default(80),
    totalTimeMin: fields.totalTimeMin.default(null),
    timePerQuestionSec: fields.timePerQuestionSec.default(null),
    opensAt: fields.opensAt.default(null),
    closesAt: fields.closesAt.default(null),
    updatesCards: effect.default(true),
    createsPlan: effect.default(true),
    allowsRetake: effect.default(true),
    showGrade: effect.default(false),
  })
  .refine(closesAfterOpening, { path: ['closesAt'], message: CLOSES_BEFORE_OPENING });

/** Only what is sent changes. */
export const updateAssessmentSchema = z
  .object(fields)
  .partial()
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'No hay cambios que guardar.');

export const reopenSchema = z.object({ closesAt: moment });
/** What is left out stays as it was granted before. */
export const exceptionSchema = z.object({
  extraTimeSec: integer('El tiempo extra debe estar entre 0 y 36000 segundos (10 horas).', 0, 36_000).optional(),
  newClosesAt: moment.optional(),
  reason: z
    .string('Escribe la justificación.')
    .trim()
    .min(1, 'Escribe la justificación.')
    .max(200, 'La justificación no puede tener más de 200 caracteres.')
    .refine(storable, NOT_STORABLE),
});
export const attemptId = z.guid('El intento no es válido.');
export const listQuery = z.object({
  sectionId: id('La sección no es válida.').optional(),
  archived: z.enum(['true', 'false'], 'Elige las secciones actuales o las archivadas.').optional(),
});

const idList = (message: string) =>
  z
    .array(z.int(message).positive(message).max(2_147_483_647, message), message)
    .min(1, message)
    .max(MAX_QUESTIONS, `Puedes enviar hasta ${MAX_QUESTIONS} a la vez.`)
    .refine((ids) => new Set(ids).size === ids.length, 'Hay elementos repetidos.');

export const addQuestionsSchema = z.object({ cardIds: idList('Elige al menos una tarjeta.') });
export const orderSchema = z.object({ questionIds: idList('Envía todas las preguntas en su orden nuevo.') });
export const promptSchema = z.object({
  prompt: z
    .string('Escribe el enunciado.')
    .trim()
    .min(1, 'Escribe el enunciado.')
    .max(2000, 'El enunciado no puede tener más de 2000 caracteres.')
    .refine(storable, NOT_STORABLE)
    .nullable(),
});

export type NewAssessment = z.output<typeof createAssessmentSchema>;
export type ExceptionInput = z.output<typeof exceptionSchema>;
export type AssessmentPatch = z.output<typeof updateAssessmentSchema>;
