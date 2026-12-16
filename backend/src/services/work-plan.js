/**
 * "Today" for one person: their open tasks in the order to do them, the one to work on now, and the part of the
 * list that fits into today's working hours. Used by GET /tasks/today and by the morning "your tasks for today"
 * email, so both always show the same plan.
 *
 * Order: work already in progress first; then, project by project (the project with the nearest deadline first),
 * overdue tasks and then the project's own order (seq: MJ-1, MJ-2 ...). Tasks waiting for review or blocked are
 * not part of the plan; they are listed separately. A task whose start date is still ahead is not planned for today.
 */
import { Op } from 'sequelize';
import { app, systemDb, withTenant } from '../database/index.js';
import { getPolicy, loadCalendar } from './hr/attendance.js';
import { localDate, localMinutes, timeToMinutes, formatBsAd } from './hr/calendar.js';
import { notifyUsers, userIdForEmployee } from './hr/notify.js';
import { getTenantContext, evaluateAccess } from './subscription.service.js';
import { label } from './work.service.js';
import { openBlockersFor, presentTimer } from './task-extras.js';
import { logger } from '../utils/logger.js';

const PROJECT = () => ({ model: app.Project, as: 'project', attributes: ['id', 'name', 'color', 'code', 'endsOn'] });
const DEFAULT_TASK_MIN = 120;   // a task with no estimate counts as 2 hours
const MAX_TODAY = 8;
const FAR = '9999-12-31';

/** Minutes of work in a person's day from their shift (end - start - break); 6 h 30 min if unknown. */
export function workMinutes(sch) {
  if (!sch?.start || !sch?.end) return 390;
  let m = timeToMinutes(sch.end) - timeToMinutes(sch.start);
  if (m <= 0) m += 24 * 60;
  return Math.max(60, m - (sch.breakMinutes ?? 0));
}

const remainingMin = (k) => {
  if (k.estimateHours == null) return DEFAULT_TASK_MIN;
  return Math.max(30, Math.round((Number(k.estimateHours) - Number(k.loggedHours ?? 0)) * 60));
};

/**
 * Pure planner (exported for tests). tasks: open tasks of one person with `project` loaded.
 * Returns { queue, today, next, review, blocked, current, overdue }.
 */
export function planTasks(tasks, date, dayMinutes = 390, blockers = new Map()) {
  const isOverdue = (k) => !!k.dueOn && k.dueOn < date;
  // A task not started yet that still waits for someone else's task is not ready: it waits aside.
  const notReady = (k) => k.status === 'TODO' && (blockers.get(k.id)?.length ?? 0) > 0;
  const active = tasks.filter((k) => (k.status === 'TODO' || k.status === 'IN_PROGRESS') && !notReady(k));
  // Project deadline = its nearest open task due date, or the project's end date.
  const deadline = new Map();
  for (const k of active) {
    const key = k.projectId ?? '';
    const d = [k.dueOn, k.project?.endsOn].filter(Boolean).sort()[0] ?? FAR;
    if (!deadline.has(key) || d < deadline.get(key)) deadline.set(key, d);
  }
  const cmp = (a, b) => {
    const r = (k) => [
      k.status === 'IN_PROGRESS' ? 0 : 1,
      deadline.get(k.projectId ?? '') ?? FAR,
      k.project?.name ?? '￿',
      isOverdue(k) ? 0 : 1,
      k.seq ?? 1e9,
      k.number,
    ];
    const x = r(a); const y = r(b);
    for (let i = 0; i < x.length; i += 1) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
    return 0;
  };
  const queue = [...active].sort(cmp);
  const today = []; let used = 0;
  for (const k of queue) {
    if (k.status === 'IN_PROGRESS') { today.push(k); used += remainingMin(k); continue; }
    if (k.startOn && k.startOn > date) continue;          // not started yet
    if (today.length && (used >= dayMinutes || today.length >= MAX_TODAY)) break;
    today.push(k); used += remainingMin(k);
  }
  const inToday = new Set(today.map((k) => k.id));
  const next = queue.filter((k) => !inToday.has(k.id));
  return {
    queue, today, next,
    current: today[0] ?? null,
    review: tasks.filter((k) => k.status === 'IN_REVIEW').sort(cmp),
    blocked: tasks.filter((k) => k.status === 'BLOCKED').sort(cmp),
    waiting: tasks.filter(notReady).sort(cmp),
    overdue: tasks.filter(isOverdue).length,
    plannedMinutes: used,
  };
}

/** Everything the "Today" page needs for one employee. */
export async function dayPlan(t, employeeId, { tz = 'Asia/Kathmandu', now = new Date() } = {}) {
  const date = localDate(now, tz);
  const employee = await app.Employee.findOne({ where: { id: employeeId, deletedAt: null }, attributes: ['id', 'firstName', 'lastName', 'branchId', 'shiftId'], transaction: t });
  if (!employee) return null;
  const policy = await getPolicy(t);
  const cal = await loadCalendar(t, { from: date, to: date, policy });
  const sch = cal.scheduleOn(employee, date);
  const day = cal.dayType(employee, date);
  const onLeave = await app.LeaveRequest.findOne({ where: { employeeId, status: 'APPROVED', startDate: { [Op.lte]: date }, endDate: { [Op.gte]: date } }, attributes: ['halfDay'], transaction: t });
  let dayMinutes = workMinutes(sch);
  if (onLeave?.halfDay) dayMinutes = Math.round(dayMinutes / 2);

  const tasks = await app.Task.findAll({ where: { deletedAt: null, assigneeId: employeeId, status: ['TODO', 'IN_PROGRESS', 'IN_REVIEW', 'BLOCKED'] }, include: [PROJECT()], transaction: t });
  const doneToday = (await app.Task.findAll({ where: { deletedAt: null, assigneeId: employeeId, status: 'DONE', completedAt: { [Op.gte]: new Date(now.getTime() - 26 * 3600_000) } }, include: [PROJECT()], order: [['completedAt', 'DESC']], transaction: t }))
    .filter((k) => localDate(new Date(k.completedAt), tz) === date);
  const blockers = await openBlockersFor(t, tasks.map((k) => k.id));
  const plan = planTasks(tasks, date, dayMinutes, blockers);

  // Progress per project the person has work in: their own done/total and the project's size (for "12 of 157").
  const projectIds = [...new Set([...tasks, ...doneToday].map((k) => k.projectId).filter(Boolean))];
  const projects = [];
  for (const pid of projectIds) {
    const p = [...tasks, ...doneToday].find((k) => k.projectId === pid).project;
    const every = await app.Task.findAll({ where: { projectId: pid, deletedAt: null }, attributes: ['assigneeId', 'status'], raw: true, transaction: t });
    const all = every.filter((r) => r.status !== 'CANCELLED');
    const mine = all.filter((r) => r.assigneeId === employeeId);
    projects.push({
      id: pid, name: p.name, code: p.code ?? null, color: p.color, endsOn: p.endsOn ?? null, size: every.length,
      mine: { total: mine.length, done: mine.filter((r) => r.status === 'DONE').length },
      all: { total: all.length, done: all.filter((r) => r.status === 'DONE').length },
    });
  }
  projects.sort((a, b) => (a.endsOn ?? FAR).localeCompare(b.endsOn ?? FAR) || a.name.localeCompare(b.name));
  return {
    date, employee: { id: employee.id, name: `${employee.firstName} ${employee.lastName}` },
    day: { type: onLeave && !onLeave.halfDay ? 'LEAVE' : day.type, halfDayLeave: !!onLeave?.halfDay, holiday: day.name ?? null, start: sch.start, end: sch.end, minutes: dayMinutes },
    plannedMinutes: plan.plannedMinutes, overdue: plan.overdue,
    current: plan.current, today: plan.today, next: plan.next, review: plan.review, blocked: plan.blocked, waiting: plan.waiting, blockers, doneToday, projects,
    timer: await presentTimer(t, employeeId, now),
  };
}

/**
 * Morning email (worker, every 5 minutes): from 15 minutes before a person's shift starts, send them their plan for
 * the day once — the task to start with and the rest of today's list, in order. Not on weekly offs, holidays or
 * full-day leave, not for people with nothing planned, and not more than 2 hours after the shift started.
 */
export async function tenantDailyPlans(tenantId, now = new Date(), tz = 'Asia/Kathmandu') {
  return withTenant(tenantId, async (t) => {
    const date = localDate(now, tz);
    const nowMin = localMinutes(now, tz);
    const policy = await getPolicy(t);
    const cal = await loadCalendar(t, { from: date, to: date, policy });
    const ids = [...new Set((await app.Task.findAll({ where: { deletedAt: null, status: ['TODO', 'IN_PROGRESS'] }, attributes: ['assigneeId'], raw: true, transaction: t })).map((r) => r.assigneeId))];
    if (!ids.length) return { sent: 0 };
    const emps = await app.Employee.findAll({ where: { id: ids, deletedAt: null, status: { [Op.ne]: 'TERMINATED' } }, attributes: ['id', 'branchId', 'shiftId'], transaction: t });
    let sent = 0;
    for (const e of emps) {
      const sch = cal.scheduleOn(e, date);
      if (cal.dayType(e, date).type !== 'WORKING') continue;
      const start = timeToMinutes(sch.start);
      if (nowMin < start - 15 || nowMin > start + 120) continue;
      const uid = await userIdForEmployee(t, e.id);
      if (!uid) continue;
      const title = `Your tasks for today, ${formatBsAd(date)}`;
      if (await app.Notification.count({ where: { userId: uid, type: 'task.daily_plan', title }, transaction: t })) continue;
      const plan = await dayPlan(t, e.id, { tz, now });
      if (!plan || plan.day.type === 'LEAVE' || !plan.today.length) continue;
      const lines = plan.today.map((k, i) => `${i + 1}. ${label(k)}  ${k.title}${k.status === 'IN_PROGRESS' ? '  (in progress)' : ''}`);
      const body = [
        `Start with ${label(plan.current)}: ${plan.current.title}`,
        '',
        `Today's list, in order:`,
        ...lines,
        plan.next.length ? `\nAfter these: ${plan.next.length} more task${plan.next.length === 1 ? '' : 's'} in your queue.` : '',
        plan.review.length ? `Waiting for review: ${plan.review.map((k) => label(k)).join(', ')}.` : '',
        '',
        'When you start a task, press Start. When it is finished, press Done (or Send for review).',
      ].filter((l) => l !== undefined).join('\n').trim();
      await notifyUsers(t, [uid], { type: 'task.daily_plan', title, body, link: '/my-work/today', email: true, cta: 'Open today' });
      sent += 1;
    }
    return { sent };
  });
}

export async function dailyPlans(now = new Date()) {
  const tenants = await systemDb.query("SELECT id, timezone FROM tenants WHERE status = 'ACTIVE'", { type: 'SELECT' });
  let sent = 0;
  for (const { id, timezone } of tenants) {
    try {
      const ctx = await getTenantContext(id);
      if (!ctx?.features.includes('tasks') || evaluateAccess(ctx).state === 'BLOCKED') continue;
      sent += (await tenantDailyPlans(id, now, timezone || 'Asia/Kathmandu')).sent;
    } catch (err) { logger.error({ err, tenantId: id }, 'daily task plans failed'); }
  }
  return { sent };
}
