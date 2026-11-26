// CSV uploads (docs/06_importacion_csv.md): the file comes as text/csv or text/plain up to 1 MB, or as
// JSON { csv, fileName } within the app-wide JSON limit. Shared by the admin and teacher roster routes.
import express, { type Request } from 'express';
import type { z } from 'zod';
import { parseBody } from '../auth/validation.js';

/** Reads a text/csv or text/plain body (up to 1 MB) into req.body as a string; mount before the handler. */
export const csvText = express.text({ type: ['text/csv', 'text/plain'], limit: '1mb' });

/** A text body becomes { csv, fileName } (fileName from ?fileName=, max 120 characters); JSON is parsed as is. */
export function readCsvBody<T extends z.ZodType>(schema: T, req: Request): z.output<T> {
  if (typeof req.body === 'string') {
    const fileName = typeof req.query.fileName === 'string' ? req.query.fileName.slice(0, 120) : null;
    return parseBody(schema, { csv: req.body, fileName });
  }
  return parseBody(schema, req.body);
}
