// People, sections and a deck for the assessment suites. Sample data: María (2) teaches Sección 1 (section 1) of SI3
// (subject 1, units 1-3), where Luis (3) and Carla (4) study; Ricardo (8) is waiting and Daniela (9) is invited.
import request from 'supertest';
import { expect } from 'vitest';
import { createTokenService } from '../../src/auth/tokens.js';
import { createTestContext, signUpComplete } from '../helpers.js';

export type Row = Record<string, any>;
type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

export const ASSESSMENTS = '/institutions/1/assessments';
/** A moment some hours from now, as the phone sends it. */
export const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
/** The same moment as the API returns it. */
export const stored = (iso: string) => expect.stringMatching(new RegExp(`^${iso.slice(0, 19)}`));

export async function setupAssessments() {
  const ctx = await createTestContext();
  const tokenOf = async (userId: number) => {
    const { rows } = await ctx.pool.query('SELECT password_hash FROM app_user WHERE user_id = $1', [userId]);
    const tokens = createTokenService(ctx.config.jwtSecret, { access: '15m', refresh: '30d' });
    return (await tokens.issue(userId, rows[0].password_hash ?? '')).accessToken;
  };
  const [maria, luis, carla, ricardo] = await Promise.all([2, 3, 4, 8].map(tokenOf));
  /** Teacher of Sección 2 (section 2) of the same subject. */
  const colleague = await signUpComplete(ctx);
  /** Teacher in institution 2, with a section (3) there. */
  const outsider = await signUpComplete(ctx);
  await ctx.pool.query(
    `INSERT INTO membership (user_id, institution_id, role) VALUES (${colleague.id}, 1, 'teacher'), (${outsider.id}, 2, 'teacher');
     INSERT INTO section (subject_id, term_id, teacher_id, name, join_code) VALUES (1, 1, ${colleague.id}, 'Sección 2', 'SK3B27');
     INSERT INTO academic_term (institution_id, name, starts_on, ends_on) VALUES (2, '2026-II', '2026-09-14', '2027-01-29');
     INSERT INTO subject (area_id, code, name) VALUES (3, 'ING1', 'Inglés 1');
     INSERT INTO section (subject_id, term_id, teacher_id, name, join_code) VALUES (3, 2, ${outsider.id}, 'Nivel 1', 'SK3C28');`,
  );

  const send = (method: Method, path: string, token: string, body?: object) =>
    request(ctx.app)[method](path).set('Authorization', `Bearer ${token}`).send(body);
  const query = async (sql: string, params: unknown[] = []) => (await ctx.pool.query(sql, params)).rows as Row[];
  const pull = async (token: string) => (await send('get', '/sync/pull', token)).body.tables as Record<string, Row[]>;

  /** A deck of María assigned to Sección 1, with `perUnit[i]` cards in unit i + 1 and one card to put in order. */
  const createDeck = async (perUnit = [4, 4, 4], assign = true) => {
    const cards = perUnit.flatMap((n, unit) =>
      Array.from({ length: n }, (_, i) => ({ type: 'basic', front: `Pregunta ${unit + 1}.${i}`, back: `R ${unit + 1}.${i}`, unitId: unit + 1 })),
    );
    const steps = { type: 'ordering', front: 'Ordena', back: 'Uno|Dos' };
    const res = await send('post', '/institutions/1/decks', maria, {
      ...{ subjectId: 1, name: 'Repaso general', visibility: 'section', cards: [...cards, steps] },
    });
    expect(res.status).toBe(201);
    const { deckId } = res.body.deck;
    if (assign) await query('INSERT INTO deck_assignment (deck_id, section_id) VALUES ($1, 1)', [deckId]);
    return res.body.deck as Row;
  };
  const createDraft = async (deckId: number, body: object = {}) => {
    const res = await send('post', ASSESSMENTS, maria, { sectionId: 1, deckId, questionCount: 6, title: 'Parcial 1', ...body });
    expect(res.status).toBe(201);
    return res.body.assessment as Row;
  };

  return {
    ...{ ctx, maria, luis, carla, ricardo, colleague: colleague.accessToken, outsider: outsider.accessToken },
    ...{ tokenOf, send, query, pull, createDeck, createDraft, close: () => ctx.close() },
  };
}
