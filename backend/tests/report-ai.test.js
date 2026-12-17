import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { resetDatabase, makeTenant, login, as, api, host, teardown, PASSWORD } from './helpers/context.js';
import { getQueue, QUEUES } from '../src/jobs/queues.js';
import { sys } from '../src/database/index.js';
import { aiReportReviews, reviewSubmittedReport } from '../src/services/ai/report-review.js';
import { localDate } from '../src/services/hr/calendar.js';

const asked = [];
const llm = http.createServer((req, res) => {
  let raw = ''; req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    asked.push(JSON.parse(raw).messages[1].content);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ rating: 4, feedback: 'Good progress on MJ-1 Login screen. Next time add what is left for tomorrow.', scores: { output: 4, clarity: 3, focus: 5 } }) } }] }));
  });
});
const emails = async (template) => (await getQueue(QUEUES.NOTIFICATIONS).getJobs(['waiting', 'delayed', 'active', 'completed', 'failed', 'prioritized']))
  .filter((j) => j.name === 'email' && j.data.template === template).map((j) => j.data);

describe('AI review of daily reports', () => {
  let owner; let dev; let task; const day = localDate(new Date(), 'Asia/Kathmandu');
  before(async () => {
    await resetDatabase();
    await new Promise((r) => llm.listen(0, '127.0.0.1', r));
    Object.assign(process.env, { AI_API_KEY: 'k', AI_BASE_URL: `http://127.0.0.1:${llm.address().port}/v1` });
    await getQueue(QUEUES.NOTIFICATIONS).obliterate({ force: true });
    const T = await makeTenant('repco', 'BUSINESS');
    owner = as('repco', (await login('repco', T.ownerEmail)).token);
    const hq = (await owner.get('/branches')).body.data[0];
    const e = (await owner.post('/employees').send({ firstName: 'Sangam', lastName: 'Devkota', joinedOn: '2024-07-01', branchId: hq.id, workEmail: 'sangam@repco.test' })).body.data;
    await owner.post(`/employees/${e.id}/invite`).send({});
    const token = (await emails('user.invitation')).find((m) => m.to === 'sangam@repco.test').data.token;
    await api().post('/api/v1/auth/invitations/accept').set('Host', host('repco')).send({ token, password: PASSWORD });
    dev = as('repco', (await login('repco', 'sangam@repco.test')).token);
    const p = (await owner.post('/projects').send({ name: 'MeroJodi', code: 'MJ' })).body.data;
    task = (await owner.post('/tasks').send({ title: 'Login screen', description: 'Done when: a user can log in.', assigneeId: e.id, projectId: p.id })).body.data;
    assert.ok(sys);
  });
  after(async () => { llm.close(); delete process.env.AI_API_KEY; delete process.env.AI_BASE_URL; await teardown(); });

  it('is on by default; a manager can turn it off and on', async () => {
    assert.deepEqual((await owner.get('/work-reports/ai-review')).body.data, { enabled: true, ai: true, waiting: 0 });
    assert.equal((await owner.put('/work-reports/ai-review').send({ enabled: false })).body.data.enabled, false);
    assert.equal((await owner.post('/work-reports/ai-review/run')).status, 400);
    assert.equal((await dev.put('/work-reports/ai-review').send({ enabled: true })).status, 403);
    assert.equal((await owner.put('/work-reports/ai-review').send({ enabled: true })).body.data.enabled, true);
  });

  it('rates a submitted report with stars and feedback, and tells the person', async () => {
    const r = await dev.put(`/work-reports/mine/${day}`).send({ summary: 'Built the login screen', items: [{ taskId: task.id, description: 'Login form with validation', hours: 5, progress: 80 }], submit: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await aiReportReviews(new Date())).reviewed, 0, 'the sweep leaves a just-submitted report to its own job');
    // The job queued on submit reviews it a few seconds later.
    const job = (await getQueue(QUEUES.SUBSCRIPTIONS).getJobs(['delayed', 'waiting'])).find((j) => j.name === 'ai-report-review' && j.data.reportId === r.body.data.id);
    assert.ok(job, 'queued on submit');
    assert.equal(await reviewSubmittedReport(job.data), 4);
    const rep = (await owner.get(`/work-reports/${r.body.data.id}`)).body.data;
    assert.equal(rep.status, 'APPROVED');
    assert.equal(rep.rating, 4);
    assert.match(rep.feedback, /^Good progress on MJ-1 Login screen\./);
    assert.match(rep.feedback, /Work done 4\/5 · Report 3\/5 · Focus 5\/5/);
    assert.match(rep.feedback, /Reviewed by AI\. Your manager can change this\./);
    assert.match(asked.at(-1), /MJ-1 Login screen \[IN_PROGRESS, 80%\]: Login form with validation \(5 h\)/);
    assert.match(asked.at(-1), /Task details: Done when: a user can log in\./);
    const notes = (await dev.get('/notifications')).body.data.items;
    assert.ok(notes.some((n) => n.title === `Your report for ${day} was reviewed: ★★★★☆`));
  });

  it('a manager can still change the stars', async () => {
    const id = (await owner.get('/work-reports?status=APPROVED')).body.data[0].id;
    const r = await owner.post(`/work-reports/${id}/review`).send({ decision: 'APPROVE', rating: 5, feedback: 'Great day' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.rating, 5);
  });
});
