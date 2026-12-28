// Review of the questions (screen 31, CU-12 step 8, RF-40), also once published until it opens. The card is
// never touched: the wording belongs to the question.
import type { Pool, PoolClient } from 'pg';
import { audit } from '../audit/audit.js';
import { withTransaction } from '../db.js';
import { completeDeckOptions, isAnswerable } from '../decks/options.js';
import { ApiError } from '../http/errors.js';
import type { Actor } from '../teacher/teacher.service.js';
import {
  type Assessment,
  type AssessmentSummary,
  findAssessment,
  isDeckAssigned,
  loadAssessment,
  lockAssessment,
  lockAssignedDeck,
} from './access.js';
import { assertNotClosed, assertNotOpened, deckNotAssigned, hasAttempts, insertQuestions, invalid } from './assessments.service.js';
import { MAX_QUESTIONS } from './validation.js';

export type AvailableCard = { cardId: number; unitId: number | null; front: string; back: string };

const questionNotFound = () => new ApiError(404, 'QUESTION_NOT_FOUND', 'Esa pregunta ya no está en la evaluación.');

/** $1 = assessment. Cards of its deck that can be a question and are not one yet. */
const AVAILABLE = `
  SELECT c.card_id AS "cardId", c.unit_id AS "unitId", c.front, c.back
    FROM assessment a JOIN card c ON c.deck_id = a.deck_id LEFT JOIN unit u ON u.unit_id = c.unit_id
   WHERE a.assessment_id = $1 AND ${isAnswerable('c')}
     AND NOT EXISTS (SELECT 1 FROM question q WHERE q.assessment_id = a.assessment_id AND q.card_id = c.card_id)`;

const questionIds = async (client: PoolClient, assessmentId: number) => {
  const { rows } = await client.query<{ question_id: number }>(
    'SELECT question_id FROM question WHERE assessment_id = $1 ORDER BY position',
    [assessmentId],
  );
  return rows.map((r) => r.question_id);
};

/** Numbers the questions 1, 2, 3… in this order. Moved out of the way first: a position cannot be repeated. */
async function renumber(client: PoolClient, assessmentId: number, order: number[]) {
  await client.query('UPDATE question SET position = position + 10000 WHERE assessment_id = $1', [assessmentId]);
  await client.query(
    `UPDATE question q SET position = x.n FROM unnest($2::int[]) WITH ORDINALITY AS x(question_id, n)
      WHERE q.assessment_id = $1 AND q.question_id = x.question_id`,
    [assessmentId, order],
  );
}

/** What the audit log keeps when the assessment is already published. */
type Change = { oldValue?: object; newValue?: object };

export function createQuestionsService(pool: Pool) {
  /** Runs `change` over a locked assessment whose questions can still change, and returns how it ends up. */
  const edit = (
    actor: Actor,
    assessmentId: number,
    change: (client: PoolClient, assessment: AssessmentSummary) => Promise<Change>,
    prepare?: (client: PoolClient) => Promise<void>,
  ): Promise<Assessment> =>
    withTransaction(pool, async (client) => {
      await prepare?.(client);
      const assessment = await lockAssessment(client, actor, assessmentId);
      assertNotClosed(assessment);
      if (assessment.hasAttempts) throw hasAttempts();
      assertNotOpened(assessment);
      const values = await change(client, assessment);
      if (assessment.status === 'published') {
        await audit(client, {
          userId: actor.userId,
          institutionId: actor.institutionId,
          action: 'assessment_questions_changed',
          tableName: 'assessment',
          recordId: assessmentId,
          ...values,
        });
      }
      return loadAssessment(client, actor, assessmentId);
    });

  return {
    async available(actor: Actor, assessmentId: number): Promise<AvailableCard[]> {
      // The cards of a deck that left the section, or that its author made private, are no longer the teacher's to read.
      const { sectionId, deckId } = await findAssessment(pool, actor, assessmentId);
      if (!(await isDeckAssigned(pool, actor, sectionId, deckId))) throw deckNotAssigned();
      const { rows } = await pool.query<AvailableCard>(`${AVAILABLE} ORDER BY u.number NULLS LAST, c.card_id`, [assessmentId]);
      return rows;
    },

    /** At the end, in the order they were sent. */
    add: (actor: Actor, assessmentId: number, cardIds: number[]) =>
      edit(
        actor,
        assessmentId,
        async (client, { questionCount }) => {
          if (questionCount + cardIds.length > MAX_QUESTIONS) {
            throw invalid('cardIds', `Una evaluación puede tener hasta ${MAX_QUESTIONS} preguntas.`);
          }
          const { rowCount } = await client.query(`${AVAILABLE} AND c.card_id = ANY($2)`, [assessmentId, cardIds]);
          if (rowCount !== cardIds.length) {
            const message = 'Alguna de estas tarjetas ya está en la evaluación o no puede ser una pregunta. Actualiza la lista.';
            throw invalid('cardIds', message);
          }
          await insertQuestions(client, assessmentId, cardIds, questionCount);
          return { newValue: { addedCardIds: cardIds } };
        },
        // The deck is locked before the assessment, as everywhere.
        async (client) => {
          const { sectionId, deckId } = await findAssessment(client, actor, assessmentId);
          if (!(await lockAssignedDeck(client, actor, sectionId, deckId))) throw deckNotAssigned();
          await completeDeckOptions(client, deckId);
        },
      ),

    /** `prompt` null, or the same text of the card, goes back to the wording of the card. */
    rewrite: (actor: Actor, assessmentId: number, questionId: number, prompt: string | null) =>
      edit(actor, assessmentId, async (client) => {
        const { rows } = await client.query<{ before: string | null; after: string | null }>(
          `UPDATE question q SET prompt_override = NULLIF($3::text, c.front)
             FROM question old JOIN card c ON c.card_id = old.card_id
            WHERE old.question_id = $1 AND old.assessment_id = $2 AND q.question_id = old.question_id
           RETURNING old.prompt_override AS before, q.prompt_override AS after`,
          [questionId, assessmentId, prompt],
        );
        if (!rows[0]) throw questionNotFound();
        return { oldValue: { questionId, prompt: rows[0].before }, newValue: { questionId, prompt: rows[0].after } };
      }),

    remove: (actor: Actor, assessmentId: number, questionId: number) =>
      edit(actor, assessmentId, async (client, { status }) => {
        const { rows } = await client.query<{ card_id: number }>(
          'DELETE FROM question WHERE question_id = $1 AND assessment_id = $2 RETURNING card_id',
          [questionId, assessmentId],
        );
        if (!rows[0]) throw questionNotFound();
        const left = await questionIds(client, assessmentId);
        if (!left.length && status === 'published') {
          throw new ApiError(409, 'LAST_QUESTION', 'Una evaluación publicada necesita al menos una pregunta.');
        }
        await renumber(client, assessmentId, left);
        return { oldValue: { removedCardId: rows[0].card_id } };
      }),

    /** `order` has every question once. */
    reorder: (actor: Actor, assessmentId: number, order: number[]) =>
      edit(actor, assessmentId, async (client) => {
        const current = await questionIds(client, assessmentId);
        if (order.length !== current.length || !order.every((id) => current.includes(id))) {
          throw invalid('questionIds', 'Las preguntas cambiaron mientras las ordenabas. Actualiza la lista.');
        }
        await renumber(client, assessmentId, order);
        return { oldValue: { questionIds: current }, newValue: { questionIds: order } };
      }),
  };
}
