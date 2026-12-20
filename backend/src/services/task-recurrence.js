import { app, withTenant, systemDb } from '../database/index.js';
import { getTenantContext, evaluateAccess } from './subscription.service.js';
import { addDays, weekday, localDate, toBS, bsMonthRange } from './hr/calendar.js';
import { nextTaskNumber, nextTaskSeq, logActivity, notifyTaskPeople, label } from './work.service.js';
import { logger } from '../utils/logger.js';

/**
 * Recurring tasks. A rule (task_recurrences) creates a normal task on each date it matches:
 *   DAILY    every N days from the start date, optionally only on chosen weekdays (for example Sun–Fri)
 *   WEEKLY   every N weeks, on chosen weekdays (default: the start date's weekday)
 *   MONTHLY  every N months on a day of the month, in Bikram Sambat (default) or Gregorian months;
 *            a day past the end of a short month means its last day
 * The task starts on that date and is due `dueAfterDays` later. A unique index stops the same date being created twice.
 */
const DAY_MS = 86_400_000;
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
const sundayOf = (ymd) => addDays(ymd, -new Date(`${ymd}T00:00:00Z`).getUTCDay());
const lastAdDay = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
const bsLength = (y, m) => { const r = bsMonthRange(y, m); return daysBetween(r.start, r.end) + 1; };

/** Does the rule create a task on this date? `r` uses model field names. */
export function matches(r, ymd) {
  if (ymd < r.startsOn || (r.endsOn && ymd > r.endsOn)) return false;
  const n = r.everyN || 1;
  const wd = weekday(ymd);
  if (r.frequency === 'DAILY') {
    return daysBetween(r.startsOn, ymd) % n === 0 && (!r.weekdays?.length || r.weekdays.includes(wd));
  }
  if (r.frequency === 'WEEKLY') {
    const days = r.weekdays?.length ? r.weekdays : [weekday(r.startsOn)];
    return days.includes(wd) && (daysBetween(sundayOf(r.startsOn), sundayOf(ymd)) / 7) % n === 0;
  }
  if (r.frequency === 'MONTHLY') {
    if (r.monthCalendar === 'AD') {
      const [sy, sm] = r.startsOn.split('-').map(Number);
      const [y, m, d] = ymd.split('-').map(Number);
      const diff = (y - sy) * 12 + (m - sm);
      return diff % n === 0 && d === Math.min(r.monthDay, lastAdDay(y, m - 1));
    }
    const s = toBS(r.startsOn);
    const b = toBS(ymd);
    const diff = (b.year - s.year) * 12 + (b.month - s.month);
    return diff % n === 0 && b.day === Math.min(r.monthDay, bsLength(b.year, b.month));
  }
  return false;
}

/** First matching date on or after `from` (searches about three years), or null when the rule has ended. */
export function nextRun(r, from) {
  let d = from < r.startsOn ? r.startsOn : from;
  for (let i = 0; i < 1100; i += 1, d = addDays(d, 1)) {
    if (r.endsOn && d > r.endsOn) return null;
    if (matches(r, d)) return d;
  }
  return null;
}

/** The next `count` dates on or after `from`. */
export function upcoming(r, from, count = 5, until = null) {
  const out = [];
  let d = nextRun(r, from);
  while (d && out.length < count && (!until || d <= until)) { out.push(d); d = nextRun(r, addDays(d, 1)); }
  return out;
}

/** Create the task for one date (inside a tenant transaction). Returns null if that date already has one. */
export async function createOccurrence(t, r, date) {
  const exists = await app.Task.count({ where: { recurrenceId: r.id, startOn: date }, transaction: t });
  if (exists) return null;
  const k = await app.Task.create({
    tenantId: r.tenantId, number: await nextTaskNumber(t, r.tenantId), seq: await nextTaskSeq(t, r.projectId), projectId: r.projectId,
    title: r.title, description: r.description, assigneeId: r.assigneeId, createdBy: r.createdBy, priority: r.priority, status: 'TODO', progress: 0,
    requiresReview: r.requiresReview, startOn: date, dueOn: addDays(date, r.dueAfterDays ?? 0), estimateHours: r.estimateHours, tags: r.tags ?? [], recurrenceId: r.id,
  }, { transaction: t });
  if (r.checklist?.length) {
    await app.TaskChecklistItem.bulkCreate(r.checklist.map((title, i) => ({ tenantId: r.tenantId, taskId: k.id, title, sort: i + 1 })), { transaction: t });
  }
  k.project = r.projectId ? await app.Project.findByPk(r.projectId, { attributes: ['id', 'code'], transaction: t }) : null;
  await logActivity(t, null, k, 'CREATED', { body: 'Created by a repeating schedule', to: { dueOn: k.dueOn, priority: k.priority } });
  await notifyTaskPeople(t, null, k, { to: ['assignee'], title: `New task: ${label(k)} ${k.title}`.slice(0, 200), body: `Repeats on a schedule. Due ${k.dueOn}.`, email: false });
  return k;
}

/**
 * Create what is due today for one rule. If the job was down for some days, only the latest missed date is created,
 * so nobody comes back to a pile of copies.
 */
export async function runRule(t, r, today) {
  if (!r.active || r.deletedAt || !r.nextRunOn || r.nextRunOn > today) return null;
  let date = r.nextRunOn;
  for (let n = nextRun(r, addDays(date, 1)); n && n <= today; n = nextRun(r, addDays(n, 1))) date = n;
  const k = await createOccurrence(t, r, date);
  await r.update({ lastRunOn: date, runs: r.runs + (k ? 1 : 0), nextRunOn: nextRun(r, addDays(date, 1)) }, { transaction: t });
  return k;
}

export async function tenantRecurrences(tenantId, today) {
  return withTenant(tenantId, async (t) => {
    const rules = await app.TaskRecurrence.findAll({ where: { active: true, deletedAt: null }, transaction: t, lock: t.LOCK.UPDATE });
    let created = 0;
    for (const r of rules) if (r.nextRunOn && r.nextRunOn <= today && (await runRule(t, r, today))) created += 1;
    return created;
  });
}

/** Worker entry point: every active company, in its own time zone. */
export async function runRecurrences(now = new Date()) {
  const tenants = await systemDb.query("SELECT id, timezone FROM tenants WHERE status = 'ACTIVE'", { type: 'SELECT' });
  let created = 0;
  for (const { id, timezone } of tenants) {
    try {
      const ctx = await getTenantContext(id);
      if (!ctx?.features.includes('tasks') || ['BLOCKED', 'READ_ONLY'].includes(evaluateAccess(ctx).state)) continue;
      created += await tenantRecurrences(id, localDate(now, timezone || 'Asia/Kathmandu'));
    } catch (err) { logger.error({ err, tenantId: id }, 'recurring tasks failed'); }
  }
  return { created };
}
