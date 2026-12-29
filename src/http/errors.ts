import type { ErrorRequestHandler } from 'express';

/** Error with a stable code for the app and a Spanish message for people. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fields?: Record<string, string>,
    /** Extra machine-readable details placed next to code/message (e.g. attemptsLeft, retryAfter). */
    readonly details?: Record<string, number>,
  ) {
    super(message);
  }
}

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof ApiError) {
    if (err.details?.retryAfter !== undefined) res.set('Retry-After', String(err.details.retryAfter));
    res
      .status(err.status)
      .json({ error: { code: err.code, message: err.message, fields: err.fields, ...err.details } });
    return;
  }
  if (err?.type === 'entity.parse.failed') {
    res.status(400).json({ error: { code: 'INVALID_JSON', message: 'La solicitud no es válida.' } });
    return;
  }
  // An address with a broken % sequence.
  if (err instanceof URIError) {
    res.status(400).json({ error: { code: 'INVALID_URL', message: 'La dirección no es válida.' } });
    return;
  }
  if (err?.type === 'entity.too.large') {
    res
      .status(413)
      .json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'El archivo o la solicitud es demasiado grande.' } });
    return;
  }
  console.error(err);
  res.status(500).json({ error: { code: 'INTERNAL', message: 'Ocurrió un error inesperado. Intenta de nuevo.' } });
};
