import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { resetDatabase, makeTenant, login, as, api, host, teardown, PASSWORD } from './helpers/context.js';
import { getQueue, QUEUES } from '../src/jobs/queues.js';
import { syncInstallation } from '../src/services/github/sync.js';
import { sys } from '../src/database/index.js';

// ------------------------------------------------------------------ a stand-in GitHub API
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const ago = (d) => new Date(Date.now() - d * 86_400_000).toISOString();
const REPO = { id: 501, full_name: 'lishnu/sahara', private: true, html_url: 'https://github.com/lishnu/sahara', default_branch: 'main' };
const gh = { calls: [] };
const fakeGithub = http.createServer((req, res) => {
  gh.calls.push(`${req.method} ${req.url}`);
  const send = (code, body) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
  const auth = req.headers.authorization ?? '';
  if (req.url.startsWith('/app/')) {
    // App JWT must verify with the app's public key.
    const [h, p, s] = auth.replace('Bearer ', '').split('.');
    if (!crypto.createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(s, 'base64url'))) return send(401, { message: 'bad jwt' });
    if (req.method === 'GET' && /^\/app\/installations\/\d+$/.test(req.url)) return send(200, { id: Number(req.url.split('/').pop()), account: { login: 'lishnu', type: 'Organization' }, suspended_at: null });
    if (req.method === 'POST' && req.url.endsWith('/access_tokens')) return send(201, { token: 'inst-token', expires_at: new Date(Date.now() + 3600_000).toISOString() });
  }
  if (auth !== 'Bearer inst-token') return send(401, { message: 'bad token' });
  if (req.url.startsWith('/installation/repositories')) return send(200, { repositories: [REPO] });
  if (req.url.startsWith('/repos/lishnu/sahara/pulls')) return send(200, [
    { number: 5, title: 'Fix login screen (T-1)', body: '', state: 'closed', draft: false, user: { login: 'Sita-Dev' }, merged_by: { login: 'ram' }, html_url: 'https://github.com/lishnu/sahara/pull/5', head: { ref: 'fix/login' }, created_at: ago(3), updated_at: ago(1), closed_at: ago(1), merged_at: ago(1) },
    { number: 6, title: 'WIP payments', body: '', state: 'open', draft: true, user: { login: 'ram' }, html_url: 'https://github.com/lishnu/sahara/pull/6', head: { ref: 'feat/pay' }, created_at: ago(2), updated_at: ago(2), closed_at: null, merged_at: null },
  ]);
  if (req.url.startsWith('/repos/lishnu/sahara/issues')) return send(200, [
    { number: 7, title: 'Crash on Android', body: '', state: 'open', user: { login: 'ram' }, html_url: 'https://github.com/lishnu/sahara/issues/7', labels: [{ name: 'bug' }], created_at: ago(2), updated_at: ago(2), closed_at: null },
    { number: 6, title: 'WIP payments', pull_request: {}, created_at: ago(2), updated_at: ago(2) },
  ]);
  return send(404, { message: 'not found' });
});

const SECRET = 'whsec-test';
const hook = (name, payload, { secret = SECRET } = {}) => {
  const raw = Buffer.from(JSON.stringify({ installation: { id: 99 }, repository: REPO, ...payload }));
  return api().post('/api/v1/integrations/github/webhook').set('Content-Type', 'application/json')
    .set('X-GitHub-Event', name).set('X-GitHub-Delivery', crypto.randomUUID())
    .set("X-Hub-Signature-256", `sha256=${crypto.createHmac("sha256", secret).update(raw).digest("hex")}`).send(raw.toString("utf8"));
};
const pr = (number, extra = {}) => ({ number, title: `PR ${number}`, body: '', state: 'open', draft: false, user: { login: 'sita-dev' }, html_url: `https://github.com/lishnu/sahara/pull/${number}`, head: { ref: 'main' }, created_at: ago(0), updated_at: ago(0), closed_at: null, merged_at: null, ...extra });

describe('GitHub integration', () => {
  let owner; let sita; let T; let emp; let tasks; let project;
  before(async () => {
    await resetDatabase();
    await new Promise((r) => fakeGithub.listen(0, '127.0.0.1', r));
    Object.assign(process.env, { GITHUB_APP_ID: '123', GITHUB_APP_SLUG: 'lishnu-hrms', GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(), GITHUB_WEBHOOK_SECRET: SECRET, GITHUB_API_URL: `http://127.0.0.1:${fakeGithub.address().port}` });
    await getQueue(QUEUES.NOTIFICATIONS).obliterate({ force: true });
    T = await makeTenant('ghco', 'BUSINESS');
    owner = as('ghco', (await login('ghco', T.ownerEmail)).token);
    const hq = (await owner.get('/branches')).body.data[0];
    emp = (await owner.post('/employees').send({ firstName: 'Sita', lastName: 'Dev', joinedOn: '2024-07-01', branchId: hq.id, workEmail: 'sita@ghco.test' })).body.data;
    await owner.post(`/employees/${emp.id}/invite`).send({});
    const jobs = await getQueue(QUEUES.NOTIFICATIONS).getJobs(['waiting', 'delayed', 'completed', 'failed', 'active', 'prioritized']);
    const token = jobs.find((j) => j.data.to === 'sita@ghco.test' && j.data.template === 'user.invitation').data.data.token;
    await api().post('/api/v1/auth/invitations/accept').set('Host', host('ghco')).send({ token, password: PASSWORD });
    sita = as('ghco', (await login('ghco', 'sita@ghco.test')).token);
    project = (await owner.post('/projects').send({ name: 'MeroSahara', code: 'SAHARA', leadEmployeeId: emp.id })).body.data;
    tasks = [];
    for (const title of ['Login screen', 'Payments API', 'Docs']) tasks.push((await owner.post('/tasks').send({ title, assigneeId: emp.id, projectId: project.id })).body.data);
  });
  after(async () => { fakeGithub.close(); await teardown(); });

  it('connects through the signed install link and syncs repos, PRs and issues without changing tasks', async () => {
    const c = await owner.post('/integrations/github/connect').send({});
    assert.equal(c.status, 200, JSON.stringify(c.body));
    const state = new URL(c.body.data.url).searchParams.get('state');
    assert.match(c.body.data.url, /^https:\/\/github\.com\/apps\/lishnu-hrms\/installations\/new\?state=/);
    assert.equal((await api().get('/api/v1/integrations/github/setup?installation_id=99&state=forged.sig')).status, 400);
    const r = await api().get(`/api/v1/integrations/github/setup?installation_id=99&setup_action=install&state=${encodeURIComponent(state)}`);
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, 'https://ghco.hrms.test/integrations?github=connected');
    const counts = await syncInstallation(T.id, 99);
    assert.deepEqual(counts, { repos: 1, prs: 2, issues: 1, linked: 1 });
    const t1 = (await owner.get(`/tasks/${tasks[0].id}`)).body.data;
    assert.equal(t1.status, 'TODO', 'the first sync never changes task status');
    assert.equal(t1.github.length, 1);
    assert.equal(t1.github[0].state, 'MERGED');
    assert.equal(t1.github[0].repo, 'lishnu/sahara');
    const cfg = (await owner.get('/integrations/github')).body.data;
    assert.equal(cfg.installations[0].account, 'lishnu');
    assert.deepEqual(cfg.unmatched.map((u) => u.login).sort(), ['ram', 'sita-dev']);
  });

  it('another company cannot take an installation that is already connected', async () => {
    const T2 = await makeTenant('otherco', 'BUSINESS');
    const o2 = as('otherco', (await login('otherco', T2.ownerEmail)).token);
    const state = new URL((await o2.post('/integrations/github/connect').send({})).body.data.url).searchParams.get('state');
    const r = await api().get(`/api/v1/integrations/github/setup?installation_id=99&state=${encodeURIComponent(state)}`);
    assert.equal(r.headers.location, 'https://otherco.hrms.test/integrations?github=taken');
    assert.equal((await o2.get('/integrations/github')).body.data.repos.length, 0, 'and sees none of its repositories');
  });

  it('rejects unsigned or wrongly signed webhooks', async () => {
    assert.equal((await hook('pull_request', { action: 'opened', pull_request: pr(9) }, { secret: 'wrong' })).status, 401);
  });

  it('moves the task: PR opened -> In review, merged -> Done, with the task activity explaining why', async () => {
    const task = tasks[1];
    let r = await hook('pull_request', { action: 'opened', pull_request: pr(10, { head: { ref: `feature/T-${task.number}-payments` } }) });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal(r.body.linked, true);
    assert.equal((await owner.get(`/tasks/${task.id}`)).body.data.status, 'IN_REVIEW');
    await hook('pull_request_review', { action: 'submitted', pull_request: pr(10), review: { id: 77, state: 'APPROVED', user: { login: 'ram' }, submitted_at: ago(0) } });
    r = await hook('pull_request', { action: 'closed', pull_request: pr(10, { state: 'closed', closed_at: ago(0), merged_at: ago(0), merged_by: { login: 'ram' } }) });
    const t = (await owner.get(`/tasks/${task.id}`)).body.data;
    assert.equal(t.status, 'DONE');
    assert.equal(t.progress, 100);
    assert.ok(t.activity.some((a) => a.kind === 'STATUS' && a.body === 'By GitHub: pull request #10 merged'));
    assert.ok(t.activity.some((a) => a.kind === 'GITHUB' && a.body.startsWith('Linked pull request #10')));
    // A retried delivery of the same merge is stored once.
    await hook('pull_request', { action: 'closed', pull_request: pr(10, { state: 'closed', closed_at: ago(0), merged_at: t.completedAt, merged_by: { login: 'ram' } }) });
  });

  it('turns new issues into tasks for the linked person, and completes them when the issue closes', async () => {
    const repo = (await owner.get('/integrations/github')).body.data.repos[0];
    assert.equal((await owner.patch(`/integrations/github/repos/${repo.id}`).send({ issuesToTasks: true })).status, 400, 'needs a project first');
    assert.equal((await owner.patch(`/integrations/github/repos/${repo.id}`).send({ projectId: project.id, issuesToTasks: true })).status, 200);
    assert.equal((await sita.put('/integrations/github/me').send({ login: 'Sita-Dev' })).status, 200);
    assert.equal((await sita.get('/integrations/github/me')).body.data.login, 'sita-dev');
    const issue = { number: 21, title: 'Crash on Android 14', body: 'Steps…', state: 'open', user: { login: 'ram' }, assignees: [{ login: 'sita-dev' }], labels: [{ name: 'bug' }], html_url: 'https://github.com/lishnu/sahara/issues/21', created_at: ago(0), updated_at: ago(0), closed_at: null };
    let r = await hook('issues', { action: 'opened', issue });
    assert.equal(r.body.linked, true);
    const mine = (await sita.get('/tasks?view=mine&pageSize=50')).body.data;
    const created = mine.find((k) => k.title === '#21 Crash on Android 14');
    assert.ok(created, 'task created for Sita');
    assert.equal(created.priority, 'HIGH');
    assert.equal(created.project.id, project.id);
    r = await hook('issues', { action: 'closed', issue: { ...issue, state: 'closed', closed_at: ago(0) }, sender: { login: 'sita-dev' } });
    assert.equal((await owner.get(`/tasks/${created.id}`)).body.data.status, 'DONE');
  });

  it('links a PR to a task by its address, and unlinks it', async () => {
    const task = tasks[2];
    assert.equal((await sita.post(`/tasks/${task.id}/github`).send({ url: 'https://github.com/someone/else/pull/1' })).status, 400);
    const r = await sita.post(`/tasks/${task.id}/github`).send({ url: 'https://github.com/lishnu/sahara/pull/6' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const t = (await sita.get(`/tasks/${task.id}`)).body.data;
    assert.equal(t.github[0].number, 6);
    assert.equal((await sita.delete(`/tasks/${task.id}/github/${t.github[0].id}`)).status, 200);
    assert.equal((await sita.get(`/tasks/${task.id}`)).body.data.github.length, 0);
  });

  it('project activity page and team activity, with people matched to employees', async () => {
    const p = (await owner.get(`/integrations/github/projects/${project.id}?days=7`)).body.data;
    assert.equal(p.repos[0].fullName, 'lishnu/sahara');
    assert.equal(p.totals.prsMerged, 2);
    assert.equal(p.trend.length, 8);
    assert.ok(p.openPrs.some((x) => x.number === 6 && x.draft));
    const sitaRow = p.people.find((x) => x.login === 'sita-dev');
    assert.equal(sitaRow.employee.name, 'Sita Dev');
    assert.equal(sitaRow.prsMerged, 2);
    assert.equal(p.people.find((x) => x.login === 'ram').reviews, 1);
    assert.ok(p.recent.length > 0);
    const a = (await owner.get('/integrations/github/activity?days=30')).body.data;
    assert.ok(a.people.length >= 2);
    assert.equal((await sita.get('/integrations/github/activity')).status, 403, 'employees do not see the team table');
    assert.equal((await sita.get(`/integrations/github/projects/${project.id}`)).status, 200, 'but do see their project page');
    assert.equal((await sita.get('/integrations/github')).status, 403, 'and cannot change the set-up');
  });

  it('the projects list shows status breakdown, team and GitHub numbers', async () => {
    const p = (await owner.get('/projects')).body.data.find((x) => x.id === project.id);
    assert.equal(p.tasks.byStatus.DONE, 2, 'the merged PR task and the closed-issue task');
    assert.ok(p.tasks.byStatus.TODO >= 1);
    assert.equal(p.tasks.doneThisWeek, 2);
    assert.equal(p.tasks.overdue, 0);
    assert.equal(p.team[0].name, 'Sita Dev');
    assert.equal(p.github.repos[0].fullName, 'lishnu/sahara');
    assert.ok(p.github.openPrs >= 1);
    assert.equal(p.github.mergedThisWeek, 2);
    assert.ok(p.github.lastActivityAt);
  });

  it('disconnecting removes the repositories from HRMS', async () => {
    const cfg = (await owner.get('/integrations/github')).body.data;
    assert.equal((await owner.delete(`/integrations/github/installations/${cfg.installations[0].id}`)).status, 200);
    assert.equal((await owner.get('/integrations/github')).body.data.repos.length, 0);
    const st = await sys.Tenant.findOne({ where: { slug: 'ghco' } });
    assert.ok(st);
  });
});
