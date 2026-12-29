// What each entry of the audit log was about (screen 37): the log keeps ids, and the administrator reads names. They are
// resolved when the log is read, so entries written before this also have them, and only inside the institution. What no
// longer exists stays null.
import type { Pool } from 'pg';
import { PERSON_NAME, parseRouteId } from './shared.js';

export type AuditTarget = {
  /** The student, teacher or administrator it was done to. */
  person: string | null;
  section: { subjectCode: string; name: string } | null;
  area: string | null;
  subject: string | null;
  unit: string | null;
  /** Never the name of a private deck: only its author sees it. */
  deck: string | null;
  assessment: string | null;
};

type Logged = { action: string; tableName: string; recordId: string; oldValue: unknown; newValue: unknown };
type Ids = Partial<Record<'user' | 'membership' | 'section' | 'area' | 'subject' | 'unit' | 'deck' | 'card' | 'assessment', number>>;

const idIn = (values: unknown, key: string) =>
  values && typeof values === 'object' ? parseRouteId(String((values as Record<string, unknown>)[key] ?? '')) : 0;

/** The ids of an entry. 0 is no id: old or malformed entries only lose the name. */
function idsOf({ action, tableName, recordId, oldValue, newValue }: Logged): Ids {
  const logged = (key: string) => idIn(newValue, key) || idIn(oldValue, key);
  const id = parseRouteId(recordId);
  const [first, second = 0] = recordId.split('-').map(parseRouteId);
  switch (tableName) {
    case 'section':
      return { section: id };
    case 'enrollment': // the import of a teacher only has the section
      return { section: first, user: second };
    case 'unit_unlock':
      return { user: first, unit: second };
    case 'assessment_exception':
      return { assessment: first, user: second };
    case 'assessment':
      return { assessment: id };
    case 'attempt':
      return { assessment: logged('assessmentId'), user: logged('studentId') };
    case 'deck_assignment':
    case 'deck_endorsement':
      return { deck: id, section: logged('sectionId') };
    case 'deck':
      return { deck: id };
    case 'card':
      return { card: id };
    case 'membership': // the import of the institution has its id instead of a membership
      return action === 'roster_imported' ? {} : { membership: id, area: logged('areaId') };
    case 'app_user':
      return { user: id };
    case 'subject':
      return { subject: id, area: logged('areaId') };
    case 'unit':
      return { unit: id, subject: logged('subjectId') };
    default:
      return {};
  }
}

const IN_INSTITUTION = 'JOIN area ar ON ar.area_id = su.area_id AND ar.institution_id = $2';
const SECTION = `jsonb_build_object('subjectCode', su.code, 'name', s.name) AS section`;

/** SQL: `id` and what it gives of the target. $1 = ids, $2 = institution. */
const QUERIES: Record<keyof Ids, string> = {
  user: `SELECT u.user_id AS id, ${PERSON_NAME} AS person FROM app_user u WHERE u.user_id = ANY($1)
            AND EXISTS (SELECT 1 FROM membership m WHERE m.user_id = u.user_id AND m.institution_id = $2)`,
  membership: `SELECT m.membership_id AS id, ${PERSON_NAME} AS person FROM membership m JOIN app_user u ON u.user_id = m.user_id
                WHERE m.membership_id = ANY($1) AND m.institution_id = $2`,
  section: `SELECT s.section_id AS id, ${SECTION} FROM section s JOIN subject su ON su.subject_id = s.subject_id ${IN_INSTITUTION}
             WHERE s.section_id = ANY($1)`,
  area: 'SELECT ar.area_id AS id, ar.name AS area FROM area ar WHERE ar.area_id = ANY($1) AND ar.institution_id = $2',
  subject: `SELECT su.subject_id AS id, su.name AS subject, ar.name AS area FROM subject su ${IN_INSTITUTION} WHERE su.subject_id = ANY($1)`,
  unit: `SELECT un.unit_id AS id, un.name AS unit, su.name AS subject, ar.name AS area
           FROM unit un JOIN subject su ON su.subject_id = un.subject_id ${IN_INSTITUTION} WHERE un.unit_id = ANY($1)`,
  deck: `SELECT d.deck_id AS id, d.name AS deck FROM deck d JOIN subject su ON su.subject_id = d.subject_id ${IN_INSTITUTION}
          WHERE d.deck_id = ANY($1) AND d.visibility <> 'private'`,
  card: `SELECT c.card_id AS id, d.name AS deck FROM card c JOIN deck d ON d.deck_id = c.deck_id
           JOIN subject su ON su.subject_id = d.subject_id ${IN_INSTITUTION} WHERE c.card_id = ANY($1) AND d.visibility <> 'private'`,
  assessment: `SELECT a.assessment_id AS id, a.title AS assessment, ${SECTION} FROM assessment a JOIN section s ON s.section_id = a.section_id
                 JOIN subject su ON su.subject_id = s.subject_id ${IN_INSTITUTION} WHERE a.assessment_id = ANY($1)`,
};
const KINDS = Object.keys(QUERIES) as (keyof Ids)[];

const NOTHING: AuditTarget = { person: null, section: null, area: null, subject: null, unit: null, deck: null, assessment: null };

/** The target of each entry, in the same order. */
export async function auditTargets(pool: Pool, institutionId: number, entries: Logged[]): Promise<AuditTarget[]> {
  const ids = entries.map(idsOf);
  const found = new Map<string, Partial<AuditTarget>>();
  await Promise.all(
    KINDS.map(async (kind) => {
      const wanted = [...new Set(ids.map((i) => i[kind]).filter(Boolean))];
      if (!wanted.length) return;
      const { rows } = await pool.query<Partial<AuditTarget> & { id: number }>(QUERIES[kind], [wanted, institutionId]);
      for (const { id, ...names } of rows) found.set(`${kind}:${id}`, names);
    }),
  );
  return ids.map((i) => Object.assign({ ...NOTHING }, ...KINDS.map((kind) => found.get(`${kind}:${i[kind]}`))) as AuditTarget);
}
