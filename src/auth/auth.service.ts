import type { Pool, PoolClient } from 'pg';
import { isDeadlock, withTransaction } from '../db.js';
import { ApiError } from '../http/errors.js';
import { type EmailCodes, MAX_ATTEMPTS, resendTooSoon } from './email-codes.js';
import { deliver, type Mailer } from './mailer.js';
import { hashPassword, verifyPassword } from './passwords.js';
import type { TokenClaims, TokenPair, TokenService } from './tokens.js';
import {
  DuplicateNationalIdError,
  type EnrollmentRow,
  type InstitutionType,
  type MembershipRow,
  type PreferencesPatch,
  type ProfileData,
  type UserRepository,
  type UserRow,
} from './user.repository.js';

export type PublicMembership = {
  institutionId: number;
  institutionName: string;
  institutionType: InstitutionType;
  role: MembershipRow['role'];
  status: MembershipRow['status'];
  areaId: number | null;
  /** Sections of that institution: the ones they teach for the teacher role, the ones they study in for the others. */
  sectionCount: number;
};

export type PublicEnrollment = {
  sectionId: number;
  institutionId: number;
  subjectName: string;
  sectionName: string;
  /** Display name of the section's teacher, or null when none is assigned. */
  teacherName: string | null;
  status: EnrollmentRow['status'];
};

/** What the app receives about the signed-in user (never the password hash). */
export type PublicUser = {
  id: number;
  email: string;
  emailVerified: boolean;
  profileComplete: boolean;
  nationalId: string | null;
  firstNames: string | null;
  lastNames: string | null;
  birthDate: string | null;
  sex: UserRow['sex'];
  onboardingCompleted: boolean;
  /** Preferences of Perfil (21) and Ajustes y cuenta (23). */
  desiredRetention: number;
  timeFactor: number;
  dailyNewLimit: number;
  notificationsEnabled: boolean;
  vibrationEnabled: boolean;
  /** 'HH:MM' */
  reminderTime: string;
  showNamePublicly: boolean;
  memberships: PublicMembership[];
  enrollments: PublicEnrollment[];
};

export type Session = TokenPair & { user: PublicUser };

const invalidCredentials = () =>
  new ApiError(401, 'INVALID_CREDENTIALS', 'El correo o la contraseña no son correctos.');
const sessionExpired = () => new ApiError(401, 'SESSION_EXPIRED', 'Tu sesión terminó. Inicia sesión de nuevo.');
const emailTaken = () =>
  new ApiError(409, 'EMAIL_TAKEN', 'Ya existe una cuenta con este correo. Inicia sesión o recupera tu contraseña.', {
    email: 'Ya existe una cuenta con este correo.',
  });
const codeExpired = () => new ApiError(410, 'CODE_EXPIRED', 'El código venció o se anuló. Pide uno nuevo.');
const emailNotVerified = () => new ApiError(403, 'EMAIL_NOT_VERIFIED', 'Verifica tu correo para continuar.');
// CU-01 8b: never reveal anything about the other account.
const nationalIdTaken = () =>
  new ApiError(
    409,
    'NATIONAL_ID_TAKEN',
    'Esta cédula ya pertenece a otra cuenta. Si es tuya, recupera la contraseña de esa cuenta.',
    { nationalId: 'Esta cédula ya pertenece a otra cuenta.' },
  );
// 8a (decided 2026-11-20): the cédula is in a roster with another email; the admin fixes that email.
const nationalIdInRoster = () =>
  new ApiError(
    409,
    'NATIONAL_ID_TAKEN',
    'Esta cédula está en la lista de inscritos de una institución con otro correo. Pide a tu institución que corrija tu correo en la lista.',
    { nationalId: 'Esta cédula está en una lista de inscritos con otro correo.' },
  );

const profileIncomplete = () => new ApiError(403, 'PROFILE_INCOMPLETE', 'Completa tus datos para continuar.');

/** Verified email and step 3 done (roster memberships no longer waiting for it). */
const isProfileComplete = (u: UserRow) => u.email_verified_at !== null && u.national_id !== null && !u.has_invited;

type Deps = {
  pool: Pool;
  users: UserRepository;
  codes: EmailCodes;
  tokens: TokenService;
  mailer: Mailer;
  supportEmail?: string | null;
};

export function createAuthService({ pool, users, codes, tokens, mailer, supportEmail }: Deps) {
  const accountDisabled = () =>
    new ApiError(
      403,
      'ACCOUNT_DISABLED',
      `Tu cuenta está desactivada. ${supportEmail ? `Escribe a ${supportEmail}.` : 'Comunícate con el equipo de Memora.'}`,
    );

  /**
   * Preloaded roster data and memberships are only delivered after the email is verified (RF-68).
   * profileComplete stays false while roster memberships wait for step 3, so preloaded people
   * still review their data and get their memberships activated (CU-01 steps 7-9).
   */
  const toPublicUser = async (u: UserRow): Promise<PublicUser> => {
    const verified = u.email_verified_at !== null;
    const memberships = verified ? await users.listMemberships(u.user_id) : [];
    const enrollments = verified ? await users.listEnrollments(u.user_id) : [];
    return {
      id: u.user_id,
      email: u.email,
      emailVerified: verified,
      profileComplete: isProfileComplete(u),
      nationalId: verified ? u.national_id : null,
      firstNames: verified ? u.first_names : null,
      lastNames: verified ? u.last_names : null,
      birthDate: verified ? u.birth_date : null,
      sex: verified ? u.sex : null,
      onboardingCompleted: u.onboarding_completed,
      desiredRetention: u.desired_retention,
      timeFactor: u.time_factor,
      dailyNewLimit: u.daily_new_limit,
      notificationsEnabled: u.notifications_enabled,
      vibrationEnabled: u.vibration_enabled,
      reminderTime: u.reminder_time,
      showNamePublicly: u.show_name_publicly,
      memberships: memberships.map((m) => ({
        institutionId: m.institution_id,
        institutionName: m.institution_name,
        institutionType: m.institution_type,
        role: m.role,
        status: m.status,
        areaId: m.area_id,
        sectionCount: m.section_count,
      })),
      enrollments: enrollments.map((e) => ({
        sectionId: e.section_id,
        institutionId: e.institution_id,
        subjectName: e.subject_name,
        sectionName: e.section_name,
        teacherName: e.teacher_name,
        status: e.status,
      })),
    };
  };

  /** The password must still be the one the caller proved; a reset may have replaced it meanwhile. */
  const assertSameCredential = (user: UserRow, credentialVersion: string) => {
    if (tokens.credentialVersion(user.password_hash) !== credentialVersion) throw sessionExpired();
  };

  /**
   * New session for whoever proved the password (or a token of it) with that credential version.
   * Without the check, an old password or token used during a reset would get a session of the new one.
   */
  const sessionFor = async (userId: number, credentialVersion: string): Promise<Session> => {
    const user = await users.findById(userId);
    if (!user) throw sessionExpired();
    assertSameCredential(user, credentialVersion);
    return { user: await toPublicUser(user), ...(await tokens.issue(user.user_id, user.password_hash)) };
  };

  /**
   * Claims of a token whose user can use it; rejects inactive accounts (RF-50) and tokens issued for a
   * password that was replaced since (repeating step 1 must lock out earlier sessions).
   */
  const activeClaims = async (token: string, typ: 'access' | 'refresh'): Promise<TokenClaims> => {
    const claims = await tokens.verify(token, typ);
    if (claims === null) throw sessionExpired();
    const user = await users.findById(claims.userId);
    if (!user) throw sessionExpired();
    assertSameCredential(user, claims.credentialVersion);
    if (!user.is_active) throw accountDisabled();
    return claims;
  };

  /** Activates roster invitations; a full section leaves only that enrollment invited. */
  const activateRoster = async (client: PoolClient, userId: number) => {
    await users.activateInvitedMemberships(client, userId);
    for (const sectionId of await users.invitedEnrollmentSections(client, userId)) {
      await client.query('SAVEPOINT activate_enrollment');
      try {
        await users.activateEnrollment(client, userId, sectionId);
        await client.query('RELEASE SAVEPOINT activate_enrollment');
      } catch (err) {
        if (isDeadlock(err)) throw err;
        await client.query('ROLLBACK TO SAVEPOINT activate_enrollment');
        console.warn(
          `Enrollment of user ${userId} in section ${sectionId} stays invited: ${(err as Error).message}`,
        );
      }
    }
  };

  return {
    /**
     * Step 1 (RF-01): create, claim or re-register an unverified account and send a code. A new code
     * obeys the same 60 s cooldown as resendCode; within it the current code and its attempts stay.
     */
    async register(email: string, password: string): Promise<Session> {
      const passwordHash = await hashPassword(password);
      const code = codes.generate();
      const { userId, sendCode } = await withTransaction(pool, async (client) => {
        // The upsert locks the existing row, so concurrent registrations run one after another.
        const id = await users.createOrClaimUnverified(client, email, passwordHash);
        if (id === null) throw emailTaken();
        if ((await codes.resendWaitSeconds(client, id, 'verify_email')) > 0) return { userId: id, sendCode: false };
        await codes.replaceCode(client, id, 'verify_email', code);
        return { userId: id, sendCode: true };
      });
      if (sendCode) void deliver('verification code', userId, () => mailer.sendVerificationCode(email, code));
      return sessionFor(userId, tokens.credentialVersion(passwordHash));
    },

    /** Step 2 (RF-68): 6-digit code, 15 minutes, voided after 5 failed attempts. */
    async verifyEmail({ userId, credentialVersion }: TokenClaims, code: string): Promise<Session> {
      // null: verified. Otherwise the reason to reject; failed attempts are committed before answering.
      const failure = await withTransaction(pool, async (client): Promise<ApiError | null> => {
        const user = await users.findById(userId, client);
        if (!user) throw sessionExpired();
        if (user.email_verified_at !== null) return null;
        const row = await codes.latestCodeForUpdate(client, userId, 'verify_email');
        if (!row || row.expired || row.attempts >= MAX_ATTEMPTS) return codeExpired();
        if (!codes.matches(row, userId, code)) {
          const left = MAX_ATTEMPTS - (await codes.countFailure(client, row.code_id));
          if (left <= 0) return codeExpired();
          return new ApiError(
            400,
            'CODE_INVALID',
            'El código no es correcto.',
            { code: `El código no es correcto. Te ${left === 1 ? 'queda 1 intento' : `quedan ${left} intentos`}.` },
            { attemptsLeft: left },
          );
        }
        await codes.markUsed(client, row.code_id);
        await users.markEmailVerified(client, userId);
        return null;
      });
      if (failure) throw failure;
      return sessionFor(userId, credentialVersion);
    },

    /** Sends a new verification code at most once every 60 seconds; the previous code stops working. */
    async resendCode(userId: number): Promise<void> {
      const code = codes.generate();
      const email = await withTransaction(pool, async (client) => {
        await users.lock(client, userId);
        const user = await users.findById(userId, client);
        if (!user) throw sessionExpired();
        if (user.email_verified_at !== null) return null; // nothing to verify
        const wait = await codes.resendWaitSeconds(client, userId, 'verify_email');
        if (wait > 0) throw resendTooSoon(wait);
        await codes.replaceCode(client, userId, 'verify_email', code);
        return user.email;
      });
      if (email) void deliver('verification code', userId, () => mailer.sendVerificationCode(email, code));
    },

    /** Step 3: personal data; activates the roster invitations of this account (CU-01 step 9). */
    async updateProfile({ userId, credentialVersion }: TokenClaims, data: ProfileData): Promise<Session> {
      await withTransaction(pool, async (client) => {
        await users.lock(client, userId);
        const user = await users.findById(userId, client);
        if (!user) throw sessionExpired();
        assertSameCredential(user, credentialVersion);
        if (user.email_verified_at === null) throw emailNotVerified();
        const holder = await users.nationalIdHolder(client, data.nationalId, userId);
        if (holder === 'roster') throw nationalIdInRoster();
        if (holder === 'account') throw nationalIdTaken();
        try {
          await users.updateProfile(client, userId, data);
        } catch (err) {
          if (err instanceof DuplicateNationalIdError) throw nationalIdTaken();
          throw err;
        }
        await activateRoster(client, userId);
      });
      return sessionFor(userId, credentialVersion);
    },

    /** Works for unverified accounts too; preloaded accounts without password get the same 401. */
    async login(email: string, password: string): Promise<Session> {
      const user = await users.findByEmail(email);
      const ok = await verifyPassword(password, user?.password_hash ?? null);
      if (!user || user.password_hash === null || !ok) throw invalidCredentials();
      if (!user.is_active) throw accountDisabled();
      return sessionFor(user.user_id, tokens.credentialVersion(user.password_hash));
    },

    async refresh(refreshToken: string): Promise<Session> {
      const { userId, credentialVersion } = await activeClaims(refreshToken, 'refresh');
      return sessionFor(userId, credentialVersion);
    },

    /** Returns the claims of an access token of an active user. */
    async authenticate(accessToken: string): Promise<TokenClaims> {
      return activeClaims(accessToken, 'access');
    },

    /** Throws 403 PROFILE_INCOMPLETE unless the email is verified and the profile is complete. */
    async assertProfileComplete(userId: number): Promise<void> {
      const user = await users.findById(userId);
      if (!user) throw sessionExpired();
      if (!isProfileComplete(user)) throw profileIncomplete();
    },

    /** Start guide finished or skipped (RF-53). */
    async completeOnboarding(userId: number): Promise<PublicUser> {
      await users.markOnboardingCompleted(userId);
      const user = await users.findById(userId);
      if (!user) throw sessionExpired();
      return toPublicUser(user);
    },

    /** Perfil (21) and Ajustes y cuenta (23): saves the given preferences (RF-26, RF-37, RF-55). */
    async updatePreferences(userId: number, patch: PreferencesPatch): Promise<PublicUser> {
      await users.updatePreferences(userId, patch);
      const user = await users.findById(userId);
      if (!user) throw sessionExpired();
      return toPublicUser(user);
    },

    async me(userId: number): Promise<PublicUser> {
      const user = await users.findById(userId);
      if (!user) throw sessionExpired();
      return toPublicUser(user);
    },
  };
}

export type AuthService = ReturnType<typeof createAuthService>;
