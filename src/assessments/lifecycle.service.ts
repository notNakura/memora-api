// Publishing, closing and reopening an assessment (CU-12 step 9, CU-25, RF-41). Every step leaves its audit row.
import type { Pool, PoolClient } from 'pg';
import { audit } from '../audit/audit.js';
import { withTransaction } from '../db.js';
import { completeDeckOptions } from '../decks/options.js';
import { ApiError } from '../http/errors.js';
import { notifyPublished } from '../notices/notices.js';
import type { Actor } from '../teacher/teacher.service.js';
import { type Assessment, findAssessment, loadAssessment, lockAssessment, lockAssignedDeck, UTC_NOW } from './access.js';
import { deckNotAssigned, invalid, notDraft } from './assessments.service.js';
import { CLOSE_IN_THE_PAST, isPast } from './validation.js';

/** What a draft still needs before the students see it, by field. */
function missing({ questions, closesAt }: Assessment): Record<string, string> {
  const unusable = questions.filter((q) => !q.isUsable).map((q) => q.position);
  const fields: Record<string, string> = {};
  if (!questions.length) fields.questions = 'Agrega al menos una pregunta.';
  if (unusable.length) {
    fields.questions = `Quita las preguntas que ya no se pueden usar porque su tarjeta cambió: ${unusable.join(', ')}.`;
  }
  if (!closesAt) fields.closesAt = 'Fija la fecha de cierre.';
  else if (isPast(closesAt)) fields.closesAt = CLOSE_IN_THE_PAST;
  return fields;
}

export function createLifecycleService(pool: Pool) {
  /** Saves the new status and dates (`set`), and records what changed. */
  async function move(client: PoolClient, actor: Actor, before: Assessment, action: string, set: string, params: unknown[] = []) {
    await client.query(`UPDATE assessment SET ${set} WHERE assessment_id = $1`, [before.assessmentId, ...params]);
    const after = await loadAssessment(client, actor, before.assessmentId);
    const datesOf = ({ status, opensAt, closesAt }: Assessment) => ({ status, opensAt, closesAt });
    await audit(client, {
      userId: actor.userId,
      institutionId: actor.institutionId,
      action,
      tableName: 'assessment',
      recordId: before.assessmentId,
      oldValue: datesOf(before),
      newValue: { ...datesOf(after), title: after.title, sectionId: after.sectionId },
    });
    return after;
  }

  const lockWithQuestions = async (client: PoolClient, actor: Actor, assessmentId: number) => {
    await lockAssessment(client, actor, assessmentId);
    return loadAssessment(client, actor, assessmentId);
  };

  return {
    /** Without an opening date it opens now. The students of the section are told. */
    publish: (actor: Actor, assessmentId: number): Promise<Assessment> =>
      withTransaction(pool, async (client) => {
        const { sectionId, deckId } = await findAssessment(client, actor, assessmentId);
        const assigned = await lockAssignedDeck(client, actor, sectionId, deckId);
        if (assigned) await completeDeckOptions(client, deckId);
        const before = await lockWithQuestions(client, actor, assessmentId);
        if (before.status !== 'draft') throw notDraft();
        if (!assigned) throw deckNotAssigned();
        const fields = missing(before);
        if (Object.keys(fields).length) {
          throw new ApiError(409, 'ASSESSMENT_NOT_READY', 'Falta algo para publicar esta evaluación.', fields);
        }
        const set = `status = 'published', opens_at = COALESCE(opens_at, ${UTC_NOW})`;
        const after = await move(client, actor, before, 'assessment_published', set);
        await notifyPublished(client, after);
        return after;
      }),

    /**
     * The closing date becomes this moment: /sync/push accepts the attempts started before it, even if they arrive later.
     * One that had not opened yet is left with an empty period (closing must follow opening).
     */
    close: (actor: Actor, assessmentId: number): Promise<Assessment> =>
      withTransaction(pool, async (client) => {
        const before = await lockWithQuestions(client, actor, assessmentId);
        if (before.status !== 'published') {
          throw new ApiError(409, 'ASSESSMENT_NOT_PUBLISHED', 'Solo se cierra una evaluación publicada. Actualiza la lista.');
        }
        const closing = `LEAST(closes_at, ${UTC_NOW})`;
        const set = `status = 'closed', closes_at = ${closing}, opens_at = LEAST(opens_at, ${closing} - INTERVAL '1 second')`;
        return move(client, actor, before, 'assessment_closed', set);
      }),

    /** Closed by the teacher or by its date. It needs the new closing date. */
    reopen: (actor: Actor, assessmentId: number, closesAt: string): Promise<Assessment> =>
      withTransaction(pool, async (client) => {
        const before = await lockWithQuestions(client, actor, assessmentId);
        if (before.phase !== 'closed') {
          throw new ApiError(409, 'ASSESSMENT_NOT_CLOSED', 'Solo se reabre una evaluación cerrada. Actualiza la lista.');
        }
        if (isPast(closesAt)) throw invalid('closesAt', CLOSE_IN_THE_PAST);
        return move(client, actor, before, 'assessment_reopened', `status = 'published', closes_at = $2`, [closesAt]);
      }),
  };
}
