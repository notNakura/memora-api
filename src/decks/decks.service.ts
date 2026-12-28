// Create, edit and delete decks and cards (RF-05, RF-07, RF-31; CU-05, CU-06, CU-22). Only the author writes, and
// an edit never touches the card_state or review_log of existing cards: students keep their progress.
import type { Pool, PoolClient } from 'pg';
import { audit } from '../audit/audit.js';
import { withTransaction } from '../db.js';
import { ApiError } from '../http/errors.js';
import type { InstitutionScope } from '../scoping/index.js';
import { type CardInput, cardError, type DeckPatch, type NewDeck } from './validation.js';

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
/** Same answer for a missing deck, another author's deck and a deck of another institution. */
const deckNotFound = () => new ApiError(404, 'DECK_NOT_FOUND', 'No encontramos ese mazo entre los tuyos.');

/** What an edit can change, to tell whether a card really changed. */
const contentOf = (c: Omit<CardInput, 'cardId'>) =>
  JSON.stringify([c.type, c.unitId, c.front, c.back, c.options.map((o) => [o.text, o.isCorrect])]);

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

/**
 * Past answers and challenges point to option_id, so options are corrected in place: the same text keeps its id,
 * the rest are paired (correct with correct) and only the surplus is deleted, if nobody could have chosen it.
 */
async function replaceOptions(client: PoolClient, index: number, current: Card, next: CardInput['options']) {
  const correctFirst = (a: { isCorrect: boolean }, b: { isCorrect: boolean }) => Number(b.isCorrect) - Number(a.isCorrect);
  const sameText = (list: { text: string }[], text: string) => list.some((o) => o.text === text);
  const free = current.options.filter((o) => !sameText(next, o.text)).sort(correctFirst);
  const incoming = next.filter((o) => !sameText(current.options, o.text)).sort(correctFirst);
  const kept = current.options.flatMap(({ optionId, text }) => {
    const match = next.find((o) => o.text === text);
    return match ? [{ optionId, ...match }] : [];
  });
  const corrected = incoming.slice(0, free.length).map((o, i) => ({ optionId: free[i].optionId, ...o }));
  for (const o of [...kept, ...corrected]) {
    await client.query('UPDATE card_option SET text = $2, is_correct = $3 WHERE option_id = $1', [
      o.optionId,
      o.text,
      o.isCorrect,
    ]);
  }
  await insertOptions(client, incoming.slice(free.length).map((o) => ({ cardId: current.cardId, ...o })));

  const surplus = free.slice(incoming.length).map((o) => o.optionId);
  if (!surplus.length) return;
  const used = await client.query(
    'SELECT 1 FROM question WHERE card_id = $1 UNION ALL SELECT 1 FROM challenge_card WHERE card_id = $1 LIMIT 1',
    [current.cardId],
  );
  if (used.rowCount) {
    const message = 'ya se usó en una evaluación o un reto: puedes corregir sus opciones, pero no quitarlas.';
    throw invalid(cardError(index, 'options', message));
  }
  await client.query('DELETE FROM card_option WHERE option_id = ANY($1)', [surplus]);
}

async function updateCards(client: PoolClient, deck: Deck, cards: CardInput[]) {
  const current = new Map(deck.cards.map((c) => [c.cardId, c]));
  for (const [index, card] of cards.entries()) {
    if (card.cardId === undefined) continue;
    const before = current.get(card.cardId);
    if (!before) throw invalid(cardError(index, 'cardId', 'ya no está en el mazo.'));
    if (contentOf(before) === contentOf(card)) continue;
    await client.query(
      `UPDATE card SET type = $2, unit_id = $3, front = $4, back = $5, version = version + 1, updated_at = LOCALTIMESTAMP
        WHERE card_id = $1`,
      [card.cardId, card.type, card.unitId, card.front, card.back],
    );
    await replaceOptions(client, index, before, card.options);
  }
}

async function deactivateCards(client: PoolClient, { userId, scope }: Actor, deckId: number, cardIds: number[]) {
  const { rows } = await client.query<{ card_id: number }>(
    `UPDATE card SET is_active = FALSE, version = version + 1, updated_at = LOCALTIMESTAMP
      WHERE deck_id = $1 AND card_id = ANY($2) AND is_active RETURNING card_id`,
    [deckId, cardIds],
  );
  if (rows.length !== new Set(cardIds).size) {
    throw invalid(['deletedCardIds', 'Alguna de las tarjetas por eliminar ya no está en el mazo.']);
  }
  const left = await client.query('SELECT 1 FROM card WHERE deck_id = $1 AND is_active LIMIT 1', [deckId]);
  if (!left.rowCount) {
    throw invalid(['deletedCardIds', 'El mazo debe tener al menos una tarjeta. Si ya no lo necesitas, elimínalo.']);
  }
  for (const { card_id } of rows) {
    await audit(client, {
      userId,
      institutionId: scope.institutionId,
      action: 'card_deleted',
      tableName: 'card',
      recordId: card_id,
      oldValue: { isActive: true },
      newValue: { isActive: false, deckId },
    });
  }
}

export function createDecksService(pool: Pool) {
  /** The caller's own deck in the active institution, locked so concurrent edits run one after the other. */
  async function lockOwnDeck(client: PoolClient, { userId, scope }: Actor, deckId: number) {
    const { rowCount } = await client.query(
      `SELECT 1 FROM deck d JOIN subject su ON su.subject_id = d.subject_id JOIN area a ON a.area_id = su.area_id
        WHERE d.deck_id = $1 AND d.author_id = $2 AND a.institution_id = $3 AND NOT d.is_deleted
        FOR UPDATE OF d`,
      [deckId, userId, scope.institutionId],
    );
    if (!rowCount) throw deckNotFound();
    return loadDeck(client, deckId);
  }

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

    /** One atomic save of the form: deck data, changed and new cards, and deleted cards. */
    update: (actor: Actor, deckId: number, patch: DeckPatch): Promise<Deck> =>
      withTransaction(pool, async (client) => {
        const deck = await lockOwnDeck(client, actor, deckId);
        await assertUnits(client, deck.subjectId, patch.cards);
        await client.query(
          `UPDATE deck SET name = $2, description = $3, visibility = $4, updated_at = LOCALTIMESTAMP WHERE deck_id = $1`,
          [
            deckId,
            patch.name ?? deck.name,
            patch.description === undefined ? deck.description : patch.description,
            patch.visibility ?? deck.visibility,
          ],
        );
        await updateCards(client, deck, patch.cards);
        await insertCards(client, actor.userId, deckId, patch.cards.filter((c) => c.cardId === undefined));
        if (patch.deletedCardIds.length) await deactivateCards(client, actor, deckId, patch.deletedCardIds);
        return loadDeck(client, deckId);
      }),

    remove: (actor: Actor, deckId: number): Promise<void> =>
      withTransaction(pool, async (client) => {
        const deck = await lockOwnDeck(client, actor, deckId);
        await client.query('UPDATE deck SET is_deleted = TRUE, updated_at = LOCALTIMESTAMP WHERE deck_id = $1', [deckId]);
        await audit(client, {
          userId: actor.userId,
          institutionId: actor.scope.institutionId,
          action: 'deck_deleted',
          tableName: 'deck',
          recordId: deckId,
          oldValue: { isDeleted: false },
          // The administrators read the audit log: a private deck keeps its name out of it.
          newValue: { isDeleted: true, ...(deck.visibility !== 'private' && { name: deck.name }) },
        });
      }),
  };
}
