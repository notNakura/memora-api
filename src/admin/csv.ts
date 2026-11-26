// Minimal CSV reader for the roster file (docs/06_importacion_csv.md, section 2): UTF-8, comma or
// semicolon (detected from the header line, Excel in Spanish uses ";"), quoted fields with "" escapes.

/** Header names without accents, case or spaces: "Cédula " -> "cedula". */
export const normalizeHeader = (raw: string) =>
  raw
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .trim()
    .toLowerCase();

/** Splits the text into records of fields; a line break inside quotes stays in the field. */
function parseRecords(text: string, separator: string): { line: number; fields: string[] }[] {
  const records: { line: number; fields: string[] }[] = [];
  let fields: string[] = [];
  let field = '';
  let quoted = false;
  let line = 1;
  let recordLine = 1;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        if (ch === '\n') line += 1;
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.trim() === '') {
      quoted = true;
      field = '';
    } else if (ch === separator) {
      fields.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      fields.push(field);
      records.push({ line: recordLine, fields });
      fields = [];
      field = '';
      line += 1;
      recordLine = line;
    } else {
      field += ch;
    }
  }
  if (field !== '' || fields.length > 0) {
    fields.push(field);
    records.push({ line: recordLine, fields });
  }
  // Blank lines are not rows.
  return records.filter((r) => r.fields.some((f) => f.trim() !== ''));
}

export type CsvTable = { headers: string[]; rows: { line: number; values: Record<string, string> }[] };

/** Reads the header row and the data rows (line numbers count the header as line 1). */
export function readCsv(raw: string): CsvTable {
  const text = raw.replace(/^﻿/, '');
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const separator = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';
  const [head, ...body] = parseRecords(text, separator);
  if (!head) return { headers: [], rows: [] };
  const headers = head.fields.map(normalizeHeader);
  return {
    headers,
    rows: body.map((r) => ({
      line: r.line,
      values: Object.fromEntries(headers.map((h, i) => [h, (r.fields[i] ?? '').trim()])),
    })),
  };
}
