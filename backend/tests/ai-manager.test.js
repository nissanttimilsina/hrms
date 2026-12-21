import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { resetDatabase, makeTenant, login, as, teardown, makeUser } from './helpers/context.js';
import { getQueue, QUEUES } from '../src/jobs/queues.js';
import { sys, app, withTenant } from '../src/database/index.js';
import { aiManagerRuns, checkActions } from '../src/services/ai/manager.js';
import { setFeatureOverride } from '../src/services/subscription.service.js';
import { localDate, addDays } from '../src/services/hr/calendar.js';

// A fake AI. The manager prompt gets actions built from the refs and keys it was shown; the planner prompt gets a plan.
let reply = null;
const asked = [];
const failures = []; // provider errors to return first: { status, message }
let fence = false; // wrap the answer in a code fence and a sentence, like a model without JSON mode
const llm = http.createServer((req, res) => {
  let raw = ''; req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = JSON.parse(raw);
    const [sys0, user] = [body.messages[0].content, body.messages[1].content];
    asked.push({ sys: sys0, user, body });
    const fail = failures.shift();
    if (fail) { res.statusCode = fail.status; res.end(JSON.stringify({ error: { message: fail.message } })); return; }
    const ref = (name) => user.match(new RegExp(`(P\\d+) ${name}`))?.[1];
    const key = (title) => user.match(new RegExp(`(\\S+) "${title}"`))?.[1];
    const out = reply({ sys: sys0, user, ref, key });
    res.setHeader('content-type', 'application/json');
    const content = fence ? `Here is the plan:\n\`\`\`json\n${JSON.stringify(out)}\n\`\`\`` : JSON.stringify(out);
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
});

describe('AI manager', () => {
  let owner; let dev; let tenantId; let project; let anil; let bina; const day = localDate(new Date(), 'Asia/Kathmandu');
  const tasks = {};
  before(async () => {
    await resetDatabase();
    await new Promise((r) => llm.listen(0, '127.0.0.1', r));
    Object.assign(process.env, { AI_API_KEY: 'k', AI_BASE_URL: `http://127.0.0.1:${llm.address().port}/v1` });
    await getQueue(QUEUES.NOTIFICATIONS).obliterate({ force: true });
    const T = await makeTenant('aimco', 'BUSINESS');
    tenantId = (await sys.Tenant.findOne({ where: { slug: 'aimco' } })).id;
    await setFeatureOverride({ tenantId, featureKey: 'ai_assistant', enabled: true, reason: 'test', actor: { type: 'SYSTEM', id: null } });
    owner = as('aimco', (await login('aimco', T.ownerEmail)).token);
    const shift = (await owner.get('/shifts')).body.data.find((s) => s.isDefault);
    await owner.patch(`/shifts/${shift.id}`).send({ startTime: '00:00', endTime: '23:59', breakMinutes: 0, weeklyOffs: [] });
    const hq = (await owner.get('/branches')).body.data[0];
    anil = (await owner.post('/employees').send({ firstName: 'Anil', lastName: 'Busy', joinedOn: '2024-07-01', branchId: hq.id })).body.data;
    bina = (await owner.post('/employees').send({ firstName: 'Bina', lastName: 'Free', joinedOn: '2024-07-01', branchId: hq.id })).body.data;
    await makeUser(tenantId, { email: 'anil@aimco.test', roles: ['employee'], employeeId: anil.id });
    dev = as('aimco', (await login('aimco', 'anil@aimco.test')).token);
    project = (await owner.post('/projects').send({ name: 'App', code: 'AP', endsOn: addDays(day, 10) })).body.data;
    const mk = async (title, extra = {}) => (await owner.post('/tasks').send({ title, assigneeId: anil.id, projectId: project.id, estimateHours: 8, ...extra })).body.data;
    tasks.login = await mk('Login screen');
    tasks.signup = await mk('Signup screen', { dueOn: addDays(day, -2) });
    tasks.api = await mk('Profile API');
    tasks.started = await mk('Started work');
    await owner.patch(`/tasks/${tasks.started.id}`).send({ progress: 30 });
    const old = (await owner.post('/tasks').send({ title: 'Old work', assigneeId: bina.id, projectId: project.id })).body.data;
    await owner.patch(`/tasks/${old.id}`).send({ status: 'DONE' });
  });
  after(async () => { llm.close(); delete process.env.AI_API_KEY; delete process.env.AI_BASE_URL; await teardown(); });

  it('is off by default; only company-wide managers see it, and settings people change the mode', async () => {
    const r = await owner.get('/ai-manager');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.mode, 'OFF');
    assert.equal(r.body.data.ai, true);
    assert.equal(r.body.data.latest, null);
    assert.equal((await dev.get('/ai-manager')).status, 403);
    assert.equal((await dev.put('/ai-manager/mode').send({ mode: 'AUTO' })).status, 403);
    assert.equal((await owner.put('/ai-manager/mode').send({ mode: 'SOMETIMES' })).status, 422);
    assert.equal((await owner.put('/ai-manager/mode').send({ mode: 'AUTO' })).body.data.mode, 'AUTO');
  });

  it('checks every action against the real data and drops the ones it may not do', () => {
    const c = {
      date: day,
      people: [{ ref: 'P1', id: 'a', name: 'A', day: 'WORKING' }, { ref: 'P2', id: 'b', name: 'B', day: 'WORKING' }, { ref: 'P3', id: 'c', name: 'C', day: 'LEAVE' }],
      tasks: [
        { id: 't1', key: 'AP-1', title: 'x', assigneeId: 'a', status: 'TODO', progress: 0, priority: 'MEDIUM', dueOn: null },
        { id: 't2', key: 'AP-2', title: 'y', assigneeId: 'a', status: 'IN_PROGRESS', progress: 30, priority: 'MEDIUM', dueOn: addDays(day, -1) },
      ],
    };
    const got = checkActions(c, [
      { type: 'reassign', task: 'AP-9', to: 'P2' },                          // unknown task
      { type: 'reassign', task: 'AP-2', to: 'P2' },                          // started
      { type: 'reassign', task: 'AP-1', to: 'P3' },                          // on leave
      { type: 'reassign', task: 'AP-1', to: 'P1' },                          // same person
      { type: 'due', task: 'AP-2', dueOn: addDays(day, -1) },                // in the past
      { type: 'due', task: 'AP-2', dueOn: addDays(day, 45) },                // too far
      { type: 'delete', task: 'AP-1' },                                       // not allowed at all
      { type: 'reassign', task: 'ap-1', to: 'p2', reason: 'Bina has time' }, // ok
      { type: 'due', task: 'AP-2', dueOn: addDays(day, 3), reason: 'late' }, // ok
      { type: 'nudge', task: 'AP-2', message: 'Need help?' },                 // same task twice: dropped
    ]);
    assert.deepEqual(got.map((a) => [a.type, a.taskKey]), [['reassign', 'AP-1'], ['due', 'AP-2']]);
    assert.equal(got[0].toId, 'b');
    assert.equal(got[0].fromId, 'a');
    assert.equal(got[1].fromDueOn, addDays(day, -1));
  });

  let brief;
  it('autopilot: reads the team, makes the changes itself and logs each one on the task', async () => {
    reply = ({ ref, key }) => ({
      headline: 'Anil has too much; Bina is free.',
      risks: ['Signup screen is late'],
      actions: [
        { type: 'reassign', task: key('Profile API'), to: ref('Bina Free'), reason: 'Bina has no open work' },
        { type: 'due', task: key('Signup screen'), dueOn: addDays(day, 2), reason: 'It is already late; give a realistic date' },
        { type: 'nudge', task: key('Started work'), message: 'How is it going? Tell me if something blocks you.', reason: 'No change for a while' },
        { type: 'reassign', task: key('Started work'), to: ref('Bina Free'), reason: 'started, must be dropped' },
      ],
    });
    const r = await owner.post('/ai-manager/run');
    assert.equal(r.status, 201, JSON.stringify(r.body));
    brief = r.body.data;
    assert.equal(brief.mode, 'AUTO');
    assert.equal(brief.headline, 'Anil has too much; Bina is free.');
    assert.deepEqual(brief.actions.map((a) => [a.type, a.status]), [['reassign', 'DONE'], ['due', 'DONE'], ['nudge', 'DONE']]);
    const prompt = asked.at(-1).user;
    assert.match(prompt, /P1 Anil Busy: at work today; 4 open tasks, 32 h of work left, 1 overdue/);
    assert.match(prompt, /AP-2 "Signup screen" \[App\] -> P1; TODO 0%; medium; due/);
    assert.match(prompt, /App: 20% done, 4 of 5 left/);

    const api = (await owner.get(`/tasks/${tasks.api.id}`)).body.data;
    assert.equal(api.assignee.id, bina.id);
    const log = api.activity.find((x) => x.to?.by === 'AI manager');
    assert.match(log.body, /^Reassigned to Bina Free: Bina has no open work/);
    assert.equal((await owner.get(`/tasks/${tasks.signup.id}`)).body.data.dueOn, addDays(day, 2));
    const notes = (await dev.get('/notifications')).body.data.items;
    assert.ok(notes.some((n) => /^AI manager on AP-4/.test(n.title)), 'the nudge reached Anil');
    assert.ok(notes.some((n) => /^AP-3 moved to Bina Free/.test(n.title)));
  });

  it('a manager can undo a change; the same task is not changed again that day', async () => {
    const r = await owner.post(`/ai-manager/briefs/${brief.id}/actions/0/undo`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.actions[0].status, 'UNDONE');
    assert.equal((await owner.get(`/tasks/${tasks.api.id}`)).body.data.assignee.id, anil.id);
    assert.equal((await owner.post(`/ai-manager/briefs/${brief.id}/actions/0/undo`)).status, 400);
    assert.equal((await owner.post(`/ai-manager/briefs/${brief.id}/actions/2/undo`)).status, 400, 'a message cannot be undone');
    // Running again at once is refused; later the AI may not flip the same task twice in a day.
    assert.equal((await owner.post('/ai-manager/run')).status, 409);
  });

  it('suggest mode: the changes wait for a manager to apply or dismiss', async () => {
    await owner.put('/ai-manager/mode').send({ mode: 'SUGGEST' });
    await withTenant(tenantId, (t) => app.AiManagerBrief.update({ createdBy: null }, { where: {}, transaction: t }));
    reply = ({ ref, key }) => ({
      headline: 'Plan for today',
      risks: [],
      actions: [
        { type: 'reassign', task: key('Profile API'), to: ref('Bina Free'), reason: 'again' }, // changed today already
        { type: 'reassign', task: key('Login screen'), to: ref('Bina Free'), reason: 'Bina has time' },
        { type: 'priority', task: key('Signup screen'), priority: 'HIGH', reason: 'its due date was moved today already' },
        { type: 'priority', task: key('Started work'), priority: 'HIGH', reason: 'Blocks the release' },
      ],
    });
    const b = (await owner.post('/ai-manager/run')).body.data;
    assert.deepEqual(b.actions.map((a) => [a.taskKey, a.status]), [['AP-1', 'SUGGESTED'], ['AP-4', 'SUGGESTED']]);
    assert.equal((await owner.get(`/tasks/${tasks.login.id}`)).body.data.assignee.id, anil.id, 'nothing changed yet');
    const a = await owner.post(`/ai-manager/briefs/${b.id}/actions/0/apply`);
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(a.body.data.actions[0].status, 'DONE');
    assert.equal((await owner.get(`/tasks/${tasks.login.id}`)).body.data.assignee.id, bina.id);
    assert.equal((await owner.post(`/ai-manager/briefs/${b.id}/actions/1/dismiss`)).body.data.actions[1].status, 'DISMISSED');
    assert.equal((await owner.get(`/tasks/${tasks.started.id}`)).body.data.priority, 'MEDIUM');
    const page = (await owner.get('/ai-manager')).body.data;
    assert.equal(page.latest.id, b.id);
    assert.equal(page.recent.length, 2);
  });

  it('plans a project from a goal: tasks, people, order and dates', async () => {
    reply = ({ ref }) => ({
      summary: 'Three steps',
      tasks: [
        { title: 'Design the payment flow', details: 'Draw the screens', doneWhen: 'Screens approved', estimateHours: 6, assignee: ref('Bina Free'), priority: 'HIGH', startOn: addDays(day, -5), dueOn: addDays(day, 1) },
        { title: 'Build the eSewa API', details: 'Call eSewa', doneWhen: 'A test payment works', estimateHours: 12, assignee: 'P99', dueOn: addDays(day, 4), dependsOn: [0] },
        { title: 'Test payments', details: 'Try every case', estimateHours: 4, assignee: ref('Anil Busy'), dueOn: addDays(day, 5), dependsOn: [1, 7] },
        { title: '' },
      ],
    });
    assert.equal((await owner.post('/ai-manager/plan').send({ projectId: project.id, goal: 'short' })).status, 422);
    const r = await owner.post('/ai-manager/plan').send({ projectId: project.id, goal: 'Add eSewa payments to the app so members can pay for plans.' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const p = r.body.data;
    assert.deepEqual(p.tasks.map((k) => k.title), ['Design the payment flow', 'Build the eSewa API', 'Test payments']);
    assert.equal(p.tasks[0].assignee, 'Bina Free');
    assert.equal(p.tasks[1].assignee, 'Bina Free', 'an unknown person falls back to whoever has least work');
    assert.deepEqual(p.tasks[2].waitsFor, [p.tasks[1].key]);
    const k0 = (await owner.get(`/tasks/${p.tasks[0].id}`)).body.data;
    assert.equal(k0.startOn, day, 'never starts in the past');
    assert.equal(k0.priority, 'HIGH');
    assert.match(k0.description, /Draw the screens\n\nDone when: Screens approved/);
    assert.match(asked.at(-1).user, /GOAL FROM THE MANAGER:\nAdd eSewa payments/);
    assert.match(asked.at(-1).user, /TASKS THE PROJECT ALREADY HAS:\n- Login screen/);
    assert.equal((await dev.post('/ai-manager/plan').send({ projectId: project.id, goal: 'Add eSewa payments to the app.' })).status, 403);
  });

  it('the worker runs it on working days in the morning and afternoon, once per slot', async () => {
    await owner.put('/ai-manager/mode').send({ mode: 'AUTO' });
    reply = () => ({ headline: 'All fine', risks: [], actions: [] });
    const morning = new Date(`${day}T09:10:00+05:45`);
    assert.equal((await aiManagerRuns(morning)).runs, 1);
    assert.equal((await aiManagerRuns(new Date(`${day}T09:20:00+05:45`))).runs, 0, 'once per slot');
    assert.equal((await aiManagerRuns(new Date(`${day}T12:00:00+05:45`))).runs, 0, 'not between slots');
    const slots = await withTenant(tenantId, (t) => app.AiManagerBrief.findAll({ where: { briefDate: day, slot: 'MORNING' }, transaction: t }));
    assert.equal(slots.length, 1);
    await owner.put('/ai-manager/mode').send({ mode: 'OFF' });
    assert.equal((await aiManagerRuns(new Date(`${day}T14:10:00+05:45`))).runs, 0, 'off means off');
  });

  it('copes with a free AI plan: retries smaller when too large, and without JSON mode when that fails', async () => {
    reply = ({ ref }) => ({ tasks: [{ title: 'Write the release notes', assignee: ref('Bina Free'), days: 1 }] });
    failures.push({ status: 413, message: 'Request too large for model on tokens per minute (TPM): Limit 8000, Requested 9500' });
    failures.push({ status: 400, message: 'Failed to generate JSON. Please adjust your prompt. See failed_generation.', code: 'json_validate_failed' });
    fence = true;
    const from = asked.length;
    const r = await owner.post('/ai-manager/plan').send({ projectId: project.id, goal: 'Prepare the release notes for the next version.' });
    fence = false;
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(r.body.data.tasks.map((k) => k.title), ['Write the release notes']);
    const calls = asked.slice(from).map((x) => x.body);
    assert.equal(calls.length, 3);
    assert.ok(calls[0].max_tokens <= 4500 && calls[1].max_tokens <= 2000, 'smaller answer after a 413');
    assert.ok(calls[1].response_format && !calls[2].response_format, 'JSON mode dropped after it failed');

    failures.push({ status: 429, message: 'Rate limit reached on tokens per minute (TPM): Limit 8000, Used 7000' });
    const busy = await owner.post('/ai-manager/plan').send({ projectId: project.id, goal: 'Prepare the release notes for the next version.' });
    assert.equal(busy.status, 429);
    assert.match(busy.body.error.message, /busy/);
  });
});
