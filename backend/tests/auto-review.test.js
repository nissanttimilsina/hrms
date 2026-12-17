import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { resetDatabase, makeTenant, login, as, teardown } from './helpers/context.js';
import { getQueue, QUEUES } from '../src/jobs/queues.js';
import { sys, app, withTenant } from '../src/database/index.js';
import { autoReviews } from '../src/services/ai/auto-review.js';
import { findTaskByRef } from '../src/services/work.service.js';

// Stand-in AI: approves work whose notes say "done properly", asks for changes otherwise.
const asked = [];
const llm = http.createServer((req, res) => {
  let raw = ''; req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const text = JSON.parse(raw).messages[1].content; asked.push(text);
    const ok = /done properly/.test(text);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(ok ? { decision: 'approve', reason: 'The notes show the screen was built and tested.', missing: [] } : { decision: 'changes', reason: 'There is no sign the OTP error is handled.', missing: ['Show an error for a wrong OTP'] }) } }] }));
  });
});

describe('Automatic review', () => {
  let owner; let tenantId; let project; let emp; const K = {};
  const task = async (title, extra = {}) => { const r = (await owner.post('/tasks').send({ title, assigneeId: emp.id, projectId: project.id, requiresReview: true, ...extra })).body.data; K[title] = r; return r; };
  const get = async (title) => (await owner.get(`/tasks/${K[title].id}`)).body.data;
  const submit = (title, note) => owner.patch(`/tasks/${K[title].id}`).send({ status: 'IN_REVIEW', ...(note && { note }) });

  before(async () => {
    await resetDatabase();
    await new Promise((r) => llm.listen(0, '127.0.0.1', r));
    Object.assign(process.env, { AI_API_KEY: 'k', AI_BASE_URL: `http://127.0.0.1:${llm.address().port}/v1` });
    await getQueue(QUEUES.NOTIFICATIONS).obliterate({ force: true });
    const T = await makeTenant('autoco', 'BUSINESS');
    tenantId = (await sys.Tenant.findOne({ where: { slug: 'autoco' } })).id;
    owner = as('autoco', (await login('autoco', T.ownerEmail)).token);
    const hq = (await owner.get('/branches')).body.data[0];
    emp = (await owner.post('/employees').send({ firstName: 'Sangam', lastName: 'Devkota', joinedOn: '2024-07-01', branchId: hq.id })).body.data;
    project = (await owner.post('/projects').send({ name: 'MeroJodi', code: 'MJ' })).body.data;
  });
  after(async () => { llm.close(); delete process.env.AI_API_KEY; delete process.env.AI_BASE_URL; await teardown(); });

  it('is off until the project turns it on', async () => {
    await task('Login screen');
    assert.equal((await submit('Login screen', 'Built and done properly, tested on phone')).status, 200);
    assert.equal((await owner.post(`/projects/${project.id}/review-now`)).status, 400);
    const r = await owner.patch(`/projects/${project.id}`).send({ autoReview: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.autoReview, true);
    assert.equal(r.body.data.autoReviewHours, 24);
  });

  it('waits a couple of minutes after submission, then the AI approves good work', async () => {
    assert.equal((await autoReviews(new Date())).approved, 0, 'just submitted');
    const r = await autoReviews(new Date(Date.now() + 3 * 60_000));
    assert.equal(r.approved, 1);
    const t = await get('Login screen');
    assert.equal(t.status, 'DONE');
    assert.match(t.activity.find((a) => a.kind === 'STATUS' && a.body?.startsWith('AI review')).body, /^AI review: approved\. The notes show/);
    assert.match(asked.at(-1), /Task: MJ-1 Login screen/);
    assert.match(asked.at(-1), /done properly/);
  });

  it('sends incomplete work back with what is missing; resubmitting reviews it again', async () => {
    await task('OTP screen');
    await submit('OTP screen', 'Made the screen');
    const r = await owner.post(`/projects/${project.id}/review-now`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.changes, 1);
    let t = await get('OTP screen');
    assert.equal(t.status, 'TODO', 'back to To do');
    assert.match(t.activity.find((a) => a.body?.startsWith('AI review: not done')).body, /What is left:\n- Show an error for a wrong OTP/);
    // It does not bounce straight back into review by itself.
    assert.equal((await owner.post(`/projects/${project.id}/review-now`)).body.data.sent, 0);
    await submit('OTP screen', 'Added the error message, done properly');
    assert.equal((await owner.post(`/projects/${project.id}/review-now`)).body.data.approved, 1);
    t = await get('OTP screen');
    assert.equal(t.status, 'DONE');
  });

  it('a task left in progress at 100% goes to review and is decided', async () => {
    await task('Profile screen');
    await owner.patch(`/tasks/${K['Profile screen'].id}`).send({ status: 'IN_PROGRESS', note: 'Profile screen done properly' });
    await withTenant(tenantId, (t) => app.Task.update({ progress: 100 }, { where: { id: K['Profile screen'].id }, transaction: t }));
    const r = (await owner.post(`/projects/${project.id}/review-now`)).body.data;
    assert.equal(r.sent, 1);
    assert.equal(r.approved, 1);
    assert.equal((await get('Profile screen')).status, 'DONE');
  });

  it('failing pull request checks send the task back without asking the AI', async () => {
    const k = await task('Chat screen');
    await submit('Chat screen', 'done properly');
    await withTenant(tenantId, (t) => app.GithubItem.create({ tenantId, repoId: '1', kind: 'PR', number: 7, title: 'Chat', state: 'OPEN', url: 'https://github.com/x/y/pull/7', taskId: k.id, openedAt: new Date(), checksState: 'failure', checks: { build: { status: 'completed', conclusion: 'failure' } } }, { transaction: t }));
    const before = asked.length;
    assert.equal((await owner.post(`/projects/${project.id}/review-now`)).body.data.changes, 1);
    assert.equal(asked.length, before);
    const t = await get('Chat screen');
    assert.equal(t.status, 'TODO');
    assert.match(t.activity.find((a) => a.body?.startsWith('AI review: not done')).body, /checks on pull request #7 failed: build/);
  });

  it('a plan ID like MJ-013 in a branch links the pull request; once merged, a sent-back task is approved', async () => {
    const k = await task('MJ-013 · OpenAPI contract v1');
    await submit('MJ-013 · OpenAPI contract v1', 'Wrote the contract');
    assert.equal((await owner.post(`/projects/${project.id}/review-now`)).body.data.changes, 1);
    assert.equal((await get('MJ-013 · OpenAPI contract v1')).status, 'TODO');
    const found = await withTenant(tenantId, (t) => findTaskByRef(t, { prefix: 'MJ', n: 13 }));
    assert.equal(found.id, k.id, 'MJ-13 in feature/MJ-013-openapi finds the task by its plan ID');
    await withTenant(tenantId, (t) => app.GithubItem.create({ tenantId, repoId: '1', kind: 'PR', number: 21, title: 'MJ-013 OpenAPI', state: 'MERGED', url: 'https://github.com/x/y/pull/21', taskId: k.id, openedAt: new Date(), mergedAt: new Date() }, { transaction: t }));
    const r = (await owner.post(`/projects/${project.id}/review-now`)).body.data;
    assert.equal(r.sent, 1); assert.equal(r.approved, 1);
    const t2 = await get('MJ-013 · OpenAPI contract v1');
    assert.equal(t2.status, 'DONE');
    assert.match(t2.activity.find((x) => x.body?.startsWith('AI review: approved')).body, /Pull request #21 is merged/);
  });

  it('tasks sent back under the old strict rules are checked again and approved; nothing goes round in circles', async () => {
    const k = await task('Vendor decision');
    // As the old reviewer left it: back in To do, untouched since.
    await withTenant(tenantId, async (t) => {
      await app.Task.update({ status: 'TODO', aiReviewedAt: new Date(Date.now() + 1000) }, { where: { id: k.id }, transaction: t });
      await app.TaskActivity.create({ tenantId, taskId: k.id, authorId: null, kind: 'STATUS', body: 'AI review: not done yet, back to To do. No pull request.', fromValue: { status: 'IN_REVIEW' }, toValue: { status: 'TODO', progress: 0 } }, { transaction: t });
    });
    // Someone commented after it was sent back: it is still put right.
    assert.equal((await owner.post(`/tasks/${k.id}/comments`).send({ body: 'This was finished yesterday' })).status, 201);
    const r = (await owner.post(`/projects/${project.id}/review-now`)).body.data;
    assert.ok(r.sent >= 1);
    const t2 = await get('Vendor decision');
    assert.equal(t2.status, 'DONE');
    assert.match(t2.activity.find((x) => x.body?.startsWith('AI review: approved')).body, /Finished again after the earlier review/);
    // A task sent back under the current rules is left alone until the person works on it.
    const again = (await owner.post(`/projects/${project.id}/review-now`)).body.data;
    assert.equal(again.sent, 0);
  });

  it('without AI: unticked steps send it back to To do listing them', async () => {
    delete process.env.AI_API_KEY;
    const k = await task('Photo upload');
    const steps = (await owner.post(`/tasks/${k.id}/checklist`).send({ titles: ['Pick photo', 'Crop', 'Upload'] })).body.data;
    await owner.patch(`/tasks/${k.id}/checklist/${steps[0].id}`).send({ done: true });
    await submit('Photo upload', 'Mostly done');
    assert.equal((await owner.post(`/projects/${project.id}/review-now`)).body.data.changes, 1);
    const t = await get('Photo upload');
    assert.equal(t.status, 'TODO');
    assert.match(t.activity.find((a) => a.body?.startsWith('AI review: not done')).body, /2 of 3 steps are not ticked\.\nWhat is left:\n- Step not done: Crop\n- Step not done: Upload/);
  });

  it('without AI: ticked steps approve at once; otherwise after the waiting time', async () => {
    delete process.env.AI_API_KEY;
    const a = await task('Settings screen');
    const steps = (await owner.post(`/tasks/${a.id}/checklist`).send({ titles: ['Form', 'Save'] })).body.data;
    // Ticking every step finishes the task by itself (it needs review, so it goes to review first).
    for (const s of steps) await owner.patch(`/tasks/${a.id}/checklist/${s.id}`).send({ done: true });
    await task('Kundali view');
    await submit('Kundali view');
    const r = (await owner.post(`/projects/${project.id}/review-now`)).body.data;
    assert.equal(r.approved, 1, JSON.stringify(r));
    assert.equal((await get('Settings screen')).status, 'DONE');
    assert.equal((await get('Kundali view')).status, 'IN_REVIEW');
    assert.equal((await autoReviews(new Date(Date.now() + 25 * 3600_000))).approved, 1);
    const t = await get('Kundali view');
    assert.equal(t.status, 'DONE');
    assert.match(t.activity.find((x) => x.body?.startsWith('AI review: approved')).body, /Nobody reviewed it within 24 hours/);
  });
});
