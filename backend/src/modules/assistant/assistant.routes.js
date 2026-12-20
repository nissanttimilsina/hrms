import { Router } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { app } from '../../database/index.js';
import { requireFeature } from '../../middleware/authorize.js';
import { validate } from '../../middleware/common.js';
import { audit, tenantActor } from '../../services/audit.service.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { AppError } from '../../utils/errors.js';
import { env } from '../../config/env.js';
import { aiConfig, apiCaller, ask, TOOL_LABELS } from '../../services/ai/assistant.js';

export const assistantRouter = Router();
assistantRouter.use(requireFeature('ai_assistant'));

// Free AI tiers have small limits; keep one person from using the company's share.
const perUser = rateLimit({
  windowMs: 60 * 60_000, limit: env.isTest ? 1000 : 40, standardHeaders: 'draft-7', legacyHeaders: false,
  keyGenerator: (req) => req.auth.userId,
  handler: (_req, _res, next) => next(new AppError(429, 'RATE_LIMITED', 'You have asked a lot this hour. Please try again a little later.')),
});

assistantRouter.get('/status', asyncHandler(async (_req, res) => ok(res, { configured: !!aiConfig().apiKey })));

assistantRouter.post('/chat', perUser, validate({ body: z.object({
  messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().trim().min(1).max(4000) }).strict()).min(1).max(20),
}).strict() }), asyncHandler(async (req, res) => {
  if (!aiConfig().apiKey) throw new AppError(503, 'AI_NOT_CONFIGURED', 'The AI assistant is not set up yet. Ask your administrator to add an AI key on the server.');
  if (req.body.messages.at(-1).role !== 'user') throw new AppError(422, 'VALIDATION_ERROR', 'The last message must be a question');
  const { roles, name } = await req.tx(async (t) => {
    const u = await app.User.findByPk(req.auth.userId, { include: [{ model: app.Role, as: 'roles', attributes: ['name'] }], transaction: t });
    return { roles: (u?.roles ?? []).map((r) => r.name), name: u?.fullName ?? u?.email ?? 'a user' };
  });
  let out;
  try {
    out = await ask({ history: req.body.messages, callApi: apiCaller(req), features: req.auth.ctx.features ?? [], who: { name, roles, companyName: req.auth.ctx.tenant.name, tz: req.auth.ctx.tenant.timezone } });
  } catch (e) {
    if (e.status) throw new AppError(e.status === 429 ? 429 : 502, 'AI_UNAVAILABLE', e.message);
    throw e;
  }
  // Record that the assistant was used and which data it looked at, not what was asked.
  await req.tx((t) => audit({ transaction: t, tenantId: req.auth.tenantId, actor: tenantActor(req), action: 'assistant.ask', after: { looked_at: [...new Set(out.used)] }, req }));
  return ok(res, { answer: out.answer, sources: [...new Set(out.used)].map((k) => TOOL_LABELS[k] ?? k) });
}));
