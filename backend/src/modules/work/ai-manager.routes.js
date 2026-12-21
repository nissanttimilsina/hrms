import { Router } from 'express';
import { z } from 'zod';
import { app } from '../../database/index.js';
import { requirePermission, requireFeature } from '../../middleware/authorize.js';
import { validate } from '../../middleware/common.js';
import { audit, tenantActor } from '../../services/audit.service.js';
import { employeeIdsInScope } from '../../services/work.service.js';
import { aiConfig } from '../../services/ai/assistant.js';
import {
  MODES, managerMode, setManagerMode, runManager, presentBrief, applyAction, undoAction, planProject,
} from '../../services/ai/manager.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import { NotFound, Forbidden, BadRequest, Conflict } from '../../utils/errors.js';

/**
 * AI manager (see services/ai/manager.js). The brief covers the whole company's task work, so the page is for people
 * who see every task (tasks:view with company scope) and manage projects (projects:create).
 */
export const aiManagerRouter = Router();

const companyWide = asyncHandler(async (req, _res, next) => {
  const ids = await req.tx((t) => employeeIdsInScope(t, req.auth.grants.get('tasks:view')?.scopes, req.auth.principal));
  if (ids !== null) throw Forbidden('The AI manager looks at the whole company, so it is for people who see every task');
  next();
});
const guard = [requireFeature('tasks'), requirePermission('projects:create'), companyWide];
const canConfigure = (req) => req.auth.grants.has('settings:configure');

aiManagerRouter.get('/', ...guard, asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => {
    const rows = await app.AiManagerBrief.findAll({ order: [['createdAt', 'DESC']], limit: 15, transaction: t });
    return {
      mode: await managerMode(t), ai: !!aiConfig().apiKey, canConfigure: canConfigure(req),
      latest: rows[0] ? presentBrief(rows[0]) : null,
      recent: rows.map((r) => ({ id: r.id, date: r.briefDate, slot: r.slot, createdAt: r.createdAt, headline: r.content?.headline, done: (r.content?.actions ?? []).filter((a) => a.status === 'DONE').length, suggested: (r.content?.actions ?? []).filter((a) => a.status === 'SUGGESTED').length })),
    };
  });
  return ok(res, out);
}));

aiManagerRouter.put('/mode', ...guard, requirePermission('settings:configure'), validate({ body: z.object({ mode: z.enum(MODES) }).strict() }), asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => {
    const before = await managerMode(t);
    await setManagerMode(t, req.auth.tenantId, req.body.mode);
    await audit({ transaction: t, tenantId: req.auth.tenantId, actor: tenantActor(req), action: 'settings.ai_manager', entityType: 'setting', entityId: 'work.ai_manager', before: { mode: before }, after: { mode: req.body.mode }, req });
    return { mode: req.body.mode };
  });
  return ok(res, out);
}));

/** Run the AI manager now. In autopilot mode its changes are applied; otherwise they wait as suggestions. */
aiManagerRouter.post('/run', requireFeature('ai_assistant'), ...guard, asyncHandler(async (req, res) => {
  const tz = req.auth.ctx.tenant.timezone;
  const { mode, recent } = await req.tx(async (t) => ({
    mode: await managerMode(t),
    recent: await app.AiManagerBrief.findOne({ where: { createdBy: req.auth.userId }, order: [['createdAt', 'DESC']], attributes: ['createdAt'], transaction: t }),
  }));
  if (recent && Date.now() - new Date(recent.createdAt).getTime() < 60_000) throw Conflict('The AI manager just ran. Wait a minute before running it again.', 'TOO_SOON');
  const now = new Date();
  const brief = await runManager(req.auth.tenantId, { tz, now, slot: `MANUAL-${now.toISOString()}`, mode: mode === 'OFF' ? 'SUGGEST' : mode, createdBy: req.auth.userId });
  await req.tx((t) => audit({ transaction: t, tenantId: req.auth.tenantId, actor: tenantActor(req), action: 'ai_manager.run', entityType: 'ai_manager_brief', entityId: brief.id, after: { mode: brief.mode, actions: brief.actions.length }, req }));
  return created(res, brief);
}));

aiManagerRouter.get('/briefs/:id', ...guard, validate({ params: z.object({ id: z.string().uuid() }) }), asyncHandler(async (req, res) => {
  const row = await req.tx((t) => app.AiManagerBrief.findByPk(req.params.id, { transaction: t }));
  if (!row) throw NotFound('Brief');
  return ok(res, presentBrief(row));
}));

const actionParams = { params: z.object({ id: z.string().uuid(), index: z.coerce.number().int().min(0).max(50) }) };
async function changeAction(req, fn) {
  return req.tx(async (t) => {
    const row = await app.AiManagerBrief.findByPk(req.params.id, { transaction: t, lock: t.LOCK.UPDATE });
    if (!row) throw NotFound('Brief');
    const actions = [...(row.content?.actions ?? [])];
    const a = actions[req.params.index];
    if (!a) throw NotFound('Action');
    actions[req.params.index] = { ...a, ...(await fn(t, a)) };
    await row.update({ content: { ...row.content, actions } }, { transaction: t });
    return presentBrief(row);
  });
}

/** Apply a suggested action (suggest mode, or one the autopilot did not apply). */
aiManagerRouter.post('/briefs/:id/actions/:index/apply', ...guard, requirePermission('tasks:edit'), validate(actionParams), asyncHandler(async (req, res) => {
  const out = await changeAction(req, async (t, a) => {
    if (a.status !== 'SUGGESTED') throw BadRequest('This suggestion was already handled');
    const r = await applyAction(t, a, { actor: tenantActor(req) });
    if (r.status !== 'DONE') throw Conflict(r.note ?? 'It could not be applied', 'STALE');
    return { status: 'DONE', appliedBy: req.auth.userId, appliedAt: new Date().toISOString() };
  });
  return ok(res, out);
}));

aiManagerRouter.post('/briefs/:id/actions/:index/dismiss', ...guard, validate(actionParams), asyncHandler(async (req, res) => {
  const out = await changeAction(req, async (_t, a) => {
    if (a.status !== 'SUGGESTED') throw BadRequest('This suggestion was already handled');
    return { status: 'DISMISSED' };
  });
  return ok(res, out);
}));

/** Undo a change the AI manager made. */
aiManagerRouter.post('/briefs/:id/actions/:index/undo', ...guard, requirePermission('tasks:edit'), validate(actionParams), asyncHandler(async (req, res) => {
  const out = await changeAction(req, async (t, a) => {
    if (a.status !== 'DONE') throw BadRequest('Only a change that was made can be undone');
    await undoAction(t, a, { actor: tenantActor(req) });
    return { status: 'UNDONE', undoneBy: req.auth.userId, undoneAt: new Date().toISOString() };
  });
  return ok(res, out);
}));

/** The AI breaks a goal into tasks for a project and assigns them (to people this manager may assign to). */
aiManagerRouter.post('/plan', requireFeature('ai_assistant'), requireFeature('tasks'), requirePermission('projects:edit'), requirePermission('tasks:create'), validate({
  body: z.object({ projectId: z.string().uuid(), goal: z.string().trim().min(10, 'Describe the goal in a sentence or two').max(4000) }).strict(),
}), asyncHandler(async (req, res) => {
  const allowedIds = await req.tx((t) => employeeIdsInScope(t, req.auth.grants.get('tasks:create')?.scopes, req.auth.principal));
  const out = await planProject(req.auth.tenantId, { projectId: req.body.projectId, goal: req.body.goal, actor: tenantActor(req), allowedIds, tz: req.auth.ctx.tenant.timezone });
  return created(res, out);
}));

