/**
 * AI manager. Company setting "work.ai_manager" = { mode: 'OFF' | 'SUGGEST' | 'AUTO' }.
 *
 * Twice on each working day (around 09:00 and 14:00 company time) and whenever a manager presses "Run now", the AI
 * reads the team's work: every open task (status, progress, due date, estimate, blocked reason, what it waits for,
 * last change), each person's load and day (working or on leave), what they finished on the last working day, their
 * daily report and GitHub activity, and each project's speed against its deadline. It writes a brief (headline and
 * risks) and up to MAX_ACTIONS actions:
 *   reassign  - move a task that has not started (To do, 0%) to someone with less work, who is at work today;
 *   due       - move a due date that can no longer be met (never earlier than today, at most 30 days later);
 *   priority  - raise or lower a task's priority;
 *   nudge     - a short follow-up on the task to its assignee (stuck, late or not touched for days).
 * In AUTO mode the actions are applied at once; in SUGGEST mode a manager applies them from the AI manager page.
 * Every change is written to the task's activity as "AI manager" with its reason, the people involved are told,
 * it is audited, and it can be undone from the brief. The AI never deletes, cancels or closes work, and it does not
 * touch anything outside tasks. The same task is changed by the AI at most once a day.
 *
 * The planner (planProject) breaks a project goal into tasks and assigns them; it is started by a manager.
 */
import { Op } from 'sequelize';
import { app, systemDb, withTenant } from '../../database/index.js';
import { aiConfig, aiChat } from './assistant.js';
import { notifyUsers, userIdForEmployee, usersWithPermission } from '../hr/notify.js';
import { label, nextTaskNumber, nextTaskSeq, PRIORITIES } from '../work.service.js';
import { teamSummary, projectHealth } from '../work-summary.js';
import { dayPlan } from '../work-plan.js';
import { addDependency } from '../task-extras.js';
import { localDate, localMinutes, addDays, formatBsAd } from '../hr/calendar.js';
import { getPolicy, loadCalendar } from '../hr/attendance.js';
import { audit } from '../audit.service.js';
import { getTenantContext, evaluateAccess } from '../subscription.service.js';
import { AppError, BadRequest } from '../../utils/errors.js';
import { logger } from '../../utils/logger.js';

export const SETTING = 'work.ai_manager';
export const MODES = ['OFF', 'SUGGEST', 'AUTO'];
export const MAX_ACTIONS = 8;
const BY = 'AI manager';
const SLOTS = [['MORNING', 9 * 60], ['AFTERNOON', 14 * 60]];
const SLOT_WINDOW = 90; // minutes after the slot start in which the run may happen
const OPEN = ['TODO', 'IN_PROGRESS', 'BLOCKED', 'IN_REVIEW'];
const GENERIC = { id: null, branchId: null, shiftId: null };
const empName = (e) => (e ? `${e.firstName} ${e.lastName}` : null);
const hours = (m) => Math.round((m / 60) * 10) / 10;

export async function managerMode(t) {
  const row = await app.TenantSetting.findOne({ where: { key: SETTING }, transaction: t });
  return MODES.includes(row?.value?.mode) ? row.value.mode : 'OFF';
}

export async function setManagerMode(t, tenantId, mode) {
  const [row, made] = await app.TenantSetting.findOrCreate({ where: { key: SETTING }, defaults: { tenantId, key: SETTING, value: { mode } }, transaction: t });
  if (!made) await row.update({ value: { ...(row.value ?? {}), mode } }, { transaction: t });
}

const notConfigured = () => new AppError(503, 'AI_NOT_CONFIGURED', 'The AI is not set up on this server yet. Add an AI key on the server first.');

/** Pull the JSON object out of a model answer (some models wrap it in code fences or add a sentence). */
export function readJson(raw) {
  const text = String(raw ?? '').replace(/^```(?:json)?|```$/gm, '').trim();
  try { return JSON.parse(text); } catch { /* try the outermost object below */ }
  const a = text.indexOf('{'); const b = text.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(text.slice(a, b + 1)); } catch { /* unreadable */ } }
  return null;
}

// 413 = this one request is over the plan's limit (a 429 is the per-minute limit being used up: waiting helps).
const tooBig = (status, text) => status === 413 || (status !== 429 && /too large|context.?length|maximum context/i.test(text));

async function askJson(system, user, { fetchImpl = fetch, maxTokens = 4000 } = {}) {
  // `user` is the prompt, or a function of a character budget so it can be made shorter when the provider says
  // the request is too large.
  let budget = contextBudget();
  let jsonMode = true;
  const ask = () => aiChat({
    temperature: 0.2, max_tokens: maxTokens, ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
    messages: [{ role: 'system', content: system }, { role: 'user', content: typeof user === 'function' ? user(budget) : user }],
  }, { fetchImpl, timeout: 90_000 });
  let res = await ask();
  let errText = '';
  if (!res.ok) {
    errText = await res.text().catch(() => '');
    if (tooBig(res.status, errText) && (typeof user === 'function' || maxTokens > 2000)) {
      logger.warn({ status: res.status, body: errText.slice(0, 300) }, 'AI request too large; retrying smaller');
      budget = Math.floor(budget / 2);
      maxTokens = Math.min(maxTokens, 2000);
      res = await ask();
      errText = res.ok ? '' : await res.text().catch(() => '');
    }
  }
  if (!res.ok) {
    // Some providers (Groq with gpt-oss) reject an answer that is not strict JSON, or do not support JSON mode:
    // ask again without it and read the JSON out of the plain answer.
    if (res.status === 400 && !tooBig(res.status, errText)) {
      logger.warn({ status: res.status, body: errText.slice(0, 300) }, 'AI JSON mode failed; retrying without it');
      jsonMode = false;
      res = await ask();
      errText = res.ok ? '' : await res.text().catch(() => '');
    }
  }
  if (!res.ok) {
    logger.warn({ status: res.status, body: errText.slice(0, 300) }, 'AI manager provider error');
    if (tooBig(res.status, errText)) throw new AppError(429, 'AI_UNAVAILABLE', 'The team data is too big for the AI service limit right now. Try again in a minute.');
    throw new AppError(res.status === 429 ? 429 : 502, 'AI_UNAVAILABLE', res.status === 429 ? 'The AI service is busy (free limit reached). Try again in a minute.' : 'The AI service did not answer. Try again.');
  }
  const raw = (await res.json()).choices?.[0]?.message?.content ?? '';
  const out = readJson(raw);
  if (!out) {
    logger.warn({ length: raw.length }, 'AI manager answer was not JSON');
    throw new AppError(502, 'AI_UNAVAILABLE', 'The AI gave an answer that could not be read. Try again.');
  }
  return out;
}

// =========================================================================== the team's work, as the AI sees it
/** People who do tasks: anyone with an open task or a task touched in the last 60 days. */
async function workers(t, now) {
  const since = new Date(now.getTime() - 60 * 86_400_000);
  const ids = (await app.Task.findAll({ where: { deletedAt: null, [Op.or]: [{ status: OPEN }, { updatedAt: { [Op.gte]: since } }] }, attributes: ['assigneeId'], group: ['assigneeId'], raw: true, transaction: t })).map((r) => r.assigneeId);
  if (!ids.length) return [];
  return app.Employee.findAll({ where: { id: ids, deletedAt: null, status: { [Op.notIn]: ['TERMINATED', 'RESIGNED'] } }, attributes: ['id', 'firstName', 'lastName', 'designationId', 'branchId', 'shiftId'], order: [['firstName', 'ASC'], ['lastName', 'ASC']], transaction: t });
}

async function designations(t, emps) {
  const ids = [...new Set(emps.map((e) => e.designationId).filter(Boolean))];
  if (!ids.length || !app.Designation) return new Map();
  return new Map((await app.Designation.findAll({ where: { id: ids }, attributes: ['id', 'name'], transaction: t })).map((d) => [d.id, d.name]));
}

/** GitHub commits and pull requests per employee on one day (best effort; empty without GitHub). */
async function githubOn(t, date, tz) {
  if (!app.GithubIdentity || !app.GithubEvent) return new Map();
  const idents = await app.GithubIdentity.findAll({ attributes: ['employeeId', 'login'], transaction: t });
  if (!idents.length) return new Map();
  const from = new Date(`${addDays(date, -1)}T00:00:00Z`);
  const events = await app.GithubEvent.findAll({ where: { actorLogin: idents.map((i) => i.login.toLowerCase()), occurredAt: { [Op.gte]: from } }, attributes: ['actorLogin', 'kind', 'commits', 'occurredAt'], transaction: t });
  const out = new Map();
  for (const e of events) {
    if (localDate(new Date(e.occurredAt), tz) !== date) continue;
    const who = idents.find((i) => i.login.toLowerCase() === e.actorLogin.toLowerCase())?.employeeId;
    if (!who) continue;
    const g = out.get(who) ?? { commits: 0, prs: 0 };
    if (e.kind === 'PUSH') g.commits += e.commits ?? 1; else if (/PR|PULL/.test(e.kind)) g.prs += 1;
    out.set(who, g);
  }
  return out;
}

/**
 * Everything the AI manager looks at, with short references (P1, P2 … for people, task keys for tasks) so its answer
 * can be checked against what exists.
 */
export async function teamContext(t, { tz = 'Asia/Kathmandu', now = new Date() } = {}) {
  const date = localDate(now, tz);
  const emps = await workers(t, now);
  const titles = await designations(t, emps);
  const summary = await teamSummary(t, { tz, now });
  const byEmp = new Map(summary.people.map((p) => [p.employee.id, p]));
  const gh = await githubOn(t, summary.yesterday, tz);
  const policy = await getPolicy(t);
  const cal = await loadCalendar(t, { from: date, to: date, policy });
  const people = [];
  for (const [i, e] of emps.entries()) {
    const plan = byEmp.has(e.id) ? null : await dayPlan(t, e.id, { tz, now });
    const s = byEmp.get(e.id);
    people.push({
      ref: `P${i + 1}`, id: e.id, name: empName(e), designation: titles.get(e.designationId) ?? null,
      day: s?.dayType ?? plan?.day.type ?? cal.dayType(e, date).type,
      finishedYesterday: s?.doneYesterday.length ?? 0, reportYesterday: s ? !!s.report : null, github: gh.get(e.id) ?? null,
    });
  }
  const pid = new Map(people.map((p) => [p.id, p]));
  const open = await app.Task.findAll({
    where: { deletedAt: null, status: OPEN, assigneeId: people.map((p) => p.id) },
    include: [{ model: app.Project, as: 'project', attributes: ['id', 'code', 'name', 'endsOn'] }],
    order: [['dueOn', 'ASC NULLS LAST'], ['priority', 'ASC'], ['createdAt', 'ASC']], transaction: t,
  });
  const deps = open.length ? await app.TaskDependency.findAll({ where: { taskId: open.map((k) => k.id) }, transaction: t }) : [];
  const openIds = new Set(open.map((k) => k.id));
  const remainingMin = (k) => (k.estimateHours == null ? 120 : Math.max(30, Math.round((Number(k.estimateHours) - Number(k.loggedHours ?? 0)) * 60)));
  for (const p of people) {
    const mine = open.filter((k) => k.assigneeId === p.id && k.status !== 'IN_REVIEW');
    p.openTasks = mine.length;
    p.workHoursLeft = hours(mine.reduce((n, k) => n + remainingMin(k), 0));
    p.overdue = mine.filter((k) => k.dueOn && k.dueOn < date).length;
    p.blocked = mine.filter((k) => k.status === 'BLOCKED').length;
  }
  const keyOf = new Map(open.map((k) => [k.id, label(k)]));
  const tasks = open.map((k) => ({
    id: k.id, key: label(k), title: k.title, project: k.project?.name ?? null, projectId: k.projectId, assignee: pid.get(k.assigneeId)?.ref ?? null, assigneeId: k.assigneeId,
    status: k.status, progress: k.progress, priority: k.priority, dueOn: k.dueOn, estimateHours: k.estimateHours != null ? Number(k.estimateHours) : null,
    blockedReason: k.blockedReason ?? null, waitsFor: deps.filter((d) => d.taskId === k.id && openIds.has(d.dependsOnId)).map((d) => keyOf.get(d.dependsOnId)),
    daysSinceChange: Math.floor((now - new Date(k.updatedAt)) / 86_400_000),
  }));
  return { date, yesterday: summary.yesterday, people, tasks, projects: summary.projects };
}

/*
 * Free AI plans cap the tokens per request (Groq free tier: 8,000 tokens per minute, prompt plus max_tokens), so the
 * prompt is kept to a character budget: people and projects always fit, open tasks are listed most urgent first
 * until the budget runs out. AI_CONTEXT_CHARS raises it on a paid plan.
 */
const contextBudget = () => Math.max(4000, Number(process.env.AI_CONTEXT_CHARS) || 12_000);

function contextText(c, budget = contextBudget()) {
  const lines = [`Today: ${c.date}. Last working day: ${c.yesterday}.`, '', 'PEOPLE'];
  for (const p of c.people) {
    lines.push(`${p.ref} ${p.name}${p.designation ? ` (${p.designation})` : ''}: ${p.day === 'WORKING' ? 'at work today' : `NOT at work today (${p.day.toLowerCase().replace('_', ' ')})`}; ${p.openTasks} open tasks, ${p.workHoursLeft} h of work left${p.overdue ? `, ${p.overdue} overdue` : ''}${p.blocked ? `, ${p.blocked} blocked` : ''}; finished ${p.finishedYesterday} on the last working day${p.reportYesterday === false ? '; no daily report' : ''}${p.github ? `; GitHub: ${p.github.commits} commits, ${p.github.prs} pull request events` : ''}`);
  }
  lines.push('', 'PROJECTS');
  for (const p of c.projects) {
    lines.push(`${p.name}: ${p.percent}% done, ${p.remaining} of ${p.total} left, deadline ${p.endsOn ?? 'none'}, finishing ${p.perDay} tasks a day${p.needPerDay != null ? `, needs ${p.needPerDay} a day` : ''}${p.projectedFinish ? `, expected finish ${p.projectedFinish}` : ''}, ${p.onTrack === false ? 'BEHIND' : p.onTrack ? 'on track' : 'no deadline'}${p.overdue ? `, ${p.overdue} overdue tasks` : ''}`);
  }
  lines.push('', 'OPEN TASKS');
  let used = lines.join('\n').length;
  let listed = 0;
  for (const k of c.tasks.slice(0, 120)) {
    const line = (`${k.key} "${k.title.slice(0, 120)}"${k.project ? ` [${k.project}]` : ''} -> ${k.assignee}; ${k.status} ${k.progress}%; ${k.priority.toLowerCase()}; due ${k.dueOn ?? 'none'}${k.estimateHours != null ? `; estimate ${k.estimateHours} h` : ''}${k.blockedReason ? `; blocked: ${k.blockedReason.slice(0, 160)}` : ''}${k.waitsFor.length ? `; waits for ${k.waitsFor.join(', ')}` : ''}; last change ${k.daysSinceChange} days ago`);
    if (listed && used + line.length + 1 > budget) break;
    lines.push(line); used += line.length + 1; listed += 1;
  }
  if (c.tasks.length > listed) lines.push(`(${c.tasks.length - listed} more open tasks not listed; do not act on them)`);
  return lines.join('\n');
}

const MANAGER_SYSTEM = `You are the engineering and project manager of a small company in Nepal. Every task, person and
project below is real data from the company's work system. Keep the work moving and the deadlines safe.
Return JSON only:
{"headline": string, "risks": string[], "actions": [{"type": "reassign"|"due"|"priority"|"nudge", "task": "<task key>",
 "to": "<person ref, reassign only>", "dueOn": "YYYY-MM-DD (due only)", "priority": "URGENT"|"HIGH"|"MEDIUM"|"LOW" (priority only),
 "message": "<nudge only: the follow-up to the assignee, 1-2 friendly sentences>", "reason": "<one short sentence>"}]}
Rules:
- headline: one sentence on the state of the team today. risks: up to 5 short, concrete points (name tasks and people).
- At most ${MAX_ACTIONS} actions. Fewer is better: only act where it clearly helps. Do nothing when things are fine.
- reassign: only a task in TODO with 0% progress, to a person who is at work today, has clearly less work left and whose
  job title fits the task. Never reassign to the same person, or away from someone only because they are busy today.
- due: only when the current due date is already past or cannot be met; the new date must be today or later and within
  30 days. Never move a date earlier.
- priority: raise a task that blocks others or a late project; lower one that is not needed soon.
- nudge: a task that is blocked, overdue, or not changed for 3 or more days while open. Ask what is needed, offer help.
- Use only task keys and person refs that appear below. Write in simple English. Do not invent facts.`;

/** Check the AI's actions against the team data; returns the usable ones with ids filled in. */
export function checkActions(c, actions, { changedToday = new Set() } = {}) {
  const byKey = new Map(c.tasks.map((k) => [k.key.toUpperCase(), k]));
  const byRef = new Map(c.people.map((p) => [p.ref.toUpperCase(), p]));
  const out = []; const seen = new Set();
  for (const a of Array.isArray(actions) ? actions : []) {
    if (out.length >= MAX_ACTIONS) break;
    const k = byKey.get(String(a?.task ?? '').trim().toUpperCase());
    const type = String(a?.type ?? '').toLowerCase();
    if (!k || !['reassign', 'due', 'priority', 'nudge'].includes(type) || seen.has(k.id) || changedToday.has(k.id)) continue;
    const reason = String(a.reason ?? '').trim().slice(0, 300);
    const base = { type, taskId: k.id, taskKey: k.key, taskTitle: k.title, reason };
    if (type === 'reassign') {
      const to = byRef.get(String(a.to ?? '').trim().toUpperCase());
      if (!to || to.id === k.assigneeId || to.day !== 'WORKING' || k.status !== 'TODO' || k.progress > 0) continue;
      out.push({ ...base, toId: to.id, toName: to.name, fromId: k.assigneeId, fromName: c.people.find((p) => p.id === k.assigneeId)?.name ?? null });
    } else if (type === 'due') {
      const d = String(a.dueOn ?? '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || d < c.date || d > addDays(c.date, 30) || (k.dueOn && d <= k.dueOn) || k.status === 'IN_REVIEW') continue;
      out.push({ ...base, dueOn: d, fromDueOn: k.dueOn ?? null });
    } else if (type === 'priority') {
      const p = String(a.priority ?? '').toUpperCase();
      if (!PRIORITIES.includes(p) || p === k.priority) continue;
      out.push({ ...base, priority: p, fromPriority: k.priority });
    } else {
      const message = String(a.message ?? '').trim().slice(0, 600);
      if (!message) continue;
      out.push({ ...base, message, toId: k.assigneeId });
    }
    seen.add(k.id);
  }
  return out;
}

// =========================================================================== applying and undoing actions
async function activity(t, k, body, from, to) {
  await app.TaskActivity.create({ tenantId: k.tenantId, taskId: k.id, authorId: null, kind: from || to ? 'EDITED' : 'COMMENT', body: body.slice(0, 4000), fromValue: from ?? null, toValue: { ...(to ?? {}), by: BY } }, { transaction: t });
}

/** Apply one checked action. Returns { status: 'DONE' } or { status: 'SKIPPED', note }. */
export async function applyAction(t, a, { actor = null } = {}) {
  const k = await app.Task.findOne({ where: { id: a.taskId, deletedAt: null }, transaction: t, lock: t.LOCK.UPDATE });
  if (!k || !OPEN.includes(k.status)) return { status: 'SKIPPED', note: 'The task is no longer open.' };
  k.project = k.projectId ? await app.Project.findByPk(k.projectId, { attributes: ['id', 'code'], transaction: t }) : null;
  const key = label(k);
  const by = actor ? `${BY} (applied by a manager)` : BY;
  if (a.type === 'reassign') {
    if (k.status !== 'TODO' || k.progress > 0) return { status: 'SKIPPED', note: 'Work on the task has started.' };
    if (k.assigneeId !== a.fromId) return { status: 'SKIPPED', note: 'Someone else already reassigned it.' };
    const to = await app.Employee.findOne({ where: { id: a.toId, deletedAt: null }, attributes: ['id', 'firstName', 'lastName'], transaction: t });
    if (!to) return { status: 'SKIPPED', note: 'That person is no longer here.' };
    await k.update({ assigneeId: to.id }, { transaction: t });
    await activity(t, k, `Reassigned to ${empName(to)}: ${a.reason}`, { assignee: a.fromName }, { assignee: empName(to) });
    const [newU, oldU] = [await userIdForEmployee(t, to.id), await userIdForEmployee(t, a.fromId)];
    if (newU) await notifyUsers(t, [newU], { type: 'task.assigned', title: `New task: ${key} ${k.title}`.slice(0, 200), body: `${by}: ${a.reason}`, link: `/tasks/${k.id}`, email: true });
    if (oldU) await notifyUsers(t, [oldU], { type: 'task.reassigned', title: `${key} moved to ${empName(to)}`.slice(0, 200), body: `${by}: ${a.reason}`, link: `/tasks/${k.id}` });
  } else if (a.type === 'due') {
    if ((k.dueOn ?? null) !== (a.fromDueOn ?? null)) return { status: 'SKIPPED', note: 'The due date was changed meanwhile.' };
    await k.update({ dueOn: a.dueOn }, { transaction: t });
    await activity(t, k, `Moved the due date to ${formatBsAd(a.dueOn)}: ${a.reason}`, { dueOn: a.fromDueOn }, { dueOn: a.dueOn });
    const u = await userIdForEmployee(t, k.assigneeId);
    if (u) await notifyUsers(t, [u], { type: 'task.due_changed', title: `${key} is now due ${formatBsAd(a.dueOn)}`.slice(0, 200), body: `${by}: ${a.reason}`, link: `/tasks/${k.id}` });
  } else if (a.type === 'priority') {
    if (k.priority !== a.fromPriority) return { status: 'SKIPPED', note: 'The priority was changed meanwhile.' };
    await k.update({ priority: a.priority }, { transaction: t });
    await activity(t, k, `Changed the priority to ${a.priority.toLowerCase()}: ${a.reason}`, { priority: a.fromPriority }, { priority: a.priority });
    const u = await userIdForEmployee(t, k.assigneeId);
    if (u && ['URGENT', 'HIGH'].includes(a.priority)) await notifyUsers(t, [u], { type: 'task.priority', title: `${key} is now ${a.priority.toLowerCase()} priority`.slice(0, 200), body: `${by}: ${a.reason}`, link: `/tasks/${k.id}` });
  } else {
    await activity(t, k, a.message);
    const u = await userIdForEmployee(t, k.assigneeId);
    if (u) await notifyUsers(t, [u], { type: 'task.comment', title: `${BY} on ${key}`.slice(0, 200), body: a.message, link: `/tasks/${k.id}`, email: true });
  }
  await audit({ transaction: t, tenantId: k.tenantId, actor: actor ?? { type: 'SYSTEM' }, action: `task.ai_${a.type}`, entityType: 'task', entityId: k.id, after: { ...a, taskTitle: undefined } });
  return { status: 'DONE' };
}

/** Undo an applied action (only if nobody changed that field since). */
export async function undoAction(t, a, { actor }) {
  const k = await app.Task.findOne({ where: { id: a.taskId, deletedAt: null }, transaction: t, lock: t.LOCK.UPDATE });
  if (!k) throw BadRequest('The task no longer exists');
  if (a.type === 'reassign') {
    if (k.assigneeId !== a.toId) throw BadRequest('The task was reassigned again since, so it was not changed');
    await k.update({ assigneeId: a.fromId }, { transaction: t });
    const from = await app.Employee.findByPk(a.fromId, { attributes: ['firstName', 'lastName'], transaction: t });
    await app.TaskActivity.create({ tenantId: k.tenantId, taskId: k.id, authorId: actor.id, kind: 'ASSIGNED', body: `Undid the ${BY}'s change`, toValue: { assignee: empName(from) } }, { transaction: t });
  } else if (a.type === 'due') {
    if (k.dueOn !== a.dueOn) throw BadRequest('The due date was changed again since, so it was not changed');
    await k.update({ dueOn: a.fromDueOn }, { transaction: t });
    await app.TaskActivity.create({ tenantId: k.tenantId, taskId: k.id, authorId: actor.id, kind: 'EDITED', body: `Undid the ${BY}'s due date change`, fromValue: { dueOn: a.dueOn }, toValue: { dueOn: a.fromDueOn } }, { transaction: t });
  } else if (a.type === 'priority') {
    if (k.priority !== a.priority) throw BadRequest('The priority was changed again since, so it was not changed');
    await k.update({ priority: a.fromPriority }, { transaction: t });
    await app.TaskActivity.create({ tenantId: k.tenantId, taskId: k.id, authorId: actor.id, kind: 'EDITED', body: `Undid the ${BY}'s priority change`, fromValue: { priority: a.priority }, toValue: { priority: a.fromPriority } }, { transaction: t });
  } else throw BadRequest('A follow-up message cannot be undone');
  await audit({ transaction: t, tenantId: k.tenantId, actor, action: `task.ai_${a.type}_undo`, entityType: 'task', entityId: k.id, after: { taskKey: a.taskKey } });
}

// =========================================================================== one run
/** Tasks the AI already changed today (so it never flips the same task twice in a day). */
async function changedToday(t, date) {
  const rows = await app.AiManagerBrief.findAll({ where: { briefDate: date }, attributes: ['content'], transaction: t });
  return new Set(rows.flatMap((r) => (r.content?.actions ?? []).filter((a) => ['DONE', 'UNDONE'].includes(a.status) && a.type !== 'nudge').map((a) => a.taskId)));
}

/**
 * Read the team, ask the AI, check its actions and (in AUTO mode) apply them; store the brief.
 * The AI call happens outside any transaction. Returns the stored brief row's content.
 */
export async function runManager(tenantId, { tz = 'Asia/Kathmandu', now = new Date(), slot, mode = null, createdBy = null, fetchImpl = fetch } = {}) {
  if (!aiConfig().apiKey) throw notConfigured();
  const prep = await withTenant(tenantId, async (t) => {
    const m = mode ?? await managerMode(t);
    const c = await teamContext(t, { tz, now });
    return { m, c, done: await changedToday(t, c.date) };
  });
  if (!prep.c.tasks.length) {
    return withTenant(tenantId, (t) => store(t, tenantId, prep.c.date, slot, createdBy, { mode: prep.m, headline: 'There is no open work to manage.', risks: [], actions: [], at: now.toISOString() }));
  }
  const out = await askJson(MANAGER_SYSTEM, (budget) => contextText(prep.c, budget), { fetchImpl, maxTokens: 2500 });
  const actions = checkActions(prep.c, out.actions, { changedToday: prep.done });
  return withTenant(tenantId, async (t) => {
    for (const a of actions) {
      if (prep.m !== 'AUTO') { a.status = 'SUGGESTED'; continue; }
      try { Object.assign(a, await t.sequelize.transaction({ transaction: t }, (sp) => { sp.tenantId = t.tenantId; sp.afterCommit = (fn) => t.afterCommit(fn); return applyAction(sp, a); })); } catch (err) { logger.warn({ err: err.message, taskId: a.taskId }, 'AI manager action failed'); a.status = 'SKIPPED'; a.note = 'Could not be applied.'; }
    }
    const content = {
      mode: prep.m, at: now.toISOString(),
      headline: String(out.headline ?? '').trim().slice(0, 400) || 'Team brief',
      risks: (Array.isArray(out.risks) ? out.risks : []).map((r) => String(r).trim()).filter(Boolean).slice(0, 6).map((r) => r.slice(0, 300)),
      actions,
      stats: { people: prep.c.people.length, openTasks: prep.c.tasks.length, behind: prep.c.projects.filter((p) => p.onTrack === false).length },
    };
    const row = await store(t, tenantId, prep.c.date, slot, createdBy, content);
    const applied = actions.filter((a) => a.status === 'DONE').length;
    const suggested = actions.filter((a) => a.status === 'SUGGESTED').length;
    if (!createdBy && (applied || suggested || content.risks.length)) {
      const to = await usersWithPermission(t, 'projects:create');
      if (to.length) {
        await notifyUsers(t, to, {
          type: 'task.ai_manager', title: `${BY}: ${content.headline}`.slice(0, 200),
          body: [applied && `${applied} change${applied === 1 ? '' : 's'} made`, suggested && `${suggested} suggestion${suggested === 1 ? '' : 's'} to look at`, ...content.risks.slice(0, 3).map((r) => `- ${r}`)].filter(Boolean).join('\n'),
          link: '/ai-manager', email: slot === 'MORNING', cta: 'Open AI manager',
        });
      }
    }
    return row;
  });
}

async function store(t, tenantId, date, slot, createdBy, content) {
  const row = await app.AiManagerBrief.create({ tenantId, briefDate: date, slot, createdBy, content }, { transaction: t });
  return presentBrief(row);
}

export const presentBrief = (row) => ({ id: row.id, date: row.briefDate, slot: row.slot, createdAt: row.createdAt, ...row.content });

/** Worker (every 5 minutes): MORNING and AFTERNOON runs on working days for companies with the AI manager on. */
export async function aiManagerRuns(now = new Date()) {
  if (!aiConfig().apiKey) return { runs: 0 };
  const tenants = await systemDb.query("SELECT id, timezone FROM tenants WHERE status = 'ACTIVE'", { type: 'SELECT' });
  let runs = 0;
  for (const { id, timezone } of tenants) {
    const tz = timezone || 'Asia/Kathmandu';
    try {
      const ctx = await getTenantContext(id);
      if (!ctx?.features.includes('tasks') || !ctx.features.includes('ai_assistant') || evaluateAccess(ctx).state === 'BLOCKED') continue;
      const nowMin = localMinutes(now, tz);
      const slot = SLOTS.find(([, start]) => nowMin >= start && nowMin < start + SLOT_WINDOW)?.[0];
      if (!slot) continue;
      const due = await withTenant(id, async (t) => {
        if ((await managerMode(t)) === 'OFF') return false;
        const date = localDate(now, tz);
        const policy = await getPolicy(t);
        const cal = await loadCalendar(t, { from: date, to: date, policy });
        if (cal.dayType(GENERIC, date).type !== 'WORKING') return false;
        return !(await app.AiManagerBrief.count({ where: { briefDate: date, slot }, transaction: t }));
      });
      if (!due) continue;
      await runManager(id, { tz, now, slot });
      runs += 1;
    } catch (err) {
      if (err?.name === 'SequelizeUniqueConstraintError') continue; // another worker made this run
      logger.error({ err, tenantId: id }, 'AI manager run failed');
    }
  }
  return { runs };
}

// =========================================================================== planner
const PLAN_SYSTEM = `You are the engineering and project manager of a small company in Nepal. Break the manager's goal for a
project into tasks and assign each to the best person of the team below.
Return JSON only: {"summary": string, "tasks": [{"title": string, "details": string, "doneWhen": string,
 "estimateHours": number, "assignee": "<person ref>", "priority": "URGENT"|"HIGH"|"MEDIUM"|"LOW",
 "startOn": "YYYY-MM-DD", "dueOn": "YYYY-MM-DD", "dependsOn": [<index numbers of earlier tasks in this list, from 0>]}]}
Rules:
- 3 to 25 tasks, in the order they should be done. Each task is one concrete piece of work of 1 to 24 hours.
- title: short, starts with a verb. details: 2 to 5 short lines on what to do. doneWhen: how to check it is finished.
- Assign by job title and by how much work each person already has; spread the work; never assign to someone who is
  not at work today unless nobody else fits. Do not repeat tasks the project already has.
- Dates: start today or later; due dates must respect the order and the deadline (if any); count about 6 working hours a day per person.
- Simple English. Do not invent requirements the goal does not ask for.`;

/**
 * Plan a project from a goal: the AI writes the tasks, assignees, estimates, dates and order, and they are created.
 * allowedIds: employees the requesting manager may assign to (null = anyone).
 */
export async function planProject(tenantId, { projectId, goal, actor, allowedIds = null, tz = 'Asia/Kathmandu', now = new Date(), fetchImpl = fetch }) {
  if (!aiConfig().apiKey) throw notConfigured();
  const prep = await withTenant(tenantId, async (t) => {
    const p = await app.Project.findOne({ where: { id: projectId, deletedAt: null }, transaction: t });
    if (!p) throw BadRequest('Project not found');
    const c = await teamContext(t, { tz, now });
    const people = c.people.filter((x) => !allowedIds || allowedIds.includes(x.id));
    if (!people.length) throw BadRequest('There is nobody you can assign tasks to yet');
    const existing = await app.Task.findAll({ where: { projectId: p.id, deletedAt: null, status: { [Op.ne]: 'CANCELLED' } }, attributes: ['title', 'status'], order: [['seq', 'ASC NULLS LAST']], limit: 80, transaction: t });
    const health = await projectHealth(t, p, { tz, now });
    return { p, c, people, existing, health };
  });
  const { p, c, people } = prep;
  const user = [
    `Today: ${c.date}. Project: ${p.name}${p.description ? ` - ${p.description.slice(0, 800)}` : ''}. Deadline: ${p.endsOn ?? 'none'}. ${prep.health.total ? `${prep.health.percent}% done, ${prep.health.remaining} tasks open.` : 'No tasks yet.'}`,
    '', `GOAL FROM THE MANAGER:\n${goal}`, '', 'TEAM',
    ...people.map((x) => `${x.ref} ${x.name}${x.designation ? ` (${x.designation})` : ''}: ${x.day === 'WORKING' ? 'at work today' : 'not at work today'}; ${x.workHoursLeft} h of work already`),
    '', prep.existing.length ? `TASKS THE PROJECT ALREADY HAS:\n${prep.existing.map((k) => `- ${k.title.slice(0, 100)} (${k.status})`).join('\n')}` : 'The project has no tasks yet.',
  ].join('\n');
  const out = await askJson(PLAN_SYSTEM, user, { fetchImpl, maxTokens: 4500 });
  const raw = (Array.isArray(out.tasks) ? out.tasks : []).slice(0, 25);
  const byRef = new Map(people.map((x) => [x.ref.toUpperCase(), x]));
  const fallback = [...people].filter((x) => x.day === 'WORKING').sort((a, b) => a.workHoursLeft - b.workHoursLeft)[0] ?? people[0];
  const ymd = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(String(s ?? '')) ? String(s) : null);
  const plan = raw.map((x, i) => {
    const title = String(x?.title ?? '').trim().slice(0, 200);
    if (title.length < 2) return null;
    const who = byRef.get(String(x.assignee ?? '').trim().toUpperCase()) ?? fallback;
    let startOn = ymd(x.startOn); if (startOn && startOn < c.date) startOn = c.date;
    let dueOn = ymd(x.dueOn); if (dueOn && dueOn < (startOn ?? c.date)) dueOn = startOn ?? c.date;
    const details = [String(x.details ?? '').trim(), x.doneWhen ? `Done when: ${String(x.doneWhen).trim()}` : null].filter(Boolean).join('\n\n').slice(0, 10_000);
    const est = Number(x.estimateHours);
    return {
      i, title, description: details || null, assigneeId: who.id, assigneeName: who.name,
      priority: PRIORITIES.includes(String(x.priority ?? '').toUpperCase()) ? String(x.priority).toUpperCase() : 'MEDIUM',
      estimateHours: Number.isFinite(est) && est > 0 ? Math.min(200, Math.round(est * 2) / 2) : null, startOn, dueOn,
      dependsOn: (Array.isArray(x.dependsOn) ? x.dependsOn : []).map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < i),
    };
  }).filter(Boolean);
  if (!plan.length) throw new AppError(502, 'AI_UNAVAILABLE', 'The AI did not suggest any tasks. Describe the goal in a little more detail and try again.');
  return withTenant(tenantId, async (t) => {
    const made = new Map();
    for (const x of plan) {
      const number = await nextTaskNumber(t, tenantId);
      const k = await app.Task.create({
        tenantId, title: x.title, description: x.description, assigneeId: x.assigneeId, projectId: p.id, priority: x.priority, startOn: x.startOn, dueOn: x.dueOn,
        estimateHours: x.estimateHours, requiresReview: false, tags: [], createdBy: actor.id, number, seq: await nextTaskSeq(t, p.id), status: 'TODO', progress: 0,
      }, { transaction: t });
      k.project = p;
      made.set(x.i, k);
      await app.TaskActivity.create({ tenantId, taskId: k.id, authorId: null, kind: 'CREATED', body: `Planned by the ${BY} from the goal: ${goal.slice(0, 300)}`, toValue: { assignee: x.assigneeName, dueOn: x.dueOn, priority: x.priority, by: BY } }, { transaction: t });
    }
    for (const x of plan) {
      for (const d of x.dependsOn) if (made.has(d)) await addDependency(t, made.get(x.i), made.get(d), actor.id);
    }
    const per = new Map();
    for (const x of plan) per.set(x.assigneeId, [...(per.get(x.assigneeId) ?? []), made.get(x.i)]);
    for (const [emp, ks] of per) {
      const u = await userIdForEmployee(t, emp);
      if (u) await notifyUsers(t, [u], { type: 'task.assigned', title: `${ks.length} new task${ks.length === 1 ? '' : 's'} in ${p.name}`.slice(0, 200), body: ks.map((k) => `${label(k)} ${k.title}`).join('\n').slice(0, 1500), link: '/my-work', email: true });
    }
    await audit({ transaction: t, tenantId, actor, action: 'project.ai_plan', entityType: 'project', entityId: p.id, after: { goal: goal.slice(0, 500), tasks: plan.length } });
    return {
      summary: String(out.summary ?? '').trim().slice(0, 600) || null,
      tasks: plan.map((x) => { const k = made.get(x.i); return { id: k.id, key: label(k), title: k.title, assignee: x.assigneeName, dueOn: x.dueOn, estimateHours: x.estimateHours, priority: x.priority, waitsFor: x.dependsOn.map((d) => label(made.get(d))) }; }),
    };
  });
}
