import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resetDatabase, teardown, db } from './helpers/context.js';
import { company } from './helpers/people.js';
import { addDays } from '../src/services/hr/calendar.js';
import { tenantHrReminders, dueNudge } from '../src/services/hr/reminders.js';
import { nepalMobile, sendSms, deliverSms, smsText } from '../src/services/sms.service.js';
import { getQueue, QUEUES } from '../src/jobs/queues.js';

const ALL = ['engagement', 'kpi_appraisal', 'leave', 'expenses', 'workflows'];
const sql = (tenantId, q) => db.withTenant(tenantId, (t) => db.appDb.query(q, { transaction: t }));
const titles = async (C, who) => (await C[who].get('/notifications')).body.data.items.map((n) => n.title);

function fakeGateway(reply) {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, body: Object.fromEntries(new URLSearchParams(init.body.toString())) }); return { ok: reply.status === 200, status: reply.status, json: async () => reply.json }; };
  return { calls, fetchImpl };
}

describe('Reminders and SMS', () => {
  let C;
  before(async () => { await resetDatabase(); C = await company('remindco'); });
  after(teardown);

  describe('SMS helpers', () => {
    it('reads Nepali mobile numbers in the usual ways and refuses others', () => {
      assert.equal(nepalMobile('9841234567'), '9841234567');
      assert.equal(nepalMobile('+977-984-1234567'), '9841234567');
      assert.equal(nepalMobile('977 9761234567'), '9761234567');
      assert.equal(nepalMobile('01-4412345'), null);
      assert.equal(nepalMobile('+1 415 555 0100'), null);
      assert.ok(smsText('A'.repeat(200), 'B'.repeat(200)).length <= 300);
    });

    it('sends through Sparrow and Aakash and reports their errors', async () => {
      let g = fakeGateway({ status: 200, json: { count: 1, response_code: 200, response: '1 mesages has been queued for delivery' } });
      let r = await sendSms({ provider: 'SPARROW', token: 'tok-123456', sender: 'Lishnu', to: ['+9779841234567'], text: 'Hi', fetchImpl: g.fetchImpl });
      assert.deepEqual(r, { ok: true, sent: 1 });
      assert.equal(g.calls[0].url, 'https://api.sparrowsms.com/v2/sms/');
      assert.deepEqual(g.calls[0].body, { token: 'tok-123456', from: 'Lishnu', to: '9841234567', text: 'Hi' });
      g = fakeGateway({ status: 200, json: { error: false, message: '1 messages queued', data: { valid: [{ mobile: '9841234567', status: 'queued' }], invalid: [] } } });
      r = await sendSms({ provider: 'AAKASH', token: 'tok-123456', to: ['9841234567'], text: 'Hi', fetchImpl: g.fetchImpl });
      assert.deepEqual(r, { ok: true, sent: 1 });
      assert.deepEqual(g.calls[0].body, { auth_token: 'tok-123456', to: '9841234567', text: 'Hi' });
      g = fakeGateway({ status: 200, json: { error: true, message: 'Not enough balance.', data: [] } });
      r = await sendSms({ provider: 'AAKASH', token: 'tok-123456', to: ['9841234567'], text: 'Hi', fetchImpl: g.fetchImpl });
      assert.equal(r.ok, false);
      assert.equal(r.error, 'Not enough balance.');
      r = await sendSms({ provider: 'AAKASH', token: 'tok-123456', to: ['014412345'], text: 'Hi', fetchImpl: g.fetchImpl });
      assert.equal(r.error, 'No valid Nepali mobile number');
    });
  });

  describe('SMS settings', () => {
    it('only settings admins change SMS; the token is never returned', async () => {
      assert.equal((await C.staff.put('/sms').send({ provider: 'SPARROW', token: 'secret-token-abcd' })).status, 403);
      let r = await C.owner.put('/sms').send({ provider: 'SPARROW', sender: 'Lishnu' });
      assert.equal(r.status, 400, 'a token is needed when choosing a provider');
      r = await C.owner.put('/sms').send({ provider: 'SPARROW', sender: 'Lishnu', token: 'secret-token-abcd', events: { reminders: true, leave: true } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const got = (await C.owner.get('/sms')).body.data;
      assert.equal(got.provider, 'SPARROW');
      assert.equal(got.tokenSet, true);
      assert.equal(got.tokenHint, 'abcd');
      assert.ok(!JSON.stringify(got).includes('secret-token'));
      const [row] = await db.systemDb.query("SELECT value FROM tenant_settings WHERE key = 'sms.config' AND tenant_id = :id", { replacements: { id: C.T.id }, type: 'SELECT' });
      assert.ok(!JSON.stringify(row.value).includes('secret-token'), 'stored encrypted');
      r = await C.owner.put('/sms').send({ provider: 'SPARROW', sender: 'Lishnu2' });
      assert.equal(r.status, 200, 'the saved token is kept when only the sender changes');
      assert.equal(r.body.data.tokenHint, 'abcd');
      assert.equal((await C.owner.post('/sms/test').send({ phone: '12345' })).status, 400);
    });

    it('the worker texts linked employees, only for the kinds switched on', async () => {
      await sql(C.T.id, `UPDATE employees SET phone = '+977 9841000001' WHERE id = '${C.emp.staff.id}'`);
      const staffUser = (await C.staff.get('/auth/me')).body.data.user.id;
      let g = fakeGateway({ status: 200, json: { count: 1, response_code: 200 } });
      let r = await deliverSms({ tenantId: C.T.id, userIds: [staffUser], text: 'Leave approved', event: 'leave' }, { fetchImpl: g.fetchImpl });
      assert.equal(r.ok, true);
      assert.equal(g.calls[0].body.to, '9841000001');
      assert.equal(g.calls[0].body.from, 'Lishnu2');
      await C.owner.put('/sms').send({ provider: 'SPARROW', events: { reminders: true, leave: false } });
      g = fakeGateway({ status: 200, json: { count: 1, response_code: 200 } });
      r = await deliverSms({ tenantId: C.T.id, userIds: [staffUser], text: 'Leave approved', event: 'leave' }, { fetchImpl: g.fetchImpl });
      assert.equal(r.skipped, true);
      assert.equal(g.calls.length, 0);
    });
  });

  describe('daily reminders', () => {
    it('due-date nudges: 3 days, 1 day, the day, then every 3 days late', () => {
      const d = '2026-12-20';
      assert.equal(dueNudge(d, addDays(d, -3)), 'is due in 3 days');
      assert.equal(dueNudge(d, addDays(d, -2)), null);
      assert.equal(dueNudge(d, addDays(d, -1)), 'is due tomorrow');
      assert.equal(dueNudge(d, d), 'is due today');
      assert.equal(dueNudge(d, addDays(d, 1)), `was due on ${d}`);
      assert.equal(dueNudge(d, addDays(d, 2)), null);
      assert.equal(dueNudge(d, addDays(d, 4)), `was due on ${d}`);
      assert.equal(dueNudge(d, addDays(d, 16)), null);
    });

    it('reminds people who have not answered a survey that closes in 2 days, once', async () => {
      const tpl = (await C.hr.get('/engagement/survey-templates')).body.data.find((x) => x.key === 'pulse');
      let r = await C.hr.post('/engagement/surveys').send({ title: 'Pulse check', questions: tpl.questions, closesOn: addDays(C.today, 2), minGroup: 1 });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      const s = r.body.data;
      assert.equal((await C.hr.post(`/engagement/surveys/${s.id}/open`).send({})).status, 200);
      const [enps, q1, q2, q3, txt] = (await C.other.get(`/engagement/surveys/${s.id}`)).body.data.questions;
      const answers = { [enps.id]: 9, [q1.id]: 4, [q2.id]: 4, [q3.id]: 4, [txt.id]: 'ok' };
      const ans = await C.other.post(`/engagement/surveys/${s.id}/respond`).send({ answers });
      assert.equal(ans.status, 201, JSON.stringify(ans.body));
      const out = await tenantHrReminders(C.T.id, C.today, ALL);
      assert.ok(out.surveys >= 1);
      assert.ok((await titles(C, 'staff')).includes('Survey closes in 2 days: Pulse check'));
      assert.ok(!(await titles(C, 'other')).includes('Survey closes in 2 days: Pulse check'), 'people who answered are left alone');
      const again = await tenantHrReminders(C.T.id, C.today, ALL);
      assert.equal(again.surveys, 0, 'not twice on the same day');
    });

    it('reminds self reviews due and the manager when the self review is late', async () => {
      let r = await C.hr.post('/appraisals/cycles').send({ name: 'Half year', periodStart: C.fy.start, periodEnd: C.fy.end, selfReviewDue: addDays(C.today, 3), managerReviewDue: addDays(C.today, 7) });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      const cycle = r.body.data;
      assert.equal((await C.hr.post(`/appraisals/cycles/${cycle.id}/launch`).send({ employeeIds: [C.emp.staff.id] })).status, 200);
      await tenantHrReminders(C.T.id, C.today, ALL);
      assert.ok((await titles(C, 'staff')).includes('Half year: your self review is due in 3 days'));
      // 4 days later the self review is late and the manager review is due in 3 days
      await tenantHrReminders(C.T.id, addDays(C.today, 4), ALL);
      assert.ok((await titles(C, 'boss')).includes('Half year: 1 manager review is due in 3 days'));
    });

    it('sends approvers one daily summary of what has waited more than a day', async () => {
      const type = (await C.staff.get('/leave/types')).body.data.find((x) => x.code === 'SICK') ?? (await C.staff.get('/leave/types')).body.data[0];
      let day = addDays(C.today, 10);
      for (let i = 0; i < 7 && [5, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay()); i += 1) day = addDays(day, 1);
      const r = await C.staff.post('/leave/requests').send({ leaveTypeId: type.id, startDate: day, endDate: day, reason: 'Check-up' });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      let out = await tenantHrReminders(C.T.id, C.today, ALL);
      assert.equal(out.approvals, 0, 'a fresh request does not need a nudge yet');
      await sql(C.T.id, "UPDATE leave_requests SET created_at = now() - interval '2 days'");
      out = await tenantHrReminders(C.T.id, C.today, ALL);
      assert.equal(out.approvals, 1);
      assert.ok((await titles(C, 'boss')).includes('1 item waiting for your approval'));
    });

    it('companies can switch reminders off; SMS goes on the queue without the phone', async () => {
      const q = getQueue(QUEUES.NOTIFICATIONS);
      const jobs = (await q.getJobs(['waiting', 'delayed'])).filter((j) => j.name === 'sms' && j.data.tenantId === C.T.id);
      assert.ok(jobs.length >= 1, 'reminders queue an SMS');
      assert.ok(jobs.every((j) => !JSON.stringify(j.data).includes('9841000001') && j.data.event === 'reminders'));
      assert.equal((await C.staff.put('/settings/reminders').send({ value: { surveys: false, reviews: false, approvals: false } })).status, 403);
      assert.equal((await C.owner.put('/settings/reminders').send({ value: { surveys: false, reviews: false, approvals: false } })).status, 200);
      const out = await tenantHrReminders(C.T.id, addDays(C.today, 2), ALL);
      assert.deepEqual(out, { surveys: 0, reviews: 0, approvals: 0 });
    });
  });
});
