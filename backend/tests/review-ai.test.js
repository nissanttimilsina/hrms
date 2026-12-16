import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { resetDatabase, makeTenant, login, as, api, teardown } from './helpers/context.js';
import { getQueue, QUEUES } from '../src/jobs/queues.js';
import { connectInstallation } from '../src/services/github/sync.js';
import { sys, app, withTenant } from '../src/database/index.js';
import { setFeatureOverride } from '../src/services/subscription.service.js';

const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const REPO = { id: 601, full_name: 'lishnu/merojodi', private: true, html_url: 'https://github.com/lishnu/merojodi', default_branch: 'main' };
const seen = { reviews: [], ai: [] };
let reviewStatus = 200;
const fake = http.createServer((req, res) => {
  let raw = ''; req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const send = (code, body) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
    if (req.url === '/v1/chat/completions') {
      seen.ai.push(JSON.parse(raw));
      return send(200, { choices: [{ message: { content: JSON.stringify({ details: 'Build the **login** screen.\n\n- Phone field\n- OTP field\n\nDone when: a user can log in.', steps: ['- Phone field', 'OTP field'] }) } }] });
    }
    if (req.url.startsWith('/app/installations/99/access_tokens')) return send(201, { token: 'inst-token', expires_at: new Date(Date.now() + 3600_000).toISOString() });
    if (req.url === '/app/installations/99') return send(200, { id: 99, account: { login: 'lishnu', type: 'Organization' } });
    if (req.url === '/installation/repositories?per_page=100') return send(200, { repositories: [REPO] });
    if (req.method === 'POST' && req.url === '/repos/lishnu/merojodi/pulls/9/reviews') { seen.reviews.push(JSON.parse(raw)); return send(reviewStatus, reviewStatus === 200 ? { id: 1 } : { message: 'Resource not accessible by integration' }); }
    return send(200, []);
  });
});
const SECRET = 'whsec-review';
const hook = (name, payload) => {
  const raw = Buffer.from(JSON.stringify({ installation: { id: 99 }, repository: REPO, ...payload }));
  return api().post('/api/v1/integrations/github/webhook').set('Content-Type', 'application/json').set('X-GitHub-Event', name).set('X-GitHub-Delivery', crypto.randomUUID())
    .set('X-Hub-Signature-256', `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}`).send(raw.toString('utf8'));
};
const PR = (extra = {}) => ({ number: 9, title: 'Login screen', body: '', state: 'open', draft: false, user: { login: 'sangam' }, html_url: 'https://github.com/lishnu/merojodi/pull/9', head: { ref: 'feature/MJ-1-login-screen', sha: 'aaa111' }, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), closed_at: null, merged_at: null, ...extra });

describe('Pull request checks and review, and AI task details', () => {
  let owner; let task; let tenantId; let project;
  before(async () => {
    await resetDatabase();
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${fake.address().port}`;
    Object.assign(process.env, { GITHUB_APP_ID: '123', GITHUB_APP_SLUG: 'lishnu-hrms', GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(), GITHUB_WEBHOOK_SECRET: SECRET, GITHUB_API_URL: base, AI_API_KEY: 'test-key', AI_BASE_URL: `${base}/v1` });
    await getQueue(QUEUES.NOTIFICATIONS).obliterate({ force: true });
    const T = await makeTenant('revco', 'BUSINESS');
    tenantId = (await sys.Tenant.findOne({ where: { slug: 'revco' } })).id;
    owner = as('revco', (await login('revco', T.ownerEmail)).token);
    const hq = (await owner.get('/branches')).body.data[0];
    const emp = (await owner.post('/employees').send({ firstName: 'Sangam', lastName: 'Devkota', joinedOn: '2024-07-01', branchId: hq.id })).body.data;
    project = (await owner.post('/projects').send({ name: 'MeroJodi', code: 'MJ', description: 'Dating app' })).body.data;
    task = (await owner.post('/tasks').send({ title: 'Login screen', assigneeId: emp.id, projectId: project.id })).body.data;
    await owner.post('/tasks').send({ title: 'OTP API', assigneeId: emp.id, projectId: project.id });
    const ownerUser = await withTenant(tenantId, (t) => app.User.findOne({ where: { email: T.ownerEmail }, transaction: t }));
    await connectInstallation({ tenantId, userId: ownerUser.id, installationId: 99 });
  });
  after(async () => { fake.close(); delete process.env.AI_API_KEY; delete process.env.AI_BASE_URL; await teardown(); });

  it('shows check results on the linked pull request', async () => {
    assert.equal((await hook('pull_request', { action: 'opened', pull_request: PR() })).status, 202);
    assert.equal((await hook('check_run', { action: 'created', check_run: { name: 'build', head_sha: 'aaa111', status: 'in_progress', conclusion: null } })).status, 202);
    let gh = (await owner.get(`/tasks/${task.id}`)).body.data.github;
    assert.equal(gh[0].checksState, 'pending');
    await hook('check_run', { action: 'completed', check_run: { name: 'build', head_sha: 'aaa111', status: 'completed', conclusion: 'success', html_url: 'https://github.com/x' } });
    await hook('status', { sha: 'aaa111', context: 'lint', state: 'failure', target_url: 'https://ci/x' });
    gh = (await owner.get(`/tasks/${task.id}`)).body.data.github;
    assert.equal(gh[0].checksState, 'failure');
    assert.deepEqual(gh[0].checks.map((c) => `${c.name}:${c.conclusion}`).sort(), ['build:success', 'lint:failure']);
    // A new commit resets the checks.
    await hook('pull_request', { action: 'synchronize', pull_request: PR({ head: { ref: 'feature/MJ-1-login-screen', sha: 'bbb222' } }) });
    assert.equal((await owner.get(`/tasks/${task.id}`)).body.data.github[0].checksState, null);
  });

  it('asking for changes posts a GitHub review and moves the task back to In progress', async () => {
    assert.equal((await owner.get(`/tasks/${task.id}`)).body.data.status, 'IN_REVIEW');
    const item = (await owner.get(`/tasks/${task.id}`)).body.data.github[0];
    assert.equal((await owner.post(`/tasks/${task.id}/github/${item.id}/review`).send({ event: 'REQUEST_CHANGES' })).status, 400, 'needs a comment');
    const r = await owner.post(`/tasks/${task.id}/github/${item.id}/review`).send({ event: 'REQUEST_CHANGES', body: 'Show an error for a wrong OTP' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(seen.reviews[0].event, 'REQUEST_CHANGES');
    assert.match(seen.reviews[0].body, /Show an error for a wrong OTP\n\nReview by .+ in Lishnu HRMS\./);
    const t = (await owner.get(`/tasks/${task.id}`)).body.data;
    assert.equal(t.status, 'IN_PROGRESS');
    assert.equal(t.github[0].reviewState, 'changes_requested');
  });

  it('explains a missing GitHub permission', async () => {
    reviewStatus = 403;
    const item = (await owner.get(`/tasks/${task.id}`)).body.data.github[0];
    const r = await owner.post(`/tasks/${task.id}/github/${item.id}/review`).send({ event: 'APPROVE' });
    assert.equal(r.status, 400);
    assert.match(r.body.error.message, /Pull requests.+Read and write/);
    reviewStatus = 200;
  });

  it('AI drafts task details for review (needs the AI assistant feature)', async () => {
    assert.equal((await owner.post(`/tasks/${task.id}/ai-draft`)).status, 403, 'feature off');
    await setFeatureOverride({ tenantId, featureKey: 'ai_assistant', enabled: true, reason: 'test', actor: { type: 'SYSTEM', id: null } });
    const r = await owner.post(`/tasks/${task.id}/ai-draft`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.details, 'Build the login screen.\n\n- Phone field\n- OTP field\n\nDone when: a user can log in.');
    assert.deepEqual(r.body.data.steps, ['Phone field', 'OTP field']);
    const sent = seen.ai.at(-1).messages[1].content;
    assert.match(sent, /Task: MJ-1 Login screen/);
    assert.match(sent, /MJ-2 OTP API/);
    assert.equal((await owner.get(`/tasks/${task.id}`)).body.data.description, null, 'nothing saved');
    const b = await owner.post(`/projects/${project.id}/ai-drafts`).send({});
    assert.equal(b.status, 200, JSON.stringify(b.body));
    assert.deepEqual(b.body.data.drafts.map((d) => d.key), ['MJ-1', 'MJ-2']);
    assert.equal(b.body.data.left, 0);
  });
});
