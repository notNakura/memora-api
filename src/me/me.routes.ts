import { Router } from 'express';
import { z } from 'zod';
import { requireCompleteProfile } from '../auth/auth.routes.js';
import type { AuthService } from '../auth/auth.service.js';
import { parseBody, preferencesSchema } from '../auth/validation.js';

/** Only the start guide flag can be set here (RF-53); it never goes back to false. */
const patchMeSchema = z.object({
  onboardingCompleted: z.literal(true, { error: 'Solo se puede marcar la guía como vista.' }),
});

export function meRouter(auth: AuthService): Router {
  const router = Router();

  router.patch('/me', ...requireCompleteProfile(auth), async (req, res) => {
    parseBody(patchMeSchema, req.body);
    res.json({ user: await auth.completeOnboarding(req.userId!) });
  });

  /** Perfil (21) and Ajustes y cuenta (23): only the fields sent change. */
  router.patch('/me/preferences', ...requireCompleteProfile(auth), async (req, res) => {
    const patch = parseBody(preferencesSchema, req.body);
    res.json({ user: await auth.updatePreferences(req.userId!, patch) });
  });

  return router;
}
