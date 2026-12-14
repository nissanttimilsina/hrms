import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resetDatabase, makeTenant, login, as, teardown } from './helpers/context.js';
import { fromBS, bsMonthRange, eachDate, weekday, fiscalYear } from '../src/services/hr/calendar.js';

// A whole Nepali month with an 11:00-17:30 office (no break, Saturday and Sunday off):
// weekly offs must never be absences or leave, half-day and full-day leave must be counted
// separately, and payroll must use exactly the same figures.
describe('Monthly attendance summary and payroll agree', () => {
  let owner; let emp; let month; let period;
  const Y = 2083; const M = 6; // Kartik 2083, fully in the past
  const day = (n) => fromBS(Y, M, n);

  before(async () => {
    await resetDatabase();
    const T = await makeTenant('officeco', 'BUSINESS');
    owner = as('officeco', (await login('officeco', T.ownerEmail)).token);
    const hq = (await owner.get('/branches')).body.data[0];
    emp = (await owner.post('/employees').send({ firstName: 'Sangam', lastName: 'Test', joinedOn: '2024-07-01', branchId: hq.id })).body.data;
    const shift = (await owner.get('/shifts')).body.data.find((s) => s.isDefault);
    let r = await owner.patch(`/shifts/${shift.id}`).send({ startTime: '11:00', endTime: '17:30', breakMinutes: 0, weeklyOffs: ['SAT', 'SUN'] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await owner.put('/attendance/policy').send({ workStart: '11:00', workEnd: '17:30', breakMinutes: 0, weeklyOffs: ['SAT', 'SUN'], halfDayMinutes: 195, deductAbsences: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    month = bsMonthRange(Y, M);
    period = `${Y}-${String(M + 1).padStart(2, '0')}`;
  });
  after(teardown);

  it('counts present, half-day leave, full-day leave, absences, holidays and weekly offs', async () => {
    const home = (await owner.get('/leave/types')).body.data.find((x) => x.code === 'HOME');
    await owner.post('/leave/adjustments').send({ employeeId: emp.id, leaveTypeId: home.id, days: 10, note: 'Opening balance', year: fiscalYear(month.start) });
    const working = [...eachDate(month.start, month.end)].filter((d) => !['SAT', 'SUN'].includes(weekday(d)));
    const weekends = [...eachDate(month.start, month.end)].length - working.length;
    const [halfWorked, halfMissing, fullLeave, absent] = working.slice(2, 6);
    const leave = async (d, halfDay) => {
      const r = await owner.post('/leave/requests').send({ employeeId: emp.id, leaveTypeId: home.id, startDate: d, endDate: d, ...(halfDay && { halfDay }) });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.equal(Number(r.body.data.days), halfDay ? 0.5 : 1);
      assert.equal((await owner.post(`/leave/requests/${r.body.data.id}/approve`).send({})).status, 200);
    };
    await leave(halfWorked, 'SECOND_HALF');
    await leave(halfMissing, 'SECOND_HALF');
    await leave(fullLeave);
    // A Saturday-to-Sunday leave has no working days, so it is refused rather than counted.
    const sat = [...eachDate(month.start, month.end)].find((d) => weekday(d) === 'SAT');
    assert.equal((await owner.post('/leave/requests').send({ employeeId: emp.id, leaveTypeId: home.id, startDate: sat, endDate: sat })).status, 400);

    for (const d of working) {
      if ([halfMissing, fullLeave, absent].includes(d)) continue;
      const out = d === halfWorked ? '14:15' : '17:30';
      const r = await owner.post('/attendance/manual').send({ employeeId: emp.id, workDate: d, clockIn: new Date(`${d}T11:00:00+05:45`).toISOString(), clockOut: new Date(`${d}T${out}:00+05:45`).toISOString(), note: 'Office day' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
    const s = (await owner.get(`/attendance/summary?from=${month.start}&to=${month.end}`)).body.data[0];
    assert.equal(s.workingDays, working.length);
    assert.equal(s.weeklyOffs, weekends, 'every Saturday and Sunday is a weekly off');
    assert.equal(s.halfDayLeave, 2);
    assert.equal(s.fullDayLeave, 1);
    assert.equal(s.paidLeave, 2);
    assert.equal(s.absent, 1.5, 'one day with no record + the unworked half of a half-day leave; never a weekend');
    assert.equal(s.present, working.length - 4 + 0.5);
    assert.equal(s.late, 0);
    assert.equal(s.halfDay, 0);
    assert.equal(s.present + s.paidLeave + s.unpaidLeave + s.absent, s.workingDays, 'every working day is accounted for exactly once');

    // Payroll: same figures; weekends and paid leave are not deducted, absences are (policy on).
    await owner.post('/payroll/salaries').send({ employeeId: emp.id, effectiveFrom: '2024-07-16', basic: 50000, components: [] });
    const run = await owner.post('/payroll/runs').send({ period });
    assert.equal(run.status, 201, JSON.stringify(run.body));
    const calc = await owner.post(`/payroll/runs/${run.body.data.id}/calculate`);
    assert.equal(calc.status, 200, JSON.stringify(calc.body));
    const item = (await owner.get(`/payroll/runs/${run.body.data.id}`)).body.data.items[0];
    assert.equal(item.attendance.present, s.present);
    assert.equal(item.attendance.absent, s.absent);
    assert.equal(item.attendance.weeklyOffs, weekends);
    const b = item.taxDetail.unpaidBreakdown;
    assert.equal(b.absences, 1.5);
    assert.equal(b.unpaidLeave, 0);
    assert.equal(item.taxDetail.paidDays, item.attendance.calendarDays - 1.5);
  });
});

