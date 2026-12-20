import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { resetDatabase, makeTenant, login, as, api, host, teardown, PASSWORD } from './helpers/context.js';
import { getQueue, QUEUES } from '../src/jobs/queues.js';
import { setFeatureOverride } from '../src/services/subscription.service.js';

// A stand-in for the AI provider (OpenAI-compatible). It asks for the tool named in the question,
// then answers with exactly what the tool returned, so the test can see what the model was shown.
const seen = [];
const offered = [];
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const { messages, tools } = JSON.parse(body);
    offered.push(tools.map((t) => t.function.name));
    const last = messages.at(-1);
    let message;
    if (last.role === 'user') {
      const tool = tools.map((t) => t.function.name).sort((a, b) => b.length - a.length).find((n) => last.content.includes(n));
      const args = last.content.includes('get_attendance_summary') ? { from: '2026-11-17', to: '2026-12-14' } : {};
      message = tool ? { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] } : { role: 'assistant', content: 'Hello! Ask me about your leave or attendance.' };
    } else {
      seen.push(last.content);
      message = { role: 'assistant', content: `From HRMS: ${last.content}` };
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message }] }));
  });
});

describe('AI HR assistant', () => {
  let owner; let sita;
  before(async () => {
    await resetDatabase();
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    process.env.AI_BASE_URL = `http://127.0.0.1:${fake.address().port}/v1`;
    process.env.AI_API_KEY = 'test-key';
    await getQueue(QUEUES.NOTIFICATIONS).obliterate({ force: true });
    const T = await makeTenant('aico', 'BUSINESS');
    // Enterprise has the assistant; Super Admin can switch it on for any company (as for Lishnu on Business).
    await setFeatureOverride({ tenantId: T.id, featureKey: 'ai_assistant', enabled: true, reason: 'test', actor: { type: 'SYSTEM', id: null } });
    owner = as('aico', (await login('aico', T.ownerEmail)).token);
    const hq = (await owner.get('/branches')).body.data[0];
    for (const [f, mail] of [['Sita', 'sita@aico.test'], ['Ramesh', 'ramesh@aico.test']]) {
      const e = (await owner.post('/employees').send({ firstName: f, lastName: 'Karki', joinedOn: '2024-07-01', branchId: hq.id, workEmail: mail })).body.data;
      if (f !== 'Sita') continue;
      await owner.post(`/employees/${e.id}/invite`).send({});
      const jobs = await getQueue(QUEUES.NOTIFICATIONS).getJobs(['waiting', 'delayed', 'completed', 'failed', 'active', 'prioritized']);
      const token = jobs.find((j) => j.data.to === mail && j.data.template === 'user.invitation').data.data.token;
      assert.equal((await api().post('/api/v1/auth/invitations/accept').set('Host', host('aico')).send({ token, password: PASSWORD })).status, 200);
    }
    sita = as('aico', (await login('aico', 'sita@aico.test')).token);
  });
  after(async () => { fake.close(); delete process.env.AI_API_KEY; delete process.env.AI_BASE_URL; await teardown(); });

  it('answers from the asking employee\'s own data, through the normal API', async () => {
    const r = await sita.post('/assistant/chat').send({ messages: [{ role: 'user', content: 'what is my get_my_leave_balance?' }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.data.sources, ['your leave balance']);
    assert.match(r.body.data.answer, /Home leave/);
  });

  it('cannot see more than the employee can: no other people in a company summary', async () => {
    const r = await sita.post('/assistant/chat').send({ messages: [{ role: 'user', content: 'show get_attendance_summary for everyone' }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const shown = seen.at(-1);
    assert.ok(!shown.includes('Ramesh'), `the model must not see other employees: ${shown.slice(0, 300)}`);
    const asOwner = await owner.post('/assistant/chat').send({ messages: [{ role: 'user', content: 'show get_attendance_summary for everyone' }] });
    assert.equal(asOwner.status, 200);
    assert.ok(seen.at(-1).includes('Ramesh'), 'the owner, who can see everyone, gets everyone');
  });

  it('never sends the user\'s token or ids to the model, and logs use without the question', async () => {
    assert.ok(!seen.join(' ').includes('test-key'));
    const logs = (await owner.get('/audit-logs?action=assistant.ask')).body.data;
    const items = logs.items ?? logs;
    assert.ok(items.some((l) => l.action === 'assistant.ask'));
    assert.ok(!JSON.stringify(items).includes('get_attendance_summary for everyone'), 'the question text is not stored');
  });

  it('plain chat without tools, and a clear message when no AI key is set', async () => {
    const r = await sita.post('/assistant/chat').send({ messages: [{ role: 'user', content: 'hello' }] });
    assert.equal(r.body.data.answer, 'Hello! Ask me about your leave or attendance.');
    delete process.env.AI_API_KEY;
    assert.equal((await sita.get('/assistant/status')).body.data.configured, false);
    const off = await sita.post('/assistant/chat').send({ messages: [{ role: 'user', content: 'hello' }] });
    assert.equal(off.status, 503);
    assert.equal(off.body.error.code, 'AI_NOT_CONFIGURED');
    process.env.AI_API_KEY = 'test-key';
  });

  it('is part of the plan: a company without it switched on does not have it', async () => {
    const T = await makeTenant('basicco', 'BASIC');
    const o = as('basicco', (await login('basicco', T.ownerEmail)).token);
    assert.equal((await o.get('/assistant/status')).status, 403);
  });

  it('reaches the newer modules (expenses, reviews, training, requests…) through their normal routes', async () => {
    const tools = ['get_announcements', 'get_team_performance', 'list_my_expense_claims', 'expense_claims_to_approve', 'list_my_letter_requests', 'list_my_assets',
      'list_my_goals', 'list_my_appraisals', 'appraisals_to_review', 'get_my_training', 'list_surveys', 'list_my_helpdesk_tickets', 'list_my_requests',
      'requests_to_approve', 'get_my_onboarding'];
    for (const tool of tools) {
      const r = await owner.post('/assistant/chat').send({ messages: [{ role: 'user', content: `please ${tool}` }] });
      assert.equal(r.status, 200, `${tool}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.data.sources.length, 1, `${tool} was called`);
      assert.ok(!/Request failed|"error"/.test(seen.at(-1)), `${tool} answered without an error: ${seen.at(-1).slice(0, 200)}`);
    }
  });

  it('offers only tools for modules the company has', async () => {
    const T = await makeTenant('smallai', 'BASIC');
    await setFeatureOverride({ tenantId: T.id, featureKey: 'ai_assistant', enabled: true, reason: 'test', actor: { type: 'SYSTEM', id: null } });
    const o = as('smallai', (await login('smallai', T.ownerEmail)).token);
    const r = await o.post('/assistant/chat').send({ messages: [{ role: 'user', content: 'hello' }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const names = offered.at(-1);
    assert.ok(names.includes('get_my_leave_balance'));
    assert.ok(!names.includes('list_my_expense_claims') && !names.includes('list_my_goals'), 'Basic has no expenses or appraisals');
  });
});
