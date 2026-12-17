/**
 * GitHub -> HRMS: webhook events and the first sync after connecting.
 *  - pull requests and issues are kept in github_items; an activity log in github_events (one row per GitHub event)
 *  - a PR or issue that mentions a task key (T-42) in its title, description or branch is linked to that task
 *  - live PR events move the linked task: opened/ready -> In review (draft -> In progress); merged -> Done
 *    (or stays In review when the task needs a manager's sign-off); closed without merging -> back to In progress
 *  - for repositories with "issues become tasks": a new issue creates a task, closing the issue completes it
 * The first sync only records and links; it never changes task status.
 */
import { Op } from 'sequelize';
import { app, systemDb, withTenant } from '../../database/index.js';
import { asApp, asInstallation } from './client.js';
import { nextTaskNumber, nextTaskSeq, refsIn, findTaskByRef, label } from '../work.service.js';
import { notifyUsers } from '../hr/notify.js';
import { notifyUnblocked } from '../task-extras.js';
import { logger } from '../../utils/logger.js';

/** success when every check passed, failure when any failed, pending while any still runs. */
export function checksState(checks) {
  const runs = Object.values(checks ?? {});
  if (!runs.length) return null;
  if (runs.some((r) => ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'error'].includes(r.conclusion))) return 'failure';
  if (runs.some((r) => r.status !== 'completed')) return 'pending';
  return 'success';
}
const projectOf = (t, task) => (task.projectId ? app.Project.findByPk(task.projectId, { attributes: ['id', 'code'], transaction: t }) : null);
const lower = (s) => (s ? String(s).toLowerCase() : null);
const OPEN_TASK = ['TODO', 'IN_PROGRESS', 'BLOCKED', 'IN_REVIEW'];

/** Company that owns a GitHub installation (system lookup: webhooks arrive without a company). */
export async function tenantForInstallation(installationId) {
  const [row] = await systemDb.query('SELECT tenant_id FROM github_installations WHERE installation_id = :id', { replacements: { id: String(installationId) }, type: 'SELECT' });
  return row?.tenant_id ?? null;
}

async function upsertRepo(t, tenantId, installationId, r) {
  const values = { installationId: String(installationId), fullName: r.full_name, private: !!r.private, htmlUrl: r.html_url ?? `https://github.com/${r.full_name}`, defaultBranch: r.default_branch ?? 'main' };
  const found = await app.GithubRepo.findOne({ where: { repoId: String(r.id) }, transaction: t });
  if (found) return found.update(values, { transaction: t });
  return app.GithubRepo.create({ tenantId, repoId: String(r.id), ...values }, { transaction: t });
}

async function event(t, tenantId, e) {
  const [row, created] = await app.GithubEvent.findOrCreate({ where: { dedupeKey: e.key }, defaults: { tenantId, repoId: String(e.repoId), kind: e.kind, actorLogin: lower(e.actor), number: e.number ?? null, title: e.title?.slice(0, 300) ?? null, url: e.url ?? null, commits: e.commits ?? 0, occurredAt: new Date(e.at), dedupeKey: e.key }, transaction: t });
  return created ? row : null;
}

function itemValues(kind, g) {
  const pr = kind === 'PR';
  return {
    title: String(g.title ?? '').slice(0, 300) || `#${g.number}`,
    state: pr && g.merged_at ? 'MERGED' : g.state === 'closed' ? 'CLOSED' : 'OPEN',
    draft: !!g.draft, authorLogin: lower(g.user?.login), assigneeLogins: (g.assignees ?? []).map((a) => lower(a.login)),
    reviewerLogins: (g.requested_reviewers ?? []).map((a) => lower(a.login)), labels: (g.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name)).slice(0, 20),
    url: g.html_url, headRef: pr ? g.head?.ref ?? null : null, ...(pr && g.head?.sha ? { headSha: g.head.sha } : {}), additions: g.additions ?? null, deletions: g.deletions ?? null,
    openedAt: new Date(g.created_at), closedAt: g.closed_at ? new Date(g.closed_at) : null, mergedAt: g.merged_at ? new Date(g.merged_at) : null,
  };
}

async function upsertItem(t, tenantId, repo, kind, g) {
  const where = { repoId: String(repo.repoId), kind, number: g.number };
  const found = await app.GithubItem.findOne({ where, transaction: t });
  const values = itemValues(kind, g);
  // New commits: the old check results no longer apply.
  if (values.headSha && values.headSha !== found?.headSha) Object.assign(values, { checks: {}, checksState: null });
  if (found) { await found.update(values, { transaction: t }); return found; }
  return app.GithubItem.create({ tenantId, ...where, ...values }, { transaction: t });
}

const activity = (t, task, kind, body, from = null, to = null) => app.TaskActivity.create({ tenantId: task.tenantId, taskId: task.id, authorId: null, kind, body, fromValue: from, toValue: to }, { transaction: t });

/** Link the item to the task its title/description/branch names, if it is not linked yet. */
async function link(t, repo, item, g) {
  if (item.taskId) return app.Task.findOne({ where: { id: item.taskId, deletedAt: null }, transaction: t });
  for (const ref of refsIn(g.title, g.body, g.head?.ref)) {
    const task = await findTaskByRef(t, ref, { projectId: repo.projectId });
    if (!task) continue;
    await item.update({ taskId: task.id }, { transaction: t });
    await activity(t, task, 'GITHUB', `Linked ${item.kind === 'PR' ? 'pull request' : 'issue'} #${item.number} in ${repo.fullName}: ${item.title}`, null, { url: item.url, kind: item.kind, number: item.number, repo: repo.fullName });
    return task;
  }
  return null;
}

async function setStatus(t, task, to, why) {
  if (task.status === to) return;
  const from = { status: task.status, progress: task.progress };
  await task.update({ status: to, ...(to === 'DONE' ? { progress: 100, completedAt: task.completedAt ?? new Date() } : { completedAt: null }) }, { transaction: t });
  await activity(t, task, 'STATUS', `By GitHub: ${why}`, from, { status: to, progress: task.progress });
  if (to === 'DONE') await notifyUnblocked(t, task);
  if (to === 'DONE') await notifyUsers(t, [task.createdBy], { type: 'task.completed', title: `Completed by GitHub: ${label(task, await projectOf(t, task))} ${task.title}`.slice(0, 200), body: why, link: `/tasks/${task.id}` });
}

async function employeeForLogin(t, login) {
  if (!login) return null;
  return (await app.GithubIdentity.findOne({ where: { login: lower(login) }, transaction: t }))?.employeeId ?? null;
}

async function taskFromIssue(t, tenantId, repo, item, g) {
  if (item.taskId) return null;
  const inst = await app.GithubInstallation.findOne({ where: { installationId: String(repo.installationId) }, transaction: t });
  let assigneeId = null;
  for (const a of g.assignees ?? []) { assigneeId = await employeeForLogin(t, a.login); if (assigneeId) break; }
  if (!assigneeId && repo.projectId) assigneeId = (await app.Project.findByPk(repo.projectId, { transaction: t }))?.leadEmployeeId ?? null;
  if (!assigneeId || !inst?.createdBy) return null; // nobody to give it to: the issue stays visible on the project page
  const labels = (g.labels ?? []).map((l) => String(l.name ?? l).toLowerCase());
  const priority = labels.some((l) => /urgent|critical|p0/.test(l)) ? 'URGENT' : labels.some((l) => /bug|high|p1/.test(l)) ? 'HIGH' : 'MEDIUM';
  const task = await app.Task.create({
    tenantId, number: await nextTaskNumber(t, tenantId), seq: await nextTaskSeq(t, repo.projectId), projectId: repo.projectId, title: `#${g.number} ${String(g.title ?? '').trim()}`.slice(0, 200),
    description: `${String(g.body ?? '').slice(0, 9000)}\n\nGitHub issue: ${g.html_url}`.trim(), assigneeId, createdBy: inst.createdBy, priority, status: 'TODO', tags: ['github'],
  }, { transaction: t });
  await activity(t, task, 'CREATED', `Created from GitHub issue #${g.number} in ${repo.fullName}`);
  await item.update({ taskId: task.id, taskFromIssue: true }, { transaction: t });
  await notifyUsers(t, [(await app.User.findOne({ where: { employeeId: assigneeId }, attributes: ['id'], transaction: t }))?.id], { type: 'task.assigned', title: `New task from GitHub: ${label(task, await projectOf(t, task))} ${task.title}`.slice(0, 200), link: `/tasks/${task.id}` });
  return task;
}

/** One webhook delivery, for the company that owns the installation. */
export async function handleWebhook({ name, payload, deliveryId }) {
  const installationId = payload.installation?.id;
  if (!installationId) return { ignored: 'no installation' };
  const tenantId = await tenantForInstallation(installationId);
  if (!tenantId) return { ignored: 'installation not connected to a company' };
  return withTenant(tenantId, async (t) => {
    if (name === 'installation') {
      const inst = await app.GithubInstallation.findOne({ where: { installationId: String(installationId) }, transaction: t });
      if (payload.action === 'deleted') {
        await app.GithubRepo.destroy({ where: { installationId: String(installationId) }, transaction: t });
        await inst?.destroy({ transaction: t });
      } else if (payload.action === 'suspend') await inst?.update({ suspendedAt: new Date() }, { transaction: t });
      else if (payload.action === 'unsuspend') await inst?.update({ suspendedAt: null }, { transaction: t });
      return { ok: name };
    }
    if (name === 'installation_repositories') {
      for (const r of payload.repositories_added ?? []) await upsertRepo(t, tenantId, installationId, r);
      const gone = (payload.repositories_removed ?? []).map((r) => String(r.id));
      if (gone.length) await app.GithubRepo.destroy({ where: { repoId: gone }, transaction: t });
      return { ok: name };
    }
    if (!payload.repository) return { ignored: name };
    const repo = await app.GithubRepo.findOne({ where: { repoId: String(payload.repository.id) }, transaction: t }) ?? await upsertRepo(t, tenantId, installationId, payload.repository);
    const base = { repoId: repo.repoId };

    if (name === 'pull_request') {
      const g = payload.pull_request; const a = payload.action;
      const item = await upsertItem(t, tenantId, repo, 'PR', g);
      const task = await link(t, repo, item, g);
      if (a === 'opened' || a === 'reopened') await event(t, tenantId, { ...base, kind: 'PR_OPENED', actor: g.user?.login, number: g.number, title: g.title, url: g.html_url, at: a === 'opened' ? g.created_at : g.updated_at, key: `pr:${repo.repoId}:${g.number}:opened:${a === 'opened' ? g.created_at : deliveryId}` });
      if (a === 'closed') await event(t, tenantId, { ...base, kind: g.merged_at ? 'PR_MERGED' : 'PR_CLOSED', actor: g.merged_by?.login ?? payload.sender?.login, number: g.number, title: g.title, url: g.html_url, at: g.merged_at ?? g.closed_at, key: `pr:${repo.repoId}:${g.number}:${g.merged_at ? 'merged' : `closed:${g.closed_at}`}` });
      if (task && OPEN_TASK.includes(task.status)) {
        if (a === 'closed' && g.merged_at) {
          // With automatic review on, a merged pull request is the sign-off.
          const auto = task.projectId && (await app.Project.findByPk(task.projectId, { attributes: ['autoReview'], transaction: t }))?.autoReview;
          const wait = task.requiresReview && !auto;
          await setStatus(t, task, wait ? 'IN_REVIEW' : 'DONE', `pull request #${g.number} merged${wait ? ' (waiting for sign-off)' : ''}`);
        }
        else if (a === 'closed') {
          const stillOpen = await app.GithubItem.count({ where: { taskId: task.id, kind: 'PR', state: 'OPEN' }, transaction: t });
          if (!stillOpen && task.status === 'IN_REVIEW') await setStatus(t, task, 'IN_PROGRESS', `pull request #${g.number} closed without merging`);
        } else if (['opened', 'reopened', 'ready_for_review'].includes(a) && !g.draft && ['TODO', 'IN_PROGRESS', 'BLOCKED'].includes(task.status)) await setStatus(t, task, 'IN_REVIEW', `pull request #${g.number} ready for review`);
        else if (a === 'opened' && g.draft && task.status === 'TODO') await setStatus(t, task, 'IN_PROGRESS', `draft pull request #${g.number} opened`);
      }
      return { ok: name, linked: !!task };
    }
    if (name === 'check_run' || name === 'status') {
      const sha = name === 'status' ? payload.sha : payload.check_run?.head_sha;
      const run = name === 'status'
        ? { name: payload.context, status: payload.state === 'pending' ? 'in_progress' : 'completed', conclusion: payload.state === 'pending' ? null : payload.state === 'success' ? 'success' : 'failure', url: payload.target_url ?? null }
        : { name: payload.check_run.name, status: payload.check_run.status, conclusion: payload.check_run.conclusion, url: payload.check_run.html_url ?? null };
      if (!sha || !run.name) return { ignored: name };
      const items = await app.GithubItem.findAll({ where: { repoId: String(repo.repoId), kind: 'PR', headSha: sha }, transaction: t });
      for (const item of items) {
        const checks = { ...(item.checks ?? {}), [run.name.slice(0, 100)]: run };
        await item.update({ checks, checksState: checksState(checks) }, { transaction: t });
      }
      return { ok: name, items: items.length };
    }
    if (name === 'pull_request_review' && payload.action === 'submitted') {
      const g = payload.pull_request; const rv = payload.review;
      const item = await upsertItem(t, tenantId, repo, 'PR', g);
      const state = String(rv.state ?? '').toLowerCase();
      if (['approved', 'changes_requested', 'commented'].includes(state) && !(state === 'commented' && item.reviewState)) await item.update({ reviewState: state, reviewedBy: lower(rv.user?.login) }, { transaction: t });
      const task = item.taskId ? await app.Task.findOne({ where: { id: item.taskId, deletedAt: null }, transaction: t }) : null;
      if (task && state === 'changes_requested' && task.status === 'IN_REVIEW') {
        await setStatus(t, task, 'IN_PROGRESS', `changes requested on pull request #${g.number}${rv.user?.login ? ` by ${rv.user.login}` : ''}`);
        const uid = (await app.User.findOne({ where: { employeeId: task.assigneeId }, attributes: ['id'], transaction: t }))?.id;
        await notifyUsers(t, [uid], { type: 'task.changes', title: `Changes requested: ${label(task, await projectOf(t, task))} ${task.title}`.slice(0, 200), body: rv.body ? String(rv.body).slice(0, 1000) : `See pull request #${g.number}.`, link: `/tasks/${task.id}`, email: true });
      }
      await event(t, tenantId, { ...base, kind: 'REVIEW', actor: rv.user?.login, number: g.number, title: `${rv.state?.toLowerCase().replace('_', ' ') ?? 'reviewed'}: ${g.title}`, url: rv.html_url ?? g.html_url, at: rv.submitted_at ?? new Date().toISOString(), key: `review:${rv.id}` });
      return { ok: name };
    }
    if (name === 'issues') {
      const g = payload.issue; const a = payload.action;
      const item = await upsertItem(t, tenantId, repo, 'ISSUE', g);
      if (a === 'opened') await event(t, tenantId, { ...base, kind: 'ISSUE_OPENED', actor: g.user?.login, number: g.number, title: g.title, url: g.html_url, at: g.created_at, key: `issue:${repo.repoId}:${g.number}:opened` });
      if (a === 'closed') await event(t, tenantId, { ...base, kind: 'ISSUE_CLOSED', actor: payload.sender?.login, number: g.number, title: g.title, url: g.html_url, at: g.closed_at, key: `issue:${repo.repoId}:${g.number}:closed:${g.closed_at}` });
      let task = await link(t, repo, item, g);
      if (!task && repo.issuesToTasks && (a === 'opened' || a === 'assigned')) task = await taskFromIssue(t, tenantId, repo, item, g);
      if (task && item.taskFromIssue) {
        if (a === 'closed' && OPEN_TASK.includes(task.status)) await setStatus(t, task, 'DONE', `issue #${g.number} closed`);
        if (a === 'reopened' && ['DONE', 'CANCELLED'].includes(task.status)) await setStatus(t, task, 'TODO', `issue #${g.number} reopened`);
      }
      return { ok: name, linked: !!task };
    }
    if (name === 'push') {
      if (payload.ref !== `refs/heads/${repo.defaultBranch}` || !payload.commits?.length) return { ok: name };
      await event(t, tenantId, { ...base, kind: 'PUSH', actor: payload.pusher?.name ?? payload.sender?.login, title: payload.head_commit?.message?.split('\n')[0] ?? null, url: payload.compare, commits: payload.commits.length, at: payload.head_commit?.timestamp ?? new Date().toISOString(), key: `push:${repo.repoId}:${payload.after}` });
      return { ok: name };
    }
    if (name === 'release' && payload.action === 'published') {
      const r = payload.release;
      await event(t, tenantId, { ...base, kind: 'RELEASE', actor: r.author?.login, title: r.name || r.tag_name, url: r.html_url, at: r.published_at, key: `release:${r.id}` });
      return { ok: name };
    }
    return { ignored: name };
  });
}

/** After connecting (and on "Sync now"): repositories, then the last 90 days of PRs and issues. Records and links only. */
export async function syncInstallation(tenantId, installationId) {
  const since = new Date(Date.now() - 90 * 86_400_000);
  const repos = await asInstallation(installationId, '/installation/repositories?per_page=100', { pick: (d) => d.repositories, maxPages: 10 });
  const counts = { repos: repos.length, prs: 0, issues: 0, linked: 0 };
  await withTenant(tenantId, async (t) => {
    const keep = [];
    for (const r of repos) keep.push((await upsertRepo(t, tenantId, installationId, r)).repoId);
    await app.GithubRepo.destroy({ where: { installationId: String(installationId), repoId: { [Op.notIn]: keep.length ? keep : ['0'] } }, transaction: t });
  });
  for (const r of repos) {
    let prs = []; let issues = [];
    try {
      prs = (await asInstallation(installationId, `/repos/${r.full_name}/pulls?state=all&sort=updated&direction=desc&per_page=50`, { maxPages: 2 })).filter((p) => new Date(p.updated_at) >= since);
      issues = (await asInstallation(installationId, `/repos/${r.full_name}/issues?state=all&since=${since.toISOString()}&per_page=50`, { maxPages: 2 })).filter((i) => !i.pull_request);
    } catch (err) { logger.warn({ err, repo: r.full_name }, 'github sync: repo skipped'); continue; }
    await withTenant(tenantId, async (t) => {
      const repo = await app.GithubRepo.findOne({ where: { repoId: String(r.id) }, transaction: t });
      const base = { repoId: repo.repoId };
      for (const g of prs) {
        const item = await upsertItem(t, tenantId, repo, 'PR', g);
        if (await link(t, repo, item, g)) counts.linked += 1;
        await event(t, tenantId, { ...base, kind: 'PR_OPENED', actor: g.user?.login, number: g.number, title: g.title, url: g.html_url, at: g.created_at, key: `pr:${repo.repoId}:${g.number}:opened:${g.created_at}` });
        if (g.merged_at) await event(t, tenantId, { ...base, kind: 'PR_MERGED', actor: g.merged_by?.login ?? g.user?.login, number: g.number, title: g.title, url: g.html_url, at: g.merged_at, key: `pr:${repo.repoId}:${g.number}:merged` });
        counts.prs += 1;
      }
      for (const g of issues) {
        const item = await upsertItem(t, tenantId, repo, 'ISSUE', g);
        if (await link(t, repo, item, g)) counts.linked += 1;
        await event(t, tenantId, { ...base, kind: 'ISSUE_OPENED', actor: g.user?.login, number: g.number, title: g.title, url: g.html_url, at: g.created_at, key: `issue:${repo.repoId}:${g.number}:opened` });
        if (g.closed_at) await event(t, tenantId, { ...base, kind: 'ISSUE_CLOSED', actor: g.closed_by?.login ?? null, number: g.number, title: g.title, url: g.html_url, at: g.closed_at, key: `issue:${repo.repoId}:${g.number}:closed:${g.closed_at}` });
        counts.issues += 1;
      }
    });
  }
  await withTenant(tenantId, (t) => app.GithubInstallation.update({ lastSyncedAt: new Date() }, { where: { installationId: String(installationId) }, transaction: t }));
  return counts;
}

/** Connect an installation (from the install redirect) to a company. */
export async function connectInstallation({ tenantId, userId, installationId }) {
  const inst = await asApp(`/app/installations/${installationId}`);
  const taken = await tenantForInstallation(installationId);
  if (taken && taken !== tenantId) { const e = new Error('This GitHub installation is already connected to another company'); e.status = 409; throw e; }
  return withTenant(tenantId, async (t) => {
    const values = { accountLogin: inst.account?.login ?? 'unknown', accountType: inst.account?.type ?? 'User', suspendedAt: inst.suspended_at ? new Date(inst.suspended_at) : null };
    const found = await app.GithubInstallation.findOne({ where: { installationId: String(installationId) }, transaction: t });
    if (found) return found.update(values, { transaction: t });
    return app.GithubInstallation.create({ tenantId, installationId: String(installationId), createdBy: userId, ...values }, { transaction: t });
  });
}
