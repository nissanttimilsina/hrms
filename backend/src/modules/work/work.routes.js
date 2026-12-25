import { Router } from 'express';
import { z } from 'zod';
import { Op } from 'sequelize';
import { app } from '../../database/index.js';
import { requirePermission, requireFeature } from '../../middleware/authorize.js';
import { validate } from '../../middleware/common.js';
import { recordInScope } from '../../services/rbac.service.js';
import { audit, tenantActor } from '../../services/audit.service.js';
import { notifyUsers, userIdForEmployee } from '../../services/hr/notify.js';
import { localDate, addDays, weekday } from '../../services/hr/calendar.js';
import {
  TASK_STATUSES, OPEN, PRIORITIES, employeeIdsInScope, wideScopes, loadEmployee, taskAbilities, label, nextTaskNumber, nextTaskSeq, moveTaskTo, refsIn, findTaskByRef,
  logActivity, recomputeLoggedHours, reviewerUserIds, notifyTaskPeople, performance, weeklyTrend,
} from '../../services/work.service.js';
import { asyncHandler, ok, created, pageMeta, patchOf } from '../../utils/http.js';
import { NotFound, Forbidden, BadRequest, Conflict } from '../../utils/errors.js';
import { githubForTask, linkByUrl, reviewPullRequest } from '../github/github.routes.js';
import { draftTaskDetails } from '../../services/ai/task-writer.js';
import { reviewWaiting } from '../../services/ai/auto-review.js';
import { SETTING as AI_REPORT_SETTING, aiReportReviewOn, reviewWaitingReports, queueReportReview } from '../../services/ai/report-review.js';
import { aiConfig } from '../../services/ai/assistant.js';
import { letterheadImages } from '../../services/letters.js';
import { renderPerformancePdf } from '../../services/performance-pdf.js';
import { dayPlan } from '../../services/work-plan.js';
import { teamSummary, projectHealth } from '../../services/work-summary.js';
import {
  startTimer, stopTimer, presentTimer, runningTimer, checklistOf, syncChecklistProgress, dependenciesOf, addDependency, notifyUnblocked, wrapUpDraft,
} from '../../services/task-extras.js';
import { nextRun, upcoming, runRule } from '../../services/task-recurrence.js';
import { upload, checkAttachment, saveUpload, sendFile } from '../../services/uploads.js';
import { addUsage } from '../../services/subscription.service.js';

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const idParam = { params: z.object({ id: z.string().uuid() }) };
const today = (req) => localDate(new Date(), req.auth.ctx.tenant.timezone);
const name = (e) => (e ? `${e.firstName} ${e.lastName}` : null);
const EMP = ['id', 'firstName', 'lastName', 'employeeCode', 'managerId', 'departmentId', 'branchId'];

function presentTask(k, extra = {}) {
  const j = k.toJSON ? k.toJSON() : k;
  return {
    id: j.id, key: label(j), number: j.number, seq: j.seq ?? null, title: j.title, description: j.description, priority: j.priority, status: j.status,
    progress: j.progress, requiresReview: j.requiresReview, startOn: j.startOn, dueOn: j.dueOn, estimateHours: j.estimateHours != null ? Number(j.estimateHours) : null,
    loggedHours: Number(j.loggedHours ?? 0), trackedMinutes: j.trackedMinutes ?? 0, tags: j.tags ?? [], recurrenceId: j.recurrenceId ?? null, blockedReason: j.blockedReason, completedAt: j.completedAt, createdAt: j.createdAt, updatedAt: j.updatedAt,
    assignee: j.assignee ? { id: j.assignee.id, name: name(j.assignee), employeeCode: j.assignee.employeeCode } : { id: j.assigneeId },
    project: j.project ? { id: j.project.id, name: j.project.name, color: j.project.color, code: j.project.code ?? null } : null,
    createdBy: j.creator ? { id: j.creator.id, name: j.creator.fullName } : { id: j.createdBy },
    ...extra,
  };
}

// ============================================================================ tasks
export const tasksRouter = Router();

const taskList = z.object({
  view: z.enum(['all', 'mine', 'created', 'team']).default('all'),
  status: z.string().max(80).optional(),          // comma separated, or "open"
  priority: z.enum(PRIORITIES).optional(),
  assigneeId: z.string().uuid().optional(),
  projectId: z.string().uuid().optional(),
  due: z.enum(['overdue', 'today', 'week', 'none']).optional(),
  dueFrom: DATE.optional(),                        // calendar: due dates in a range
  dueTo: DATE.optional(),
  search: z.string().trim().max(100).optional(),
  sort: z.enum(['dueOn', 'priority', 'createdAt', 'updatedAt', 'number', 'progress', 'order']).default('dueOn'),
  order: z.enum(['asc', 'desc']).default('asc'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
}).strict();

/** WHERE for tasks the user may see (assignee in tasks:view scope, or created by them). */
async function visibleWhere(req, t) {
  const ids = await employeeIdsInScope(t, req.auth.grants.get('tasks:view')?.scopes, req.auth.principal);
  const base = { deletedAt: null };
  if (ids === null) return base;
  return { ...base, [Op.or]: [{ assigneeId: ids.length ? ids : ['00000000-0000-0000-0000-000000000000'] }, { createdBy: req.auth.userId }] };
}
const include = () => [
  { model: app.Employee, as: 'assignee', attributes: EMP },
  { model: app.Project, as: 'project', attributes: ['id', 'name', 'color', 'code', 'endsOn'] },
  { model: app.User, as: 'creator', attributes: ['id', 'fullName'] },
];
const PRIORITY_ORDER = "CASE \"Task\".\"priority\" WHEN 'URGENT' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END";

tasksRouter.get('/', requirePermission('tasks:view'), validate({ query: taskList }), asyncHandler(async (req, res) => {
  const q = req.query;
  const td = today(req);
  const out = await req.tx(async (t) => {
    const and = [await visibleWhere(req, t)];
    const me = req.auth.principal.employeeId;
    if (q.view === 'mine') and.push({ assigneeId: me ?? null });
    if (q.view === 'created') and.push({ createdBy: req.auth.userId });
    if (q.view === 'team') and.push({ assigneeId: { [Op.ne]: me ?? '00000000-0000-0000-0000-000000000000' } });
    if (q.status) and.push({ status: q.status === 'open' ? OPEN : q.status.split(',').filter((s) => TASK_STATUSES.includes(s)) });
    if (q.priority) and.push({ priority: q.priority });
    if (q.assigneeId) and.push({ assigneeId: q.assigneeId });
    if (q.projectId) and.push({ projectId: q.projectId });
    if (q.due === 'overdue') and.push({ dueOn: { [Op.lt]: td }, status: OPEN });
    if (q.due === 'today') and.push({ dueOn: td });
    if (q.due === 'week') and.push({ dueOn: { [Op.between]: [td, addDays(td, 7)] } });
    if (q.due === 'none') and.push({ dueOn: null });
    if (q.dueFrom) and.push({ dueOn: { [Op.gte]: q.dueFrom } });
    if (q.dueTo) and.push({ dueOn: { [Op.lte]: q.dueTo } });
    if (q.search) {
      const n = Number(q.search.replace(/^t-/i, ''));
      const [ref] = /^[a-z][a-z0-9]{0,11}-\d+$/i.test(q.search) ? refsIn(q.search) : [];
      const byRef = ref ? await findTaskByRef(t, ref) : null;
      and.push({ [Op.or]: [{ title: { [Op.iLike]: `%${q.search}%` } }, ...(Number.isInteger(n) && n > 0 ? [{ number: n }] : []), ...(byRef ? [{ id: byRef.id }] : [])] });
    }
    const order = q.sort === 'order' ? [[{ model: app.Project, as: 'project' }, 'name', 'ASC NULLS LAST'], ['seq', 'ASC NULLS LAST']]
      : q.sort === 'priority' ? [[app.Task.sequelize.literal(PRIORITY_ORDER), q.order.toUpperCase()], ['dueOn', 'ASC NULLS LAST']]
      : q.sort === 'dueOn' ? [['dueOn', `${q.order.toUpperCase()} NULLS LAST`], [app.Task.sequelize.literal(PRIORITY_ORDER), 'ASC']]
        : [[q.sort, q.order.toUpperCase()]];
    // Tie-break on the task number so pages are stable: without it, tasks with equal keys
    // (e.g. no due date) come back in any order and an edited task can drop off the page.
    order.push(['number', 'ASC']);
    const { rows, count } = await app.Task.findAndCountAll({ where: { [Op.and]: and }, include: include(), order, limit: q.pageSize, offset: (q.page - 1) * q.pageSize, distinct: true, transaction: t });
    return { rows: rows.map((k) => presentTask(k, { overdue: OPEN.includes(k.status) && !!k.dueOn && k.dueOn < td })), count };
  });
  return ok(res, out.rows, pageMeta(q, out.count));
}));

/** Counts for dashboards and the task board header. */
tasksRouter.get('/summary', requirePermission('tasks:view'), validate({ query: z.object({ view: z.enum(['mine', 'team', 'all']).default('mine') }).strict() }), asyncHandler(async (req, res) => {
  const td = today(req);
  let wk = td; while (weekday(wk) !== 'SUN') wk = addDays(wk, -1);
  const out = await req.tx(async (t) => {
    const and = [await visibleWhere(req, t)];
    const me = req.auth.principal.employeeId;
    if (req.query.view === 'mine') and.push({ assigneeId: me ?? null });
    if (req.query.view === 'team') and.push({ assigneeId: { [Op.ne]: me ?? '00000000-0000-0000-0000-000000000000' } });
    const rows = await app.Task.findAll({ where: { [Op.and]: and }, attributes: ['id', 'status', 'priority', 'dueOn', 'completedAt', 'assigneeId'], raw: true, transaction: t });
    const open = rows.filter((r) => OPEN.includes(r.status));
    const byStatus = Object.fromEntries(TASK_STATUSES.map((s) => [s, rows.filter((r) => r.status === s).length]));
    const doneThisWeek = rows.filter((r) => r.status === 'DONE' && r.completedAt && localDate(new Date(r.completedAt), req.auth.ctx.tenant.timezone) >= wk).length;
    return {
      byStatus, open: open.length,
      overdue: open.filter((r) => r.dueOn && r.dueOn < td).length,
      dueToday: open.filter((r) => r.dueOn === td).length,
      dueThisWeek: open.filter((r) => r.dueOn && r.dueOn >= td && r.dueOn <= addDays(td, 7)).length,
      urgent: open.filter((r) => r.priority === 'URGENT' || r.priority === 'HIGH').length,
      doneThisWeek,
      // Who has open work (for the people filter): open, overdue and in-progress counts per person.
      people: req.query.view === 'mine' ? [] : await (async () => {
        const per = new Map();
        for (const r of open) {
          const x = per.get(r.assigneeId) ?? { open: 0, overdue: 0, inProgress: 0 };
          x.open += 1; if (r.dueOn && r.dueOn < td) x.overdue += 1; if (r.status === 'IN_PROGRESS') x.inProgress += 1;
          per.set(r.assigneeId, x);
        }
        if (!per.size) return [];
        const emps = await app.Employee.findAll({ where: { id: [...per.keys()] }, attributes: ['id', 'firstName', 'lastName'], transaction: t });
        return emps.map((e) => ({ id: e.id, name: name(e), ...per.get(e.id) })).sort((a, b) => b.open - a.open || a.name.localeCompare(b.name));
      })(),
    };
  });
  return ok(res, out);
}));

/** People the current user may assign tasks to. */
tasksRouter.get('/assignees', requirePermission('tasks:create'), asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => {
    const ids = await employeeIdsInScope(t, req.scopes, req.auth.principal);
    const where = { deletedAt: null, status: { [Op.ne]: 'TERMINATED' }, ...(ids === null ? {} : { id: ids }) };
    return (await app.Employee.findAll({ where, attributes: ['id', 'firstName', 'lastName', 'employeeCode'], order: [['firstName', 'ASC']], transaction: t }))
      .map((e) => ({ id: e.id, name: name(e), employeeCode: e.employeeCode }));
  });
  return ok(res, out);
}));

const taskBody = z.object({
  title: z.string().trim().min(2).max(200),
  description: z.string().trim().max(10_000).optional().nullable(),
  assigneeId: z.string().uuid().optional(),
  projectId: z.string().uuid().nullable().optional(),
  priority: z.enum(PRIORITIES).default('MEDIUM'),
  startOn: DATE.nullable().optional(),
  dueOn: DATE.nullable().optional(),
  estimateHours: z.coerce.number().min(0).max(999).nullable().optional(),
  requiresReview: z.boolean().default(false),
  tags: z.array(z.string().trim().min(1).max(30)).max(10).default([]),
}).strict();

tasksRouter.post('/', requirePermission('tasks:create'), validate({ body: taskBody }), asyncHandler(async (req, res) => {
  const b = req.body;
  const assigneeId = b.assigneeId ?? req.auth.principal.employeeId;
  if (!assigneeId) throw BadRequest('Choose who the task is for', [{ path: 'assigneeId', message: 'Required' }]);
  if (b.startOn && b.dueOn && b.dueOn < b.startOn) throw BadRequest('Due date is before the start date', [{ path: 'dueOn', message: 'Must be on or after the start date' }]);
  const task = await req.tx(async (t) => {
    const assignee = await loadEmployee(t, assigneeId);
    if (!assignee) throw BadRequest('Employee not found', [{ path: 'assigneeId', message: 'Not found' }]);
    if (!recordInScope(req.scopes, req.auth.principal, assignee)) throw Forbidden('You can only assign tasks to people you manage', 'OUT_OF_SCOPE');
    if (b.projectId && !(await app.Project.count({ where: { id: b.projectId, deletedAt: null }, transaction: t }))) throw BadRequest('Project not found', [{ path: 'projectId', message: 'Not found' }]);
    const number = await nextTaskNumber(t, req.auth.tenantId);
    const k = await app.Task.create({ ...b, assigneeId, tenantId: req.auth.tenantId, createdBy: req.auth.userId, number, seq: await nextTaskSeq(t, b.projectId), status: 'TODO', progress: 0 }, { transaction: t });
    k.project = b.projectId ? await app.Project.findByPk(b.projectId, { attributes: ['id', 'code'], transaction: t }) : null;
    await logActivity(t, req, k, 'CREATED', { to: { assignee: name(assignee), dueOn: b.dueOn ?? null, priority: b.priority } });
    await notifyTaskPeople(t, req, k, { to: ['assignee'], title: `New task: ${label(k)} ${k.title}`.slice(0, 200), body: [b.dueOn && `Due ${b.dueOn}`, `Priority ${b.priority.toLowerCase()}`].filter(Boolean).join(' · '), email: true });
    await audit({ transaction: t, tenantId: req.auth.tenantId, actor: tenantActor(req), action: 'task.create', entityType: 'task', entityId: k.id, after: { title: k.title, assigneeId }, req });
    return app.Task.findByPk(k.id, { include: include(), transaction: t });
  });
  return created(res, presentTask(task));
}));

/**
 * Today's plan for the signed-in person (or, for a manager, someone in their tasks:view scope): the task to work on
 * now, today's list in order, what comes next, what is waiting for review or blocked, and project progress.
 */
tasksRouter.get('/today', requirePermission('tasks:view'), validate({ query: z.object({ employeeId: z.string().uuid().optional() }).strict() }), asyncHandler(async (req, res) => {
  const tz = req.auth.ctx.tenant.timezone;
  const out = await req.tx(async (t) => {
    const me = req.auth.principal.employeeId;
    const id = req.query.employeeId ?? me;
    if (!id) throw BadRequest('Your login is not linked to an employee profile');
    if (id !== me) {
      const emp = await loadEmployee(t, id);
      if (!emp || !recordInScope(req.auth.grants.get('tasks:view')?.scopes ?? [], req.auth.principal, emp)) throw NotFound('Employee');
    }
    const plan = await dayPlan(t, id, { tz });
    if (!plan) throw NotFound('Employee');
    const size = new Map(plan.projects.map((p) => [p.id, p.size]));
    const td = plan.date;
    const p = (k) => presentTask(k, { overdue: OPEN.includes(k.status) && !!k.dueOn && k.dueOn < td, projectSize: k.projectId ? size.get(k.projectId) ?? null : null });
    return {
      ...plan, current: plan.current ? p(plan.current) : null,
      today: plan.today.map(p), next: plan.next.slice(0, 10).map(p), nextCount: plan.next.length,
      review: plan.review.map(p), blocked: plan.blocked.map(p), doneToday: plan.doneToday.map(p),
      waiting: plan.waiting.map((k) => ({ ...p(k), waitingOn: plan.blockers.get(k.id) ?? [] })),
      blockers: undefined,
    };
  });
  return ok(res, out);
}));

/** Team overview for managers: each person in their tasks:view scope, and project health. */
tasksRouter.get('/team-summary', requirePermission('tasks:view'), asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => {
    const ids = await employeeIdsInScope(t, req.auth.grants.get('tasks:view')?.scopes, req.auth.principal);
    if (ids !== null && ids.length <= 1) throw Forbidden('The team overview is for people who manage others');
    return teamSummary(t, { employeeIds: ids, tz: req.auth.ctx.tenant.timezone });
  });
  return ok(res, out);
}));

/**
 * What people wrote and finished on tasks since a moment, oldest first, for all tasks the caller may see.
 * AI Office reads this once a minute for its team chat, instead of opening every task.
 */
const FEED_KINDS = ['COMMENT', 'STATUS', 'PROGRESS'];
tasksRouter.get('/feed', requirePermission('tasks:view'), validate({ query: z.object({ after: z.string().datetime({ offset: true }), limit: z.coerce.number().int().min(1).max(300).default(200) }).strict() }), asyncHandler(async (req, res) => {
  const after = new Date(Math.max(Date.parse(req.query.after), Date.now() - 31 * 86_400_000));
  const out = await req.tx(async (t) => {
    const rows = await app.TaskActivity.findAll({
      where: { kind: FEED_KINDS, createdAt: { [Op.gte]: after } }, include: [{ model: app.User, as: 'author', attributes: ['id', 'fullName', 'employeeId'] }],
      order: [['createdAt', 'ASC'], ['id', 'ASC']], limit: req.query.limit, transaction: t,
    });
    const ids = [...new Set(rows.map((a) => a.taskId))];
    const tasks = ids.length ? await app.Task.findAll({ where: { [Op.and]: [await visibleWhere(req, t), { id: ids }] }, include: include(), transaction: t }) : [];
    const byId = new Map(tasks.map((k) => [k.id, k]));
    return rows.filter((a) => byId.has(a.taskId)).map((a) => {
      const k = byId.get(a.taskId);
      return {
        id: a.id, kind: a.kind, body: a.body, to: a.toValue, at: a.createdAt,
        author: a.author ? { id: a.author.id, name: a.author.fullName, employeeId: a.author.employeeId } : null,
        task: { id: k.id, key: label(k), title: k.title, status: k.status, assignee: { id: k.assigneeId, name: name(k.assignee) } },
      };
    });
  });
  return ok(res, out);
}));

/** My running timer, if any. */
tasksRouter.get('/timer', requirePermission('tasks:view'), asyncHandler(async (req, res) => {
  const out = await req.tx((t) => presentTimer(t, req.auth.principal.employeeId));
  return ok(res, out);
}));
tasksRouter.post('/timer/stop', requirePermission('tasks:edit'), asyncHandler(async (req, res) => {
  const e = await req.tx((t) => stopTimer(t, req.auth.principal.employeeId));
  return ok(res, { stopped: !!e, minutes: e?.minutes ?? 0 });
}));

// ---------------------------------------------------------------------------- recurring tasks
const WEEKDAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const ruleBody = z.object({
  title: z.string().trim().min(2).max(200),
  description: z.string().trim().max(10_000).nullable().optional(),
  assigneeId: z.string().uuid().optional(),
  projectId: z.string().uuid().nullable().optional(),
  priority: z.enum(PRIORITIES).default('MEDIUM'),
  estimateHours: z.coerce.number().min(0).max(999).nullable().optional(),
  requiresReview: z.boolean().default(false),
  tags: z.array(z.string().trim().min(1).max(30)).max(10).default([]),
  checklist: z.array(z.string().trim().min(1).max(300)).max(50).default([]),
  frequency: z.enum(['DAILY', 'WEEKLY', 'MONTHLY']),
  everyN: z.coerce.number().int().min(1).max(52).default(1),
  weekdays: z.array(z.enum(WEEKDAYS)).max(7).default([]),
  monthDay: z.coerce.number().int().min(1).max(32).nullable().optional(),
  monthCalendar: z.enum(['BS', 'AD']).default('BS'),
  dueAfterDays: z.coerce.number().int().min(0).max(365).default(0),
  startsOn: DATE,
  endsOn: DATE.nullable().optional(),
}).strict();
const rulePatch = z.object({
  title: z.string().trim().min(2).max(200), description: z.string().trim().max(10_000).nullable(), priority: z.enum(PRIORITIES),
  estimateHours: z.coerce.number().min(0).max(999).nullable(), requiresReview: z.boolean(), tags: z.array(z.string().trim().min(1).max(30)).max(10),
  checklist: z.array(z.string().trim().min(1).max(300)).max(50), dueAfterDays: z.coerce.number().int().min(0).max(365), endsOn: DATE.nullable(), active: z.boolean(),
}).partial().strict();

function checkRule(r) {
  if (r.endsOn && r.endsOn < r.startsOn) throw BadRequest('The end date is before the start date', [{ path: 'endsOn', message: 'Must be on or after the start date' }]);
  if (r.frequency === 'MONTHLY' && !r.monthDay) throw BadRequest('Choose the day of the month', [{ path: 'monthDay', message: 'Required' }]);
  if (r.frequency !== 'MONTHLY') r.monthDay = null;
  if (r.frequency === 'WEEKLY' && !r.weekdays.length) r.weekdays = [weekday(r.startsOn)];
}
const presentRule = (r, td) => {
  const j = r.toJSON();
  return {
    id: j.id, title: j.title, description: j.description, priority: j.priority, estimateHours: j.estimateHours != null ? Number(j.estimateHours) : null, requiresReview: j.requiresReview,
    tags: j.tags, checklist: j.checklist, frequency: j.frequency, everyN: j.everyN, weekdays: j.weekdays, monthDay: j.monthDay, monthCalendar: j.monthCalendar,
    dueAfterDays: j.dueAfterDays, startsOn: j.startsOn, endsOn: j.endsOn, nextRunOn: j.active ? j.nextRunOn : null, lastRunOn: j.lastRunOn, runs: j.runs, active: j.active,
    createdBy: j.createdBy, assignee: j.assignee ? { id: j.assignee.id, name: name(j.assignee) } : { id: j.assigneeId },
    project: j.project ? { id: j.project.id, name: j.project.name, color: j.project.color } : null,
    upcoming: j.active ? upcoming(r, td, 3) : [],
  };
};
const ruleInclude = () => [{ model: app.Employee, as: 'assignee', attributes: EMP }, { model: app.Project, as: 'project', attributes: ['id', 'name', 'color'] }];
async function visibleRules(req, t, where = {}) {
  const ids = await employeeIdsInScope(t, req.auth.grants.get('tasks:view')?.scopes, req.auth.principal);
  const scope = ids === null ? {} : { [Op.or]: [{ assigneeId: ids.length ? ids : ['00000000-0000-0000-0000-000000000000'] }, { createdBy: req.auth.userId }] };
  return app.TaskRecurrence.findAll({ where: { deletedAt: null, ...where, ...scope }, include: ruleInclude(), order: [['createdAt', 'DESC']], transaction: t });
}
/** The creator, or someone who may assign tasks to the assignee, can change a schedule. */
async function loadRule(req, t) {
  const r = await app.TaskRecurrence.findOne({ where: { id: req.params.rid, deletedAt: null }, include: ruleInclude(), transaction: t, lock: { level: t.LOCK.UPDATE, of: app.TaskRecurrence } });
  if (!r) throw NotFound('Repeating task');
  if (r.createdBy === req.auth.userId) return r;
  const own = r.assigneeId === req.auth.principal.employeeId;
  if (!own && recordInScope(req.scopes, req.auth.principal, r.assignee)) return r;
  if (own) throw Forbidden('Only the person who set up this schedule or your manager can change it');
  throw NotFound('Repeating task');
}

tasksRouter.get('/recurring', requirePermission('tasks:view'), asyncHandler(async (req, res) => {
  const td = today(req);
  return ok(res, (await req.tx((t) => visibleRules(req, t))).map((r) => presentRule(r, td)));
}));

/** Dates a schedule would create next, for the form. */
tasksRouter.post('/recurring/preview', requirePermission('tasks:create'), validate({ body: ruleBody.pick({ frequency: true, everyN: true, weekdays: true, monthDay: true, monthCalendar: true, startsOn: true, endsOn: true }) }), asyncHandler(async (req, res) => {
  const r = { ...req.body };
  checkRule(r);
  return ok(res, { dates: upcoming(r, r.startsOn < today(req) ? today(req) : r.startsOn, 5) });
}));

/** Future dates of visible schedules in a range (max 62 days), for the calendar. Dates that already have a task are left out. */
tasksRouter.get('/recurring/occurrences', requirePermission('tasks:view'), validate({ query: z.object({ from: DATE, to: DATE }).strict() }), asyncHandler(async (req, res) => {
  const { from, to } = req.query;
  if (to < from || addDays(from, 62) < to) throw BadRequest('Choose a range of up to 62 days');
  const td = today(req);
  const rules = await req.tx((t) => visibleRules(req, t, { active: true }));
  const out = [];
  for (const r of rules) {
    const start = [from, td, r.lastRunOn ? addDays(r.lastRunOn, 1) : r.startsOn].sort().at(-1);
    for (const date of upcoming(r, start, 62, to)) {
      out.push({ date, recurrenceId: r.id, title: r.title, priority: r.priority, dueOn: addDays(date, r.dueAfterDays), assignee: r.assignee ? { id: r.assignee.id, name: name(r.assignee) } : null, project: r.project ? { id: r.project.id, name: r.project.name, color: r.project.color } : null });
    }
  }
  return ok(res, out.sort((a, b) => a.date.localeCompare(b.date)));
}));

tasksRouter.post('/recurring', requirePermission('tasks:create'), validate({ body: ruleBody }), asyncHandler(async (req, res) => {
  const b = { ...req.body };
  checkRule(b);
  const assigneeId = b.assigneeId ?? req.auth.principal.employeeId;
  if (!assigneeId) throw BadRequest('Choose who the task is for', [{ path: 'assigneeId', message: 'Required' }]);
  const td = today(req);
  const out = await req.tx(async (t) => {
    const assignee = await loadEmployee(t, assigneeId);
    if (!assignee) throw BadRequest('Employee not found', [{ path: 'assigneeId', message: 'Not found' }]);
    if (!recordInScope(req.scopes, req.auth.principal, assignee)) throw Forbidden('You can only assign tasks to people you manage', 'OUT_OF_SCOPE');
    if (b.projectId && !(await app.Project.count({ where: { id: b.projectId, deletedAt: null }, transaction: t }))) throw BadRequest('Project not found', [{ path: 'projectId', message: 'Not found' }]);
    const first = nextRun(b, b.startsOn < td ? td : b.startsOn);
    if (!first) throw BadRequest('This schedule never creates a task. Check the dates.', [{ path: 'endsOn', message: 'No dates match' }]);
    const r = await app.TaskRecurrence.create({ ...b, assigneeId, tenantId: req.auth.tenantId, createdBy: req.auth.userId, nextRunOn: first }, { transaction: t });
    if (first <= td) await runRule(t, r, td); // starts today: create today's task now
    await audit({ transaction: t, tenantId: req.auth.tenantId, actor: tenantActor(req), action: 'task_recurrence.create', entityType: 'task_recurrence', entityId: r.id, after: { title: r.title, frequency: r.frequency, assigneeId }, req });
    return app.TaskRecurrence.findByPk(r.id, { include: ruleInclude(), transaction: t });
  });
  return created(res, presentRule(out, td));
}));

tasksRouter.patch('/recurring/:rid', requirePermission('tasks:create'), validate({ params: z.object({ rid: z.string().uuid() }), body: rulePatch }), asyncHandler(async (req, res) => {
  const td = today(req);
  const out = await req.tx(async (t) => {
    const r = await loadRule(req, t);
    const patch = { ...req.body };
    if (patch.endsOn && patch.endsOn < r.startsOn) throw BadRequest('The end date is before the start date', [{ path: 'endsOn', message: 'Must be on or after the start date' }]);
    Object.assign(r, patch);
    // Resuming or moving the end date: work out the next date again from today, never back-filling missed days.
    if ('active' in patch || 'endsOn' in patch) r.nextRunOn = nextRun(r, [td, r.lastRunOn ? addDays(r.lastRunOn, 1) : r.startsOn].sort().at(-1));
    await r.save({ transaction: t });
    await audit({ transaction: t, tenantId: req.auth.tenantId, actor: tenantActor(req), action: 'task_recurrence.update', entityType: 'task_recurrence', entityId: r.id, after: patch, req });
    return r;
  });
  return ok(res, presentRule(out, td));
}));

tasksRouter.delete('/recurring/:rid', requirePermission('tasks:create'), validate({ params: z.object({ rid: z.string().uuid() }) }), asyncHandler(async (req, res) => {
  await req.tx(async (t) => {
    const r = await loadRule(req, t);
    await r.update({ deletedAt: new Date(), active: false }, { transaction: t }); // tasks already created stay
    await audit({ transaction: t, tenantId: req.auth.tenantId, actor: tenantActor(req), action: 'task_recurrence.delete', entityType: 'task_recurrence', entityId: r.id, before: { title: r.title }, req });
  });
  return ok(res, { deleted: true });
}));

async function loadTask(req, t) {
  const k = await app.Task.findOne({ where: { id: req.params.id, deletedAt: null }, include: include(), transaction: t });
  if (!k) throw NotFound('Task');
  const ab = taskAbilities(req, k, k.assignee);
  if (!ab.canView) throw NotFound('Task');
  return { k, ab };
}

tasksRouter.get('/:id', requirePermission('tasks:view'), validate(idParam), asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => {
    const { k, ab } = await loadTask(req, t);
    const activity = await app.TaskActivity.findAll({ where: { taskId: k.id }, include: [{ model: app.User, as: 'author', attributes: ['id', 'fullName'] }], order: [['createdAt', 'ASC']], transaction: t });
    const reportEntries = await app.WorkReportItem.count({ where: { taskId: k.id }, transaction: t });
    const github = await githubForTask(t, k.id);
    return presentTask(k, {
      overdue: OPEN.includes(k.status) && !!k.dueOn && k.dueOn < today(req),
      abilities: { canManage: ab.canManage, canUpdate: ab.canUpdate, canDelete: ab.canDelete, isAssignee: ab.isAssignee },
      activity: activity.map((a) => ({ id: a.id, kind: a.kind, body: a.body, from: a.fromValue, to: a.toValue, at: a.createdAt, author: a.author ? { id: a.author.id, name: a.author.fullName } : null })),
      reportEntries, github,
      projectSize: k.projectId ? await app.Task.count({ where: { projectId: k.projectId, deletedAt: null }, transaction: t }) : null,
      checklist: await checklistOf(t, k.id),
      attachments: await attachmentsOf(t, k.id),
      recurrence: k.recurrenceId ? await app.TaskRecurrence.findByPk(k.recurrenceId, { attributes: ['id', 'frequency', 'everyN', 'active', 'deletedAt'], transaction: t }).then((r) => r && { id: r.id, frequency: r.frequency, everyN: r.everyN, active: r.active && !r.deletedAt }) : null,
      ...(await dependenciesOf(t, k.id)),
      timer: ab.isAssignee ? await (async () => { const r = await runningTimer(t, req.auth.principal.employeeId); return r?.taskId === k.id ? { startedAt: r.startedAt } : null; })() : null,
    });
  });
  return ok(res, out);
}));

// ---------------------------------------------------------------------------- attachments
const ATTACH_MAX = 20;
const presentFile = (f) => ({ id: f.id, filename: f.filename, mimeType: f.mimeType, sizeBytes: Number(f.sizeBytes), uploadedBy: f.uploader ? { id: f.uploader.id, name: f.uploader.fullName } : { id: f.uploadedBy }, createdAt: f.createdAt });
const attachmentsOf = async (t, taskId) => (await app.File.findAll({
  where: { ownerType: 'TASK_ATTACHMENT', ownerId: taskId, deletedAt: null }, include: [{ model: app.User, as: 'uploader', attributes: ['id', 'fullName'] }], order: [['createdAt', 'ASC']], transaction: t,
})).map(presentFile);

/** Anyone who can see the task can attach a file (screenshots, documents); the uploader or a manager can remove it. */
tasksRouter.post('/:id/attachments', requirePermission('tasks:view'), upload.single('file'), validate(idParam), asyncHandler(async (req, res) => {
  if (!req.file) throw BadRequest('Choose a file', [{ path: 'file', message: 'Required' }]);
  const mime = checkAttachment(req.file);
  const out = await req.tx(async (t) => {
    const { k } = await loadTask(req, t);
    if ((await app.File.count({ where: { ownerType: 'TASK_ATTACHMENT', ownerId: k.id, deletedAt: null }, transaction: t })) >= ATTACH_MAX) throw BadRequest(`A task can have up to ${ATTACH_MAX} files`);
    const f = await saveUpload(req, t, { ...req.file, mimetype: mime }, { ownerType: 'TASK_ATTACHMENT', ownerId: k.id, category: 'Task attachment', folder: 'tasks' });
    await logActivity(t, req, k, 'ATTACHMENT', { body: `Attached ${f.filename}`, to: { fileId: f.id } });
    await audit({ transaction: t, tenantId: req.auth.tenantId, actor: tenantActor(req), action: 'task.attachment_add', entityType: 'task', entityId: k.id, after: { fileId: f.id, filename: f.filename }, req });
    await notifyTaskPeople(t, req, k, { to: ['assignee', 'creator'], title: `${req.auth.user.fullName} attached a file to ${label(k)}`, body: f.filename });
    return attachmentsOf(t, k.id);
  });
  return created(res, out);
}));

tasksRouter.get('/:id/attachments/:fileId', requirePermission('tasks:view'), validate({ params: z.object({ id: z.string().uuid(), fileId: z.string().uuid() }) }), asyncHandler(async (req, res) => {
  const f = await req.tx(async (t) => {
    const { k } = await loadTask(req, t);
    const file = await app.File.findOne({ where: { id: req.params.fileId, ownerType: 'TASK_ATTACHMENT', ownerId: k.id, deletedAt: null }, transaction: t });
    if (!file) throw NotFound('File');
    return file;
  });
  return sendFile(res, f);
}));

tasksRouter.delete('/:id/attachments/:fileId', requirePermission('tasks:view'), validate({ params: z.object({ id: z.string().uuid(), fileId: z.string().uuid() }) }), asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => {
    const { k, ab } = await loadTask(req, t);
    const file = await app.File.findOne({ where: { id: req.params.fileId, ownerType: 'TASK_ATTACHMENT', ownerId: k.id, deletedAt: null }, transaction: t });
    if (!file) throw NotFound('File');
    if (file.uploadedBy !== req.auth.userId && !ab.canManage) throw Forbidden('Only the person who attached it or a manager can remove this file');
    await file.update({ deletedAt: new Date() }, { transaction: t });
    await addUsage(req.auth.tenantId, 'storage_bytes', -Number(file.sizeBytes), t);
    await logActivity(t, req, k, 'ATTACHMENT', { body: `Removed ${file.filename}`, from: { fileId: file.id } });
    await audit({ transaction: t, tenantId: req.auth.tenantId, actor: tenantActor(req), action: 'task.attachment_remove', entityType: 'task', entityId: k.id, before: { fileId: file.id, filename: file.filename }, req });
    return attachmentsOf(t, k.id);
  });
  return ok(res, out);
}));

/** Link a GitHub pull request or issue by its address; unlink one. */
tasksRouter.post('/:id/github', requirePermission('tasks:edit'), validate({ ...idParam, body: z.object({ url: z.string().trim().url().max(300) }).strict() }), asyncHandler(async (req, res) => {
  const item = await req.tx(async (t) => {
    const { k, ab } = await loadTask(req, t);
    if (!ab.canUpdate) throw Forbidden('Only the assignee or a manager can link GitHub work');
    return linkByUrl(t, k, req.body.url);
  });
  return ok(res, { id: item.id, number: item.number, kind: item.kind });
}));
tasksRouter.delete('/:id/github/:itemId', requirePermission('tasks:edit'), validate({ params: z.object({ id: z.string().uuid(), itemId: z.string().uuid() }) }), asyncHandler(async (req, res) => {
  await req.tx(async (t) => {
    const { k, ab } = await loadTask(req, t);
    if (!ab.canUpdate) throw Forbidden('Only the assignee or a manager can unlink GitHub work');
    const item = await app.GithubItem.findOne({ where: { id: req.params.itemId, taskId: k.id }, transaction: t });
    if (!item) throw NotFound('Link');
    await item.update({ taskId: null, taskFromIssue: false }, { transaction: t });
    await app.TaskActivity.create({ tenantId: k.tenantId, taskId: k.id, authorId: req.auth.userId, kind: 'GITHUB', body: `Unlinked ${item.kind === 'PR' ? 'pull request' : 'issue'} #${item.number}: ${item.title}` }, { transaction: t });
  });
  return ok(res, { unlinked: true });
}));

// ---------------------------------------------------------------- timer, checklist, waiting on
tasksRouter.post('/:id/timer/start', requirePermission('tasks:edit'), validate(idParam), asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => {
    const { k, ab } = await loadTask(req, t);
    if (!ab.isAssignee) throw Forbidden('Only the person doing the task can start its timer');
    if (!['TODO', 'IN_PROGRESS'].includes(k.status)) throw BadRequest('Start the timer on a task that is to do or in progress');
    await startTimer(t, k, req.auth.principal.employeeId);
    if (k.status === 'TODO') {
      await k.update({ status: 'IN_PROGRESS' }, { transaction: t });
      await logActivity(t, req, k, 'STATUS', { from: { status: 'TODO', progress: k.progress }, to: { status: 'IN_PROGRESS', progress: k.progress } });
    }
    return presentTimer(t, req.auth.principal.employeeId);
  });
  return ok(res, out);
}));

const stepBody = z.object({ title: z.string().trim().min(1).max(300).optional(), titles: z.array(z.string().trim().min(1).max(300)).min(1).max(50).optional() }).strict()
  .refine((b) => b.title || b.titles, 'Write the step');
tasksRouter.post('/:id/checklist', requirePermission('tasks:edit'), validate({ ...idParam, body: stepBody }), asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => {
    const { k, ab } = await loadTask(req, t);
    if (!ab.canUpdate) throw Forbidden('Only the assignee or a manager can add steps');
    const titles = req.body.titles ?? [req.body.title];
    const max = (await app.TaskChecklistItem.max('sort', { where: { taskId: k.id }, transaction: t })) ?? 0;
    if ((await app.TaskChecklistItem.count({ where: { taskId: k.id }, transaction: t })) + titles.length > 50) throw BadRequest('A task can have up to 50 steps');
    await app.TaskChecklistItem.bulkCreate(titles.map((title, i) => ({ tenantId: k.tenantId, taskId: k.id, title, sort: max + i + 1 })), { transaction: t });
    await syncChecklistProgress(t, k);
    return checklistOf(t, k.id);
  });
  return created(res, out);
}));
tasksRouter.patch('/:id/checklist/:itemId', requirePermission('tasks:edit'), validate({ params: z.object({ id: z.string().uuid(), itemId: z.string().uuid() }), body: z.object({ done: z.boolean().optional(), title: z.string().trim().min(1).max(300).optional() }).strict() }), asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => {
    const { k, ab } = await loadTask(req, t);
    if (!ab.canUpdate) throw Forbidden('Only the assignee or a manager can tick steps');
    const item = await app.TaskChecklistItem.findOne({ where: { id: req.params.itemId, taskId: k.id }, transaction: t });
    if (!item) throw NotFound('Step');
    const patch = {};
    if (req.body.title !== undefined) patch.title = req.body.title;
    if (req.body.done !== undefined && req.body.done !== item.done) Object.assign(patch, { done: req.body.done, doneAt: req.body.done ? new Date() : null, doneBy: req.body.done ? req.auth.userId : null });
    await item.update(patch, { transaction: t });
    const before = k.progress;
    const pct = await syncChecklistProgress(t, k);
    if (pct != null && pct !== before) await logActivity(t, req, k, 'PROGRESS', { from: { progress: before }, to: { progress: pct }, body: patch.done !== undefined ? `${patch.done ? 'Ticked' : 'Unticked'}: ${item.title}` : null });
    return { checklist: await checklistOf(t, k.id), progress: k.progress, status: k.status };
  });
  return ok(res, out);
}));
tasksRouter.delete('/:id/checklist/:itemId', requirePermission('tasks:edit'), validate({ params: z.object({ id: z.string().uuid(), itemId: z.string().uuid() }) }), asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => {
    const { k, ab } = await loadTask(req, t);
    if (!ab.canUpdate) throw Forbidden('Only the assignee or a manager can remove steps');
    await app.TaskChecklistItem.destroy({ where: { id: req.params.itemId, taskId: k.id }, transaction: t });
    await syncChecklistProgress(t, k);
    return checklistOf(t, k.id);
  });
  return ok(res, out);
}));

/** "This task waits for <other>". dependsOn: a key such as MJ-9 or T-110, or a task id. Managers only. */
tasksRouter.post('/:id/dependencies', requirePermission('tasks:edit'), validate({ ...idParam, body: z.object({ dependsOn: z.string().trim().min(2).max(60) }).strict() }), asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => {
    const { k, ab } = await loadTask(req, t);
    if (!ab.canManage) throw Forbidden('Only the person who assigned this task or a manager can change what it waits for', 'NOT_TASK_MANAGER');
    const v = req.body.dependsOn;
    const [ref] = refsIn(v);
    const other = /^[0-9a-f-]{36}$/i.test(v) ? await app.Task.findOne({ where: { id: v, deletedAt: null }, transaction: t }) : ref ? await findTaskByRef(t, ref) : null;
    if (!other) throw BadRequest(`No task ${v}`, [{ path: 'dependsOn', message: 'Task not found. Use its key, such as MJ-9.' }]);
    const { created: made } = await addDependency(t, k, other, req.auth.userId);
    if (made) await logActivity(t, req, k, 'EDITED', { body: `Now waits for ${label(other, other.projectId ? await app.Project.findByPk(other.projectId, { attributes: ['code'], transaction: t }) : null)} ${other.title}`.slice(0, 300) });
    return dependenciesOf(t, k.id);
  });
  return ok(res, out);
}));
tasksRouter.delete('/:id/dependencies/:linkId', requirePermission('tasks:edit'), validate({ params: z.object({ id: z.string().uuid(), linkId: z.string().uuid() }) }), asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => {
    const { k, ab } = await loadTask(req, t);
    if (!ab.canManage) throw Forbidden('Only the person who assigned this task or a manager can change what it waits for', 'NOT_TASK_MANAGER');
    await app.TaskDependency.destroy({ where: { id: req.params.linkId, [Op.or]: [{ taskId: k.id }, { dependsOnId: k.id }] }, transaction: t });
    return dependenciesOf(t, k.id);
  });
  return ok(res, out);
}));

// ---------------------------------------------------------------- pull request review, AI drafts
tasksRouter.post('/:id/github/:itemId/review', requirePermission('tasks:edit'), validate({ params: z.object({ id: z.string().uuid(), itemId: z.string().uuid() }), body: z.object({ event: z.enum(['APPROVE', 'REQUEST_CHANGES', 'COMMENT']), body: z.string().trim().max(5000).optional() }).strict() }), asyncHandler(async (req, res) => {
  if (req.body.event !== 'APPROVE' && !req.body.body) throw BadRequest('Write what should change', [{ path: 'body', message: 'Required' }]);
  const out = await req.tx(async (t) => {
    const { k, ab } = await loadTask(req, t);
    if (!ab.canManage) throw Forbidden('Only the person who assigned this task or a manager can review its pull request', 'NOT_TASK_MANAGER');
    const item = await app.GithubItem.findOne({ where: { id: req.params.itemId, taskId: k.id }, transaction: t });
    if (!item) throw NotFound('Pull request');
    const reviewer = (await app.User.findByPk(req.auth.userId, { attributes: ['fullName'], transaction: t }))?.fullName ?? 'a manager';
    const state = await reviewPullRequest(t, { task: k, item, event: req.body.event, body: req.body.body, reviewer });
    await logActivity(t, req, k, 'GITHUB', { body: `${state === 'approved' ? 'Approved' : state === 'changes_requested' ? 'Asked for changes on' : 'Commented on'} pull request #${item.number}${req.body.body ? `: ${req.body.body}` : ''}`.slice(0, 2000) });
    if (state === 'changes_requested' && k.status === 'IN_REVIEW') {
      await k.update({ status: 'IN_PROGRESS', completedAt: null }, { transaction: t });
      await logActivity(t, req, k, 'STATUS', { from: { status: 'IN_REVIEW', progress: k.progress }, to: { status: 'IN_PROGRESS', progress: k.progress } });
      await notifyTaskPeople(t, req, k, { to: ['assignee'], title: `Changes requested: ${label(k)} ${k.title}`.slice(0, 200), body: req.body.body, email: true });
    }
    await audit({ transaction: t, tenantId: req.auth.tenantId, actor: tenantActor(req), action: 'task.github_review', entityType: 'task', entityId: k.id, after: { pr: item.number, state }, req });
    return { state };
  });
  return ok(res, out);
}));

async function aiContext(t, k) {
  const project = k.projectId ? await app.Project.findByPk(k.projectId, { attributes: ['id', 'name', 'description', 'code'], transaction: t }) : null;
  const emp = await app.Employee.findByPk(k.assigneeId, { attributes: ['id', 'designationId'], transaction: t });
  const role = emp?.designationId && app.Designation ? (await app.Designation.findByPk(emp.designationId, { attributes: ['name'], transaction: t }))?.name : null;
  const others = k.projectId ? await app.Task.findAll({ where: { projectId: k.projectId, deletedAt: null, id: { [Op.ne]: k.id } }, attributes: ['number', 'seq', 'title'], order: [['seq', 'ASC NULLS LAST']], limit: 60, transaction: t }) : [];
  return { project, assigneeRole: role, otherTitles: others.map((o) => `${label(o, project)} ${o.title}`) };
}

/** AI draft of "what to do" for one task. Returned for review; nothing is saved. */
tasksRouter.post('/:id/ai-draft', requireFeature('ai_assistant'), requirePermission('tasks:edit'), validate(idParam), asyncHandler(async (req, res) => {
  const { k, ctx } = await req.tx(async (t) => {
    const { k: task, ab } = await loadTask(req, t);
    if (!ab.canManage) throw Forbidden('Only the person who assigned this task or a manager can rewrite its details', 'NOT_TASK_MANAGER');
    return { k: task, ctx: await aiContext(t, task) };
  });
  const draft = await draftTaskDetails({ ...ctx, task: { key: label(k), title: k.title, description: k.description } });
  return ok(res, draft);
}));

const patchBody = z.object({
  title: z.string().trim().min(2).max(200).optional(),
  description: z.string().trim().max(10_000).optional().nullable(),
  assigneeId: z.string().uuid().optional(),
  projectId: z.string().uuid().nullable().optional(),
  priority: z.enum(PRIORITIES).optional(),
  startOn: DATE.nullable().optional(),
  dueOn: DATE.nullable().optional(),
  estimateHours: z.coerce.number().min(0).max(999).nullable().optional(),
  requiresReview: z.boolean().optional(),
  tags: z.array(z.string().trim().min(1).max(30)).max(10).optional(),
}).extend({
  status: z.enum(TASK_STATUSES).optional(),
  progress: z.coerce.number().int().min(0).max(100).optional(),
  blockedReason: z.string().trim().max(1000).nullable().optional(),
  note: z.string().trim().max(2000).optional(),   // optional comment recorded with a status/progress change
  position: z.coerce.number().int().min(1).max(100000).optional(), // place in the project's order (1 = first)
}).strict();
const MANAGER_FIELDS = ['title', 'description', 'assigneeId', 'projectId', 'priority', 'startOn', 'dueOn', 'estimateHours', 'requiresReview', 'tags'];

tasksRouter.patch('/:id', requirePermission('tasks:edit'), validate({ ...idParam, body: patchBody }), asyncHandler(async (req, res) => {
  const b = req.body;
  const task = await req.tx(async (t) => {
    const { k, ab } = await loadTask(req, t);
    if (!ab.canUpdate) throw Forbidden('You cannot update this task');
    const norm = (f, v) => (f === 'estimateHours' ? (v == null ? null : Number(v)) : f === 'tags' ? (v ?? []) : (v ?? null));
    const managerChange = MANAGER_FIELDS.filter((f) => b[f] !== undefined && JSON.stringify(norm(f, b[f])) !== JSON.stringify(norm(f, k[f])));
    if (managerChange.length && !ab.canManage) throw Forbidden('Only the person who assigned this task or a manager can change its details', 'NOT_TASK_MANAGER');
    const patch = {};
    for (const f of managerChange) patch[f] = b[f];
    if (patch.assigneeId) {
      const emp = await loadEmployee(t, patch.assigneeId);
      if (!emp || !recordInScope(req.auth.grants.get('tasks:create')?.scopes ?? [], req.auth.principal, emp)) throw Forbidden('You can only assign tasks to people you manage', 'OUT_OF_SCOPE');
    }
    const startOn = patch.startOn !== undefined ? patch.startOn : k.startOn;
    const dueOn = patch.dueOn !== undefined ? patch.dueOn : k.dueOn;
    if (startOn && dueOn && dueOn < startOn) throw BadRequest('Due date is before the start date', [{ path: 'dueOn', message: 'Must be on or after the start date' }]);

    // status / progress
    let status = b.status ?? k.status;
    let progress = b.progress ?? k.progress;
    if (b.status && b.status !== k.status) {
      if (!ab.canManage) {
        if (k.status === 'DONE' || k.status === 'CANCELLED') throw Forbidden('Ask the person who assigned this task to reopen it', 'REOPEN_NEEDS_MANAGER');
        if (b.status === 'CANCELLED') throw Forbidden('Only the person who assigned this task can cancel it', 'NOT_TASK_MANAGER');
        if (b.status === 'DONE' && k.requiresReview) status = 'IN_REVIEW'; // needs sign-off
      }
      if (status === 'BLOCKED' && !(b.blockedReason ?? k.blockedReason)) throw BadRequest('Say what is blocking the task', [{ path: 'blockedReason', message: 'Required when blocked' }]);
    }
    if (status === 'DONE') progress = 100;
    if (b.progress !== undefined && b.status === undefined && progress === 100 && OPEN.includes(k.status)) status = k.requiresReview && !ab.canManage ? 'IN_REVIEW' : 'DONE';
    if (b.progress !== undefined && b.status === undefined && k.status === 'TODO' && progress > 0 && progress < 100) status = 'IN_PROGRESS';
    patch.status = status; patch.progress = progress;
    patch.completedAt = status === 'DONE' ? (k.completedAt ?? new Date()) : null;
    patch.blockedReason = status === 'BLOCKED' ? (b.blockedReason ?? k.blockedReason) : null;

    const before = { status: k.status, progress: k.progress, assigneeId: k.assigneeId, dueOn: k.dueOn, priority: k.priority, seq: k.seq };
    if (b.position !== undefined && !ab.canManage) throw Forbidden('Only the person who assigned this task or a manager can change the order', 'NOT_TASK_MANAGER');
    if (patch.projectId !== undefined) {
      await nextTaskNumber(t, req.auth.tenantId); // takes the company task lock
      patch.seq = await nextTaskSeq(t, patch.projectId);
    }
    await k.update(patch, { transaction: t });
    if (patch.projectId !== undefined) k.project = patch.projectId ? await app.Project.findByPk(patch.projectId, { attributes: ['id', 'name', 'color', 'code'], transaction: t }) : null;
    if (b.position !== undefined && b.position !== k.seq) {
      const pos = await moveTaskTo(t, k, b.position);
      await logActivity(t, req, k, 'EDITED', { body: `Moved to number ${pos} in the order`, from: { seq: before.seq }, to: { seq: pos } });
    }
    if (before.status !== status && ab.isAssignee && req.auth.principal.employeeId) {
      const me = req.auth.principal.employeeId;
      if (before.status === 'TODO' && status === 'IN_PROGRESS') await startTimer(t, k, me);
      else if (!['TODO', 'IN_PROGRESS'].includes(status)) { const r = await runningTimer(t, me); if (r?.taskId === k.id) await stopTimer(t, me); }
    }
    if (before.status !== status && status === 'DONE') await notifyUnblocked(t, k);
    if (before.status !== status) await logActivity(t, req, k, 'STATUS', { from: { status: before.status, progress: before.progress }, to: { status, progress }, body: b.note ?? (status === 'BLOCKED' ? patch.blockedReason : null) });
    else if (before.progress !== progress) await logActivity(t, req, k, 'PROGRESS', { from: { progress: before.progress }, to: { progress }, body: b.note ?? null });
    else if (b.note) await logActivity(t, req, k, 'COMMENT', { body: b.note });
    if (patch.assigneeId && patch.assigneeId !== before.assigneeId) {
      const emp = await loadEmployee(t, patch.assigneeId);
      await logActivity(t, req, k, 'ASSIGNED', { to: { assignee: name(emp) } });
      await notifyTaskPeople(t, req, k, { to: ['assignee'], title: `Task assigned to you: ${label(k)} ${k.title}`.slice(0, 200), body: k.dueOn ? `Due ${k.dueOn}` : null, email: true });
    }
    const edited = managerChange.filter((f) => f !== 'assigneeId');
    if (edited.length) await logActivity(t, req, k, 'EDITED', { body: `Changed ${edited.join(', ')}`, from: Object.fromEntries(edited.map((f) => [f, before[f] ?? null])), to: Object.fromEntries(edited.map((f) => [f, patch[f]])) });

    // notify the other side about meaningful changes
    if (before.status !== status) {
      if (status === 'IN_REVIEW') await notifyTaskPeople(t, req, k, { to: ['creator'], title: `Ready for review: ${label(k)} ${k.title}`.slice(0, 200), body: b.note ?? null, email: true });
      else if (status === 'DONE') await notifyTaskPeople(t, req, k, { to: ['creator', 'assignee'], title: `Completed: ${label(k)} ${k.title}`.slice(0, 200) });
      else if (status === 'BLOCKED') await notifyTaskPeople(t, req, k, { to: ['creator'], title: `Blocked: ${label(k)} ${k.title}`.slice(0, 200), body: patch.blockedReason, email: true });
      else if (before.status === 'IN_REVIEW' && status === 'IN_PROGRESS') await notifyTaskPeople(t, req, k, { to: ['assignee'], title: `Changes requested: ${label(k)} ${k.title}`.slice(0, 200), body: b.note ?? null, email: true });
      else if (status === 'CANCELLED') await notifyTaskPeople(t, req, k, { to: ['assignee'], title: `Cancelled: ${label(k)} ${k.title}`.slice(0, 200) });
    } else if (edited.includes('dueOn')) {
      await notifyTaskPeople(t, req, k, { to: ['assignee'], title: `New due date for ${label(k)}: ${patch.dueOn ?? 'none'}`, body: k.title });
    }
    return app.Task.findByPk(k.id, { include: include(), transaction: t });
  });
  return ok(res, presentTask(task, { overdue: OPEN.includes(task.status) && !!task.dueOn && task.dueOn < today(req) }));
}));

tasksRouter.post('/:id/comments', requirePermission('tasks:view'), validate({ ...idParam, body: z.object({ body: z.string().trim().min(1).max(5000) }).strict() }), asyncHandler(async (req, res) => {
  const a = await req.tx(async (t) => {
    const { k, ab } = await loadTask(req, t);
    if (!ab.canUpdate && !ab.canView) throw Forbidden();
    const row = await logActivity(t, req, k, 'COMMENT', { body: req.body.body });
    await notifyTaskPeople(t, req, k, { to: ['assignee', 'creator'], title: `${req.auth.user.fullName} commented on ${label(k)}`, body: req.body.body.slice(0, 200) });
    return row;
  });
  return created(res, { id: a.id, kind: a.kind, body: a.body, at: a.createdAt });
}));

tasksRouter.delete('/:id', requirePermission('tasks:delete'), validate(idParam), asyncHandler(async (req, res) => {
  await req.tx(async (t) => {
    const { k, ab } = await loadTask(req, t);
    if (!ab.canDelete) throw Forbidden('Only the person who created this task or a manager can delete it');
    await k.update({ deletedAt: new Date() }, { transaction: t });
    await audit({ transaction: t, tenantId: req.auth.tenantId, actor: tenantActor(req), action: 'task.delete', entityType: 'task', entityId: k.id, before: { title: k.title, number: k.number }, req });
  });
  return ok(res, { deleted: true });
}));

// ============================================================================ projects
export const projectsRouter = Router();
const projectBody = z.object({
  name: z.string().trim().min(2).max(120),
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{2,12}$/).nullable().optional(),
  description: z.string().trim().max(5000).nullable().optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#2453d6'),
  status: z.enum(['ACTIVE', 'ON_HOLD', 'COMPLETED', 'ARCHIVED']).default('ACTIVE'),
  leadEmployeeId: z.string().uuid().nullable().optional(),
  startsOn: DATE.nullable().optional(),
  endsOn: DATE.nullable().optional(),
  autoReview: z.boolean().default(false),
  autoReviewHours: z.coerce.number().int().min(1).max(720).default(24),
}).strict();

projectsRouter.get('/', requirePermission('projects:view'), validate({ query: z.object({ status: z.string().max(60).optional() }).strict() }), asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => {
    const where = { deletedAt: null, ...(req.query.status && { status: req.query.status.split(',') }) };
    const rows = await app.Project.findAll({ where, include: [{ model: app.Employee, as: 'lead', attributes: ['id', 'firstName', 'lastName'] }], order: [['status', 'ASC'], ['name', 'ASC']], transaction: t });
    const ids = rows.map((p) => p.id);
    const fn = app.Task.sequelize.fn; const col = app.Task.sequelize.col;
    const counts = await app.Task.findAll({ where: { deletedAt: null, projectId: ids.length ? ids : null }, attributes: ['projectId', 'status', [fn('count', '*'), 'n']], group: ['projectId', 'status'], raw: true, transaction: t });
    const today = localDate(new Date(), req.auth.ctx.tenant.timezone);
    const weekAgo = new Date(Date.now() - 7 * 86_400_000);
    const overdue = await app.Task.findAll({ where: { deletedAt: null, projectId: ids.length ? ids : null, status: { [Op.notIn]: ['DONE', 'CANCELLED'] }, dueOn: { [Op.lt]: today } }, attributes: ['projectId', [fn('count', '*'), 'n']], group: ['projectId'], raw: true, transaction: t });
    const doneWeek = await app.Task.findAll({ where: { deletedAt: null, projectId: ids.length ? ids : null, status: 'DONE', completedAt: { [Op.gte]: weekAgo } }, attributes: ['projectId', [fn('count', '*'), 'n']], group: ['projectId'], raw: true, transaction: t });
    const team = await app.Task.findAll({ where: { deletedAt: null, projectId: ids.length ? ids : null, status: { [Op.ne]: 'CANCELLED' } }, attributes: ['projectId', 'assigneeId', [fn('count', '*'), 'n']], group: ['projectId', 'assigneeId'], raw: true, transaction: t });
    const people = new Map((await app.Employee.findAll({ where: { id: [...new Set(team.map((x) => x.assigneeId))] }, attributes: ['id', 'firstName', 'lastName'], transaction: t })).map((e) => [e.id, name(e)]));
    // GitHub, per project: linked repositories, open PRs, merged this week, last activity.
    const repos = await app.GithubRepo.findAll({ where: { projectId: ids.length ? ids : null }, attributes: ['projectId', 'repoId', 'fullName', 'htmlUrl'], raw: true, transaction: t });
    const repoIds = repos.map((r) => r.repoId);
    const openPrs = repoIds.length ? await app.GithubItem.findAll({ where: { repoId: repoIds, kind: 'PR', state: 'OPEN' }, attributes: ['repoId', [fn('count', '*'), 'n']], group: ['repoId'], raw: true, transaction: t }) : [];
    const merged = repoIds.length ? await app.GithubItem.findAll({ where: { repoId: repoIds, kind: 'PR', mergedAt: { [Op.gte]: weekAgo } }, attributes: ['repoId', [fn('count', '*'), 'n']], group: ['repoId'], raw: true, transaction: t }) : [];
    const last = repoIds.length ? await app.GithubEvent.findAll({ where: { repoId: repoIds }, attributes: ['repoId', [fn('max', col('occurred_at')), 'at']], group: ['repoId'], raw: true, transaction: t }) : [];
    const sumFor = (list, keys, key = 'repoId') => list.filter((x) => keys.includes(x[key])).reduce((s, x) => s + Number(x.n), 0);
    return rows.map((p) => {
      const c = counts.filter((x) => x.projectId === p.id);
      const by = (st) => c.filter((x) => x.status === st).reduce((s, x) => s + Number(x.n), 0);
      const total = c.reduce((s, x) => s + Number(x.n), 0);
      const done = by('DONE'); const cancelled = by('CANCELLED');
      const mine = repos.filter((r) => r.projectId === p.id); const mineIds = mine.map((r) => r.repoId);
      const lastAt = last.filter((x) => mineIds.includes(x.repoId)).map((x) => new Date(x.at)).sort((a, b) => b - a)[0] ?? null;
      const members = team.filter((x) => x.projectId === p.id).sort((a, b) => Number(b.n) - Number(a.n)).map((x) => ({ id: x.assigneeId, name: people.get(x.assigneeId) ?? '?', tasks: Number(x.n) }));
      return {
        ...p.toJSON(), lead: p.lead ? { id: p.lead.id, name: name(p.lead) } : null,
        tasks: {
          total, done, open: total - done - cancelled, percent: total - cancelled > 0 ? Math.round((done / (total - cancelled)) * 100) : 0,
          byStatus: { TODO: by('TODO'), IN_PROGRESS: by('IN_PROGRESS'), IN_REVIEW: by('IN_REVIEW'), BLOCKED: by('BLOCKED'), DONE: done },
          overdue: sumFor(overdue, [p.id], 'projectId'), doneThisWeek: sumFor(doneWeek, [p.id], 'projectId'),
        },
        team: members.slice(0, 8),
        github: mine.length ? { repos: mine.map((r) => ({ fullName: r.fullName, url: r.htmlUrl })), openPrs: sumFor(openPrs, mineIds), mergedThisWeek: sumFor(merged, mineIds), lastActivityAt: lastAt } : null,
      };
    });
  });
  return ok(res, out);
}));
/**
 * AI drafts for a project's tasks whose details are empty or very short (up to 8 per call, in project order).
 * Returned for review; nothing is saved. Pass skip to continue after the first batch.
 */
projectsRouter.post('/:id/ai-drafts', requireFeature('ai_assistant'), requirePermission('projects:edit'), validate({ ...idParam, body: z.object({ skip: z.array(z.string().uuid()).max(500).default([]) }).strict() }), asyncHandler(async (req, res) => {
  const { tasks, ctxs, left } = await req.tx(async (t) => {
    const p = await app.Project.findOne({ where: { id: req.params.id, deletedAt: null }, transaction: t });
    if (!p) throw NotFound('Project');
    const thin = (await app.Task.findAll({ where: { projectId: p.id, deletedAt: null, status: ['TODO', 'IN_PROGRESS', 'BLOCKED'], ...(req.body.skip.length ? { id: { [Op.notIn]: req.body.skip } } : {}) }, include: [{ model: app.Project, as: 'project', attributes: ['id', 'code'] }], order: [['seq', 'ASC NULLS LAST'], ['number', 'ASC']], transaction: t }))
      .filter((k) => (k.description ?? '').replace(/\s+/g, ' ').trim().length < 80);
    const batch = thin.slice(0, 8);
    const c = []; for (const k of batch) c.push(await aiContext(t, k));
    return { tasks: batch, ctxs: c, left: thin.length - batch.length };
  });
  const drafts = [];
  for (let i = 0; i < tasks.length; i += 1) {
    const k = tasks[i];
    try {
      drafts.push({ taskId: k.id, key: label(k), title: k.title, current: k.description, ...(await draftTaskDetails({ ...ctxs[i], task: { key: label(k), title: k.title, description: k.description } })) });
    } catch (err) {
      if (err.status === 503) throw err;
      drafts.push({ taskId: k.id, key: label(k), title: k.title, current: k.description, error: err.message });
      if (err.status === 429) break;
    }
  }
  return ok(res, { drafts, left });
}));

/** Run the automatic review now on every task of the project that waits for review (up to 10). */
projectsRouter.post('/:id/review-now', requirePermission('projects:edit'), validate(idParam), asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => {
    const p = await app.Project.findOne({ where: { id: req.params.id, deletedAt: null }, transaction: t });
    if (!p) throw NotFound('Project');
    if (!p.autoReview) throw BadRequest('Turn on automatic review for this project first (Edit project)');
    const r = await reviewWaiting(t, { projectId: p.id, force: true });
    await audit({ transaction: t, tenantId: req.auth.tenantId, actor: tenantActor(req), action: 'project.review_now', entityType: 'project', entityId: p.id, after: { approved: r.approved, changes: r.changes }, req });
    return { ...r, ai: !!aiConfig().apiKey };
  });
  return ok(res, out);
}));

/** Progress, burn-down, speed and expected finish for one project. */
projectsRouter.get('/:id/health', requirePermission('projects:view'), validate(idParam), asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => {
    const p = await app.Project.findOne({ where: { id: req.params.id, deletedAt: null }, transaction: t });
    if (!p) throw NotFound('Project');
    return projectHealth(t, p, { tz: req.auth.ctx.tenant.timezone });
  });
  return ok(res, out);
}));

projectsRouter.post('/', requirePermission('projects:create'), validate({ body: projectBody }), asyncHandler(async (req, res) => {
  const p = await req.tx(async (t) => {
    if (req.body.code && await app.Project.count({ where: { code: req.body.code, deletedAt: null }, transaction: t })) throw Conflict('A project with this code already exists', 'DUPLICATE', [{ path: 'code', message: 'Already used' }]);
    const row = await app.Project.create({ ...req.body, tenantId: req.auth.tenantId, createdBy: req.auth.userId }, { transaction: t });
    await audit({ transaction: t, tenantId: req.auth.tenantId, actor: tenantActor(req), action: 'project.create', entityType: 'project', entityId: row.id, after: { name: row.name }, req });
    return row;
  });
  return created(res, p);
}));
projectsRouter.patch('/:id', requirePermission('projects:edit'), validate({ ...idParam, body: patchOf(projectBody) }), asyncHandler(async (req, res) => {
  const p = await req.tx(async (t) => {
    const row = await app.Project.findOne({ where: { id: req.params.id, deletedAt: null }, transaction: t });
    if (!row) throw NotFound('Project');
    if (req.body.code && req.body.code !== row.code && await app.Project.count({ where: { code: req.body.code, deletedAt: null }, transaction: t })) throw Conflict('A project with this code already exists', 'DUPLICATE', [{ path: 'code', message: 'Already used' }]);
    await row.update(req.body, { transaction: t });
    return row;
  });
  return ok(res, p);
}));

// ============================================================================ daily work reports
export const workReportsRouter = Router();

function presentReport(r, extra = {}) {
  const j = r.toJSON ? r.toJSON() : r;
  return {
    id: j.id, date: j.reportDate, status: j.status, summary: j.summary, challenges: j.challenges, planNext: j.planNext, hours: Number(j.hours ?? 0),
    submittedAt: j.submittedAt, reviewedAt: j.reviewedAt, rating: j.rating, feedback: j.feedback,
    reviewer: j.reviewer ? { id: j.reviewer.id, name: j.reviewer.fullName } : null,
    filedBy: j.filer ? { id: j.filer.id, name: j.filer.fullName } : null, // set when an administrator filed it for the employee
    employee: j.employee ? { id: j.employee.id, name: name(j.employee), employeeCode: j.employee.employeeCode } : { id: j.employeeId },
    items: (j.items ?? []).sort((a, b) => a.sortOrder - b.sortOrder).map((i) => ({
      id: i.id, description: i.description, hours: Number(i.hours), progress: i.progress, completed: i.completed,
      task: i.task ? { id: i.task.id, key: label(i.task), title: i.task.title, status: i.task.status, progress: i.task.progress } : null,
    })),
    ...extra,
  };
}
const reportInclude = () => [
  { model: app.Employee, as: 'employee', attributes: EMP },
  { model: app.User, as: 'reviewer', attributes: ['id', 'fullName'] },
  { model: app.User, as: 'filer', attributes: ['id', 'fullName'] },
  { model: app.WorkReportItem, as: 'items', include: [{ model: app.Task, as: 'task', attributes: ['id', 'number', 'seq', 'title', 'status', 'progress'], include: [{ model: app.Project, as: 'project', attributes: ['id', 'code'] }] }] },
];

/** The employee an administrator is filing for. Must run after requirePermission('work_reports:manage'). */
async function employeeToFileFor(req, t) {
  const e = await loadEmployee(t, req.params.employeeId);
  if (!e || !recordInScope(req.scopes, req.auth.principal, e)) throw NotFound('Employee');
  if (e.id === req.auth.principal.employeeId) throw BadRequest('This is your own report. Fill it in under Daily report');
  return e;
}
/** An administrator only changes reports an administrator filed; what the employee wrote stays theirs. */
const writtenByEmployee = (r) => !!r && !r.filedBy;
const OPEN_REPORT = ['DRAFT', 'CHANGES_REQUESTED'];

/** A report for a date, plus what is needed to fill it in (open tasks, attendance). */
async function reportForm(req, res, { forEmployee = false } = {}) {
  const own = req.auth.principal.employeeId;
  if (!forEmployee && !own) throw BadRequest('Your login is not linked to an employee record');
  const date = req.query.date ?? today(req);
  const out = await req.tx(async (t) => {
    const person = forEmployee ? await employeeToFileFor(req, t) : null;
    const emp = person?.id ?? own;
    let r = await app.WorkReport.findOne({ where: { employeeId: emp, reportDate: date }, include: reportInclude(), transaction: t });
    const tasks = await app.Task.findAll({ where: { deletedAt: null, assigneeId: emp, [Op.or]: [{ status: OPEN }, { completedAt: { [Op.gte]: new Date(Date.now() - 2 * 86_400_000) } }] }, include: [{ model: app.Project, as: 'project', attributes: ['id', 'name', 'color'] }], order: [['dueOn', 'ASC NULLS LAST']], transaction: t });
    const att = await app.AttendanceRecord.findOne({ where: { employeeId: emp, workDate: date }, attributes: ['status', 'clockIn', 'clockOut', 'workedMinutes', 'lateMinutes'], transaction: t });
    const recent = await app.WorkReport.findAll({ where: { employeeId: emp, reportDate: { [Op.lt]: date } }, attributes: ['id', 'reportDate', 'status', 'rating', 'feedback', 'hours', 'reviewedAt'], order: [['reportDate', 'DESC']], limit: 10, transaction: t });
    // A draft the employee is writing is private: say that it exists, not what it says.
    const theirs = forEmployee && writtenByEmployee(r);
    const editable = !theirs && (!r || OPEN_REPORT.includes(r.status));
    if (theirs && r.status === 'DRAFT') r = null;
    return {
      date, report: r ? presentReport(r) : null, editable,
      ...(forEmployee && { employee: { id: person.id, name: name(person), employeeCode: person.employeeCode }, writtenByEmployee: theirs }),
      tasks: tasks.map((k) => presentTask(k)), attendance: att,
      recent: recent.map((x) => ({ id: x.id, date: x.reportDate, status: x.status, rating: x.rating, feedback: x.feedback, hours: Number(x.hours) })),
    };
  });
  return ok(res, out);
}
const reportDay = { query: z.object({ date: DATE.optional() }).strict() };
workReportsRouter.get('/mine', requirePermission('work_reports:create'), validate(reportDay), asyncHandler((req, res) => reportForm(req, res)));
workReportsRouter.get('/for/:employeeId', requirePermission('work_reports:manage'), validate({ params: z.object({ employeeId: z.string().uuid() }), ...reportDay }), asyncHandler((req, res) => reportForm(req, res, { forEmployee: true })));

/** AI review of daily reports: on/off for the company. */
workReportsRouter.get('/ai-review', requirePermission('work_reports:approve'), asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => ({ enabled: await aiReportReviewOn(t), ai: !!aiConfig().apiKey, waiting: await app.WorkReport.count({ where: { status: 'SUBMITTED' }, transaction: t }) }));
  return ok(res, out);
}));
workReportsRouter.put('/ai-review', requirePermission('work_reports:approve'), validate({ body: z.object({ enabled: z.boolean() }).strict() }), asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => {
    const [row] = await app.TenantSetting.findOrCreate({ where: { key: AI_REPORT_SETTING }, defaults: { tenantId: req.auth.tenantId, value: { enabled: req.body.enabled } }, transaction: t });
    await row.update({ value: { enabled: req.body.enabled } }, { transaction: t });
    await audit({ transaction: t, tenantId: req.auth.tenantId, actor: tenantActor(req), action: 'work_report.ai_review_setting', entityType: 'tenant_setting', entityId: row.id, after: { enabled: req.body.enabled }, req });
    return { enabled: req.body.enabled, ai: !!aiConfig().apiKey };
  });
  return ok(res, out);
}));
/** Review the waiting reports now (up to 15). */
workReportsRouter.post('/ai-review/run', requirePermission('work_reports:approve'), asyncHandler(async (req, res) => {
  if (!aiConfig().apiKey) throw BadRequest('The AI is not set up on this server yet. Add an AI key first.');
  const out = await req.tx(async (t) => {
    if (!(await aiReportReviewOn(t))) throw BadRequest('Turn on AI review of daily reports first');
    return reviewWaitingReports(t, { tz: req.auth.ctx.tenant.timezone, force: true });
  });
  return ok(res, out);
}));

/** End-of-day wrap-up: today's work built from task activity and the timer, ready to save as the report. */
workReportsRouter.get('/mine/draft', requirePermission('work_reports:create'), asyncHandler(async (req, res) => {
  const emp = req.auth.principal.employeeId;
  if (!emp) throw BadRequest('Your login is not linked to an employee record');
  const tz = req.auth.ctx.tenant.timezone;
  const now = new Date();
  const out = await req.tx(async (t) => {
    const date = localDate(now, tz);
    const report = await app.WorkReport.findOne({ where: { employeeId: emp, reportDate: date }, attributes: ['id', 'status'], transaction: t });
    const att = await app.AttendanceRecord.findOne({ where: { employeeId: emp, workDate: date }, attributes: ['clockIn', 'clockOut', 'workedMinutes'], transaction: t });
    let worked = null;
    if (att?.clockIn) {
      if (att.clockOut && att.workedMinutes) worked = att.workedMinutes;
      else { const m = Math.round(((att.clockOut ? new Date(att.clockOut) : now) - new Date(att.clockIn)) / 60_000); worked = Math.max(0, m); }
    }
    const plan = await dayPlan(t, emp, { tz, now });
    const draft = await wrapUpDraft(t, emp, { tz, now, workedMinutes: worked, nextTasks: plan ? [...plan.today, ...plan.next] : [] });
    return { ...draft, report: report ? { id: report.id, status: report.status } : null, editable: !report || ['DRAFT', 'CHANGES_REQUESTED'].includes(report.status), timer: plan?.timer ?? null };
  });
  return ok(res, out);
}));

const itemBody = z.object({
  taskId: z.string().uuid().nullable().optional(),
  description: z.string().trim().min(1).max(2000),
  hours: z.coerce.number().min(0).max(24).default(0),
  progress: z.coerce.number().int().min(0).max(100).nullable().optional(),
  completed: z.boolean().default(false),
}).strict();
const reportBody = z.object({
  summary: z.string().trim().max(10_000).nullable().optional(),
  challenges: z.string().trim().max(5000).nullable().optional(),
  planNext: z.string().trim().max(5000).nullable().optional(),
  hours: z.coerce.number().min(0).max(24).optional(),
  items: z.array(itemBody).max(40).default([]),
  submit: z.boolean().default(false),
}).strict();

async function saveReport(req, res, { forEmployee = false } = {}) {
  const own = req.auth.principal.employeeId;
  if (!forEmployee && !own) throw BadRequest('Your login is not linked to an employee record');
  const { date } = req.params;
  const td = today(req);
  if (date > td) throw BadRequest('You cannot write a report for a future date');
  if (date < addDays(td, -14)) throw BadRequest('Reports can only be written for the last 14 days');
  const b = req.body;
  const itemHours = b.items.reduce((s, i) => s + i.hours, 0);
  const hours = b.items.length ? Math.round(itemHours * 100) / 100 : (b.hours ?? 0);
  if (hours > 24) throw BadRequest('Total hours cannot be more than 24', [{ path: 'hours', message: 'Too many hours' }]);
  if (b.submit && !b.items.length && !b.summary) throw BadRequest('Add the work you did before submitting', [{ path: 'summary', message: 'Describe what you completed, or add tasks' }]);

  const report = await req.tx(async (t) => {
    const emp = forEmployee ? (await employeeToFileFor(req, t)).id : own;
    let r = await app.WorkReport.findOne({ where: { employeeId: emp, reportDate: date }, transaction: t });
    if (forEmployee && writtenByEmployee(r)) throw Conflict('The employee has already written this report. Only they can change it.', 'EMPLOYEE_REPORT');
    if (r && !OPEN_REPORT.includes(r.status)) throw Conflict(r.status === 'APPROVED' ? 'This report has been approved and is locked' : 'This report is waiting for review. It can be changed if your manager asks for changes.', 'REPORT_LOCKED');
    const taskIds = b.items.map((i) => i.taskId).filter(Boolean);
    const tasks = taskIds.length ? await app.Task.findAll({ where: { id: taskIds, deletedAt: null }, transaction: t }) : [];
    for (const id of taskIds) {
      const k = tasks.find((x) => x.id === id);
      if (!k || k.assigneeId !== emp) throw BadRequest(forEmployee ? 'The report can only include tasks assigned to this employee' : 'You can only report on tasks assigned to you', [{ path: 'items', message: 'Unknown task' }]);
    }
    const fields = { summary: b.summary ?? null, challenges: b.challenges ?? null, planNext: b.planNext ?? null, hours, filedBy: forEmployee ? req.auth.userId : null };
    const wasResubmit = r?.status === 'CHANGES_REQUESTED';
    if (!r) r = await app.WorkReport.create({ tenantId: req.auth.tenantId, employeeId: emp, reportDate: date, status: 'DRAFT', ...fields }, { transaction: t });
    else await r.update(fields, { transaction: t });
    const oldTaskIds = (await app.WorkReportItem.findAll({ where: { reportId: r.id }, attributes: ['taskId'], raw: true, transaction: t })).map((x) => x.taskId);
    await app.WorkReportItem.destroy({ where: { reportId: r.id }, transaction: t });
    await app.WorkReportItem.bulkCreate(b.items.map((i, n) => ({ tenantId: req.auth.tenantId, reportId: r.id, taskId: i.taskId ?? null, description: i.description, hours: i.hours, progress: i.progress ?? null, completed: i.completed, sortOrder: n })), { transaction: t });

    if (b.submit) {
      await r.update({ status: 'SUBMITTED', submittedAt: new Date(), ...(wasResubmit ? {} : { rating: null, reviewerId: null, reviewedAt: null }) }, { transaction: t });
      // carry the day's progress into the tasks
      for (const i of b.items.filter((x) => x.taskId)) {
        const k = tasks.find((x) => x.id === i.taskId);
        if (!OPEN.includes(k.status)) continue;
        const before = { status: k.status, progress: k.progress };
        const progress = i.completed ? 100 : (i.progress ?? k.progress);
        let status = k.status;
        if (i.completed) status = k.requiresReview ? 'IN_REVIEW' : 'DONE';
        else if (k.status === 'TODO' && (progress > 0 || i.hours > 0)) status = 'IN_PROGRESS';
        await k.update({ progress, status, completedAt: status === 'DONE' ? new Date() : null }, { transaction: t });
        await logActivity(t, req, k, 'REPORT', { body: `${i.hours ? `${i.hours} h on ${date}: ` : `${date}: `}${i.description}`, from: before, to: { status, progress } });
        if (status !== before.status && (status === 'DONE' || status === 'IN_REVIEW')) {
          await notifyTaskPeople(t, req, k, { to: ['creator'], title: `${status === 'DONE' ? 'Completed' : 'Ready for review'}: ${label(k)} ${k.title}`.slice(0, 200), body: i.description.slice(0, 200), email: status === 'IN_REVIEW' });
        }
      }
      await recomputeLoggedHours(t, [...taskIds, ...oldTaskIds]);
      const employee = await loadEmployee(t, emp);
      const reviewers = (await reviewerUserIds(t, employee)).filter((u) => u !== req.auth.userId);
      await notifyUsers(t, reviewers, { type: 'work_report', title: `${wasResubmit ? 'Updated daily report' : 'Daily report'} from ${name(employee)} (${date})`, body: (b.summary || b.items.map((i) => i.description).join('; ')).slice(0, 200), link: `/work-reports/${r.id}` });
      const self = forEmployee ? await userIdForEmployee(t, emp) : null;
      if (self) await notifyUsers(t, [self], { type: 'work_report', title: `${req.auth.user.fullName} filed your daily report for ${date}`, body: (b.summary || b.items.map((i) => i.description).join('; ')).slice(0, 200), link: `/my-work/report?date=${date}` });
    }
    if (forEmployee) await audit({ transaction: t, tenantId: req.auth.tenantId, actor: tenantActor(req), action: 'work_report.file_for_employee', entityType: 'work_report', entityId: r.id, after: { employeeId: emp, date, hours, submitted: b.submit }, req });
    return app.WorkReport.findByPk(r.id, { include: reportInclude(), transaction: t });
  });
  if (b.submit) await queueReportReview({ tenantId: req.auth.tenantId, reportId: report.id, timezone: req.auth.ctx.tenant.timezone });
  return ok(res, presentReport(report));
}
workReportsRouter.put('/mine/:date', requirePermission('work_reports:create'), validate({ params: z.object({ date: DATE }), body: reportBody }), asyncHandler((req, res) => saveReport(req, res)));
workReportsRouter.put('/for/:employeeId/:date', requirePermission('work_reports:manage'), validate({ params: z.object({ employeeId: z.string().uuid(), date: DATE }), body: reportBody }), asyncHandler((req, res) => saveReport(req, res, { forEmployee: true })));

/** Team reports (drafts are private to their author). */
workReportsRouter.get('/', requirePermission('work_reports:view'), validate({
  query: z.object({
    from: DATE.optional(), to: DATE.optional(), status: z.enum(['SUBMITTED', 'CHANGES_REQUESTED', 'APPROVED', 'ALL']).default('ALL'),
    employeeId: z.string().uuid().optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(50),
  }).strict(),
}), asyncHandler(async (req, res) => {
  const q = req.query;
  const td = today(req);
  const out = await req.tx(async (t) => {
    const ids = await employeeIdsInScope(t, req.scopes, req.auth.principal);
    const where = {
      reportDate: { [Op.between]: [q.from ?? addDays(td, -30), q.to ?? td] },
      [Op.or]: [{ status: { [Op.ne]: 'DRAFT' } }, { employeeId: req.auth.principal.employeeId ?? null }],
      ...(q.status !== 'ALL' && { status: q.status }),
      ...(ids !== null && { employeeId: ids }),
      ...(q.employeeId && { employeeId: ids === null || ids.includes(q.employeeId) ? q.employeeId : null }),
    };
    const { rows, count } = await app.WorkReport.findAndCountAll({ where, include: reportInclude(), order: [['reportDate', 'DESC'], ['submittedAt', 'DESC']], limit: q.pageSize, offset: (q.page - 1) * q.pageSize, distinct: true, transaction: t });
    return { rows: rows.map((r) => presentReport(r)), count };
  });
  return ok(res, out.rows, pageMeta(q, out.count));
}));

/** People in my scope who were at work on a day but have not submitted a report. */
workReportsRouter.get('/missing', requirePermission('work_reports:approve'), validate({ query: z.object({ date: DATE.optional() }).strict() }), asyncHandler(async (req, res) => {
  const date = req.query.date ?? today(req);
  const out = await req.tx(async (t) => {
    const ids = await employeeIdsInScope(t, wideScopes(req.scopes), req.auth.principal);
    const present = await app.AttendanceRecord.findAll({ where: { workDate: date, status: ['PRESENT', 'LATE', 'HALF_DAY'], ...(ids !== null && { employeeId: ids }) }, attributes: ['employeeId', 'clockIn'], transaction: t });
    const submitted = new Set((await app.WorkReport.findAll({ where: { reportDate: date, status: { [Op.ne]: 'DRAFT' } }, attributes: ['employeeId'], transaction: t })).map((r) => r.employeeId));
    const missing = present.filter((p) => !submitted.has(p.employeeId) && p.employeeId !== req.auth.principal.employeeId);
    const emps = missing.length ? await app.Employee.findAll({ where: { id: missing.map((m) => m.employeeId) }, attributes: ['id', 'firstName', 'lastName', 'employeeCode'], transaction: t }) : [];
    return { date, employees: emps.map((e) => ({ id: e.id, name: name(e), employeeCode: e.employeeCode })) };
  });
  return ok(res, out);
}));

async function loadReport(req, t) {
  const r = await app.WorkReport.findByPk(req.params.id, { include: reportInclude(), transaction: t });
  if (!r) throw NotFound('Report');
  const own = r.employeeId === req.auth.principal.employeeId;
  const viewScopes = req.auth.grants.get('work_reports:view')?.scopes ?? [];
  if (!own && (r.status === 'DRAFT' || !recordInScope(viewScopes, req.auth.principal, r.employee))) throw NotFound('Report');
  // Whoever filed a report for someone does not also rate it.
  const canReview = !own && r.filedBy !== req.auth.userId && r.status !== 'DRAFT' && recordInScope(wideScopes(req.auth.grants.get('work_reports:approve')?.scopes ?? []), req.auth.principal, r.employee);
  return { r, own, canReview };
}

workReportsRouter.get('/:id', requirePermission('work_reports:view'), validate(idParam), asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => {
    const { r, own, canReview } = await loadReport(req, t);
    const att = await app.AttendanceRecord.findOne({ where: { employeeId: r.employeeId, workDate: r.reportDate }, attributes: ['status', 'clockIn', 'clockOut', 'workedMinutes', 'lateMinutes'], transaction: t });
    const openTasks = await app.Task.count({ where: { assigneeId: r.employeeId, deletedAt: null, status: OPEN }, transaction: t });
    const overdue = await app.Task.count({ where: { assigneeId: r.employeeId, deletedAt: null, status: OPEN, dueOn: { [Op.lt]: today(req) } }, transaction: t });
    return presentReport(r, { attendance: att, own, canReview, context: { openTasks, overdue } });
  });
  return ok(res, out);
}));

workReportsRouter.post('/:id/review', requirePermission('work_reports:approve'), validate({
  ...idParam,
  body: z.object({ decision: z.enum(['APPROVE', 'REQUEST_CHANGES']), rating: z.coerce.number().int().min(1).max(5).optional(), feedback: z.string().trim().max(5000).optional() }).strict(),
}), asyncHandler(async (req, res) => {
  const b = req.body;
  if (b.decision === 'REQUEST_CHANGES' && !b.feedback) throw BadRequest('Say what needs to change', [{ path: 'feedback', message: 'Required when asking for changes' }]);
  if (b.decision === 'APPROVE' && !b.rating) throw BadRequest('Give a rating from 1 to 5', [{ path: 'rating', message: 'Required' }]);
  const report = await req.tx(async (t) => {
    const { r, canReview } = await loadReport(req, t);
    if (!canReview) throw Forbidden('You cannot review this report');
    if (!['SUBMITTED', 'APPROVED'].includes(r.status)) throw Conflict('This report is not waiting for review', 'NOT_SUBMITTED');
    await r.update({ status: b.decision === 'APPROVE' ? 'APPROVED' : 'CHANGES_REQUESTED', rating: b.decision === 'APPROVE' ? b.rating : r.rating, feedback: b.feedback ?? null, reviewerId: req.auth.userId, reviewedAt: new Date() }, { transaction: t });
    const uid = (await app.User.findOne({ where: { employeeId: r.employeeId }, attributes: ['id'], transaction: t }))?.id;
    if (uid) {
      await notifyUsers(t, [uid], b.decision === 'APPROVE'
        ? { type: 'work_report', title: `Your report for ${r.reportDate} was reviewed: ${'★'.repeat(b.rating)}${'☆'.repeat(5 - b.rating)}`, body: b.feedback ?? null, link: `/work-reports/${r.id}`, email: !!b.feedback }
        : { type: 'work_report', title: `Changes requested on your report for ${r.reportDate}`, body: b.feedback, link: `/my-work/report?date=${r.reportDate}`, email: true });
    }
    await audit({ transaction: t, tenantId: req.auth.tenantId, actor: tenantActor(req), action: 'work_report.review', entityType: 'work_report', entityId: r.id, after: { decision: b.decision, rating: b.rating ?? null }, req });
    return app.WorkReport.findByPk(r.id, { include: reportInclude(), transaction: t });
  });
  return ok(res, presentReport(report));
}));

// ============================================================================ performance
export const performanceRouter = Router();
const range = z.object({ from: DATE.optional(), to: DATE.optional(), departmentId: z.string().uuid().optional(), branchId: z.string().uuid().optional() }).strict();

performanceRouter.get('/', requirePermission('work_reports:view'), validate({ query: range }), asyncHandler(async (req, res) => {
  const td = today(req);
  const from = req.query.from ?? addDays(td, -29);
  const to = req.query.to ?? td;
  const out = await req.tx(async (t) => {
    let ids = await employeeIdsInScope(t, req.scopes, req.auth.principal);
    if (req.query.departmentId || req.query.branchId) {
      const filtered = await app.Employee.findAll({ where: { deletedAt: null, ...(req.query.departmentId && { departmentId: req.query.departmentId }), ...(req.query.branchId && { branchId: req.query.branchId }), ...(ids !== null && { id: ids }) }, attributes: ['id'], raw: true, transaction: t });
      ids = filtered.map((e) => e.id);
    }
    const rows = await performance(t, { ids, from, to, tz: req.auth.ctx.tenant.timezone, today: td });
    const scored = rows.filter((r) => r.score != null);
    return {
      from, to, rows,
      totals: {
        employees: rows.length,
        avgScore: scored.length ? Math.round(scored.reduce((s, r) => s + r.score, 0) / scored.length) : null,
        completed: rows.reduce((s, r) => s + r.tasks.completed, 0),
        overdue: rows.reduce((s, r) => s + r.tasks.overdue, 0),
        reportsSubmitted: rows.reduce((s, r) => s + r.reports.submitted, 0),
        awaitingReview: rows.reduce((s, r) => s + r.reports.awaitingReview, 0),
      },
    };
  });
  return ok(res, out);
}));

/** One employee: indicators, weekly trend and recent feedback. Own record always allowed. */
async function employeePerformance(req, t, from, to) {
  const td = today(req);
  const emp = await loadEmployee(t, req.params.id);
  if (!emp) throw NotFound('Employee');
  const own = emp.id === req.auth.principal.employeeId;
  if (!own && !recordInScope(req.auth.grants.get('work_reports:view')?.scopes ?? [], req.auth.principal, emp)) throw NotFound('Employee');
  const tz = req.auth.ctx.tenant.timezone;
  const [row] = await performance(t, { ids: [emp.id], from, to, tz, today: td });
  const trend = await weeklyTrend(t, emp.id, { weeks: 8, today: td, tz });
  const feedback = await app.WorkReport.findAll({ where: { employeeId: emp.id, reviewedAt: { [Op.ne]: null } }, include: [{ model: app.User, as: 'reviewer', attributes: ['id', 'fullName'] }], order: [['reviewedAt', 'DESC']], limit: 8, transaction: t });
  return { from, to, ...(row ?? {}), trend, feedback: feedback.map((f) => ({ id: f.id, date: f.reportDate, status: f.status, rating: f.rating, feedback: f.feedback, reviewer: f.reviewer?.fullName ?? null, at: f.reviewedAt })) };
}
const perfRange = (req) => { const td = today(req); return [req.query.from ?? addDays(td, -29), req.query.to ?? td]; };

performanceRouter.get('/employees/:id', validate({ ...idParam, query: range.pick({ from: true, to: true }) }), asyncHandler(async (req, res) => {
  const [from, to] = perfRange(req);
  return ok(res, await req.tx((t) => employeePerformance(req, t, from, to)));
}));

/** The same page as a PDF on the company letterhead, e.g. for a review meeting or the personnel file. */
performanceRouter.get('/employees/:id/pdf', validate({ ...idParam, query: range.pick({ from: true, to: true }) }), asyncHandler(async (req, res) => {
  const [from, to] = perfRange(req);
  if (from > to) throw BadRequest('The start date is after the end date');
  const { data, head, images, color } = await req.tx(async (t) => {
    const d = await employeePerformance(req, t, from, to);
    const h = (await app.TenantSetting.findOne({ where: { key: 'letters.letterhead' }, transaction: t }))?.value ?? {};
    const b = (await app.TenantSetting.findOne({ where: { key: 'branding' }, transaction: t }))?.value ?? {};
    await audit({ transaction: t, tenantId: req.auth.tenantId, actor: tenantActor(req), action: 'performance.export_pdf', entityType: 'employee', entityId: req.params.id, after: { from, to }, req });
    return { data: d, head: h, images: await letterheadImages(t, h), color: b.primaryColor };
  });
  const file = `performance-${(data.employee?.employeeCode ?? 'employee').replace(/[^\w-]+/g, '-')}-${from}-to-${to}.pdf`;
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${file}"`, 'Cache-Control': 'private, no-store' });
  renderPerformancePdf(res, { company: { name: req.auth.ctx.tenant.name, ...head }, data, color, images, generatedBy: req.auth.user?.fullName ?? null });
}));
