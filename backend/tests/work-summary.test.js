import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resetDatabase, makeTenant, login, as, teardown } from './helpers/context.js';
import { getQueue, QUEUES } from '../src/jobs/queues.js';
import { sys, app, withTenant } from '../src/database/index.js';
import { tenantManagerSummaries, summaryText } from '../src/services/work-summary.js';
import { localDate, addDays } from '../src/services/hr/calendar.js';

const emails = async (template) => (await getQueue(QUEUES.NOTIFICATIONS).getJobs(['waiting', 'delayed', 'active', 'completed', 'failed', 'prioritized']))
  .filter((j) => j.name === 'email' && j.data.template === template).map((j) => j.data);

describe('Team summary, project health and the morning email', () => {
  let owner; let tenantId; let project; let sangam; let yogesh; const day = localDate(new Date(), 'Asia/Kathmandu');
  const at = (hhmm) => new Date(`${day}T${hhmm}:00+05:45`);

  before(async () => {
    await resetDatabase();
    await getQueue(QUEUES.NOTIFICATIONS).obliterate({ force: true });
    const T = await makeTenant('sumco', 'BUSINESS');
    tenantId = (await sys.Tenant.findOne({ where: { slug: 'sumco' } })).id;
    owner = as('sumco', (await login('sumco', T.ownerEmail)).token);
    const shift = (await owner.get('/shifts')).body.data.find((s) => s.isDefault);
    await owner.patch(`/shifts/${shift.id}`).send({ startTime: '11:00', endTime: '17:30', breakMinutes: 0, weeklyOffs: [] });
    const hq = (await owner.get('/branches')).body.data[0];
    sangam = (await owner.post('/employees').send({ firstName: 'Sangam', lastName: 'Devkota', joinedOn: '2024-07-01', branchId: hq.id })).body.data;
    yogesh = (await owner.post('/employees').send({ firstName: 'Yogesh', lastName: 'GC', joinedOn: '2024-07-01', branchId: hq.id })).body.data;
    project = (await owner.post('/projects').send({ name: 'MeroJodi', code: 'MJ', startsOn: addDays(day, -4), endsOn: addDays(day, 3) })).body.data;
    const ids = [];
    for (let i = 1; i <= 10; i += 1) ids.push((await owner.post('/tasks').send({ title: `Task ${i}`, assigneeId: i % 2 ? sangam.id : yogesh.id, projectId: project.id })).body.data.id);
    // Two finished yesterday (made-up dates), one today, one blocked.
    await withTenant(tenantId, async (t) => {
      await app.Task.sequelize.query('UPDATE tasks SET created_at = :d WHERE project_id = :p', { replacements: { d: `${addDays(day, -4)}T05:00:00Z`, p: project.id }, transaction: t });
      await app.Task.update({ status: 'DONE', progress: 100, completedAt: new Date(`${addDays(day, -1)}T08:00:00Z`) }, { where: { id: [ids[0], ids[1]] }, transaction: t });
    });
    await owner.patch(`/tasks/${ids[2]}`).send({ status: 'DONE' });
    await owner.patch(`/tasks/${ids[4]}`).send({ status: 'BLOCKED', blockedReason: 'Waiting for the design' });
  });
  after(teardown);

  it('project health: progress, burn-down, speed and expected finish', async () => {
    const r = await owner.get(`/projects/${project.id}/health`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const h = r.body.data;
    assert.equal(h.total, 10); assert.equal(h.done, 3); assert.equal(h.remaining, 7); assert.equal(h.percent, 30);
    assert.equal(h.perDay, 0.6, '3 done over the last 5 working days');
    assert.equal(h.series[0].date, addDays(day, -4));
    assert.equal(h.series.find((s) => s.date === addDays(day, -2)).remaining, 10);
    assert.equal(h.series.find((s) => s.date === day).remaining, 7);
    assert.equal(h.series.at(-1).ideal, 0, 'ideal line reaches zero on the deadline');
    assert.equal(h.onTrack, false, '7 left at 0.6 a day cannot finish in 4 working days');
    assert.ok(h.projectedFinish > h.endsOn);
    assert.equal(h.needPerDay, 1.8);
  });

  it('team summary lists each person: today, finished yesterday, stuck', async () => {
    const s = (await owner.get('/tasks/team-summary')).body.data;
    const y = s.people.find((p) => p.employee.name === 'Yogesh GC');
    const sg = s.people.find((p) => p.employee.name === 'Sangam Devkota');
    assert.deepEqual(sg.doneYesterday.map((k) => k.key), ['MJ-1']);
    assert.deepEqual(y.doneYesterday.map((k) => k.key), ['MJ-2']);
    assert.deepEqual(sg.blocked.map((k) => k.key), ['MJ-5']);
    assert.equal(sg.current.key, 'MJ-7');
    assert.equal(y.current.key, 'MJ-4');
    assert.equal(s.projects[0].name, 'MeroJodi');
    const text = summaryText(s);
    assert.match(text, /MeroJodi: 30% done, 7 of 10 left, BEHIND/);
    assert.match(text, /STUCK: MJ-5 \(Waiting for the design\)/);
  });

  it('emails the summary once to managers before the day starts', async () => {
    assert.equal((await tenantManagerSummaries(tenantId, at('10:30'))).sent, 0);
    assert.equal((await tenantManagerSummaries(tenantId, at('10:46'))).sent, 1);
    assert.equal((await tenantManagerSummaries(tenantId, at('10:56'))).sent, 0);
    await new Promise((r) => setTimeout(r, 200));
    const mail = (await emails('notification.generic')).find((m) => m.data.title.startsWith('Team summary for'));
    assert.match(mail.data.body, /^1 project behind, 1 stuck task\./);
    assert.equal(mail.data.url, 'https://sumco.hrms.test/team-today');
  });
});
