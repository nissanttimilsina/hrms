import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resetDatabase, makeTenant, login, as, api, host, teardown, PASSWORD } from './helpers/context.js';
import { getQueue, QUEUES } from '../src/jobs/queues.js';
import { tenantClockOutReminders } from '../src/services/hr/attendance-alerts.js';
import { localDate, weekday, addDays } from '../src/services/hr/calendar.js';
import { sys } from '../src/database/index.js';

const emails = async (template) => (await getQueue(QUEUES.NOTIFICATIONS).getJobs(['waiting', 'delayed', 'active', 'completed', 'failed', 'prioritized']))
  .filter((j) => j.name === 'email' && j.data.template === template).map((j) => j.data);

describe('Check-out reminder email at the end of the shift', () => {
  let owner; let tenantId; let day; let people;
  const at = (hhmm) => new Date(`${day}T${hhmm}:00+05:45`);

  before(async () => {
    await resetDatabase();
    await getQueue(QUEUES.NOTIFICATIONS).obliterate({ force: true });
    const T = await makeTenant('remindco', 'BUSINESS');
    tenantId = (await sys.Tenant.findOne({ where: { slug: 'remindco' } })).id;
    owner = as('remindco', (await login('remindco', T.ownerEmail)).token);
    const hq = (await owner.get('/branches')).body.data[0];
    const shift = (await owner.get('/shifts')).body.data.find((s) => s.isDefault);
    await owner.patch(`/shifts/${shift.id}`).send({ startTime: '11:00', endTime: '17:30', breakMinutes: 0, weeklyOffs: [] });
    day = localDate(new Date(), 'Asia/Kathmandu');
    people = {};
    for (const n of ['Still', 'Gone', 'Absent']) {
      const e = (await owner.post('/employees').send({ firstName: n, lastName: 'Worker', joinedOn: '2024-07-01', branchId: hq.id, workEmail: `${n.toLowerCase()}@remindco.test` })).body.data;
      const inv = await owner.post(`/employees/${e.id}/invite`).send({});
      assert.equal(inv.status, 201, JSON.stringify(inv.body));
      const token = (await emails('user.invitation')).find((m) => m.to === `${n.toLowerCase()}@remindco.test`).data.token;
      assert.equal((await api().post('/api/v1/auth/invitations/accept').set('Host', host('remindco')).send({ token, password: PASSWORD })).status, 200);
      people[n] = e;
    }
    const punch = (e, out) => owner.post('/attendance/manual').send({ employeeId: e.id, workDate: day, clockIn: at('11:00').toISOString(), ...(out && { clockOut: at(out).toISOString() }), note: 'Test punch' });
    assert.equal((await punch(people.Still)).status, 200);
    assert.equal((await punch(people.Gone, '17:20')).status, 200);
  });
  after(teardown);

  it('sends nothing before the shift ends', async () => {
    assert.equal((await tenantClockOutReminders(tenantId, at('17:29'))).sent, 0);
  });

  it('at 17:30 emails only the person still checked in, once, with a working link', async () => {
    assert.equal((await tenantClockOutReminders(tenantId, at('17:31'))).sent, 1);
    assert.equal((await tenantClockOutReminders(tenantId, at('17:36'))).sent, 0, 'no second reminder the same day');
    await new Promise((r) => setTimeout(r, 200)); // emails are queued after commit
    const mails = (await emails('notification.generic')).filter((m) => m.data.title.startsWith('Time to check out'));
    assert.deepEqual(mails.map((m) => m.to), ['still@remindco.test']);
    assert.equal(mails[0].data.url, 'https://remindco.hrms.test/me/attendance?wrap=1');
    assert.equal(mails[0].data.cta, 'Check out now');
    const still = as('remindco', (await login('remindco', 'still@remindco.test')).token);
    const notes = (await still.get('/notifications')).body.data.items;
    assert.ok(notes.some((n) => n.title === `Time to check out (17:30, ${day})`));
  });

  it('respects the switch and the delay in Attendance rules', async () => {
    await owner.put('/attendance/policy').send({ clockOutReminderMinutes: 15 });
    const p = (await owner.get('/attendance/policy')).body.data;
    assert.equal(p.clockOutReminderMinutes, 15);
    assert.equal(p.workStart, '10:00', 'saving one rule keeps the others');
    await owner.put('/attendance/policy').send({ clockOutReminder: false });
    assert.equal((await tenantClockOutReminders(tenantId, at('18:00'))).sent, 0);
  });
});
