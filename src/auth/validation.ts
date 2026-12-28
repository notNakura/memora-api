import { z } from 'zod';
import { ApiError } from '../http/errors.js';
import { localDay } from '../sync/local-day.js';

const MIN_BIRTH_DATE = '1920-01-01'; // app_user CHECK constraint

const email = z
  .string({ error: 'Escribe tu correo.' })
  .trim()
  .toLowerCase()
  .max(120, 'El correo es demasiado largo.')
  .pipe(z.email({ error: 'Escribe un correo válido.' }));

const password = z
  .string({ error: 'Escribe tu contraseña.' })
  .min(8, 'La contraseña debe tener al menos 8 caracteres.')
  .max(72, 'La contraseña no puede tener más de 72 caracteres.'); // bcrypt uses only 72 bytes

/** "V-20.000.001", "v 20000001" or "V20000001" -> "V-20000001" (format of the sample data). */
export const normalizeNationalId = (raw: string) => {
  const compact = raw.toUpperCase().replace(/[\s.]/g, '');
  const match = /^([VE])-?(\d{6,8})$/.exec(compact);
  return match ? `${match[1]}-${match[2]}` : null;
};

const nationalId = z
  .string({ error: 'Escribe tu cédula.' })
  .transform((v, ctx) => {
    const normalized = normalizeNationalId(v);
    if (!normalized) {
      ctx.addIssue({ code: 'custom', message: 'Escribe la cédula como V-20.000.001 o E-80.000.001.' });
      return z.NEVER;
    }
    return normalized;
  });

const personName = (label: string) =>
  z
    .string({ error: `Escribe tus ${label}.` })
    .trim()
    .min(1, `Escribe tus ${label}.`)
    .max(60, `Tus ${label} no pueden tener más de 60 caracteres.`);

/** True only for real dates: "2023-02-30" would otherwise roll over to March 2. */
const isCalendarDate = (v: string) => {
  const parsed = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === v;
};

const birthDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'La fecha debe tener el formato AAAA-MM-DD.')
  .refine(isCalendarDate, 'La fecha no es válida.')
  .refine((v) => v >= MIN_BIRTH_DATE, 'La fecha de nacimiento no puede ser anterior a 1920.')
  .refine((v) => v <= localDay(new Date()), 'La fecha de nacimiento no puede estar en el futuro.')
  .nullish()
  .transform((v) => v ?? null);

/** Step 1: only the access data; the student/teacher choice stays on the phone (RF-01). */
export const registerSchema = z.object({ email, password });

/** Step 3: personal data (birth date and sex are optional). */
export const profileSchema = z.object({
  nationalId,
  firstNames: personName('nombres'),
  lastNames: personName('apellidos'),
  birthDate,
  sex: z
    .enum(['female', 'male', 'unspecified'], { error: 'Elige una opción válida.' })
    .nullish()
    .transform((v) => v ?? null),
});

const code = z
  .string({ error: 'Escribe el código de 6 dígitos.' })
  .trim()
  .regex(/^\d{6}$/, 'Escribe el código de 6 dígitos.');

export const verifyEmailSchema = z.object({ code });

/** "¿Olvidaste tu contraseña?" (CU-01 1b): ask for the code, then choose a new password with it. */
export const forgotPasswordSchema = z.object({ email });
export const resetPasswordSchema = z.object({ email, code, password });

export const loginSchema = z.object({
  email,
  password: z.string({ error: 'Escribe tu contraseña.' }).min(1, 'Escribe tu contraseña.'),
});

export const refreshSchema = z.object({ refreshToken: z.string().min(1) });

export function parseBody<T extends z.ZodType>(schema: T, body: unknown): z.output<T> {
  const result = schema.safeParse(body ?? {});
  if (result.success) return result.data;
  const fields: Record<string, string> = {};
  for (const issue of result.error.issues) {
    const key = String(issue.path[0] ?? '_');
    fields[key] ??= issue.message;
  }
  throw new ApiError(400, 'VALIDATION', 'Revisa los datos marcados.', fields);
}

// PATCH /me/preferences: the same ranges as the app_user CHECK constraints.
const RETENTION_MESSAGE = 'La meta de retención debe estar entre 70 % y 97 %.';
const TIME_FACTOR_MESSAGE = 'El tiempo extendido debe estar entre 1 y 3 veces el tiempo normal.';
const DAILY_LIMIT_MESSAGE = 'Las tarjetas nuevas por día deben ser un número entero entre 0 y 200.';
const SWITCH_MESSAGE = 'Elige activado o desactivado.';
const REMINDER_MESSAGE = 'Escribe la hora del recordatorio como HH:MM.';

/** NUMERIC(3,2) columns keep two decimals. */
const twoDecimals = (v: number) => Math.round(v * 100) / 100;
const onOff = z.boolean({ error: SWITCH_MESSAGE });

export const preferencesSchema = z
  .strictObject(
    {
      desiredRetention: z
        .number({ error: RETENTION_MESSAGE })
        .min(0.7, RETENTION_MESSAGE)
        .max(0.97, RETENTION_MESSAGE)
        .transform(twoDecimals)
        .optional(),
      timeFactor: z
        .number({ error: TIME_FACTOR_MESSAGE })
        .min(1, TIME_FACTOR_MESSAGE)
        .max(3, TIME_FACTOR_MESSAGE)
        .transform(twoDecimals)
        .optional(),
      dailyNewLimit: z
        .number({ error: DAILY_LIMIT_MESSAGE })
        .int(DAILY_LIMIT_MESSAGE)
        .min(0, DAILY_LIMIT_MESSAGE)
        .max(200, DAILY_LIMIT_MESSAGE)
        .optional(),
      notificationsEnabled: onOff.optional(),
      vibrationEnabled: onOff.optional(),
      reminderTime: z
        .string({ error: REMINDER_MESSAGE })
        .regex(/^([01]\d|2[0-3]):[0-5]\d$/, REMINDER_MESSAGE)
        .optional(),
      showNamePublicly: onOff.optional(),
    },
    { error: 'Este ajuste no existe.' },
  )
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Envía al menos un ajuste.' });
