import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resetDatabase, makeTenant, login, as, teardown } from './helpers/context.js';
import { localDate } from '../src/services/hr/calendar.js';

// Regression: punches made before the office hours changed kept the old "late" verdict
// (11:05 against a 10:00 start = 65 min late) even after the shift moved to 11:00.
describe('Changing the shift re-judges today\'s punches', () => {
  let owner; let emp; let shift;
  before(async () => {
    await resetDatabase();
    const T = await makeTenant('shiftco', 'BUSINESS');
    owner = as('shiftco', (await login('shiftco', T.ownerEmail)).token);
    const hq = (await owner.get('/branches')).body.data[0];
    emp = (await owner.post('/employees').send({ firstName: 'Yogesh', lastName: 'Test', joinedOn: '2024-07-01', branchId: hq.id })).body.data;
    shift = (await owner.get('/shifts')).body.data.find((s) => s.isDefault);
    await owner.patch(`/shifts/${shift.id}`).send({ startTime: '10:00', endTime: '17:00', graceMinutes: 10, weeklyOffs: [] });
  });
  after(teardown);

  it('an 11:05 check-in is late at 10:00 and on time once the shift starts at 11:00', async () => {
    const today = localDate(new Date(), 'Asia/Kathmandu');
    const r = await owner.post('/attendance/manual').send({ employeeId: emp.id, workDate: today, clockIn: new Date(`${today}T11:05:00+05:45`).toISOString(), note: 'Morning punch' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const row = async () => (await owner.get(`/attendance/daily?date=${today}`)).body.data.rows.find((x) => x.employee.id === emp.id).record;
    assert.equal((await row()).status, 'LATE');
    assert.equal((await row()).lateMinutes, 65);
    await owner.patch(`/shifts/${shift.id}`).send({ startTime: '11:00', endTime: '17:30', breakMinutes: 0 });
    const after = (await owner.get('/shifts')).body.data.find((s) => s.id === shift.id);
    assert.equal(after.isDefault, true, 'a partial edit keeps the shift as the default');
    assert.deepEqual(after.weeklyOffs, [], 'and keeps its weekly offs');
    assert.equal(after.graceMinutes, 10);
    assert.equal((await row()).status, 'PRESENT');
    assert.equal((await row()).lateMinutes, 0);
  });

  it('editing one field of an employee keeps their status and employment type', async () => {
    let r = await owner.patch(`/employees/${emp.id}`).send({ status: 'PROBATION', employmentType: 'CONTRACT' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await owner.patch(`/employees/${emp.id}`).send({ lastName: 'Renamed' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const e = (await owner.get(`/employees/${emp.id}`)).body.data;
    assert.equal(e.lastName, 'Renamed');
    assert.equal(e.status, 'PROBATION');
    assert.equal(e.employmentType, 'CONTRACT');
  });
});
