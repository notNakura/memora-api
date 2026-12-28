// Create decks with their cards (RF-05, RF-07; CU-05, CU-06).
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db.js';
import { ApiError } from '../http/errors.js';
import type { InstitutionScope } from '../scoping/index.js';
import { type CardInput, cardError, type NewDeck } from './validation.js';

type Actor = { userId: number; scope: InstitutionScope };
type Option = { optionId: number; text: string; isCorrect: boolean };

export type Card = {
  cardId: number;
  unitId: number | null;
  type: CardInput['type'];
  front: string;
  back: string;
  version: number;
  updatedAt: string;
  options: Option[];
};

export type Deck = {
  deckId: number;
  subjectId: number;
  name: string;
  description: string | null;
  visibility: NewDeck['visibility'];
  createdAt: string;
  updatedAt: string;
  /** Active cards only. */
  cards: Card[];
};

const invalid = (...errors: [string, string][]) =>
  new ApiError(400, 'VALIDATION', 'Revisa los datos marcados.', Object.fromEntries(errors));
async function loadDeck(client: PoolClient, deckId: number): Promise<Deck> {
  // to_jsonb gives the same naive ISO text as /sync/pull.
  const { rows } = await client.query<Omit<Deck, 'cards'>>(
    `SELECT deck_id AS "deckId", subject_id AS "subjectId", name, description, visibility,
            to_jsonb(created_at) AS "createdAt", to_jsonb(updated_at) AS "updatedAt"
       FROM deck WHERE deck_id = $1`,
    [deckId],
  );
  const { rows: cards } = await client.query<Card>(
    `SELECT c.card_id AS "cardId", c.unit_id AS "unitId", c.type, c.front, c.back, c.version,
            to_jsonb(c.updated_at) AS "updatedAt",
            COALESCE((SELECT jsonb_agg(jsonb_build_object('optionId', o.option_id, 'text', o.text, 'isCorrect', o.is_correct)
                                       ORDER BY o.option_id)
                        FROM card_option o WHERE o.card_id = c.card_id), '[]') AS options
       FROM card c WHERE c.deck_id = $1 AND c.is_active ORDER BY c.card_id`,
    [deckId],
  );
  return { ...rows[0], cards };
}

/** Subjects where the caller teaches or is enrolled (the same sections /sync/pull sends). */
async function assertSubjectAccess(client: PoolClient, { userId, scope }: Actor, subjectId: number) {
  const { rowCount } = await client.query(
    `SELECT 1 FROM section s JOIN subject su USING (subject_id) JOIN area a USING (area_id)
      WHERE s.subject_id = $1 AND a.institution_id = $2
        AND ((s.teacher_id = $3 AND $4) OR EXISTS (
          SELECT 1 FROM enrollment e WHERE e.section_id = s.section_id AND e.student_id = $3 AND e.status = 'active'))
      LIMIT 1`,
    [subjectId, scope.institutionId, userId, scope.roles.includes('teacher')],
  );
  if (!rowCount) throw invalid(['subjectId', 'Elige una materia de tus secciones en esta institución.']);
}

async function assertUnits(client: PoolClient, subjectId: number, cards: CardInput[]) {
  const { rows } = await client.query<{ unit_id: number }>('SELECT unit_id FROM unit WHERE subject_id = $1', [subjectId]);
  const units = new Set(rows.map((r) => r.unit_id));
  const errors = cards.flatMap((c, i) =>
    c.unitId === null || units.has(c.unitId) ? [] : [cardError(i, 'unitId', 'la unidad no es de la materia del mazo.')],
  );
  if (errors.length) throw invalid(...errors);
}

async function insertOptions(client: PoolClient, options: { cardId: number; text: string; isCorrect: boolean }[]) {
  await client.query(
    `INSERT INTO card_option (card_id, text, is_correct)
     SELECT card_id, text, is_correct FROM unnest($1::int[], $2::text[], $3::boolean[])
       WITH ORDINALITY AS x(card_id, text, is_correct, n) ORDER BY n`,
    [options.map((o) => o.cardId), options.map((o) => o.text), options.map((o) => o.isCorrect)],
  );
}

/** Inserts the cards in order, with their options and the author's "Nueva" state (CU-05 step 7). */
async function insertCards(client: PoolClient, authorId: number, deckId: number, cards: CardInput[]) {
  if (!cards.length) return;
  const { rows } = await client.query<{ card_id: number }>(
    `INSERT INTO card (deck_id, unit_id, type, front, back)
     SELECT $1, unit_id, type, front, back FROM unnest($2::int[], $3::text[], $4::text[], $5::text[])
       WITH ORDINALITY AS x(unit_id, type, front, back, n) ORDER BY n
     RETURNING card_id`,
    [deckId, cards.map((c) => c.unitId), cards.map((c) => c.type), cards.map((c) => c.front), cards.map((c) => c.back)],
  );
  const cardIds = rows.map((r) => r.card_id).sort((a, b) => a - b);
  await insertOptions(client, cards.flatMap((c, i) => c.options.map((o) => ({ cardId: cardIds[i], ...o }))));
  await client.query('INSERT INTO card_state (student_id, card_id) SELECT $1, unnest($2::int[])', [authorId, cardIds]);
}

export function createDecksService(pool: Pool) {
  return {
    create: (actor: Actor, input: NewDeck): Promise<Deck> =>
      withTransaction(pool, async (client) => {
        await assertSubjectAccess(client, actor, input.subjectId);
        await assertUnits(client, input.subjectId, input.cards);
        const { rows } = await client.query<{ deck_id: number }>(
          `INSERT INTO deck (author_id, subject_id, name, description, visibility) VALUES ($1, $2, $3, $4, $5)
           RETURNING deck_id`,
          [actor.userId, input.subjectId, input.name, input.description ?? null, input.visibility],
        );
        await insertCards(client, actor.userId, rows[0].deck_id, input.cards);
        return loadDeck(client, rows[0].deck_id);
      }),
  };
}
