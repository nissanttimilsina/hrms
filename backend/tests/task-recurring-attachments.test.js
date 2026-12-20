import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resetDatabase, teardown } from './helpers/context.js';
import { company } from './helpers/people.js';
import { matches, nextRun, upcoming, tenantRecurrences } from '../src/services/task-recurrence.js';
import { addDays, weekday, fromBS } from '../src/services/hr/calendar.js';

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

describe('Repeating schedules (pure rules)', () => {
  it('daily every 2 days, only on chosen weekdays', () => {
    const r = { frequency: 'DAILY', everyN: 1, weekdays: ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI'], startsOn: '2026-12-19' }; // a Saturday
    assert.equal(matches(r, '2026-12-19'), false);
    assert.equal(nextRun(r, '2026-12-19'), '2026-12-20');
    const r2 = { frequency: 'DAILY', everyN: 2, weekdays: [], startsOn: '2026-12-01' };
    assert.deepEqual(upcoming(r2, '2026-12-01', 3), ['2026-12-01', '2026-12-03', '2026-12-05']);
  });
  it('every 2 weeks on Monday and Thursday', () => {
    const r = { frequency: 'WEEKLY', everyN: 2, weekdays: ['MON', 'THU'], startsOn: '2026-12-07' }; // Monday
    assert.deepEqual(upcoming(r, '2026-12-07', 4), ['2026-12-07', '2026-12-10', '2026-12-21', '2026-12-24']);
  });
  it('monthly on the 31st falls back to the last day of short months (AD)', () => {
    const r = { frequency: 'MONTHLY', everyN: 1, monthDay: 31, monthCalendar: 'AD', startsOn: '2027-01-01' };
    assert.deepEqual(upcoming(r, '2027-01-01', 3), ['2027-01-31', '2027-02-28', '2027-03-31']);
  });
  it('monthly in Bikram Sambat: the 1st of every BS month', () => {
    const r = { frequency: 'MONTHLY', everyN: 1, monthDay: 1, monthCalendar: 'BS', startsOn: fromBS(2083, 8, 1) };
    const d = upcoming(r, r.startsOn, 3);
    assert.deepEqual(d, [fromBS(2083, 8, 1), fromBS(2083, 9, 1), fromBS(2083, 10, 1)]);
  });
  it('stops at the end date', () => {
    const r = { frequency: 'DAILY', everyN: 1, weekdays: [], startsOn: '2026-12-01', endsOn: '2026-12-02' };
    assert.deepEqual(upcoming(r, '2026-12-01', 5), ['2026-12-01', '2026-12-02']);
    assert.equal(nextRun(r, '2026-12-03'), null);
  });
});

describe('Repeating tasks, attachments and the calendar', () => {
  let C;
  before(async () => {
    await resetDatabase();
    C = await company('rec');
  });
  after(teardown);

  it('a manager creates a schedule starting today: today\'s task is created at once with its checklist', async () => {
    const r = await C.boss.post('/tasks/recurring').send({
      title: 'Daily sales call list', assigneeId: C.emp.staff.id, frequency: 'DAILY', startsOn: C.today, dueAfterDays: 0, checklist: ['Pull leads', 'Call 10 people'],
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.data.runs, 1);
    assert.equal(r.body.data.nextRunOn, addDays(C.today, 1));
    const list = await C.staff.get('/tasks?view=mine');
    const k = list.body.data.find((x) => x.title === 'Daily sales call list');
    assert.ok(k);
    assert.equal(k.dueOn, C.today);
    assert.equal(k.recurrenceId, r.body.data.id);
    const detail = await C.staff.get(`/tasks/${k.id}`);
    assert.deepEqual(detail.body.data.checklist.items?.map((i) => i.title) ?? detail.body.data.checklist.map((i) => i.title), ['Pull leads', 'Call 10 people']);
    assert.equal(detail.body.data.recurrence.frequency, 'DAILY');
  });

  it('the job is safe to run twice and only catches up the latest missed day', async () => {
    assert.equal(await tenantRecurrences(C.T.id, C.today), 0);
    // Three days later: one new task (for that day), not three.
    assert.equal(await tenantRecurrences(C.T.id, addDays(C.today, 3)), 1);
    const all = (await C.boss.get('/tasks?view=team&search=Daily sales')).body.data.filter((x) => x.title === 'Daily sales call list');
    assert.deepEqual(all.map((x) => x.dueOn).sort(), [C.today, addDays(C.today, 3)]);
  });

  it('employees cannot schedule tasks for others; managers outside their team are refused', async () => {
    const r = await C.staff.post('/tasks/recurring').send({ title: 'For boss', assigneeId: C.emp.boss.id, frequency: 'WEEKLY', startsOn: C.today });
    assert.equal(r.status, 403);
    const r2 = await C.boss.post('/tasks/recurring').send({ title: 'For hr', assigneeId: C.emp.hr.id, frequency: 'WEEKLY', startsOn: C.today });
    assert.equal(r2.status, 403);
  });

  it('weekly defaults to the start weekday; monthly needs a day; preview lists the next dates', async () => {
    const start = addDays(C.today, 2);
    const w = await C.boss.post('/tasks/recurring').send({ title: 'Weekly review', assigneeId: C.emp.other.id, frequency: 'WEEKLY', startsOn: start });
    assert.equal(w.status, 201);
    assert.deepEqual(w.body.data.weekdays, [weekday(start)]);
    assert.equal(w.body.data.runs, 0);
    assert.deepEqual(w.body.data.upcoming, [start, addDays(start, 7), addDays(start, 14)]);
    const m = await C.boss.post('/tasks/recurring').send({ title: 'Monthly', assigneeId: C.emp.other.id, frequency: 'MONTHLY', startsOn: C.today });
    assert.equal(m.status, 400);
    const p = await C.boss.post('/tasks/recurring/preview').send({ frequency: 'MONTHLY', monthDay: 1, monthCalendar: 'BS', startsOn: C.today });
    assert.equal(p.status, 200);
    assert.equal(p.body.data.dates.length, 5);
  });

  it('pause, resume and delete; the assignee sees the schedule but cannot change it', async () => {
    const rules = (await C.staff.get('/tasks/recurring')).body.data;
    const rule = rules.find((x) => x.title === 'Daily sales call list');
    assert.ok(rule);
    assert.equal((await C.staff.patch(`/tasks/recurring/${rule.id}`).send({ active: false })).status, 403);
    const paused = await C.boss.patch(`/tasks/recurring/${rule.id}`).send({ active: false });
    assert.equal(paused.status, 200);
    assert.equal(paused.body.data.nextRunOn, null);
    const daily = async () => (await C.boss.get('/tasks?view=team&search=Daily sales')).body.data.length;
    const before = await daily();
    await tenantRecurrences(C.T.id, addDays(C.today, 4)); // the weekly rule may run; the paused one must not
    assert.equal(await daily(), before);
    const resumed = await C.boss.patch(`/tasks/recurring/${rule.id}`).send({ active: true });
    assert.ok(resumed.body.data.nextRunOn >= C.today);
    assert.equal((await C.boss.delete(`/tasks/recurring/${rule.id}`)).status, 200);
    assert.ok(!(await C.boss.get('/tasks/recurring')).body.data.some((x) => x.id === rule.id));
  });

  it('calendar: tasks by due date range, and upcoming schedule dates', async () => {
    const r = await C.boss.get(`/tasks?view=team&dueFrom=${C.today}&dueTo=${addDays(C.today, 30)}`);
    assert.equal(r.status, 200);
    assert.ok(r.body.data.every((k) => k.dueOn >= C.today && k.dueOn <= addDays(C.today, 30)));
    const o = await C.boss.get(`/tasks/recurring/occurrences?from=${C.today}&to=${addDays(C.today, 30)}`);
    assert.equal(o.status, 200);
    assert.ok(o.body.data.some((x) => x.title === 'Weekly review'));
    assert.equal((await C.boss.get(`/tasks/recurring/occurrences?from=${C.today}&to=${addDays(C.today, 90)}`)).status, 400);
  });

  it('attachments: upload, download, type check, and who may remove', async () => {
    const k = (await C.boss.post('/tasks').send({ title: 'Design review', assigneeId: C.emp.staff.id })).body.data;
    const up = await C.staff.post(`/tasks/${k.id}/attachments`).attach('file', PDF, { filename: 'brief.pdf', contentType: 'application/pdf' });
    assert.equal(up.status, 201, JSON.stringify(up.body));
    assert.equal(up.body.data[0].filename, 'brief.pdf');
    const img = await C.boss.post(`/tasks/${k.id}/attachments`).attach('file', PNG, { filename: 'shot.png', contentType: 'image/png' });
    assert.equal(img.body.data.length, 2);
    const csv = await C.boss.post(`/tasks/${k.id}/attachments`).attach('file', Buffer.from('a,b\n1,2\n'), { filename: 'data.csv', contentType: 'text/csv' });
    assert.equal(csv.status, 201);
    const exe = await C.boss.post(`/tasks/${k.id}/attachments`).attach('file', Buffer.from('MZ\x90\x00binary\x00'), { filename: 'run.exe', contentType: 'application/octet-stream' });
    assert.equal(exe.status, 400);
    // Disguised as text but holds binary.
    const fake = await C.boss.post(`/tasks/${k.id}/attachments`).attach('file', Buffer.from([0x41, 0, 0x42]), { filename: 'notes.txt', contentType: 'text/plain' });
    assert.equal(fake.status, 400);

    const dl = await C.staff.get(`/tasks/${k.id}/attachments/${up.body.data[0].id}`);
    assert.equal(dl.status, 200);
    assert.match(dl.headers['content-disposition'], /attachment/);
    assert.equal(dl.headers['x-content-type-options'], 'nosniff');
    // Someone who cannot see the task cannot fetch its files.
    assert.equal((await C.other.get(`/tasks/${k.id}/attachments/${up.body.data[0].id}`)).status, 404);

    const detail = await C.staff.get(`/tasks/${k.id}`);
    assert.equal(detail.body.data.attachments.length, 3);
    assert.ok(detail.body.data.activity.some((a) => a.kind === 'ATTACHMENT'));
    // The assignee cannot remove the manager's file; the manager can remove anything.
    const bossFile = img.body.data.find((f) => f.filename === 'shot.png');
    assert.equal((await C.staff.delete(`/tasks/${k.id}/attachments/${bossFile.id}`)).status, 403);
    const del = await C.boss.delete(`/tasks/${k.id}/attachments/${up.body.data[0].id}`);
    assert.equal(del.status, 200);
    assert.equal(del.body.data.length, 2);
  });
});
