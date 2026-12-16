import { Router } from 'express';
import { z } from 'zod';
import { Op } from 'sequelize';
import { app, sys } from '../../database/index.js';
import { requireFeature, requirePermission } from '../../middleware/authorize.js';
import { validate } from '../../middleware/common.js';
import { audit, tenantActor } from '../../services/audit.service.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { AppError, BadRequest, NotFound, Conflict } from '../../utils/errors.js';
import { env } from '../../config/env.js';
import { logger } from '../../utils/logger.js';
import { ghConfigured, signState, readState, installUrl, verifyWebhook, installationCall } from '../../services/github/client.js';
import { handleWebhook, connectInstallation, syncInstallation } from '../../services/github/sync.js';
import { employeeIdsInScope, label } from '../../services/work.service.js';
import { getQueue, QUEUES } from '../../jobs/queues.js';

const LOGIN = z.string().trim().toLowerCase().regex(/^[a-z0-9](?:[a-z0-9-]{0,38})$/, 'A GitHub username: letters, digits and hyphens');
const idParam = { params: z.object({ id: z.string().uuid() }) };
const name = (e) => (e ? `${e.firstName} ${e.lastName}`.trim() : null);

/** Queue a full sync (worker); in tests, or without Redis, run it here. */
async function queueSync(tenantId, installationId) {
  try {
    await getQueue(QUEUES.SUBSCRIPTIONS).add('github-sync', { tenantId, installationId: String(installationId) }, { jobId: `github-sync:${installationId}:${Math.floor(Date.now() / 60_000)}`, attempts: 3, backoff: { type: 'exponential', delay: 30_000 }, removeOnComplete: 100, removeOnFail: 100 });
  } catch (err) {
    logger.warn({ err }, 'github sync could not be queued; running inline');
    syncInstallation(tenantId, installationId).catch((e) => logger.error({ err: e }, 'github sync failed'));
  }
}

// ================================================================== public: install redirect and webhooks
export const githubPublicRouter = Router();

githubPublicRouter.get('/integrations/github/setup', asyncHandler(async (req, res) => {
  const st = readState(req.query.state);
  const installationId = Number(req.query.installation_id);
  if (!st || !installationId) throw BadRequest('This link has expired. Start again from Integrations in HRMS.');
  const tenant = await sys.Tenant.findByPk(st.tenantId, { attributes: ['id', 'slug'] });
  if (!tenant) throw NotFound('Company');
  const back = `https://${tenant.slug}.${env.ROOT_DOMAIN}/integrations`;
  try {
    await connectInstallation({ tenantId: tenant.id, userId: st.userId, installationId });
  } catch (e) {
    logger.warn({ err: e, installationId }, 'github connect failed');
    return res.redirect(302, `${back}?github=${e.status === 409 ? 'taken' : 'failed'}`);
  }
  await queueSync(tenant.id, installationId);
  return res.redirect(302, `${back}?github=connected`);
}));

// The raw body is kept for this route (see app.js) so the signature can be checked.
githubPublicRouter.post('/integrations/github/webhook', asyncHandler(async (req, res) => {
  if (!verifyWebhook(req.body, req.get('x-hub-signature-256'))) throw new AppError(401, 'BAD_SIGNATURE', 'Invalid signature');
  const name = req.get('x-github-event');
  if (name === 'ping') return res.status(200).json({ ok: true });
  let payload;
  try { payload = JSON.parse(req.body.toString('utf8')); } catch { throw BadRequest('Invalid JSON'); }
  const out = await handleWebhook({ name, payload, deliveryId: req.get('x-github-delivery') ?? '' });
  return res.status(202).json(out);
}));

// ================================================================== company workspace
export const githubRouter = Router();
githubRouter.use(requireFeature('api_integrations'));

const configure = requirePermission('settings:configure');

githubRouter.get('/', configure, asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => {
    const installations = await app.GithubInstallation.findAll({ order: [['createdAt', 'ASC']], transaction: t });
    const repos = await app.GithubRepo.findAll({ include: [{ model: app.Project, as: 'project', attributes: ['id', 'name', 'color'] }], order: [['fullName', 'ASC']], transaction: t });
    const identities = await app.GithubIdentity.findAll({ include: [{ model: app.Employee, as: 'employee', attributes: ['id', 'firstName', 'lastName', 'employeeCode'] }], transaction: t });
    const known = new Set(identities.map((i) => i.login));
    const seen = await app.GithubEvent.findAll({ attributes: ['actorLogin', [app.GithubEvent.sequelize.fn('count', '*'), 'n']], where: { actorLogin: { [Op.ne]: null } }, group: ['actorLogin'], order: [[app.GithubEvent.sequelize.literal('n'), 'DESC']], limit: 50, raw: true, transaction: t });
    return {
      configured: ghConfigured(),
      installations: installations.map((i) => ({ id: i.id, account: i.accountLogin, type: i.accountType, suspended: !!i.suspendedAt, lastSyncedAt: i.lastSyncedAt, createdAt: i.createdAt })),
      repos: repos.map((r) => ({ id: r.id, fullName: r.fullName, private: r.private, url: r.htmlUrl, issuesToTasks: r.issuesToTasks, project: r.project ? { id: r.project.id, name: r.project.name, color: r.project.color } : null })),
      people: identities.map((i) => ({ id: i.id, login: i.login, employee: { id: i.employee.id, name: name(i.employee), employeeCode: i.employee.employeeCode } })),
      unmatched: seen.filter((s) => !known.has(s.actorLogin) && !s.actorLogin.endsWith('[bot]')).map((s) => ({ login: s.actorLogin, events: Number(s.n) })),
    };
  });
  return ok(res, out);
}));

githubRouter.post('/connect', configure, asyncHandler(async (req, res) => {
  if (!ghConfigured()) throw new AppError(503, 'GITHUB_NOT_CONFIGURED', 'GitHub is not set up on this server yet.');
  return ok(res, { url: installUrl(signState({ tenantId: req.auth.tenantId, userId: req.auth.userId })) });
}));

githubRouter.post('/sync', configure, asyncHandler(async (req, res) => {
  const insts = await req.tx((t) => app.GithubInstallation.findAll({ transaction: t }));
  if (!insts.length) throw BadRequest('Connect GitHub first');
  for (const i of insts) await queueSync(req.auth.tenantId, i.installationId);
  return ok(res, { queued: insts.length });
}));

githubRouter.delete('/installations/:id', configure, validate(idParam), asyncHandler(async (req, res) => {
  await req.tx(async (t) => {
    const i = await app.GithubInstallation.findByPk(req.params.id, { transaction: t });
    if (!i) throw NotFound('Connection');
    await app.GithubRepo.destroy({ where: { installationId: i.installationId }, transaction: t });
    await i.destroy({ transaction: t });
    await audit({ transaction: t, tenantId: req.auth.tenantId, actor: tenantActor(req), action: 'github.disconnect', after: { account: i.accountLogin }, req });
  });
  return ok(res, { disconnected: true });
}));

githubRouter.patch('/repos/:id', configure, validate({ ...idParam, body: z.object({ projectId: z.string().uuid().nullable().optional(), issuesToTasks: z.boolean().optional() }).strict() }), asyncHandler(async (req, res) => {
  const r = await req.tx(async (t) => {
    const repo = await app.GithubRepo.findByPk(req.params.id, { transaction: t });
    if (!repo) throw NotFound('Repository');
    if (req.body.projectId && !(await app.Project.findOne({ where: { id: req.body.projectId, deletedAt: null }, transaction: t }))) throw NotFound('Project');
    if (req.body.issuesToTasks && !(req.body.projectId ?? repo.projectId)) throw BadRequest('Link the repository to a project first, so new tasks have a home and a lead');
    await repo.update(req.body, { transaction: t });
    await audit({ transaction: t, tenantId: req.auth.tenantId, actor: tenantActor(req), action: 'github.repo_update', entityType: 'github_repo', entityId: repo.id, after: req.body, req });
    return repo;
  });
  return ok(res, { id: r.id, projectId: r.projectId, issuesToTasks: r.issuesToTasks });
}));

/** Who is who on GitHub: HR/admins for anyone; every employee for themselves. */
githubRouter.put('/people', configure, validate({ body: z.object({ employeeId: z.string().uuid(), login: LOGIN.nullable() }).strict() }), asyncHandler(async (req, res) => ok(res, await setIdentity(req, req.body.employeeId, req.body.login))));
async function setIdentity(req, employeeId, login) {
  return req.tx(async (t) => {
    const emp = await app.Employee.findOne({ where: { id: employeeId, deletedAt: null }, transaction: t });
    if (!emp) throw NotFound('Employee');
    await app.GithubIdentity.destroy({ where: { employeeId }, transaction: t });
    if (!login) return { employeeId, login: null };
    const other = await app.GithubIdentity.findOne({ where: { login }, transaction: t });
    if (other) throw Conflict('This GitHub username is already linked to someone else', 'GITHUB_LOGIN_TAKEN');
    await app.GithubIdentity.create({ tenantId: req.auth.tenantId, employeeId, login }, { transaction: t });
    await audit({ transaction: t, tenantId: req.auth.tenantId, actor: tenantActor(req), action: 'github.identity_set', entityType: 'employee', entityId: employeeId, after: { login }, req });
    return { employeeId, login };
  });
}
export const githubSelfRouter = Router();
githubSelfRouter.use(requireFeature('api_integrations'));
githubSelfRouter.get('/me', asyncHandler(async (req, res) => {
  if (!req.auth.principal.employeeId) return ok(res, { login: null });
  const i = await req.tx((t) => app.GithubIdentity.findOne({ where: { employeeId: req.auth.principal.employeeId }, transaction: t }));
  return ok(res, { login: i?.login ?? null });
}));
githubSelfRouter.put('/me', validate({ body: z.object({ login: LOGIN.nullable() }).strict() }), asyncHandler(async (req, res) => {
  if (!req.auth.principal.employeeId) throw BadRequest('Your login is not linked to an employee record');
  return ok(res, await setIdentity(req, req.auth.principal.employeeId, req.body.login));
}));

// ------------------------------------------------------------------ activity
const days = (n) => n * 86_400_000;
async function peopleByLogin(t) {
  const ids = await app.GithubIdentity.findAll({ include: [{ model: app.Employee, as: 'employee', attributes: ['id', 'firstName', 'lastName'] }], transaction: t });
  return new Map(ids.map((i) => [i.login, { id: i.employee.id, name: name(i.employee) }]));
}
const who = (people, login) => (login ? { login, employee: people.get(login) ?? null } : null);

async function activityFor(t, repoIds, { from, to, people }) {
  const inRepo = repoIds ? { repoId: repoIds.length ? repoIds : ['0'] } : {};
  const range = { [Op.between]: [from, to] };
  const [merged, opened, events, openPrs, openIssues] = [
    await app.GithubItem.findAll({ where: { ...inRepo, kind: 'PR', mergedAt: range }, attributes: ['authorLogin', 'mergedAt', 'additions', 'deletions'], raw: true, transaction: t }),
    await app.GithubItem.findAll({ where: { ...inRepo, kind: 'PR', openedAt: range }, attributes: ['authorLogin'], raw: true, transaction: t }),
    await app.GithubEvent.findAll({ where: { ...inRepo, occurredAt: range, kind: ['REVIEW', 'ISSUE_CLOSED', 'ISSUE_OPENED', 'PUSH'] }, attributes: ['actorLogin', 'kind', 'commits'], raw: true, transaction: t }),
    await app.GithubItem.count({ where: { ...inRepo, kind: 'PR', state: 'OPEN' }, transaction: t }),
    await app.GithubItem.count({ where: { ...inRepo, kind: 'ISSUE', state: 'OPEN' }, transaction: t }),
  ];
  const rows = new Map();
  const row = (login) => { if (!login || login.endsWith('[bot]')) return null; if (!rows.has(login)) rows.set(login, { ...who(people, login), prsOpened: 0, prsMerged: 0, reviews: 0, issuesOpened: 0, issuesClosed: 0, commits: 0 }); return rows.get(login); };
  for (const m of merged) { const r = row(m.authorLogin); if (r) r.prsMerged += 1; }
  for (const o of opened) { const r = row(o.authorLogin); if (r) r.prsOpened += 1; }
  for (const e of events) {
    const r = row(e.actorLogin); if (!r) continue;
    if (e.kind === 'REVIEW') r.reviews += 1; else if (e.kind === 'ISSUE_CLOSED') r.issuesClosed += 1; else if (e.kind === 'ISSUE_OPENED') r.issuesOpened += 1; else if (e.kind === 'PUSH') r.commits += e.commits;
  }
  const people2 = [...rows.values()].sort((a, b) => (b.prsMerged + b.reviews + b.issuesClosed) - (a.prsMerged + a.reviews + a.issuesClosed));
  const sum = (k) => people2.reduce((s, r) => s + r[k], 0);
  return { totals: { openPrs, openIssues, prsMerged: merged.length, prsOpened: opened.length, reviews: sum('reviews'), issuesClosed: sum('issuesClosed'), commits: sum('commits') }, people: people2 };
}

async function weekly(t, repoIds, weeks, to) {
  const inRepo = repoIds ? { repoId: repoIds.length ? repoIds : ['0'] } : {};
  const start = new Date(to.getTime() - days(7 * weeks));
  const merged = await app.GithubItem.findAll({ where: { ...inRepo, kind: 'PR', mergedAt: { [Op.between]: [start, to] } }, attributes: ['mergedAt'], raw: true, transaction: t });
  const closed = await app.GithubEvent.findAll({ where: { ...inRepo, kind: 'ISSUE_CLOSED', occurredAt: { [Op.between]: [start, to] } }, attributes: ['occurredAt'], raw: true, transaction: t });
  return [...Array(weeks)].map((_, i) => {
    const s = new Date(start.getTime() + days(7 * i)); const e = new Date(s.getTime() + days(7));
    return { weekStart: s.toISOString().slice(0, 10), prsMerged: merged.filter((m) => new Date(m.mergedAt) >= s && new Date(m.mergedAt) < e).length, issuesClosed: closed.filter((c) => new Date(c.occurredAt) >= s && new Date(c.occurredAt) < e).length };
  });
}

const rangeQuery = { query: z.object({ days: z.coerce.number().int().min(1).max(90).default(7) }).strict() };

/** One project's GitHub page: repos, open PRs and issues, this period's numbers, 8-week trend, people, latest events. */
githubRouter.get('/projects/:id', requirePermission('projects:view'), validate({ ...idParam, ...rangeQuery }), asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => {
    const project = await app.Project.findOne({ where: { id: req.params.id, deletedAt: null }, transaction: t });
    if (!project) throw NotFound('Project');
    const repos = await app.GithubRepo.findAll({ where: { projectId: project.id }, order: [['fullName', 'ASC']], transaction: t });
    const repoIds = repos.map((r) => r.repoId);
    const people = await peopleByLogin(t);
    const to = new Date(); const from = new Date(to.getTime() - days(req.query.days));
    const act = await activityFor(t, repoIds, { from, to, people });
    const repoName = new Map(repos.map((r) => [r.repoId, r.fullName]));
    const items = await app.GithubItem.findAll({ where: { repoId: repoIds.length ? repoIds : ['0'], state: 'OPEN' }, order: [['openedAt', 'ASC']], limit: 60, transaction: t });
    const taskNums = new Map((await app.Task.findAll({ where: { id: items.map((i) => i.taskId).filter(Boolean) }, attributes: ['id', 'number', 'seq'], include: [{ model: app.Project, as: 'project', attributes: ['id', 'code'] }], transaction: t })).map((k) => [k.id, label(k)]));
    const present = (i) => ({ kind: i.kind, number: i.number, title: i.title, url: i.url, repo: repoName.get(i.repoId), draft: i.draft, author: who(people, i.authorLogin), reviewers: i.reviewerLogins, labels: i.labels, openedAt: i.openedAt, ageDays: Math.floor((Date.now() - new Date(i.openedAt)) / days(1)), task: i.taskId ? { id: i.taskId, key: taskNums.get(i.taskId) } : null });
    const recent = await app.GithubEvent.findAll({ where: { repoId: repoIds.length ? repoIds : ['0'] }, order: [['occurredAt', 'DESC']], limit: 30, transaction: t });
    return {
      project: { id: project.id, name: project.name, color: project.color },
      repos: repos.map((r) => ({ id: r.id, fullName: r.fullName, url: r.htmlUrl, issuesToTasks: r.issuesToTasks })),
      days: req.query.days, ...act, trend: await weekly(t, repoIds, 8, to),
      openPrs: items.filter((i) => i.kind === 'PR').map(present), openIssues: items.filter((i) => i.kind === 'ISSUE').slice(0, 30).map(present),
      recent: recent.map((e) => ({ kind: e.kind, actor: who(people, e.actorLogin), number: e.number, title: e.title, url: e.url, commits: e.commits, at: e.occurredAt, repo: repoName.get(e.repoId) })),
    };
  });
  return ok(res, out);
}));

/** Across all repositories, per person: what was shipped and reviewed. Context for managers, not a score. */
githubRouter.get('/activity', requirePermission('performance:view'), validate(rangeQuery), asyncHandler(async (req, res) => {
  const out = await req.tx(async (t) => {
    const people = await peopleByLogin(t);
    const to = new Date(); const from = new Date(to.getTime() - days(req.query.days));
    const act = await activityFor(t, null, { from, to, people });
    const scope = await employeeIdsInScope(t, req.scopes, req.auth.principal); // null = whole company
    if (scope) act.people = act.people.filter((p) => p.employee && scope.includes(p.employee.id));
    const recent = scope ? [] : await app.GithubEvent.findAll({ order: [['occurredAt', 'DESC']], limit: 30, transaction: t });
    const repos = new Map((await app.GithubRepo.findAll({ attributes: ['repoId', 'fullName'], transaction: t })).map((r) => [r.repoId, r.fullName]));
    return { days: req.query.days, ...act, trend: scope ? [] : await weekly(t, null, 8, to), recent: recent.map((e) => ({ kind: e.kind, actor: who(people, e.actorLogin), number: e.number, title: e.title, url: e.url, commits: e.commits, at: e.occurredAt, repo: repos.get(e.repoId) })) };
  });
  return ok(res, out);
}));

/** Pull requests and issues linked to a task (the task route has already checked the person may see it). */
export async function githubForTask(t, taskId) {
  const items = await app.GithubItem.findAll({ where: { taskId }, order: [['openedAt', 'DESC']], transaction: t });
  if (!items.length) return [];
  const repos = new Map((await app.GithubRepo.findAll({ where: { repoId: [...new Set(items.map((i) => i.repoId))] }, attributes: ['repoId', 'fullName'], transaction: t })).map((r) => [r.repoId, r.fullName]));
  return items.map((i) => ({
    id: i.id, kind: i.kind, number: i.number, title: i.title, state: i.state, draft: i.draft, url: i.url, repo: repos.get(i.repoId) ?? null, author: i.authorLogin,
    openedAt: i.openedAt, mergedAt: i.mergedAt, closedAt: i.closedAt, additions: i.additions, deletions: i.deletions,
    checksState: i.checksState ?? null, checks: Object.entries(i.checks ?? {}).map(([name, r]) => ({ name, status: r.status, conclusion: r.conclusion, url: r.url })),
    reviewState: i.reviewState ?? null, reviewedBy: i.reviewedBy ?? null,
  }));
}

/**
 * Approve or ask for changes on a task's pull request from the HRMS. The review is posted on GitHub by the app,
 * signed with the reviewer's name. Asking for changes also moves the task back to In progress and tells the
 * assignee. Needs the GitHub App permission "Pull requests: Read and write".
 */
export async function reviewPullRequest(t, { task, item, event, body, reviewer }) {
  if (item.kind !== 'PR' || item.state !== 'OPEN') throw BadRequest('Only an open pull request can be reviewed');
  const repo = await app.GithubRepo.findOne({ where: { repoId: item.repoId }, transaction: t });
  if (!repo) throw BadRequest('The repository is no longer connected');
  const text = [body?.trim(), `Review by ${reviewer} in Lishnu HRMS.`].filter(Boolean).join('\n\n');
  try {
    await installationCall(repo.installationId, `/repos/${repo.fullName}/pulls/${item.number}/reviews`, { method: 'POST', body: { event, body: text } });
  } catch (err) {
    if (err.status === 403 || err.status === 404) throw BadRequest('GitHub refused the review. In the GitHub App settings, set "Pull requests" to "Read and write", then accept the new permission on the installation.');
    if (err.status === 422) throw BadRequest(`GitHub could not post the review: ${String(err.message).replace(/^GitHub [A-Z]+ \S+: \d+ /, '')}`);
    throw new AppError(502, 'GITHUB_UNAVAILABLE', 'GitHub did not answer. Try again in a minute.');
  }
  const state = event === 'APPROVE' ? 'approved' : event === 'REQUEST_CHANGES' ? 'changes_requested' : 'commented';
  await item.update({ reviewState: state === 'commented' && item.reviewState ? item.reviewState : state, reviewedBy: 'lishnu-hrms' }, { transaction: t });
  return state;
}

/** Link a PR or issue to a task by its GitHub address (it must be in a connected repository). */
export async function linkByUrl(t, task, url) {
  const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(pull|issues)\/(\d+)\/?$/i.exec(String(url).trim());
  if (!m) throw BadRequest('Paste a GitHub pull request or issue address, like https://github.com/owner/repo/pull/12');
  const repo = await app.GithubRepo.findOne({ where: { fullName: { [Op.iLike]: m[1] } }, transaction: t });
  if (!repo) throw BadRequest(`${m[1]} is not connected. Add it to the GitHub App installation first.`);
  const item = await app.GithubItem.findOne({ where: { repoId: repo.repoId, kind: m[2].toLowerCase() === 'pull' ? 'PR' : 'ISSUE', number: Number(m[3]) }, transaction: t });
  if (!item) throw BadRequest('That pull request or issue has not been seen yet. Run "Sync now" in Integrations, or wait for its next update.');
  if (item.taskId && item.taskId !== task.id) throw Conflict('It is already linked to another task');
  await item.update({ taskId: task.id }, { transaction: t });
  await app.TaskActivity.create({ tenantId: task.tenantId, taskId: task.id, authorId: null, kind: 'GITHUB', body: `Linked ${item.kind === 'PR' ? 'pull request' : 'issue'} #${item.number} in ${repo.fullName}: ${item.title}`, toValue: { url: item.url } }, { transaction: t });
  return item;
}

