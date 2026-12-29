// Input of the deck editor (screen 19, RF-05, RF-07, RF-31). Errors inside `cards` name the card in Spanish.
import { z } from 'zod';
import { ApiError } from '../http/errors.js';

export const MAX_CARDS = 500;
/** The gap of a cloze card (docs/06_importacion_csv.md). */
const GAP = '____';

const MAX_BACK = 2000;
const NO_BACK = 'falta el reverso.';

const id = (message: string) => z.int(message).positive(message).max(2_147_483_647, message);
/** PostgreSQL cannot store the null character. */
export const storable = (v: string) => !v.includes('\0');
export const NOT_STORABLE = 'Hay un carácter que no se puede guardar: escribe el texto de nuevo.';
const text = (missing: string, max: number, tooLong: string, notStorable = `h${NOT_STORABLE.slice(1)}`) =>
  z.string({ error: missing }).trim().min(1, missing).max(max, tooLong).refine(storable, notStorable);

export const MAX_ZONES = 20;
/** Smaller than this, of the side of the image, a finger cannot see nor touch it. */
const MIN_ZONE = 0.01;
const BAD_ZONE = 'una zona tapada no es válida.';
const OUTSIDE = 'hay una zona tapada fuera de la imagen.';
const side = (min: number) => z.number(BAD_ZONE).min(min, min ? 'hay una zona tapada demasiado pequeña.' : OUTSIDE).max(1, OUTSIDE);
/** Four decimals are less than a pixel, and the same zone sent twice is the same text. */
const round = (n: number) => Math.round(n * 10_000) / 10_000;
const zone = z
  .object(
    {
      ...{ x: side(0), y: side(0), width: side(MIN_ZONE), height: side(MIN_ZONE) },
      text: text('escribe el texto de cada zona tapada.', 100, 'el texto de cada zona puede tener hasta 100 caracteres.'),
    },
    BAD_ZONE,
  )
  .refine((v) => v.x + v.width <= 1.0001 && v.y + v.height <= 1.0001, OUTSIDE)
  .transform((v) => {
    const [x, y] = [round(v.x), round(v.y)];
    return { x, y, width: round(Math.min(v.width, 1 - x)), height: round(Math.min(v.height, 1 - y)), text: v.text };
  });
/** Part of an image that stays covered until the card is turned, in proportion to the image as it is seen. */
export type Zone = z.output<typeof zone>;

const cardFields = z.object({
  type: z.enum(['basic', 'cloze', 'ordering', 'image_occlusion'], 'elige un tipo de tarjeta válido.'),
  front: text('falta el anverso.', 2000, 'el anverso no puede tener más de 2000 caracteres.'),
  /** An image card has none of its own: it is the text of its zones. */
  back: text(NO_BACK, MAX_BACK, 'el reverso no puede tener más de 2000 caracteres.').optional(),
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
  imageId: z.uuid('la imagen no es válida.').nullish().transform((v) => v?.toLowerCase() ?? null),
  zones: z.array(zone, BAD_ZONE).max(MAX_ZONES, `puedes tapar hasta ${MAX_ZONES} zonas.`).default([]),
});

/** The answer of an image card, for the lists that show cards as text. */
const zonesText = (zones: Zone[]) => zones.map((z) => z.text).join(' · ');

const checkCard = (card: z.output<typeof cardFields>, ctx: z.RefinementCtx) => {
  const fail = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  const { type, front, back, options, imageId, zones } = card;
  if (type === 'image_occlusion') {
    if (!imageId) fail('imageId', 'elige una imagen.');
    if (!zones.length) fail('zones', 'tapa al menos una zona de la imagen.');
    if (zonesText(zones).length > MAX_BACK) fail('zones', 'los textos de las zonas son demasiado largos en total: acorta algunos.');
    if (options.length) fail('options', 'las tarjetas de imagen no llevan opciones: el texto va en cada zona.');
    return;
  }
  if (imageId || zones.length) fail('imageId', 'solo las tarjetas de imagen con zonas tapadas llevan una imagen.');
  if (back === undefined) return fail('back', NO_BACK);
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

const withBack = <T extends z.output<typeof cardFields>>(card: T) => ({
  ...card,
  back: card.type === 'image_occlusion' ? zonesText(card.zones) : card.back!,
});

const name = text('Escribe el nombre del mazo.', 100, 'El nombre no puede tener más de 100 caracteres.', NOT_STORABLE);
const description = z
  .string({ error: 'La descripción no es válida.' })
  .trim()
  .max(300, 'La descripción no puede tener más de 300 caracteres.')
  .refine(storable, NOT_STORABLE)
  .transform((v) => v || null)
  .nullish();
const visibility = z.enum(['private', 'section', 'institution'], { error: 'Elige quién puede ver el mazo.' });
const tooMany = `Puedes enviar hasta ${MAX_CARDS} tarjetas a la vez.`;
const noCards = 'Agrega al menos una tarjeta.';

/** Generated by the phone and repeated on every retry of the same creation. */
const clientId = z.uuid('El identificador del mazo no es válido.').nullish().transform((v) => v ?? null);

export const copyDeckSchema = z.object({ clientId });

const BAD_LIMIT = 'Pide entre 1 y 50 mazos por página.';
export const catalogQuery = z.object({
  q: z
    .string('Escribe una sola búsqueda.')
    .trim()
    .max(100, 'La búsqueda no puede tener más de 100 caracteres.')
    .refine(storable, NOT_STORABLE)
    .transform((v) => v.normalize('NFC'))
    .optional(),
  before: z.coerce.number('La página no es válida.').pipe(id('La página no es válida.')).optional(),
  limit: z.coerce.number(BAD_LIMIT).int(BAD_LIMIT).min(1, BAD_LIMIT).max(50, BAD_LIMIT).default(20),
});

export const createDeckSchema = z.object({
  clientId,
  subjectId: id('Elige una materia.'),
  name,
  description,
  visibility,
  cards: z.array(cardFields.superRefine(checkCard).transform(withBack), { error: noCards }).min(1, noCards).max(MAX_CARDS, tooMany),
});

/** For its author alone: no subject, and with it no units. The service refuses any other visibility. */
export const createPersonalDeckSchema = createDeckSchema.extend({
  subjectId: z.null('Un mazo propio no lleva materia.').default(null),
  visibility: visibility.default('private'),
});

/** Only what is sent changes. A card with cardId replaces that card, without it is added. */
export const updateDeckSchema = z
  .object({
    name: name.optional(),
    description,
    visibility: visibility.optional(),
    cards: z
      .array(cardFields.extend({ cardId: id('no es válida.').optional() }).superRefine(checkCard).transform(withBack), {
        error: 'Las tarjetas no son válidas.',
      })
      .max(MAX_CARDS, tooMany)
      .superRefine((cards, ctx) => {
        const seen = new Set<number>();
        for (const [i, { cardId }] of cards.entries()) {
          if (cardId === undefined) continue;
          if (seen.has(cardId)) ctx.addIssue({ code: 'custom', path: [i, 'cardId'], message: 'está repetida en la solicitud.' });
          seen.add(cardId);
        }
      })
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

export type CatalogQuery = z.output<typeof catalogQuery>;
export type NewDeck = z.output<typeof createDeckSchema>;
export type PersonalDeck = z.output<typeof createPersonalDeckSchema>;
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
