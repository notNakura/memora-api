import { Router } from 'express';
import { z } from 'zod';
import { clientIp, requireCompleteProfile } from '../auth/auth.routes.js';
import type { AuthService } from '../auth/auth.service.js';
import { parseBody } from '../auth/validation.js';
import { type JoinLimiters, sectionCodeSchema, withCodeLockout } from '../institutions/join-codes.js';
import type { SectionsService } from './sections.service.js';

const codeBody = z.object({ code: sectionCodeSchema });
const sectionIdParams = z.object({
  sectionId: z.coerce
    .number({ error: 'La sección no es válida.' })
    .int('La sección no es válida.')
    .positive('La sección no es válida.')
    .max(2_147_483_647, 'La sección no es válida.'),
});

export function sectionsRouter(auth: AuthService, sections: SectionsService, limits: JoinLimiters): Router {
  const router = Router();
  const allowed = requireCompleteProfile(auth);

  router.get('/sections/by-code/:code', ...allowed, async (req, res) => {
    const { code } = parseBody(codeBody, { code: req.params.code });
    const section = await withCodeLockout(limits, req.userId!, clientIp(req.ip), () =>
      sections.preview(req.userId!, code),
    );
    res.json({ section });
  });

  router.post('/sections/join', ...allowed, async (req, res) => {
    const { code } = parseBody(codeBody, req.body);
    const result = await withCodeLockout(limits, req.userId!, clientIp(req.ip), () =>
      sections.join(req.userId!, code),
    );
    res.json({ result, user: await auth.me(req.userId!) });
  });

  /** Ajustes y cuenta (23), RF-35: the student leaves a section; the membership stays as it is. */
  router.post('/sections/:sectionId/leave', ...allowed, async (req, res) => {
    const { sectionId } = parseBody(sectionIdParams, { sectionId: req.params.sectionId });
    await sections.leave(req.userId!, sectionId);
    res.json({ user: await auth.me(req.userId!) });
  });

  return router;
}
