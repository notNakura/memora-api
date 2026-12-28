// Input of the deck editor (screen 19, RF-05, RF-07, RF-31). Errors inside `cards` name the card in Spanish.
import { z } from 'zod';
import { ApiError } from '../http/errors.js';

export const MAX_CARDS = 500;
/** The gap of a cloze card (docs/06_importacion_csv.md). */
const GAP = '____';

const id = (message: string) => z.int(message).positive(message).max(2_147_483_647, message);
const text = (missing: string, max: number, tooLong: string) =>
  z.string({ error: missing }).trim().min(1, missing).max(max, tooLong);

const cardFields = z.object({
  type: z.enum(['basic', 'cloze', 'ordering'], {
    error: ({ input }) =>
      input === 'image_occlusion'
        ? 'las tarjetas de imagen con zonas tapadas todavía no están disponibles.'
        : 'elige un tipo de tarjeta válido.',
  }),
  front: text('falta el anverso.', 2000, 'el anverso no puede tener más de 2000 caracteres.'),
  back: text('falta el reverso.', 2000, 'el reverso no puede tener más de 2000 caracteres.'),
  unitId: id('la unidad no es válida.').nullable().default(null),
  options: z
    .array(
      z.object({
        text: text('hay una opción vacía.', 255, 'cada opción puede tener hasta 255 caracteres.'),
        isCorrect: z.boolean({ error: 'indica si cada opción es correcta o no.' }),
      }),
      { error: 'las opciones no son válidas.' },
    )
    .default([]),
});

const checkCard = (card: z.output<typeof cardFields>, ctx: z.RefinementCtx) => {
  const fail = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  const { type, front, back, options } = card;
  if (type === 'cloze' && !front.includes(GAP)) fail('front', `marca el espacio por completar con ${GAP}.`);
  if (type === 'ordering') {
    const steps = back.split('|').map((step) => step.trim());
    if (steps.length < 2 || steps.includes('')) fail('back', 'escribe al menos dos pasos separados por | y sin pasos vacíos.');
    if (options.length) fail('options', 'las tarjetas de ordenar no llevan opciones: los pasos van en el reverso.');
  } else if (options.length) {
    if (options.length < 2 || options.length > 4) fail('options', 'escribe entre 2 y 4 opciones.');
    else if (options.filter((o) => o.isCorrect).length !== 1) fail('options', 'marca una sola opción correcta.');
    else if (new Set(options.map((o) => o.text.toLowerCase())).size < options.length) fail('options', 'hay opciones repetidas.');
  }
};

const name = text('Escribe el nombre del mazo.', 100, 'El nombre no puede tener más de 100 caracteres.');
const description = z
  .string({ error: 'La descripción no es válida.' })
  .trim()
  .max(300, 'La descripción no puede tener más de 300 caracteres.')
  .transform((v) => v || null)
  .nullish();
const visibility = z.enum(['private', 'section', 'institution'], { error: 'Elige quién puede ver el mazo.' });
const tooMany = `Puedes enviar hasta ${MAX_CARDS} tarjetas a la vez.`;
const noCards = 'Agrega al menos una tarjeta.';

export const createDeckSchema = z.object({
  subjectId: id('Elige una materia.'),
  name,
  description,
  visibility,
  cards: z.array(cardFields.superRefine(checkCard), { error: noCards }).min(1, noCards).max(MAX_CARDS, tooMany),
});

/** Only what is sent changes. A card with cardId replaces that card, without it is added. */
export const updateDeckSchema = z
  .object({
    name: name.optional(),
    description,
    visibility: visibility.optional(),
    cards: z
      .array(cardFields.extend({ cardId: id('no es válida.').optional() }).superRefine(checkCard), {
        error: 'Las tarjetas no son válidas.',
      })
      .max(MAX_CARDS, tooMany)
      .default([]),
    deletedCardIds: z
      .array(id('Elige tarjetas válidas para eliminar.'), { error: 'Elige tarjetas válidas para eliminar.' })
      .max(MAX_CARDS, tooMany)
      .default([]),
  })
  .refine(
    (v) => v.cards.length || v.deletedCardIds.length || [v.name, v.description, v.visibility].some((x) => x !== undefined),
    'No hay cambios que guardar.',
  );

export type NewDeck = z.output<typeof createDeckSchema>;
export type DeckPatch = z.output<typeof updateDeckSchema>;
export type CardInput = DeckPatch['cards'][number];

/** Key and message of an error in the card at `index` of the request, e.g. "cards.2.back": "Tarjeta 3: …". */
export const cardError = (index: number, field: string, message: string): [string, string] => [
  `cards.${index}.${field}`,
  `Tarjeta ${index + 1}: ${message}`,
];

/** Like parseBody, but each card error keeps its own key. */
export function parseDeck<T extends z.ZodType>(schema: T, body: unknown): z.output<T> {
  const result = schema.safeParse(body ?? {});
  if (result.success) return result.data;
  const fields: Record<string, string> = {};
  for (const { path, message } of result.error.issues) {
    const [key, text] =
      path[0] === 'cards' && typeof path[1] === 'number'
        ? cardError(path[1], String(path[2] ?? '_'), path.length > 2 ? message : 'los datos no son válidos.')
        : [String(path[0] ?? '_'), message];
    fields[key] ??= text;
  }
  throw new ApiError(400, 'VALIDATION', 'Revisa los datos marcados.', fields);
}
