/**
 * Manager view of the team's work: per person (what they work on today, what they finished on the last working
 * day, what is stuck or waiting for review, whether they wrote yesterday's report) and per project (progress,
 * burn-down, speed, and whether it will finish by its deadline). Used by the Team today page, the project page
 * and the morning summary email.
 */
import { Op } from 'sequelize';
import { app, systemDb, withTenant } from '../database/index.js';
import { getPolicy, loadCalendar } from './hr/attendance.js';
import { localDate, localMinutes, timeToMinutes, addDays, formatBsAd } from './hr/calendar.js';
import { notifyUsers, usersWithPermission } from './hr/notify.js';
import { getTenantContext, evaluateAccess } from './subscription.service.js';
import { label } from './work.service.js';
import { dayPlan } from './work-plan.js';
import { logger } from '../utils/logger.js';

const PROJ = () => ({ model: app.Project, as: 'project', attributes: ['id', 'name', 'color', 'code'] });
const short = (k) => ({ id: k.id, key: label(k), title: k.title, status: k.status, progress: k.progress, blockedReason: k.blockedReason ?? null });
const GENERIC = { id: null, branchId: null, shiftId: null };

/** Working days helper for the company's normal schedule (weekly offs and holidays). */
async function workCalendar(t, from, to) {
  const policy = await getPolicy(t);
  const cal = await loadCalendar(t, { from, to, policy });
  return (d) => cal.dayType(GENERIC, d).type === 'WORKING';
}

export async function previousWorkingDay(t, date) {
  const isWork = await workCalendar(t, addDays(date, -14), date);
  let d = addDays(date, -1);
  for (let i = 0; i < 14 && !isWork(d); i += 1) d = addDays(d, -1);
  return d;
}

/**
 * Health of one project: totals, burn-down series (remaining tasks at the end of each day, and the ideal line to
 * the deadline over working days), speed over the last 5 working days, and the expected finish date.
 */
export async function projectHealth(t, project, { tz = 'Asia/Kathmandu', now = new Date() } = {}) {
  const date = localDate(now, tz);
  const tasks = await app.Task.findAll({ where: { projectId: project.id, deletedAt: null, status: { [Op.ne]: 'CANCELLED' } }, attributes: ['id', 'status', 'createdAt', 'completedAt', 'dueOn'], raw: true, transaction: t });
  const created = tasks.map((k) => localDate(new Date(k.createdAt), tz));
  const doneOn = tasks.map((k) => (k.status === 'DONE' && k.completedAt ? localDate(new Date(k.completedAt), tz) : null));
  const start = [project.startsOn, ...created].filter(Boolean).sort()[0] ?? date;
  const end = project.endsOn && project.endsOn > date ? project.endsOn : date;
  const isWork = await workCalendar(t, addDays(start, -1), addDays(end, 400));

  const total = tasks.length;
  const done = doneOn.filter(Boolean).length;
  const remaining = total - done;
  const remainingAt = (d) => tasks.filter((_, i) => created[i] <= d && !(doneOn[i] && doneOn[i] <= d)).length;

  // Ideal line: today's scope burnt down evenly over the working days from start to the deadline.
  const workDays = [];
  for (let d = start; d <= (project.endsOn ?? start); d = addDays(d, 1)) if (isWork(d)) workDays.push(d);
  const series = [];
  const days = Math.min(120, Math.round((new Date(end) - new Date(start)) / 86_400_000));
  for (let i = 0; i <= days; i += 1) {
    const d = addDays(start, i);
    // Full scope on the first working day, zero on the deadline.
    const idx = workDays.filter((w) => w < d).length;
    const ideal = project.endsOn && workDays.length ? Math.max(0, Math.round((total * (1 - idx / Math.max(1, workDays.length - 1))) * 10) / 10) : null;
    series.push({ date: d, remaining: d <= date ? remainingAt(d) : null, ideal });
  }

  // Speed: tasks finished per working day over the last 5 working days (today counts if it is one).
  const recent = []; for (let d = date; recent.length < 5 && d >= addDays(date, -21); d = addDays(d, -1)) if (isWork(d)) recent.push(d);
  const doneRecent = doneOn.filter((d) => d && recent.includes(d)).length;
  const perDay = recent.length ? doneRecent / recent.length : 0;
  let projectedFinish = null;
  if (remaining === 0) projectedFinish = doneOn.filter(Boolean).sort().at(-1) ?? date;
  else if (perDay > 0) {
    let left = remaining; let d = date;
    for (let i = 0; i < 400 && left > 0; i += 1) { d = addDays(d, 1); if (isWork(d)) left -= perDay; }
    projectedFinish = d;
  }
  const workDaysLeft = project.endsOn ? (() => { let n = 0; for (let d = addDays(date, 1); d <= project.endsOn; d = addDays(d, 1)) if (isWork(d)) n += 1; return n + (isWork(date) ? 1 : 0); })() : null;
  const needPerDay = workDaysLeft ? Math.round((remaining / workDaysLeft) * 10) / 10 : null;
  const idealToday = series.find((s) => s.date === date)?.ideal ?? null;
  const behindBy = idealToday != null ? Math.max(0, Math.round(remaining - idealToday)) : null;
  const onTrack = remaining === 0 ? true : !project.endsOn ? null : projectedFinish ? projectedFinish <= project.endsOn : false;
  return {
    id: project.id, name: project.name, code: project.code ?? null, color: project.color, endsOn: project.endsOn ?? null, startsOn: start,
    total, done, remaining, percent: total ? Math.round((done / total) * 100) : 0,
    perDay: Math.round(perDay * 10) / 10, needPerDay, workDaysLeft, projectedFinish, behindBy, onTrack,
    overdue: tasks.filter((k) => k.dueOn && k.dueOn < date && !['DONE'].includes(k.status)).length,
    series,
  };
}

/** One line per person in scope with open work, and health for active projects that have open tasks. */
export async function teamSummary(t, { employeeIds = null, tz = 'Asia/Kathmandu', now = new Date() } = {}) {
  const date = localDate(now, tz);
  const yesterday = await previousWorkingDay(t, date);
  const where = { deletedAt: null, ...(employeeIds ? { assigneeId: employeeIds } : {}) };
  const open = await app.Task.findAll({ where: { ...where, status: ['TODO', 'IN_PROGRESS', 'IN_REVIEW', 'BLOCKED'] }, include: [PROJ()], transaction: t });
  const since = new Date(now.getTime() - 20 * 86_400_000);
  const recentDone = (await app.Task.findAll({ where: { ...where, status: ['DONE', 'IN_REVIEW'], [Op.or]: [{ completedAt: { [Op.gte]: since } }, { updatedAt: { [Op.gte]: since } }] }, include: [PROJ()], transaction: t }));
  const ids = [...new Set([...open.map((k) => k.assigneeId), ...recentDone.map((k) => k.assigneeId)])];
  const emps = ids.length ? await app.Employee.findAll({ where: { id: ids, deletedAt: null, status: { [Op.ne]: 'TERMINATED' } }, attributes: ['id', 'firstName', 'lastName'], order: [['firstName', 'ASC']], transaction: t }) : [];
  const reports = ids.length ? await app.WorkReport.findAll({ where: { employeeId: ids, reportDate: yesterday }, attributes: ['employeeId', 'status', 'hours'], transaction: t }) : [];
  const finishedOn = (k) => (k.status === 'DONE' && k.completedAt ? localDate(new Date(k.completedAt), tz) : null);
  const people = [];
  for (const e of emps) {
    const plan = await dayPlan(t, e.id, { tz, now });
    const rep = reports.find((r) => r.employeeId === e.id);
    people.push({
      employee: { id: e.id, name: `${e.firstName} ${e.lastName}` },
      current: plan?.current ? short(plan.current) : null,
      today: (plan?.today ?? []).map(short),
      doneYesterday: recentDone.filter((k) => k.assigneeId === e.id && finishedOn(k) === yesterday).map(short),
      doneToday: (plan?.doneToday ?? []).map(short),
      blocked: (plan?.blocked ?? []).map(short),
      review: (plan?.review ?? []).map(short),
      waiting: (plan?.waiting ?? []).map((k) => ({ ...short(k), waitingOn: (plan.blockers.get(k.id) ?? []).map((w) => ({ key: w.key, assignee: w.assignee?.name ?? null })) })),
      overdue: plan?.overdue ?? 0,
      dayType: plan?.day.type ?? 'WORKING',
      report: rep ? { status: rep.status, hours: Number(rep.hours) } : null,
    });
  }
  const projectIds = [...new Set(open.map((k) => k.projectId).filter(Boolean))];
  const projects = [];
  for (const p of projectIds.length ? await app.Project.findAll({ where: { id: projectIds, deletedAt: null }, transaction: t }) : []) {
    const h = await projectHealth(t, p, { tz, now });
    projects.push({ ...h, series: undefined });
  }
  projects.sort((a, b) => (a.endsOn ?? '9999').localeCompare(b.endsOn ?? '9999'));
  return { date, yesterday, people, projects };
}

const fmtShort = (ymd) => formatBsAd(ymd);

/** Morning email body for a manager (plain text, one block per person). */
export function summaryText(s) {
  const lines = [];
  for (const p of s.projects) {
    const state = p.remaining === 0 ? 'finished'
      : p.onTrack === true ? `on track${p.projectedFinish ? `, expected ${fmtShort(p.projectedFinish)}` : ''}`
        : p.onTrack === false ? (p.projectedFinish ? `BEHIND: at this speed it finishes ${fmtShort(p.projectedFinish)}, deadline ${fmtShort(p.endsOn)}` : `BEHIND: nothing finished in the last 5 working days, deadline ${fmtShort(p.endsOn)}`)
          : 'no deadline set';
    lines.push(`${p.name}: ${p.percent}% done, ${p.remaining} of ${p.total} left, ${state}.`);
    if (p.needPerDay != null && p.remaining > 0) lines.push(`  Needs ${p.needPerDay} tasks a day; doing ${p.perDay} a day.${p.behindBy ? ` ${p.behindBy} task${p.behindBy === 1 ? '' : 's'} behind plan.` : ''}`);
  }
  if (lines.length) lines.push('');
  for (const p of s.people) {
    lines.push(`${p.employee.name}${p.dayType === 'LEAVE' ? ' (on leave today)' : ''}`);
    lines.push(`  Today: ${p.current ? `${p.current.key} ${p.current.title}${p.today.length > 1 ? `, then ${p.today.length - 1} more` : ''}` : 'nothing ready to start'}`);
    lines.push(`  Finished yesterday: ${p.doneYesterday.length ? p.doneYesterday.map((k) => k.key).join(', ') : 'none'}`);
    if (p.blocked.length) lines.push(`  STUCK: ${p.blocked.map((k) => `${k.key}${k.blockedReason ? ` (${k.blockedReason})` : ''}`).join('; ')}`);
    if (p.review.length) lines.push(`  Waiting for your review: ${p.review.map((k) => k.key).join(', ')}`);
    if (p.waiting.length) lines.push(`  Waiting on others: ${p.waiting.map((k) => `${k.key} needs ${k.waitingOn.map((w) => w.key).join(', ')}`).join('; ')}`);
    if (!p.report) lines.push(`  No daily report for ${fmtShort(s.yesterday)}`);
    if (p.overdue) lines.push(`  Overdue tasks: ${p.overdue}`);
  }
  return lines.join('\n');
}

/**
 * Morning summary email (worker, every 5 minutes): to people who manage work (projects:create), 15 minutes before
 * their own shift starts (or the company's normal start), once a day, on working days, when there is open work.
 */
export async function tenantManagerSummaries(tenantId, now = new Date(), tz = 'Asia/Kathmandu') {
  return withTenant(tenantId, async (t) => {
    const date = localDate(now, tz);
    const nowMin = localMinutes(now, tz);
    const policy = await getPolicy(t);
    const cal = await loadCalendar(t, { from: date, to: date, policy });
    if (cal.dayType(GENERIC, date).type !== 'WORKING') return { sent: 0 };
    const managers = await usersWithPermission(t, 'projects:create');
    if (!managers.length) return { sent: 0 };
    let summary = null; let sent = 0;
    for (const uid of managers) {
      const u = await app.User.findByPk(uid, { attributes: ['id', 'employeeId'], transaction: t });
      const emp = u?.employeeId ? await app.Employee.findByPk(u.employeeId, { attributes: ['id', 'branchId', 'shiftId'], transaction: t }) : null;
      const start = timeToMinutes(cal.scheduleOn(emp ?? GENERIC, date).start);
      if (nowMin < start - 15 || nowMin > start + 120) continue;
      const title = `Team summary for ${formatBsAd(date)}`;
      if (await app.Notification.count({ where: { userId: uid, type: 'task.team_summary', title }, transaction: t })) continue;
      summary ??= await teamSummary(t, { tz, now });
      if (!summary.people.length) return { sent };
      const behind = summary.projects.filter((p) => p.onTrack === false).length;
      const stuck = summary.people.reduce((n, p) => n + p.blocked.length, 0);
      await notifyUsers(t, [uid], {
        type: 'task.team_summary', title,
        body: `${[behind && `${behind} project${behind === 1 ? '' : 's'} behind`, stuck && `${stuck} stuck task${stuck === 1 ? '' : 's'}`].filter(Boolean).join(', ') || 'Everything is moving'}.\n\n${summaryText(summary)}`,
        link: '/team-today', email: true, cta: 'Open Team today',
      });
      sent += 1;
    }
    return { sent };
  });
}

export async function managerSummaries(now = new Date()) {
  const tenants = await systemDb.query("SELECT id, timezone FROM tenants WHERE status = 'ACTIVE'", { type: 'SELECT' });
  let sent = 0;
  for (const { id, timezone } of tenants) {
    try {
      const ctx = await getTenantContext(id);
      if (!ctx?.features.includes('tasks') || evaluateAccess(ctx).state === 'BLOCKED') continue;
      sent += (await tenantManagerSummaries(id, now, timezone || 'Asia/Kathmandu')).sent;
    } catch (err) { logger.error({ err, tenantId: id }, 'manager summaries failed'); }
  }
  return { sent };
}
