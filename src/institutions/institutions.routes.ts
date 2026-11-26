import { Router } from 'express';
import { z } from 'zod';
import { clientIp, requireCompleteProfile } from '../auth/auth.routes.js';
import type { AuthService } from '../auth/auth.service.js';
import { parseBody } from '../auth/validation.js';
import type { InstitutionsService } from './institutions.service.js';
import { institutionCodeSchema, type JoinLimiters, withCodeLockout } from './join-codes.js';

const role = z.enum(['student', 'teacher'], { error: 'Elige si te unes como estudiante o como profesor.' });

const lookupSchema = z.object({ code: institutionCodeSchema, role: role.default('student') });
const joinSchema = z.object({ code: institutionCodeSchema, role });

/** Trimmed, with inner spaces collapsed; institution.name is VARCHAR(120). */
const institutionName = z
  .string({ error: 'Escribe el nombre de la institución.' })
  .transform((v) => v.trim().replace(/\s+/g, ' '))
  .pipe(
    z
      .string()
      .min(1, 'Escribe el nombre de la institución.')
      .max(120, 'El nombre no puede tener más de 120 caracteres.'),
  );

const createSchema = z.object({
  name: institutionName,
  type: z.enum(['university', 'institute', 'course'], { error: 'Elige universidad, instituto o curso.' }),
  confirmDuplicate: z.boolean().optional().transform((v) => v === true),
});

export function institutionsRouter(auth: AuthService, institutions: InstitutionsService, limits: JoinLimiters): Router {
  const router = Router();
  const allowed = requireCompleteProfile(auth);

  router.get('/institutions/by-code/:code', ...allowed, async (req, res) => {
    const { code, role: asRole } = parseBody(lookupSchema, { code: req.params.code, role: req.query.role });
    const institution = await withCodeLockout(limits, req.userId!, clientIp(req.ip), () =>
      institutions.preview(req.userId!, code, asRole),
    );
    res.json({ institution });
  });

  router.post('/institutions/join', ...allowed, async (req, res) => {
    const { code, role: asRole } = parseBody(joinSchema, req.body);
    const result = await withCodeLockout(limits, req.userId!, clientIp(req.ip), () =>
      institutions.join(req.userId!, code, asRole),
    );
    res.json({ result, user: await auth.me(req.userId!) });
  });

  router.post('/institutions', ...allowed, async (req, res) => {
    const data = parseBody(createSchema, req.body);
    const institution = await institutions.create(req.userId!, data);
    res.status(201).json({ institution, user: await auth.me(req.userId!) });
  });

  return router;
}
