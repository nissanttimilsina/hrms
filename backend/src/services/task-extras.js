/**
 * Task extras: Start/Stop timer, tick-box checklists, "waiting on" links between tasks, and the end-of-day
 * wrap-up draft (what the person did today, built from their task activity and timer, ready to become the
 * daily report in one click).
 */
import { Op } from 'sequelize';
import { app } from '../database/index.js';
import { localDate } from './hr/calendar.js';
import { notifyUsers, userIdForEmployee } from './hr/notify.js';
import { label, OPEN } from './work.service.js';
import { BadRequest, Conflict } from '../utils/errors.js';

const PROJ = () => ({ model: app.Project, as: 'project', attributes: ['id', 'name', 'color', 'code'] });
const ASSIGNEE = () => ({ model: app.Employee, as: 'assignee', attributes: ['id', 'firstName', 'lastName'] });
const nameOf = (e) => (e ? `${e.firstName} ${e.lastName}` : null);
const FINISHED = ['DONE', 'CANCELLED'];

// --------------------------------------------------------------------------- timer
const runMinutes = (e, now = new Date()) => Math.max(0, Math.round(((e.endedAt ? new Date(e.endedAt) : now) - new Date(e.startedAt)) / 60_000));

export async function runningTimer(t, employeeId) {
  if (!employeeId) return null;
  return app.TaskTimeEntry.findOne({ where: { employeeId, endedAt: null }, transaction: t });
}

/** Stop the person's running timer (if any). Returns the stopped entry or null. */
export async function stopTimer(t, employeeId, now = new Date()) {
  const e = await runningTimer(t, employeeId);
  if (!e) return null;
  // A timer forgotten overnight counts at most 10 hours.
  const end = new Date(Math.min(now.getTime(), new Date(e.startedAt).getTime() + 10 * 3600_000));
  const minutes = runMinutes({ startedAt: e.startedAt, endedAt: end });
  await e.update({ endedAt: end, minutes }, { transaction: t });
  await app.Task.increment({ trackedMinutes: minutes }, { where: { id: e.taskId }, transaction: t });
  return e;
}

/** Start the timer on a task (stops any other running timer of the same person first). */
export async function startTimer(t, task, employeeId, now = new Date()) {
  const running = await runningTimer(t, employeeId);
  if (running?.taskId === task.id) return running;
  await stopTimer(t, employeeId, now);
  return app.TaskTimeEntry.create({ tenantId: task.tenantId, taskId: task.id, employeeId, startedAt: now }, { transaction: t });
}

export async function presentTimer(t, employeeId, now = new Date()) {
  const e = await runningTimer(t, employeeId);
  if (!e) return null;
  const k = await app.Task.findByPk(e.taskId, { include: [PROJ()], transaction: t });
  return { taskId: e.taskId, key: k ? label(k) : null, title: k?.title ?? null, startedAt: e.startedAt, minutes: runMinutes(e, now) };
}

/** Minutes per task for one person on one local date (stopped entries plus a running one). */
export async function minutesOn(t, employeeId, date, tz, now = new Date()) {
  const rows = await app.TaskTimeEntry.findAll({ where: { employeeId, startedAt: { [Op.gte]: new Date(now.getTime() - 36 * 3600_000) } }, transaction: t });
  const out = new Map();
  for (const e of rows) if (localDate(new Date(e.startedAt), tz) === date) out.set(e.taskId, (out.get(e.taskId) ?? 0) + (e.minutes ?? runMinutes(e, now)));
  return out;
}

// --------------------------------------------------------------------------- checklist
export async function checklistOf(t, taskId) {
  return (await app.TaskChecklistItem.findAll({ where: { taskId }, order: [['sort', 'ASC'], ['createdAt', 'ASC']], transaction: t }))
    .map((i) => ({ id: i.id, title: i.title, done: i.done, doneAt: i.doneAt }));
}

/** Progress follows the ticked steps. Returns the new progress, or null when the task has no steps. */
export async function syncChecklistProgress(t, task) {
  const items = await app.TaskChecklistItem.findAll({ where: { taskId: task.id }, attributes: ['done'], transaction: t });
  if (!items.length || FINISHED.includes(task.status)) return null;
  const pct = Math.round((items.filter((i) => i.done).length / items.length) * 100);
  const patch = { progress: pct };
  if (task.status === 'TODO' && pct > 0) patch.status = 'IN_PROGRESS';
  await task.update(patch, { transaction: t });
  return pct;
}

// --------------------------------------------------------------------------- waiting on
/** Tasks this task waits for, and tasks that wait for it. */
export async function dependenciesOf(t, taskId) {
  const [waiting, blocking] = [
    await app.TaskDependency.findAll({ where: { taskId }, transaction: t }),
    await app.TaskDependency.findAll({ where: { dependsOnId: taskId }, transaction: t }),
  ];
  const ids = [...waiting.map((d) => d.dependsOnId), ...blocking.map((d) => d.taskId)];
  const tasks = ids.length ? await app.Task.findAll({ where: { id: ids, deletedAt: null }, include: [PROJ(), ASSIGNEE()], transaction: t }) : [];
  const show = (id, depId) => {
    const k = tasks.find((x) => x.id === id);
    return k && { linkId: depId, id: k.id, key: label(k), title: k.title, status: k.status, progress: k.progress, assignee: k.assignee ? { id: k.assignee.id, name: nameOf(k.assignee) } : null };
  };
  return {
    waitingOn: waiting.map((d) => show(d.dependsOnId, d.id)).filter(Boolean),
    blocks: blocking.map((d) => show(d.taskId, d.id)).filter(Boolean),
  };
}

/** Link "task waits for other". Refuses links to itself and loops (A waits for B waits for A). */
export async function addDependency(t, task, other, userId) {
  if (other.id === task.id) throw BadRequest('A task cannot wait for itself', [{ path: 'dependsOn', message: 'Choose another task' }]);
  // Would other (directly or through others) already wait for task?
  const seen = new Set(); let frontier = [other.id];
  while (frontier.length) {
    if (frontier.includes(task.id)) throw Conflict(`${label(other)} already waits for ${label(task)}, so this would make a loop`, 'DEPENDENCY_LOOP');
    frontier.forEach((x) => seen.add(x));
    frontier = (await app.TaskDependency.findAll({ where: { taskId: frontier }, attributes: ['dependsOnId'], raw: true, transaction: t })).map((r) => r.dependsOnId).filter((x) => !seen.has(x));
  }
  const [row, created] = await app.TaskDependency.findOrCreate({ where: { taskId: task.id, dependsOnId: other.id }, defaults: { tenantId: task.tenantId, createdBy: userId }, transaction: t });
  return { row, created };
}

/** Map taskId -> open tasks it still waits for (for the planner). */
export async function openBlockersFor(t, taskIds) {
  if (!taskIds.length) return new Map();
  const deps = await app.TaskDependency.findAll({ where: { taskId: taskIds }, transaction: t });
  if (!deps.length) return new Map();
  const others = await app.Task.findAll({ where: { id: [...new Set(deps.map((d) => d.dependsOnId))], deletedAt: null, status: { [Op.notIn]: FINISHED } }, include: [PROJ(), ASSIGNEE()], transaction: t });
  const out = new Map();
  for (const d of deps) {
    const k = others.find((x) => x.id === d.dependsOnId);
    if (!k) continue;
    if (!out.has(d.taskId)) out.set(d.taskId, []);
    out.get(d.taskId).push({ id: k.id, key: label(k), title: k.title, status: k.status, progress: k.progress, assignee: k.assignee ? { id: k.assignee.id, name: nameOf(k.assignee) } : null });
  }
  return out;
}

/** After a task is finished: tell the people whose tasks were waiting only for it that they can start. */
export async function notifyUnblocked(t, finished) {
  const waiting = await app.TaskDependency.findAll({ where: { dependsOnId: finished.id }, transaction: t });
  if (!waiting.length) return 0;
  const proj = finished.projectId ? await app.Project.findByPk(finished.projectId, { attributes: ['id', 'code'], transaction: t }) : null;
  const doneBy = await app.Employee.findByPk(finished.assigneeId, { attributes: ['firstName', 'lastName'], transaction: t });
  let sent = 0;
  for (const d of waiting) {
    const k = await app.Task.findOne({ where: { id: d.taskId, deletedAt: null, status: OPEN }, include: [PROJ()], transaction: t });
    if (!k) continue;
    const still = await openBlockersFor(t, [k.id]);
    if (still.get(k.id)?.length) continue;
    const uid = await userIdForEmployee(t, k.assigneeId);
    if (!uid) continue;
    await notifyUsers(t, [uid], {
      type: 'task.ready', title: `Ready to start: ${label(k)} ${k.title}`.slice(0, 200),
      body: `${label(finished, proj)} ${finished.title} is done${doneBy ? ` (${nameOf(doneBy)})` : ''}, so nothing is holding this task now.`,
      link: `/tasks/${k.id}`, email: true, cta: 'Open the task',
    });
    sent += 1;
  }
  return sent;
}

// --------------------------------------------------------------------------- end-of-day wrap-up
const round15 = (m) => Math.max(0.25, Math.round(m / 15) / 4);

/**
 * What the person did today, as a ready daily report: one line per task they touched (finished, sent for
 * review, progress moved, or timed), hours from the timer or else today's worked time shared out, a summary
 * sentence, and tomorrow's plan from their queue.
 */
export async function wrapUpDraft(t, employeeId, { tz = 'Asia/Kathmandu', now = new Date(), workedMinutes = null, nextTasks = [] } = {}) {
  const date = localDate(now, tz);
  const since = new Date(now.getTime() - 26 * 3600_000);
  // Only the person's own updates (and GitHub's, which have no author) count as work they did.
  const me = (await app.User.findOne({ where: { employeeId }, attributes: ['id'], transaction: t }))?.id ?? null;
  const acts = (await app.TaskActivity.findAll({ where: { createdAt: { [Op.gte]: since }, kind: ['STATUS', 'PROGRESS', 'COMMENT', 'GITHUB'] }, order: [['createdAt', 'ASC']], transaction: t }))
    .filter((a) => localDate(new Date(a.createdAt), tz) === date && (a.authorId === me || a.authorId === null));
  const timed = await minutesOn(t, employeeId, date, tz, now);
  const ids = [...new Set([...acts.map((a) => a.taskId), ...timed.keys()])];
  const tasks = ids.length ? await app.Task.findAll({ where: { id: ids, assigneeId: employeeId, deletedAt: null }, include: [PROJ()], transaction: t }) : [];
  const inProgress = await app.Task.findAll({ where: { assigneeId: employeeId, deletedAt: null, status: 'IN_PROGRESS', id: { [Op.notIn]: ids.length ? ids : ['00000000-0000-0000-0000-000000000000'] } }, include: [PROJ()], transaction: t });

  const items = [];
  for (const k of [...tasks, ...inProgress]) {
    const mine = acts.filter((a) => a.taskId === k.id);
    const statusTo = mine.filter((a) => a.kind === 'STATUS').map((a) => a.toValue?.status ?? a.toValue).filter(Boolean);
    const progressFrom = mine.map((a) => a.fromValue?.progress).find((v) => v != null);
    const notes = mine.filter((a) => a.body && ['STATUS', 'PROGRESS', 'COMMENT'].includes(a.kind) && a.authorId).map((a) => a.body);
    const finished = statusTo.includes('DONE') && k.status === 'DONE';
    const review = statusTo.includes('IN_REVIEW') && k.status === 'IN_REVIEW';
    let what;
    if (finished) what = 'Finished';
    else if (review) what = 'Finished and sent for review';
    else if (progressFrom != null && progressFrom !== k.progress) what = `Moved from ${progressFrom}% to ${k.progress}%`;
    else if (statusTo.includes('IN_PROGRESS')) what = `Started${k.progress ? ` (${k.progress}% done)` : ''}`;
    else if (k.status === 'BLOCKED') what = `Blocked: ${k.blockedReason ?? 'waiting'}`;
    else what = `Worked on it (${k.progress}% done)`;
    items.push({
      taskId: k.id, key: label(k), title: k.title, project: k.project ? { name: k.project.name, color: k.project.color } : null,
      description: [what, ...notes].join('. ').replace(/\.\./g, '.').slice(0, 2000),
      progress: finished || review ? 100 : k.progress, completed: finished || review,
      timedMinutes: timed.get(k.id) ?? 0, touched: mine.length > 0 || timed.has(k.id),
    });
  }
  // Finished first, then by time spent.
  items.sort((a, b) => Number(b.completed) - Number(a.completed) || b.timedMinutes - a.timedMinutes);

  // Hours: the timer when it was used; the rest of the day's worked time is shared among the other lines.
  const timedTotal = items.reduce((s, i) => s + i.timedMinutes, 0);
  const untimed = items.filter((i) => !i.timedMinutes);
  const pool = Math.max(0, (workedMinutes ?? 0) - timedTotal);
  for (const i of items) i.hours = i.timedMinutes ? round15(i.timedMinutes) : untimed.length && pool ? round15(pool / untimed.length) : 0;

  const done = items.filter((i) => i.completed);
  const moving = items.filter((i) => !i.completed);
  const summary = [
    done.length ? `Finished ${done.map((i) => `${i.key} ${i.title}`).join(', ')}.` : null,
    moving.length ? `Worked on ${moving.map((i) => `${i.key} (${i.progress}%)`).join(', ')}.` : null,
  ].filter(Boolean).join(' ') || null;
  const blocked = items.filter((i) => i.description.startsWith('Blocked'));
  return {
    date, workedMinutes, timedMinutes: timedTotal,
    items: items.map(({ touched, timedMinutes, ...i }) => ({ ...i, timedMinutes })),
    summary,
    challenges: blocked.length ? blocked.map((i) => `${i.key}: ${i.description.replace(/^Blocked: /, '')}`).join('\n') : null,
    planNext: nextTasks.length ? nextTasks.slice(0, 3).map((k) => `${label(k)} ${k.title}`).join('\n') : null,
  };
}
