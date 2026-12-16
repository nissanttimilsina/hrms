import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resetDatabase, makeTenant, login, as, api, host, teardown, PASSWORD } from './helpers/context.js';
import { getQueue, QUEUES } from '../src/jobs/queues.js';
import { sys, app, withTenant } from '../src/database/index.js';

const emails = async (template) => (await getQueue(QUEUES.NOTIFICATIONS).getJobs(['waiting', 'delayed', 'active', 'completed', 'failed', 'prioritized']))
  .filter((j) => j.name === 'email' && j.data.template === template).map((j) => j.data);

describe('Waiting on, checklists, timer and the check-out wrap-up', () => {
  let owner; let fe; let be; let feEmp; let beEmp; let project; let tenantId; const K = {};
  const invite = async (first, email) => {
    const hq = (await owner.get('/branches')).body.data[0];
    const e = (await owner.post('/employees').send({ firstName: first, lastName: 'Dev', joinedOn: '2024-07-01', branchId: hq.id, workEmail: email })).body.data;
    assert.equal((await owner.post(`/employees/${e.id}/invite`).send({})).status, 201);
    const token = (await emails('user.invitation')).find((m) => m.to === email).data.token;
    assert.equal((await api().post('/api/v1/auth/invitations/accept').set('Host', host('extraco')).send({ token, password: PASSWORD })).status, 200);
    return [e, as('extraco', (await login('extraco', email)).token)];
  };

  before(async () => {
    await resetDatabase();
    await getQueue(QUEUES.NOTIFICATIONS).obliterate({ force: true });
    const T = await makeTenant('extraco', 'BUSINESS');
    tenantId = (await sys.Tenant.findOne({ where: { slug: 'extraco' } })).id;
    owner = as('extraco', (await login('extraco', T.ownerEmail)).token);
    [feEmp, fe] = await invite('Sangam', 'sangam@extraco.test');
    [beEmp, be] = await invite('Yogesh', 'yogesh@extraco.test');
    project = (await owner.post('/projects').send({ name: 'MeroJodi', code: 'MJ' })).body.data;
    for (const [title, who] of [['OTP API', beEmp], ['Login screen', feEmp], ['Profile screen', feEmp]]) {
      const r = (await owner.post('/tasks').send({ title, assigneeId: who.id, projectId: project.id })).body.data;
      K[r.key] = r;
    }
  });
  after(teardown);

  it('a task can wait for another; loops are refused; only managers can link', async () => {
    const r = await owner.post(`/tasks/${K['MJ-2'].id}/dependencies`).send({ dependsOn: 'mj-1' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.data.waitingOn.map((d) => d.key), ['MJ-1']);
    assert.equal((await owner.post(`/tasks/${K['MJ-1'].id}/dependencies`).send({ dependsOn: 'MJ-2' })).body.error.code, 'DEPENDENCY_LOOP');
    assert.equal((await fe.post(`/tasks/${K['MJ-3'].id}/dependencies`).send({ dependsOn: 'MJ-1' })).status, 403);
    const d = (await owner.get(`/tasks/${K['MJ-1'].id}`)).body.data;
    assert.deepEqual(d.blocks.map((x) => x.key), ['MJ-2']);
  });

  it('Today keeps a waiting task aside and says who it waits for', async () => {
    const d = (await fe.get('/tasks/today')).body.data;
    assert.equal(d.current.key, 'MJ-3', 'starts with the task that is ready');
    assert.deepEqual(d.waiting.map((k) => k.key), ['MJ-2']);
    assert.equal(d.waiting[0].waitingOn[0].assignee.name, 'Yogesh Dev');
  });

  it('when the backend task is done, the frontend person is told they can start', async () => {
    assert.equal((await be.patch(`/tasks/${K['MJ-1'].id}`).send({ status: 'DONE' })).status, 200);
    await new Promise((r) => setTimeout(r, 200));
    const notes = (await fe.get('/notifications')).body.data.items;
    assert.ok(notes.some((n) => n.title === 'Ready to start: MJ-2 Login screen'), JSON.stringify(notes.map((n) => n.title)));
    const d = (await fe.get('/tasks/today')).body.data;
    assert.deepEqual(d.waiting, []);
    assert.deepEqual(d.today.map((k) => k.key), ['MJ-2', 'MJ-3']);
  });

  it('ticking steps moves progress', async () => {
    const id = K['MJ-3'].id;
    const list = (await fe.post(`/tasks/${id}/checklist`).send({ titles: ['Layout', 'Photo upload', 'Save'] })).body.data;
    assert.equal(list.length, 3);
    const r = await fe.patch(`/tasks/${id}/checklist/${list[0].id}`).send({ done: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.progress, 33);
    assert.equal(r.body.data.status, 'IN_PROGRESS');
    const t = (await fe.get(`/tasks/${id}`)).body.data;
    assert.equal(t.checklist.filter((i) => i.done).length, 1);
  });

  it('starting a task starts its timer; starting another stops the first; check-out stops it', async () => {
    const r = await fe.post(`/tasks/${K['MJ-2'].id}/timer/start`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.key, 'MJ-2');
    assert.equal((await fe.get(`/tasks/${K['MJ-2'].id}`)).body.data.status, 'IN_PROGRESS');
    // Pretend the timer ran 90 minutes.
    await withTenant(tenantId, (t) => app.TaskTimeEntry.update({ startedAt: new Date(Date.now() - 90 * 60_000) }, { where: { taskId: K['MJ-2'].id }, transaction: t }));
    await fe.post(`/tasks/${K['MJ-3'].id}/timer/start`);
    assert.equal((await fe.get('/tasks/timer')).body.data.key, 'MJ-3');
    assert.equal((await fe.get(`/tasks/${K['MJ-2'].id}`)).body.data.trackedMinutes, 90);
    assert.equal((await be.post(`/tasks/${K['MJ-2'].id}/timer/start`)).status, 404, 'others cannot see or time it');
  });

  it('the wrap-up lists what was done today with hours, ready to submit', async () => {
    assert.equal((await fe.patch(`/tasks/${K['MJ-2'].id}`).send({ status: 'DONE', note: 'Screens done' })).status, 200);
    const d = (await fe.get('/work-reports/mine/draft')).body.data;
    const byKey = Object.fromEntries(d.items.map((i) => [i.key, i]));
    assert.equal(byKey['MJ-2'].completed, true);
    assert.match(byKey['MJ-2'].description, /^Finished\. Screens done/);
    assert.equal(byKey['MJ-2'].hours, 1.5);
    assert.match(byKey['MJ-3'].description, /33%/);
    assert.match(d.summary, /Finished MJ-2 Login screen\. Worked on MJ-3 \(33%\)\./);
    assert.equal(d.editable, true);
    const save = await fe.put(`/work-reports/mine/${d.date}`).send({ summary: d.summary, items: d.items.map((i) => ({ taskId: i.taskId, description: i.description, hours: i.hours, progress: i.progress, completed: i.completed })), submit: true });
    assert.equal(save.status, 200, JSON.stringify(save.body));
    assert.equal((await fe.get('/work-reports/mine/draft')).body.data.editable, false);
  });
});
