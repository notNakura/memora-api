// The teacher's assessments (CU-12, CU-25, RF-18, RF-41): one question per card of a deck assigned to the section.
import { randomInt } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { audit } from '../audit/audit.js';
import { withTransaction } from '../db.js';
import { completeDeckOptions, isAnswerable } from '../decks/options.js';
import { ApiError } from '../http/errors.js';
import { type Actor, teacherSection } from '../teacher/teacher.service.js';
import { type Assessment, type AssessmentSummary, loadAssessment, lockAssessment, lockAssignedDeck, SUMMARY } from './access.js';
import {
  type AssessmentPatch,
  CLOSE_IN_THE_PAST,
  CLOSES_BEFORE_OPENING,
  closesAfterOpening,
  isPast,
  type NewAssessment,
  timeOf,
} from './validation.js';

export const invalid = (field: string, message: string) =>
  new ApiError(400, 'VALIDATION', 'Revisa los datos marcados.', { [field]: message });
export const notDraft = () => new ApiError(409, 'ASSESSMENT_NOT_DRAFT', 'Esta evaluación ya se publicó. Actualiza la lista.');
export const deckNotAssigned = () =>
  new ApiError(409, 'DECK_NOT_ASSIGNED', 'El mazo de esta evaluación ya no está asignado a la sección.');

/** A closed assessment is reopened before it is edited, so the audit log tells it. */
export function assertNotClosed({ phase }: AssessmentSummary) {
  if (phase === 'closed') throw new ApiError(409, 'ASSESSMENT_CLOSED', 'Esta evaluación ya cerró. Reábrela para cambiarla.');
}
export const hasAttempts = () =>
  new ApiError(
    409,
    'ASSESSMENT_HAS_ATTEMPTS',
    'Ya hay estudiantes que la presentaron: no se pueden cambiar las preguntas, el dominio mínimo ni los efectos.',
  );
/** From then on somebody may be answering without connection, and the server does not know it yet. */
const opened = (message: string) => new ApiError(409, 'ASSESSMENT_OPENED', message);
export function assertNotOpened({ phase }: AssessmentSummary) {
  if (phase === 'open') throw opened('Esta evaluación ya abrió: sus preguntas no se pueden cambiar.');
}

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
} as const satisfies Record<keyof AssessmentPatch, string>;
type Field = keyof typeof COLUMNS;
/** What decides the result of an attempt: it is the same for everyone. */
const RESULT_FIELDS: Field[] = ['minMastery', 'updatesCards', 'createsPlan', 'allowsRetake', 'showGrade'];
/** The rules an attempt made without connection is graded with: they stay as the student saw them when it opened. */
const FIXED_ON_OPENING: Field[] = RESULT_FIELDS.filter((f) => f !== 'showGrade');

/** Columns and values of the fields that were sent. */
function columnsOf(input: AssessmentPatch) {
  const sent = (Object.keys(COLUMNS) as Field[]).filter((f) => input[f] !== undefined);
  return {
    columns: sent.map((f) => COLUMNS[f]),
    values: sent.map((f) => (f === 'minMastery' ? input.minMastery! / 100 : input[f])),
  };
}

/** The sent fields that really change, with their value before and after. */
function changesOf(before: AssessmentSummary, patch: AssessmentPatch) {
  const isDate = (f: Field) => f === 'opensAt' || f === 'closesAt';
  const value = (f: Field, v: unknown) => (isDate(f) && typeof v === 'string' ? timeOf(v) : v);
  const changed = (Object.keys(COLUMNS) as Field[]).filter(
    (f) => patch[f] !== undefined && value(f, patch[f]) !== value(f, before[f]),
  );
  const pick = (from: AssessmentPatch) => Object.fromEntries(changed.map((f) => [f, from[f]]));
  return { changed, oldValue: pick(before), newValue: pick(patch) };
}

/** The students already have its dates: they cannot be missing, nor close it behind their back. */
function assertPublishedDates(changed: Field[], { opensAt, closesAt }: AssessmentPatch) {
  if (opensAt === null) throw invalid('opensAt', 'Fija la fecha de apertura.');
  if (closesAt === null) throw invalid('closesAt', 'Fija la fecha de cierre.');
  if (changed.includes('closesAt') && isPast(closesAt!)) throw invalid('closesAt', CLOSE_IN_THE_PAST);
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
export async function answerableCards(client: PoolClient, deckId: number) {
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
    /** Newest first. Of every current section of the teacher, or of one; or only of the archived ones, for their grades. */
    async list(actor: Actor, sectionId?: number, archived = false): Promise<AssessmentSummary[]> {
      if (sectionId && !archived) await teacherSection(pool, actor.institutionId, actor.userId, sectionId);
      const { rows } = await pool.query<AssessmentSummary>(
        `${SUMMARY} AND s.is_archived = $4 AND ($3::int IS NULL OR a.section_id = $3) ORDER BY a.assessment_id DESC`,
        [actor.userId, actor.institutionId, sectionId ?? null, archived],
      );
      return rows;
    },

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

    update: (actor: Actor, assessmentId: number, patch: AssessmentPatch): Promise<Assessment> =>
      withTransaction(pool, async (client) => {
        const before = await lockAssessment(client, actor, assessmentId);
        assertNotClosed(before);
        const { changed, oldValue, newValue } = changesOf(before, patch);
        if (before.hasAttempts && changed.some((f) => RESULT_FIELDS.includes(f))) throw hasAttempts();
        if (before.phase === 'open' && changed.includes('opensAt')) {
          throw opened('Esta evaluación ya abrió: su fecha de apertura no se puede cambiar.');
        }
        if (before.phase === 'open' && changed.some((f) => FIXED_ON_OPENING.includes(f))) {
          throw opened(
            'Esta evaluación ya abrió: no se pueden cambiar el dominio mínimo, el plan de refuerzo, el segundo intento ni si actualiza las tarjetas.',
          );
        }
        if (before.status === 'published') assertPublishedDates(changed, patch);
        if (!closesAfterOpening({ ...before, ...patch })) throw invalid('closesAt', CLOSES_BEFORE_OPENING);
        const { columns, values } = columnsOf(patch);
        await client.query(
          `UPDATE assessment SET ${columns.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE assessment_id = $1`,
          [assessmentId, ...values],
        );
        if (before.status === 'published' && changed.length) {
          await audit(client, {
            userId: actor.userId,
            institutionId: actor.institutionId,
            action: 'assessment_updated',
            tableName: 'assessment',
            recordId: assessmentId,
            oldValue,
            newValue,
          });
        }
        return loadAssessment(client, actor, assessmentId);
      }),

    /** Only a draft: a published one belongs to the students' history. */
    remove: (actor: Actor, assessmentId: number): Promise<void> =>
      withTransaction(pool, async (client) => {
        const { status } = await lockAssessment(client, actor, assessmentId);
        if (status !== 'draft') throw notDraft();
        await client.query('DELETE FROM assessment WHERE assessment_id = $1', [assessmentId]);
      }),
  };
}
