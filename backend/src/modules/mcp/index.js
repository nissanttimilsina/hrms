import { workRpc } from './work.js';
import express from 'express';
import { Op } from 'sequelize';
import { app, sys, withTenant } from '../../database/index.js';
import { tenantIdForHost } from '../../middleware/tenant.js';
import { allFeatureKeys } from '../../middleware/authorize.js';
import { createAppSession, isSessionRevoked } from '../../services/auth.service.js';
import { getTenantContext, evaluateAccess } from '../../services/subscription.service.js';
import { loadGrants } from '../../services/rbac.service.js';
import { redis } from '../../services/redis.js';
import { employeeIdsInScope, label, OPEN } from '../../services/work.service.js';
import { localDate } from '../../services/hr/calendar.js';
import { logger } from '../../utils/logger.js';
import { sha256 } from '../../utils/crypto.js';
import { AccessDenied, SessionEnded } from './errors.js';
import { routes } from './oauth.js';

const host = 'lishnu.hrms.lishnutech.com';
async function active(where) {
  const tenantId = await tenantIdForHost(host);
  if (!tenantId) return null;
  return sys.AuthSession.findOne({
    where: { ...where, tenantId, subjectType: 'TENANT', revokedAt: null, expiresAt: { [Op.gt]: new Date() } },
    attributes: ['tenantId', 'userId', 'familyId'], raw: true,
  });
}

async function session(cookie, manage = false) {
  if (typeof cookie !== 'string' || !cookie) return null;
  const user = await active({ tokenHash: sha256(cookie) });
  if (!user) return null;
  await read(user, true, manage);
  return user;
}

async function read({ tenantId, userId, familyId }, checkOnly = false, manage = false) {
  const current = await active({ userId, familyId });
  if (!current || current.tenantId !== tenantId || await isSessionRevoked(familyId)) throw new SessionEnded('Inactive session');
  const ctx = await getTenantContext(tenantId);
  if (evaluateAccess(ctx).state === 'BLOCKED') throw new AccessDenied('Subscription blocked');
  const features = await allFeatureKeys();
  return withTenant(tenantId, async t => {
    const user = await app.User.findByPk(userId, { transaction: t });
    if (user?.status !== 'ACTIVE') throw new SessionEnded('Inactive account');
    const grants = await loadGrants(userId, t);
    for (const name of ['tasks:view', 'projects:view']) {
      const grant = grants.get(name);
      if (!grant || (grant.module && features.has(grant.module) && !ctx.features.includes(grant.module))) throw new AccessDenied('Permission denied');
    }
    if (manage) {
      const employee = user.employeeId && await app.Employee.findByPk(user.employeeId, { transaction: t });
      return {
        subjectType: 'TENANT', tenantId, userId, sessionId: familyId, user, employee, grants, ctx, access: evaluateAccess(ctx),
        principal: { userId, employeeId: employee?.id ?? null, departmentId: employee?.departmentId ?? null, branchId: employee?.branchId ?? null },
      };
    }
    const project = await app.Project.findOne({ where: { code: 'MEROJODI', deletedAt: null }, attributes: ['id', 'code'], transaction: t });
    if (!project) throw new AccessDenied('Project unavailable');
    if (checkOnly) return [];
    const employee = user.employeeId && await app.Employee.findByPk(user.employeeId, { transaction: t });
    const principal = { userId, employeeId: employee?.id ?? null, departmentId: employee?.departmentId ?? null, branchId: employee?.branchId ?? null };
    const ids = await employeeIdsInScope(t, grants.get('tasks:view').scopes, principal);
    const where = { projectId: project.id, deletedAt: null };
    if (ids !== null) where[Op.or] = [{ assigneeId: { [Op.in]: ids } }, { createdBy: userId }];
    const rows = await app.Task.findAll({
      where, transaction: t, order: [['number', 'ASC']],
      attributes: ['number', 'seq', 'title', 'status', 'progress', 'dueOn', 'updatedAt'],
      include: [{ model: app.Employee, as: 'assignee', attributes: ['firstName', 'lastName'] }],
    });
    const today = localDate(new Date(), ctx.tenant.timezone);
    return rows.map(k => ({
      key: label(k, project), title: k.title, status: k.status, progress: k.progress,
      assignee: k.assignee ? [k.assignee.firstName, k.assignee.lastName].filter(Boolean).join(' ') : 'Unassigned',
      dueOn: k.dueOn, overdue: OPEN.includes(k.status) && !!k.dueOn && k.dueOn < today, updatedAt: k.updatedAt,
    }));
  });
}

// Asked before a refresh token is spent, so a database fault does not cost the person their connection.
async function signedIn({ tenantId, userId, familyId }) {
  const current = await active({ userId, familyId });
  if (!current || current.tenantId !== tenantId || await isSessionRevoked(familyId)) return false;
  const user = await withTenant(tenantId, t => app.User.findByPk(userId, { attributes: ['status'], transaction: t }));
  return user?.status === 'ACTIVE';
}

// Database errors carry the query and its values, so log only what identifies the fault.
const onError = (err, req) => logger.error({
  requestId: req.id, path: req.path, errorName: err?.name, errorCode: err?.original?.code ?? err?.code,
}, 'mcp request failed');

export function mcpRouter(limit) {
  const r = express.Router();
  r.use(limit, express.urlencoded({ extended: false, limit: '16kb' }));
  const work = process.env.HRMS_WORK_MCP_ENABLED === 'true'
    ? async (req, user) => workRpc(req, await read(user, true, true), redis)
    : undefined;
  if (redis) routes(r, { redis, session, connect: createAppSession, signedIn, read, work, onError, callback: process.env.MEROJODI_MCP_REDIRECT });
  return r;
}
