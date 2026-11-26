// Lista de inscritos from Invitar a la sección (docs/06_importacion_csv.md section 2, RF-48): parsing and
// per-row validation. The teacher only loads students; database checks live in teacher.service.ts.
import { z } from 'zod';
import { normalizeNationalId } from '../auth/validation.js';
import { ApiError } from '../http/errors.js';
import { normalizeCode } from '../institutions/join-codes.js';

export const MAX_ROSTER_ROWS = 2000;

export type RosterRow = {
  /** Line of the file (the header is line 1). */
  line: number;
  nationalId: string;
  firstNames: string;
  lastNames: string;
  email: string;
  /** 'new' account, 'existing' account, already 'enrolled' in the section, or 'error'. */
  status: 'new' | 'existing' | 'enrolled' | 'error';
  error?: string;
};

const REQUIRED = ['cedula', 'nombres', 'apellidos', 'correo'] as const;
const STUDENT_ROLES = new Set(['', 'estudiante', 'student']);

const csvError = (message: string) => new ApiError(400, 'VALIDATION', 'Revisa el archivo.', { csv: message });

/** "Cédula " -> "cedula". */
const headerKey = (raw: string) =>
  raw
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');

/** Splits CSV text into records; quoted fields may hold the separator, quotes ("") and line breaks. */
export function splitCsv(text: string, separator: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === separator) {
      record.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      record.push(field);
      records.push(record);
      record = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  return records;
}

const emailSchema = z.string().trim().toLowerCase().max(120).pipe(z.email());

/**
 * Parses the file and validates each row on its own (format and duplicates inside the file). Rows that pass
 * get status 'new' until the database checks run. Throws 400 VALIDATION (field csv) for an unusable file.
 */
export function parseRoster(text: string, sectionCode: string): RosterRow[] {
  const clean = text.replace(/^﻿/, '');
  const firstLine = clean.split(/\r?\n/, 1)[0] ?? '';
  // Excel in Spanish uses ';' (docs/06_importacion_csv.md): the separator that appears more in the header wins.
  const separator = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';
  // Lines count from the original file so the teacher can find each row; blank lines are skipped.
  const numbered = splitCsv(clean, separator)
    .map((record, i) => ({ record, line: i + 1 }))
    .filter(({ record }) => record.some((f) => f.trim() !== ''));
  if (numbered.length === 0) throw csvError('El archivo está vacío.');

  const header = numbered[0].record.map(headerKey);
  const missing = REQUIRED.filter((c) => !header.includes(c));
  if (missing.length > 0) throw csvError(`Faltan las columnas: ${missing.join(', ')}.`);
  const body = numbered.slice(1);
  if (body.length === 0) throw csvError('El archivo no tiene filas de personas.');
  if (body.length > MAX_ROSTER_ROWS) throw csvError(`El archivo tiene más de ${MAX_ROSTER_ROWS} filas.`);

  const col = (record: string[], name: string) => {
    const index = header.indexOf(name);
    return index === -1 ? '' : (record[index] ?? '').trim();
  };
  const seenIds = new Set<string>();
  const seenEmails = new Set<string>();
  const code = normalizeCode(sectionCode);

  return body.map(({ record, line }): RosterRow => {
    const rawId = col(record, 'cedula');
    const firstNames = col(record, 'nombres');
    const lastNames = col(record, 'apellidos');
    const rawEmail = col(record, 'correo');
    const nationalId = rawId ? (normalizeNationalId(rawId) ?? rawId) : '';
    const email = rawEmail.toLowerCase();
    const row: RosterRow = { line, nationalId, firstNames, lastNames, email, status: 'new' };
    const fail = (error: string): RosterRow => ({ ...row, status: 'error', error });

    if (!rawId) return fail('Falta la cédula.');
    if (!normalizeNationalId(rawId)) return fail('La cédula no es válida.');
    if (!firstNames) return fail('Faltan los nombres.');
    if (!lastNames) return fail('Faltan los apellidos.');
    if (firstNames.length > 60 || lastNames.length > 60) return fail('Los nombres y apellidos no pueden pasar de 60 caracteres.');
    if (!rawEmail) return fail('Falta el correo.');
    if (!emailSchema.safeParse(rawEmail).success) return fail('El correo no es válido.');
    if (!STUDENT_ROLES.has(headerKey(col(record, 'rol')))) return fail('Desde Invitar a la sección solo se cargan estudiantes.');
    const rowCode = col(record, 'seccion');
    if (rowCode && normalizeCode(rowCode) !== code) return fail('El código de sección no corresponde a esta sección.');
    if (seenIds.has(nationalId) || seenEmails.has(email)) return fail('Fila repetida en el archivo.');
    seenIds.add(nationalId);
    seenEmails.add(email);
    return row;
  });
}
