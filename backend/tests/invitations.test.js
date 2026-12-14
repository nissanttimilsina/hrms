import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resetDatabase, makeTenant, login, as, api, host, teardown, PASSWORD } from './helpers/context.js';
import { getQueue, QUEUES } from '../src/jobs/queues.js';

const lastInvite = async (to) => {
  const jobs = await getQueue(QUEUES.NOTIFICATIONS).getJobs(['waiting', 'delayed', 'active', 'completed', 'failed', 'prioritized']);
  const mine = jobs.filter((j) => j.name === 'email' && j.data.to === to && j.data.template === 'user.invitation');
  mine.sort((a, b) => b.timestamp - a.timestamp);
  return mine[0]?.data.data;
};
const accept = (slug, token) => api().post('/api/v1/auth/invitations/accept').set('Host', host(slug)).send({ token, password: PASSWORD });

describe('Login invitations', () => {
  let owner; let empId; let userId;
  before(async () => {
    await resetDatabase();
    await getQueue(QUEUES.NOTIFICATIONS).obliterate({ force: true });
    const T = await makeTenant('inviteco', 'BASIC');
    owner = as('inviteco', (await login('inviteco', T.ownerEmail)).token);
    const hq = (await owner.get('/branches')).body.data[0];
    empId = (await owner.post('/employees').send({ firstName: 'Sangam', lastName: 'Test', joinedOn: '2024-07-01', branchId: hq.id, workEmail: 'sangam@inviteco.test' })).body.data.id;
  });
  after(teardown);

  it('the Users & roles invite carries a working workspace link', async () => {
    const roles = (await owner.get('/roles')).body.data;
    const r = await owner.post('/users/invitations').send({ email: 'helper@inviteco.test', fullName: 'Helper Person', roleId: roles.find((x) => x.key === 'employee').id });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const mail = await lastInvite('helper@inviteco.test');
    assert.equal(mail.workspaceUrl, 'https://inviteco.hrms.test');
    assert.ok(!String(mail.workspaceUrl).includes('undefined'));
  });

  it('resends an invitation: the old link stops working, the new one signs them up', async () => {
    let r = await owner.post(`/employees/${empId}/invite`).send({});
    assert.equal(r.status, 201, JSON.stringify(r.body));
    userId = r.body.data.userId;
    const first = await lastInvite('sangam@inviteco.test');

    r = await owner.post(`/users/${userId}/invitation/resend`).send({});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.email, 'sangam@inviteco.test');
    const second = await lastInvite('sangam@inviteco.test');
    assert.notEqual(second.token, first.token);
    assert.ok(second.workspaceUrl.startsWith('https://inviteco.'));

    assert.equal((await accept('inviteco', first.token)).status, 400);
    r = await accept('inviteco', second.token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await login('inviteco', 'sangam@inviteco.test');
  });

  it('refuses to resend once the login is set up, and to people without permission', async () => {
    let r = await owner.post(`/users/${userId}/invitation/resend`).send({});
    assert.equal(r.status, 409);
    const sangam = as('inviteco', (await login('inviteco', 'sangam@inviteco.test')).token);
    r = await sangam.post(`/users/${userId}/invitation/resend`).send({});
    assert.equal(r.status, 403);
  });
});
