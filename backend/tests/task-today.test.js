import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resetDatabase, makeTenant, login, as, api, host, teardown, PASSWORD } from './helpers/context.js';
import { getQueue, QUEUES } from '../src/jobs/queues.js';
import { tenantDailyPlans, planTasks, workMinutes } from '../src/services/work-plan.js';
import { refsIn } from '../src/services/work.service.js';
import { localDate, addDays } from '../src/services/hr/calendar.js';
import { sys } from '../src/database/index.js';

const emails = async (template) => (await getQueue(QUEUES.NOTIFICATIONS).getJobs(['waiting', 'delayed', 'active', 'completed', 'failed', 'prioritized']))
  .filter((j) => j.name === 'email' && j.data.template === template).map((j) => j.data);

describe('Tasks in project order and the Today plan', () => {
  let owner; let dev; let emp; let project; let tenantId; const day = localDate(new Date(), 'Asia/Kathmandu');
  const at = (hhmm) => new Date(`${day}T${hhmm}:00+05:45`);

  before(async () => {
    await resetDatabase();
    await getQueue(QUEUES.NOTIFICATIONS).obliterate({ force: true });
    const T = await makeTenant('todayco', 'BUSINESS');
    tenantId = (await sys.Tenant.findOne({ where: { slug: 'todayco' } })).id;
    owner = as('todayco', (await login('todayco', T.ownerEmail)).token);
    const hq = (await owner.get('/branches')).body.data[0];
    const shift = (await owner.get('/shifts')).body.data.find((s) => s.isDefault);
    await owner.patch(`/shifts/${shift.id}`).send({ startTime: '11:00', endTime: '17:30', breakMinutes: 0, weeklyOffs: [] });
    emp = (await owner.post('/employees').send({ firstName: 'Sangam', lastName: 'Dev', joinedOn: '2024-07-01', branchId: hq.id, workEmail: 'sangam@todayco.test' })).body.data;
    assert.equal((await owner.post(`/employees/${emp.id}/invite`).send({})).status, 201);
    const token = (await emails('user.invitation')).find((m) => m.to === 'sangam@todayco.test').data.token;
    assert.equal((await api().post('/api/v1/auth/invitations/accept').set('Host', host('todayco')).send({ token, password: PASSWORD })).status, 200);
    dev = as('todayco', (await login('todayco', 'sangam@todayco.test')).token);

    // Another project first, so company task numbers and project numbers differ.
    const other = (await owner.post('/projects').send({ name: 'Other', code: 'OT' })).body.data;
    await owner.post('/tasks').send({ title: 'Other work', assigneeId: emp.id, projectId: other.id, startOn: addDays(day, 30) });
    project = (await owner.post('/projects').send({ name: 'MeroJodi', code: 'MJ' })).body.data;
    for (const title of ['Set up repo', 'Login page', 'Profile page', 'Match list', 'Chat screen']) {
      const r = await owner.post('/tasks').send({ title, assigneeId: emp.id, projectId: project.id });
      assert.equal(r.status, 201, JSON.stringify(r.body));
    }
  });
  after(teardown);

  it('numbers tasks inside their project: MJ-1, MJ-2 ...', async () => {
    const list = (await owner.get(`/tasks?projectId=${project.id}&sort=order`)).body.data;
    assert.deepEqual(list.map((k) => k.key), ['MJ-1', 'MJ-2', 'MJ-3', 'MJ-4', 'MJ-5']);
    assert.deepEqual(list.map((k) => k.number), [2, 3, 4, 5, 6], 'company numbers still exist');
    const found = (await owner.get('/tasks?search=mj-2')).body.data;
    assert.deepEqual(found.map((k) => k.title), ['Login page']);
  });

  it('a manager can move a task in the order; the project renumbers with no gaps', async () => {
    const list = (await owner.get(`/tasks?projectId=${project.id}&sort=order`)).body.data;
    const chat = list.find((k) => k.title === 'Chat screen');
    const r = await owner.patch(`/tasks/${chat.id}`).send({ position: 2 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.key, 'MJ-2');
    const after = (await owner.get(`/tasks?projectId=${project.id}&sort=order`)).body.data;
    assert.deepEqual(after.map((k) => `${k.key} ${k.title}`), ['MJ-1 Set up repo', 'MJ-2 Chat screen', 'MJ-3 Login page', 'MJ-4 Profile page', 'MJ-5 Match list']);
    assert.equal((await dev.patch(`/tasks/${chat.id}`).send({ position: 1 })).status, 403, 'the assignee cannot reorder');
  });

  it('Today shows the task to do now and the part of the list that fits the day', async () => {
    const r = await dev.get('/tasks/today');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const d = r.body.data;
    assert.equal(d.day.minutes, 390);
    assert.equal(d.current.key, 'MJ-1');
    // 2 hours per task without an estimate: three fit in 6 h 30 min, the fourth is started before the day is full.
    assert.deepEqual(d.today.map((k) => k.key), ['MJ-1', 'MJ-2', 'MJ-3', 'MJ-4']);
    assert.deepEqual(d.next.map((k) => k.key), ['MJ-5', 'OT-1'], 'a task that starts later waits at the end');
    assert.equal(d.today[0].projectSize, 5);
    const mj = d.projects.find((p) => p.code === 'MJ');
    assert.deepEqual(mj.mine, { total: 5, done: 0 });
  });

  it('work in progress comes first; finished and waiting work leaves the plan', async () => {
    const list = (await owner.get(`/tasks?projectId=${project.id}&sort=order`)).body.data;
    const byKey = Object.fromEntries(list.map((k) => [k.key, k]));
    assert.equal((await dev.patch(`/tasks/${byKey['MJ-3'].id}`).send({ status: 'IN_PROGRESS' })).status, 200);
    assert.equal((await dev.patch(`/tasks/${byKey['MJ-1'].id}`).send({ status: 'DONE' })).status, 200);
    assert.equal((await dev.patch(`/tasks/${byKey['MJ-2'].id}`).send({ status: 'IN_REVIEW' })).status, 200);
    const d = (await dev.get('/tasks/today')).body.data;
    assert.equal(d.current.key, 'MJ-3');
    assert.deepEqual(d.today.map((k) => k.key), ['MJ-3', 'MJ-4', 'MJ-5']);
    assert.deepEqual(d.review.map((k) => k.key), ['MJ-2']);
    assert.deepEqual(d.doneToday.map((k) => k.key), ['MJ-1']);
  });

  it('a manager can open someone else\'s day; an employee cannot', async () => {
    assert.equal((await owner.get(`/tasks/today?employeeId=${emp.id}`)).body.data.current.key, 'MJ-3');
    const me = (await dev.get('/auth/me')).body.data;
    const other = (await owner.post('/employees').send({ firstName: 'Yogesh', lastName: 'Dev', joinedOn: '2024-07-01', branchId: (await owner.get('/branches')).body.data[0].id })).body.data;
    assert.ok(me);
    assert.equal((await dev.get(`/tasks/today?employeeId=${other.id}`)).status, 404);
  });

  it('emails the plan once, from 15 minutes before the shift starts', async () => {
    assert.equal((await tenantDailyPlans(tenantId, at('10:40'))).sent, 0);
    assert.equal((await tenantDailyPlans(tenantId, at('10:46'))).sent, 1);
    assert.equal((await tenantDailyPlans(tenantId, at('10:51'))).sent, 0, 'only once a day');
    await new Promise((r) => setTimeout(r, 200));
    const mail = (await emails('notification.generic')).find((m) => m.data.title.startsWith('Your tasks for today'));
    assert.equal(mail.to, 'sangam@todayco.test');
    assert.match(mail.data.body, /Start with MJ-3: Login page/);
    assert.match(mail.data.body, /1\. MJ-3 {2}Login page {2}\(in progress\)\n2\. MJ-4 {2}Profile page/);
    assert.equal(mail.data.url, 'https://todayco.hrms.test/my-work/today');
  });
});

describe('Planner and task references', () => {
  it('reads MJ-12 and T-110 from branch names and titles', () => {
    assert.deepEqual(refsIn('feature/MJ-12-login-page', 'Fix T-110 and mj-3'), [{ prefix: 'MJ', n: 12 }, { prefix: 'T', n: 110 }, { prefix: 'MJ', n: 3 }]);
  });
  it('work minutes come from the shift', () => {
    assert.equal(workMinutes({ start: '11:00', end: '17:30', breakMinutes: 0 }), 390);
    assert.equal(workMinutes({ start: '09:00', end: '18:00', breakMinutes: 60 }), 480);
  });
  it('puts overdue tasks of a project first, and the nearest deadline project before others', () => {
    const P = (id, endsOn) => ({ id, name: id, endsOn });
    const a = P('A', '2026-12-23'); const b = P('B', null);
    const k = (number, seq, project, extra = {}) => ({ id: `t${number}`, number, seq, projectId: project.id, project, status: 'TODO', ...extra });
    const tasks = [k(1, 1, b), k(2, 1, a), k(3, 2, a), k(4, 3, a, { dueOn: '2026-12-01' }), k(5, 2, b, { estimateHours: 1 })];
    const plan = planTasks(tasks, '2026-12-16', 390);
    assert.deepEqual(plan.queue.map((x) => x.number), [4, 2, 3, 1, 5]);
    assert.equal(plan.overdue, 1);
  });
});
