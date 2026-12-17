/**
 * Automatic review for projects that turn it on (projects.auto_review).
 *
 * A task waiting in "In review" is decided without a person:
 *   1. pull request checks failing  -> back to In progress, with the failing checks named
 *      pull request checks running  -> wait
 *      pull request merged          -> Done
 *   2. AI review (when an AI key is set): the task's details and "Done when", the checklist, the assignee's notes
 *      and daily-report lines, and the pull request's changed files are compared. "approve" -> Done (and the open
 *      pull request is approved on GitHub); "changes" -> back to In progress with what is missing.
 *   3. Without AI: approved when every checklist step is ticked or the pull request checks passed; otherwise
 *      approved after the project's waiting time (auto_review_hours) with nobody reviewing.
 * Every decision is written to the task's activity with the reason, and people are told. A manager can reopen
 * any task.
 */
import { Op } from 'sequelize';
import { app, systemDb, withTenant } from '../../database/index.js';
import { aiConfig, aiChat } from './assistant.js';
import { notifyUsers, userIdForEmployee } from '../hr/notify.js';
import { label } from '../work.service.js';
import { notifyUnblocked, checklistOf, stopTimer } from '../task-extras.js';
import { installationCall } from '../github/client.js';
import { getTenantContext, evaluateAccess } from '../subscription.service.js';
import { logger } from '../../utils/logger.js';

const SETTLE_MS = 2 * 60_000;        // give a just-submitted task a moment (notes, last commits) before reviewing
const PER_RUN = 10;                  // AI calls per tenant per run (free AI limits)

const SYSTEM = `You review finished work for a small software company. Decide if the task is done.
Return JSON only: {"decision": "approve" | "changes", "reason": string, "missing": string[]}.
Approve when the evidence reasonably shows the task's goal and its "Done when" are met. Planning, research or
document tasks are done when the notes show the decision or document was produced. Do not demand things the task
did not ask for. Ask for changes only for something concrete that is missing or wrong, and list it in "missing"
as short actions. "reason": one or two plain sentences.`;

async function activity(t, task, kind, body, from = null, to = null) {
  await app.TaskActivity.create({ tenantId: task.tenantId, taskId: task.id, authorId: null, kind, body: body.slice(0, 4000), fromValue: from, toValue: to }, { transaction: t });
}

async function prFor(t, task) {
  const items = await app.GithubItem.findAll({ where: { taskId: task.id, kind: 'PR' }, order: [['openedAt', 'DESC']], transaction: t });
  return { open: items.filter((i) => i.state === 'OPEN'), merged: items.filter((i) => i.state === 'MERGED'), all: items };
}

/** Changed files of a pull request (names and a short excerpt of each patch), best effort. */
async function prChanges(t, item) {
  try {
    const repo = await app.GithubRepo.findOne({ where: { repoId: item.repoId }, transaction: t });
    if (!repo) return null;
    const files = await installationCall(repo.installationId, `/repos/${repo.fullName}/pulls/${item.number}/files?per_page=60`);
    let budget = 7000;
    return files.map((f) => {
      const patch = budget > 0 && f.patch ? f.patch.slice(0, Math.min(1200, budget)) : '';
      budget -= patch.length;
      return `${f.status} ${f.filename} (+${f.additions} -${f.deletions})${patch ? `\n${patch}` : ''}`;
    }).join('\n\n');
  } catch (err) {
    logger.warn({ err: err.message }, 'auto review: could not read pull request files');
    return null;
  }
}

async function evidence(t, task, pr) {
  const project = task.projectId ? await app.Project.findByPk(task.projectId, { attributes: ['id', 'name', 'code'], transaction: t }) : null;
  const checklist = await checklistOf(t, task.id);
  const notes = (await app.TaskActivity.findAll({ where: { taskId: task.id, body: { [Op.ne]: null }, kind: ['STATUS', 'PROGRESS', 'COMMENT', 'GITHUB'] }, order: [['createdAt', 'ASC']], limit: 40, transaction: t }))
    .map((a) => a.body).filter((b) => b && !b.startsWith('AI review'));
  const reportLines = (await app.WorkReportItem.findAll({ where: { taskId: task.id }, attributes: ['description', 'hours'], limit: 20, transaction: t })).map((r) => `${r.description} (${Number(r.hours ?? 0)} h)`);
  const open = pr.open[0] ?? pr.merged[0] ?? null;
  const changes = open ? await prChanges(t, open) : null;
  return {
    project,
    text: [
      `Project: ${project?.name ?? 'none'}`,
      `Task: ${label(task, project)} ${task.title}`,
      `Details:\n${task.description?.slice(0, 3000) || '(none)'}`,
      checklist.length ? `Checklist (${checklist.filter((c) => c.done).length} of ${checklist.length} ticked):\n${checklist.map((c) => `[${c.done ? 'x' : ' '}] ${c.title}`).join('\n')}` : 'Checklist: none',
      notes.length ? `Notes from the work:\n${notes.slice(-15).map((n) => `- ${n.slice(0, 400)}`).join('\n')}` : 'Notes from the work: none',
      reportLines.length ? `Daily report lines:\n${reportLines.map((n) => `- ${n.slice(0, 300)}`).join('\n')}` : null,
      open ? `Pull request #${open.number} "${open.title}" (${open.state.toLowerCase()}, checks: ${open.checksState ?? 'none'})${changes ? `\nChanged files:\n${changes}` : ''}` : 'Pull request: none',
    ].filter(Boolean).join('\n\n'),
    checklist,
  };
}

async function askAi(text, fetchImpl) {
  const res = await aiChat({ temperature: 0.1, max_tokens: 2000, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: text }] }, { fetchImpl });
  if (!res.ok) throw Object.assign(new Error(`AI ${res.status}`), { retry: true });
  const raw = (await res.json()).choices?.[0]?.message?.content ?? '';
  const out = JSON.parse(raw.replace(/^```(?:json)?|```$/g, '').trim());
  if (!['approve', 'changes'].includes(out.decision)) throw Object.assign(new Error('AI gave no decision'), { retry: true });
  return { decision: out.decision, reason: String(out.reason ?? '').slice(0, 600), missing: (Array.isArray(out.missing) ? out.missing : []).map(String).slice(0, 8) };
}

async function approve(t, task, project, why) {
  const from = { status: task.status, progress: task.progress };
  await task.update({ status: 'DONE', progress: 100, completedAt: task.completedAt ?? new Date(), aiReviewedAt: new Date() }, { transaction: t });
  await activity(t, task, 'STATUS', `AI review: approved. ${why}`, from, { status: 'DONE', progress: 100 });
  await notifyUnblocked(t, task);
  const uid = await userIdForEmployee(t, task.assigneeId);
  await notifyUsers(t, [uid], { type: 'task.approved', title: `Approved: ${label(task, project)} ${task.title}`.slice(0, 200), body: why, link: `/tasks/${task.id}` });
  return 'approved';
}

/** Not finished: back to the person's To do with what is left (open checklist steps first). */
async function sendBack(t, task, project, why, missing = []) {
  const from = { status: task.status, progress: task.progress };
  const open = (await checklistOf(t, task.id)).filter((c) => !c.done).map((c) => `Step not done: ${c.title}`);
  const left = [...new Set([...open, ...missing])].slice(0, 12);
  const body = `AI review: not done yet, back to To do. ${why}${left.length ? `\nWhat is left:\n${left.map((m) => `- ${m}`).join('\n')}` : ''}`;
  const running = await app.TaskTimeEntry.findOne({ where: { taskId: task.id, endedAt: null }, transaction: t });
  if (running) await stopTimer(t, running.employeeId);
  await task.update({ status: 'TODO', completedAt: null, progress: Math.min(task.progress, 90), aiReviewedAt: new Date() }, { transaction: t });
  await activity(t, task, 'STATUS', body, from, { status: 'TODO', progress: task.progress });
  const uid = await userIdForEmployee(t, task.assigneeId);
  await notifyUsers(t, [uid], { type: 'task.changes', title: `Changes needed: ${label(task, project)} ${task.title}`.slice(0, 200), body: body.replace(/^AI review: not done yet, back to To do\. /, ''), link: `/tasks/${task.id}`, email: true, cta: 'Open the task' });
  return 'changes';
}

async function approveOnGithub(t, item, why) {
  try {
    const repo = await app.GithubRepo.findOne({ where: { repoId: item.repoId }, transaction: t });
    if (!repo) return;
    await installationCall(repo.installationId, `/repos/${repo.fullName}/pulls/${item.number}/reviews`, { method: 'POST', body: { event: 'APPROVE', body: `${why}\n\nApproved by the automatic review in Lishnu HRMS.` } });
    await item.update({ reviewState: 'approved', reviewedBy: 'lishnu-hrms' }, { transaction: t });
  } catch (err) { logger.warn({ err: err.message }, 'auto review: GitHub approval not posted'); }
}

/**
 * Decide one task in review. Returns 'approved' | 'changes' | 'waiting' | 'skipped'.
 * force: review now even if it was just submitted (the "Review now" button).
 */
export async function reviewTask(t, task, { now = new Date(), force = false, fetchImpl = fetch } = {}) {
  if (task.status !== 'IN_REVIEW') return 'skipped';
  const project = task.projectId ? await app.Project.findByPk(task.projectId, { transaction: t }) : null;
  if (!project?.autoReview) return 'skipped';
  const asked = task.reviewRequestedAt ? new Date(task.reviewRequestedAt) : new Date(task.updatedAt);
  if (!force && now - asked < SETTLE_MS) return 'waiting';
  if (task.aiReviewedAt && new Date(task.aiReviewedAt) >= asked && !force) return 'waiting'; // decided; waiting for a person or a new submission

  const pr = await prFor(t, task);
  if (pr.merged.length && !pr.open.length) return approve(t, task, project, `Pull request #${pr.merged[0].number} is merged.`);
  const openPr = pr.open[0];
  if (openPr?.checksState === 'failure') {
    const failed = Object.entries(openPr.checks ?? {}).filter(([, r]) => ['failure', 'timed_out', 'cancelled', 'action_required', 'error'].includes(r.conclusion)).map(([n]) => n);
    return sendBack(t, task, project, `The checks on pull request #${openPr.number} failed${failed.length ? `: ${failed.join(', ')}` : ''}. Fix them and send it for review again.`);
  }
  const age = now - asked;
  if (openPr?.checksState === 'pending' && age < 2 * 3600_000) return 'waiting'; // checks still running; decide anyway after 2 hours

  if (aiConfig().apiKey) {
    const ev = await evidence(t, task, pr);
    let verdict;
    try { verdict = await askAi(ev.text, fetchImpl); } catch (err) {
      logger.warn({ err: err.message, taskId: task.id }, 'auto review: AI failed');
      verdict = null;
      if (age < 3600_000) return 'waiting'; // try the AI again; after an hour decide by the rules below
    }
    if (verdict?.decision === 'approve') {
      if (openPr) await approveOnGithub(t, openPr, verdict.reason);
      return approve(t, task, project, verdict.reason || 'The work matches the task.');
    }
    if (verdict) return sendBack(t, task, project, verdict.reason || 'Something is missing.', verdict.missing);
  }

  // No AI (or it kept failing): decide from the steps and the pull request.
  const checklist = await checklistOf(t, task.id);
  if (checklist.length && checklist.every((c) => c.done)) return approve(t, task, project, `All ${checklist.length} steps are ticked.`);
  if (openPr?.checksState === 'success') return approve(t, task, project, `The checks on pull request #${openPr.number} passed.`);
  if (checklist.length) return sendBack(t, task, project, `${checklist.filter((c) => !c.done).length} of ${checklist.length} steps are not ticked.`);
  if (now - asked >= project.autoReviewHours * 3600_000) return approve(t, task, project, `Nobody reviewed it within ${project.autoReviewHours} hours.`);
  return 'waiting';
}

/** Tasks at 100% (or with every step ticked) that are still "in progress" go to review by themselves. */
export async function sendFinishedForReview(t, projectIds) {
  if (!projectIds.length) return 0;
  const open = await app.Task.findAll({ where: { deletedAt: null, projectId: projectIds, status: ['TODO', 'IN_PROGRESS'] }, transaction: t });
  let moved = 0;
  for (const k of open) {
    // A merged pull request is proof of its own, even for a task the review sent back.
    const prs = await app.GithubItem.findAll({ where: { taskId: k.id, kind: 'PR' }, attributes: ['number', 'state'], transaction: t });
    const merged = prs.find((i) => i.state === 'MERGED');
    const mergedWhy = merged && !prs.some((i) => i.state === 'OPEN') ? `pull request #${merged.number} is merged` : null;
    // Sent back by the review: wait until the person works on it again before sending it in again.
    if (!mergedWhy && k.aiReviewedAt && !(await app.TaskActivity.count({ where: { taskId: k.id, authorId: { [Op.ne]: null }, createdAt: { [Op.gt]: k.aiReviewedAt } }, transaction: t }))) continue;
    let why = mergedWhy;
    if (why) { /* merged */ } else if (k.progress >= 100) why = 'progress is 100%';
    else {
      const steps = await app.TaskChecklistItem.findAll({ where: { taskId: k.id }, attributes: ['done'], transaction: t });
      if (steps.length && steps.every((x) => x.done)) why = `all ${steps.length} steps are ticked`;
    }
    if (!why) continue;
    const from = { status: k.status, progress: k.progress };
    await k.update({ status: 'IN_REVIEW', progress: 100 }, { transaction: t });
    await activity(t, k, 'STATUS', `AI review: sent for review automatically because ${why}.`, from, { status: 'IN_REVIEW', progress: 100 });
    moved += 1;
  }
  return moved;
}

/** Review every task waiting in projects with automatic review (or one project, for "Review now"). */
export async function reviewWaiting(t, { projectId = null, now = new Date(), force = false, fetchImpl = fetch, limit = PER_RUN } = {}) {
  const projects = await app.Project.findAll({ where: { deletedAt: null, autoReview: true, ...(projectId ? { id: projectId } : {}) }, attributes: ['id'], transaction: t });
  if (!projects.length) return { approved: 0, changes: 0, waiting: 0, results: [] };
  const sent = await sendFinishedForReview(t, projects.map((p) => p.id));
  const tasks = await app.Task.findAll({ where: { deletedAt: null, status: 'IN_REVIEW', projectId: projects.map((p) => p.id) }, include: [{ model: app.Project, as: 'project', attributes: ['id', 'code'] }], order: [['reviewRequestedAt', 'ASC NULLS FIRST']], limit: 200, transaction: t });
  const out = { approved: 0, changes: 0, waiting: 0, sent, results: [] };
  let aiCalls = 0;
  for (const k of tasks) {
    if (aiCalls >= limit) { out.waiting += 1; continue; }
    const r = await reviewTask(t, k, { now, force, fetchImpl });
    if (r === 'approved' || r === 'changes') aiCalls += aiConfig().apiKey ? 1 : 0;
    if (r === 'approved') out.approved += 1; else if (r === 'changes') out.changes += 1; else if (r === 'waiting') out.waiting += 1;
    if (r !== 'skipped') out.results.push({ id: k.id, key: label(k), title: k.title, result: r });
  }
  return out;
}

export async function autoReviews(now = new Date()) {
  const tenants = await systemDb.query("SELECT id FROM tenants WHERE status = 'ACTIVE'", { type: 'SELECT' });
  let approved = 0; let changes = 0;
  for (const { id } of tenants) {
    try {
      const ctx = await getTenantContext(id);
      if (!ctx?.features.includes('tasks') || evaluateAccess(ctx).state === 'BLOCKED') continue;
      // One short transaction per task, so a slow AI answer never holds others up.
      const ids = await withTenant(id, async (t) => {
        const projects = await app.Project.findAll({ where: { deletedAt: null, autoReview: true }, attributes: ['id'], transaction: t });
        if (!projects.length) return [];
        await sendFinishedForReview(t, projects.map((p) => p.id));
        return (await app.Task.findAll({ where: { deletedAt: null, status: 'IN_REVIEW', projectId: projects.map((p) => p.id) }, attributes: ['id'], order: [['reviewRequestedAt', 'ASC NULLS FIRST']], limit: PER_RUN * 3, transaction: t })).map((k) => k.id);
      });
      let calls = 0;
      for (const taskId of ids) {
        if (calls >= PER_RUN) break;
        const r = await withTenant(id, async (t) => {
          const k = await app.Task.findOne({ where: { id: taskId, deletedAt: null }, transaction: t });
          return k ? reviewTask(t, k, { now }) : 'skipped';
        });
        if (r === 'approved') { approved += 1; calls += 1; } else if (r === 'changes') { changes += 1; calls += 1; }
      }
    } catch (err) { logger.error({ err, tenantId: id }, 'auto review failed'); }
  }
  return { approved, changes };
}
