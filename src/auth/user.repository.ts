import type { Pool, PoolClient } from 'pg';

export type Sex = 'female' | 'male' | 'unspecified';
export type MembershipRole = 'student' | 'teacher' | 'area_admin' | 'institution_admin';
export type MembershipStatus = 'invited' | 'pending' | 'active';

export type UserRow = {
  user_id: number;
  email: string;
  email_verified_at: Date | null;
  password_hash: string | null; // NULL: preloaded from a roster and not claimed yet
  national_id: string | null; // NULL until step 3
  first_names: string | null;
  last_names: string | null;
  birth_date: string | null;
  sex: Sex | null;
  onboarding_completed: boolean;
  // Preferences of Perfil (21) and Ajustes y cuenta (23); NUMERIC columns come back as float8.
  desired_retention: number;
  time_factor: number;
  daily_new_limit: number;
  notifications_enabled: boolean;
  vibration_enabled: boolean;
  reminder_time: string; // 'HH:MM'
  show_name_publicly: boolean;
  is_active: boolean;
  has_invited: boolean; // roster memberships still waiting for step 3
};

export type InstitutionType = 'university' | 'institute' | 'course';

export type MembershipRow = {
  institution_id: number;
  institution_name: string;
  institution_type: InstitutionType;
  role: MembershipRole;
  status: MembershipStatus;
  area_id: number | null;
  section_count: number; // sections taught (teacher) or active enrollments (other roles) in that institution
};

export type EnrollmentStatus = 'invited' | 'pending' | 'active';

export type EnrollmentRow = {
  section_id: number;
  institution_id: number;
  subject_name: string;
  section_name: string;
  teacher_name: string | null; // display name of the section's teacher (screen 23, "Mis secciones")
  status: EnrollmentStatus;
};

export type ProfileData = {
  nationalId: string;
  firstNames: string;
  lastNames: string;
  birthDate: string | null;
  sex: Sex | null;
};

/** Fields of PATCH /me/preferences; absent fields stay unchanged. */
export type PreferencesPatch = Partial<{
  desiredRetention: number;
  timeFactor: number;
  dailyNewLimit: number;
  notificationsEnabled: boolean;
  vibrationEnabled: boolean;
  reminderTime: string;
  showNamePublicly: boolean;
}>;

const PREFERENCE_COLUMNS: Record<keyof PreferencesPatch, string> = {
  desiredRetention: 'desired_retention',
  timeFactor: 'time_factor',
  dailyNewLimit: 'daily_new_limit',
  notificationsEnabled: 'notifications_enabled',
  vibrationEnabled: 'vibration_enabled',
  reminderTime: 'reminder_time',
  showNamePublicly: 'show_name_publicly',
};

type Db = Pool | PoolClient;

const SELECT_USER = `
  SELECT u.user_id, u.email, u.email_verified_at, u.password_hash, u.national_id, u.first_names, u.last_names,
         to_char(u.birth_date, 'YYYY-MM-DD') AS birth_date, u.sex, u.onboarding_completed, u.is_active,
         u.desired_retention::float8 AS desired_retention, u.time_factor::float8 AS time_factor, u.daily_new_limit,
         u.notifications_enabled, u.vibration_enabled, to_char(u.reminder_time, 'HH24:MI') AS reminder_time,
         u.show_name_publicly,
         EXISTS (SELECT 1 FROM membership m WHERE m.user_id = u.user_id AND m.status = 'invited') AS has_invited
  FROM app_user u`;

export class DuplicateNationalIdError extends Error {
  constructor() {
    super('duplicate national_id');
  }
}

export function createUserRepository(pool: Pool) {
  return {
    async findByEmail(email: string, db: Db = pool): Promise<UserRow | null> {
      const { rows } = await db.query<UserRow>(`${SELECT_USER} WHERE u.email = $1`, [email]);
      return rows[0] ?? null;
    },

    async findById(id: number, db: Db = pool): Promise<UserRow | null> {
      const { rows } = await db.query<UserRow>(`${SELECT_USER} WHERE u.user_id = $1`, [id]);
      return rows[0] ?? null;
    },

    /** Locks the user row so concurrent requests for the same account run one after another. */
    async lock(client: PoolClient, id: number): Promise<void> {
      await client.query('SELECT 1 FROM app_user WHERE user_id = $1 FOR UPDATE', [id]);
    },

    /**
     * Excludes `lock` and itself, but not the foreign keys that point to this user. An admin's reset writes
     * its own id in email_code and audit_log, so with `lock` two admins resetting each other would deadlock.
     */
    async lockForCode(client: PoolClient, id: number): Promise<void> {
      await client.query('SELECT 1 FROM app_user WHERE user_id = $1 FOR NO KEY UPDATE', [id]);
    },

    /**
     * Step 1: creates an unverified account, or sets the password of an existing unverified one
     * (self-registered or preloaded with password_hash NULL). Returns null when the email belongs
     * to a verified account, which is left untouched.
     */
    async createOrClaimUnverified(client: PoolClient, email: string, passwordHash: string): Promise<number | null> {
      const { rows } = await client.query<{ user_id: number }>(
        `INSERT INTO app_user (email, password_hash) VALUES ($1, $2)
         ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash
           WHERE app_user.email_verified_at IS NULL
         RETURNING user_id`,
        [email, passwordHash],
      );
      return rows[0]?.user_id ?? null;
    },

    /** Replaces the password; tokens issued for the previous one stop working (credential version). */
    async setPassword(client: PoolClient, id: number, passwordHash: string): Promise<void> {
      await client.query('UPDATE app_user SET password_hash = $2 WHERE user_id = $1', [id, passwordHash]);
    },

    async markEmailVerified(client: PoolClient, id: number): Promise<void> {
      await client.query('UPDATE app_user SET email_verified_at = LOCALTIMESTAMP WHERE user_id = $1', [id]);
    },

    /**
     * Who else holds the cédula: 'roster' for an account whose email was never verified (only lists
     * load a cédula before step 3, even if someone already repeated step 1 with that email),
     * 'account' for any other account, null when nobody does.
     */
    async nationalIdHolder(db: Db, nationalId: string, id: number): Promise<'roster' | 'account' | null> {
      const { rows } = await db.query<{ preloaded: boolean }>(
        'SELECT email_verified_at IS NULL AS preloaded FROM app_user WHERE national_id = $1 AND user_id <> $2',
        [nationalId, id],
      );
      if (rows.length === 0) return null;
      return rows[0].preloaded ? 'roster' : 'account';
    },

    async updateProfile(client: PoolClient, id: number, data: ProfileData): Promise<void> {
      try {
        await client.query(
          `UPDATE app_user SET national_id = $2, first_names = $3, last_names = $4, birth_date = $5, sex = $6
           WHERE user_id = $1`,
          [id, data.nationalId, data.firstNames, data.lastNames, data.birthDate, data.sex],
        );
      } catch (err) {
        const pgErr = err as { code?: string; constraint?: string };
        if (pgErr.code === '23505' && pgErr.constraint?.includes('national_id')) throw new DuplicateNationalIdError();
        throw err;
      }
    },

    async activateInvitedMemberships(client: PoolClient, id: number): Promise<void> {
      await client.query(`UPDATE membership SET status = 'active' WHERE user_id = $1 AND status = 'invited'`, [id]);
    },

    async invitedEnrollmentSections(client: PoolClient, id: number): Promise<number[]> {
      const { rows } = await client.query<{ section_id: number }>(
        `SELECT section_id FROM enrollment WHERE student_id = $1 AND status = 'invited' ORDER BY section_id`,
        [id],
      );
      return rows.map((r) => r.section_id);
    },

    /** enrolled_at is when the person got in, so it moves when a request or an invitation becomes active. */
    async activateEnrollment(client: PoolClient, id: number, sectionId: number): Promise<void> {
      await client.query(
        `UPDATE enrollment SET status = 'active', enrolled_at = LOCALTIMESTAMP WHERE student_id = $1 AND section_id = $2 AND status = 'invited'`,
        [id, sectionId],
      );
    },

    /** Memberships the app needs to route the person: invited, pending or active. */
    async listMemberships(id: number, db: Db = pool): Promise<MembershipRow[]> {
      const { rows } = await db.query<MembershipRow>(
        `SELECT m.institution_id, i.name AS institution_name, i.type AS institution_type, m.role, m.status, m.area_id,
                (SELECT COUNT(*)::int FROM section s
                   JOIN academic_term t ON t.term_id = s.term_id
                 WHERE t.institution_id = m.institution_id
                   AND CASE WHEN m.role = 'teacher' THEN s.teacher_id = m.user_id AND NOT s.is_archived
                       ELSE EXISTS (SELECT 1 FROM enrollment e WHERE e.section_id = s.section_id
                                       AND e.student_id = m.user_id AND e.status = 'active') END) AS section_count
         FROM membership m JOIN institution i ON i.institution_id = m.institution_id
         WHERE m.user_id = $1 AND m.status IN ('invited', 'pending', 'active')
         ORDER BY m.membership_id`,
        [id],
      );
      return rows;
    },

    /** Sections the app shows: invited, pending or active enrollments. */
    async listEnrollments(id: number, db: Db = pool): Promise<EnrollmentRow[]> {
      const { rows } = await db.query<EnrollmentRow>(
        `SELECT e.section_id, t.institution_id, subj.name AS subject_name, s.name AS section_name,
                NULLIF(concat_ws(' ', tu.first_names, tu.last_names), '') AS teacher_name, e.status
         FROM enrollment e
         JOIN section s ON s.section_id = e.section_id
         LEFT JOIN app_user tu ON tu.user_id = s.teacher_id
         JOIN subject subj ON subj.subject_id = s.subject_id
         JOIN academic_term t ON t.term_id = s.term_id
         WHERE e.student_id = $1 AND e.status IN ('invited', 'pending', 'active')
         ORDER BY e.enrolled_at, e.section_id`,
        [id],
      );
      return rows;
    },

    /** Saves only the given preferences; the column names come from a fixed list, never from the request. */
    async updatePreferences(id: number, patch: PreferencesPatch, db: Db = pool): Promise<void> {
      const entries = (Object.keys(PREFERENCE_COLUMNS) as (keyof PreferencesPatch)[]).filter(
        (key) => patch[key] !== undefined,
      );
      if (entries.length === 0) return;
      const sets = entries.map((key, i) => `${PREFERENCE_COLUMNS[key]} = $${i + 2}`);
      await db.query(`UPDATE app_user SET ${sets.join(', ')} WHERE user_id = $1`, [
        id,
        ...entries.map((key) => patch[key]),
      ]);
    },

    /** The start guide was finished or skipped (RF-53). */
    async markOnboardingCompleted(id: number, db: Db = pool): Promise<void> {
      await db.query('UPDATE app_user SET onboarding_completed = TRUE WHERE user_id = $1', [id]);
    },
  };
}

export type UserRepository = ReturnType<typeof createUserRepository>;
