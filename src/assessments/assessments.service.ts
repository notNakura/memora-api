// The teacher's assessments (CU-12, RF-18): a draft with one question per card of a deck assigned to the section.
import { randomInt } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db.js';
import { completeDeckOptions, isAnswerable } from '../decks/options.js';
import { ApiError } from '../http/errors.js';
import { type Actor, teacherSection } from '../teacher/teacher.service.js';
import { type Assessment, loadAssessment, lockAssignedDeck } from './access.js';
import type { NewAssessment } from './validation.js';

export const invalid = (field: string, message: string) =>
  new ApiError(400, 'VALIDATION', 'Revisa los datos marcados.', { [field]: message });

/** API field -> column. */
const COLUMNS = {
  title: 'title',
  minMastery: 'min_mastery',
  totalTimeMin: 'total_time_min',
  timePerQuestionSec: 'time_per_question_sec',
  opensAt: 'opens_at',
  closesAt: 'closes_at',
  updatesCards: 'updates_cards',
  createsPlan: 'creates_plan',
  allowsRetake: 'allows_retake',
  showGrade: 'show_grade',
} as const satisfies Partial<Record<keyof NewAssessment, string>>;
type Field = keyof typeof COLUMNS;

/** Columns and values of the fields that were sent. */
function columnsOf(input: Partial<NewAssessment>) {
  const sent = (Object.keys(COLUMNS) as Field[]).filter((f) => input[f] !== undefined);
  return {
    columns: sent.map((f) => COLUMNS[f]),
    values: sent.map((f) => (f === 'minMastery' ? input.minMastery! / 100 : input[f])),
  };
}

function shuffle<T>(list: T[]): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** `count` random cards taking one of each unit in turn, returned in the order they came. */
export function spreadByUnit<T extends { unitId: number | null }>(cards: T[], count: number): T[] {
  const byUnit = new Map<number | null, T[]>();
  for (const card of shuffle(cards)) byUnit.set(card.unitId, [...(byUnit.get(card.unitId) ?? []), card]);
  const units = shuffle([...byUnit.values()]);
  const chosen = new Set<T>();
  while (chosen.size < Math.min(count, cards.length)) {
    for (const unit of units) {
      const card = chosen.size < count && unit.pop();
      if (card) chosen.add(card);
    }
  }
  return cards.filter((c) => chosen.has(c));
}

/** Cards of the deck that can be a question, by unit. */
async function answerableCards(client: PoolClient, deckId: number) {
  const { rows } = await client.query<{ cardId: number; unitId: number | null }>(
    `SELECT c.card_id AS "cardId", c.unit_id AS "unitId" FROM card c LEFT JOIN unit u ON u.unit_id = c.unit_id
      WHERE c.deck_id = $1 AND ${isAnswerable('c')} ORDER BY u.number NULLS LAST, c.card_id`,
    [deckId],
  );
  return rows;
}

/** Adds the questions after `last`, in the given order. */
export async function insertQuestions(client: PoolClient, assessmentId: number, cardIds: number[], last = 0) {
  await client.query(
    `INSERT INTO question (assessment_id, card_id, position)
     SELECT $1, card_id, $3 + n FROM unnest($2::int[]) WITH ORDINALITY AS x(card_id, n)`,
    [assessmentId, cardIds, last],
  );
}

/** `adjusted` tells that the deck did not have as many cards as the questions asked for (CU-12 3a). */
export type Created = { assessment: Assessment; adjusted: { requested: number; created: number } | null };

export function createAssessmentsService(pool: Pool) {
  return {
    detail: (actor: Actor, assessmentId: number) => loadAssessment(pool, actor, assessmentId),

    create: (actor: Actor, { sectionId, deckId, questionCount, ...form }: NewAssessment): Promise<Created> =>
      withTransaction(pool, async (client) => {
        await teacherSection(client, actor.institutionId, actor.userId, sectionId);
        if (!(await lockAssignedDeck(client, actor, sectionId, deckId))) {
          throw invalid('deckId', 'Elige un mazo asignado a esta sección.');
        }
        await completeDeckOptions(client, deckId);
        const cards = spreadByUnit(await answerableCards(client, deckId), questionCount);
        if (!cards.length) {
          throw invalid('deckId', 'Ninguna tarjeta de este mazo puede tener cuatro opciones distintas. Agrega más tarjetas.');
        }
        const { columns, values } = columnsOf(form);
        const { rows } = await client.query<{ assessment_id: number }>(
          `INSERT INTO assessment (type, section_id, deck_id, ${columns.join(', ')})
           VALUES ('teacher', $1, $2, ${columns.map((_, i) => `$${i + 3}`).join(', ')}) RETURNING assessment_id`,
          [sectionId, deckId, ...values],
        );
        const assessmentId = rows[0].assessment_id;
        await insertQuestions(client, assessmentId, cards.map((c) => c.cardId));
        return {
          assessment: await loadAssessment(client, actor, assessmentId),
          adjusted: cards.length < questionCount ? { requested: questionCount, created: cards.length } : null,
        };
      }),
  };
}
