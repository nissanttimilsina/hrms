import './helpers/env.js';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

// The connector only answers on the production company host.
process.env.ROOT_DOMAIN = 'hrms.lishnutech.com';
process.env.MEROJODI_MCP_ENABLED = 'true';
process.env.HRMS_WORK_MCP_ENABLED = 'true';
const { api, db, makeTenant, resetDatabase, teardown, PASSWORD } = await import('./helpers/context.js');
const { redis } = await import('../src/services/redis.js');

const HOST = 'lishnu.hrms.lishnutech.com';
const origin = `https://${HOST}`;
const root = '/api/v1/auth/mcp';
const redirect_uri = 'https://claude.ai/api/mcp/auth_callback';
const code_verifier = 'v'.repeat(64);
const client = {};

const post = (path, body, headers = {}) => api().post(path).set({ Host: HOST, ...headers }).send(body);
const form = (path, body, headers = {}) => api().post(path).set({ Host: HOST, ...headers }).type('form').send(body);
const call = (token, method = 'tools/list', params = {}) =>
  post('/api/v1/mcp', { jsonrpc: '2.0', id: 1, method, params }, { Authorization: `Bearer ${token}` });
const refresh = (refresh_token) =>
  form(`${root}/token`, { grant_type: 'refresh_token', client_id: client.id, refresh_token });

async function signIn() {
  const res = await post('/api/v1/auth/login', { email: 'owner@lishnu.test', password: PASSWORD });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { accessToken: res.body.data.accessToken, cookie: res.headers['set-cookie'].find((c) => c.startsWith('hrms_rt=')).split(';')[0] };
}

async function connect() {
  const login = await signIn();
  const page = await api().get(`${root}/authorize`).set('Host', HOST).query({
    client_id: client.id, redirect_uri, response_type: 'code', state: 's', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(code_verifier).digest('base64url'),
  });
  assert.equal(page.status, 200);
  const consent = page.headers['set-cookie'].find((c) => c.startsWith('mcp_consent=')).split(';')[0];
  const ticket = page.text.match(/name="ticket" value="([^"]+)"/)[1];
  const back = await form(`${root}/authorize`, { ticket, decision: 'manage' }, { Origin: origin, Cookie: `${consent}; ${login.cookie}` });
  assert.equal(back.status, 303, back.text);
  const code = new URL(back.headers.location).searchParams.get('code');
  const token = await form(`${root}/token`, { grant_type: 'authorization_code', client_id: client.id, code, code_verifier, redirect_uri });
  assert.equal(token.status, 200);
  return { ...login, ...token.body };
}

before(async () => {
  await resetDatabase();
  client.tenant = await makeTenant('lishnu');
  client.id = (await post(`${root}/register`, { redirect_uris: [redirect_uri] })).body.client_id;
});
after(teardown);

test('a signed-in connection works and survives a token refresh', async () => {
  const c = await connect();
  const list = await call(c.access_token);
  assert.equal(list.status, 200);
  assert.equal(list.body.result.tools.length, 18);
  const names = list.body.result.tools.map((k) => k.name);
  assert.ok(names.includes('employee_report') && names.includes('save_employee_report'));
  const next = await refresh(c.refresh_token);
  assert.equal(next.status, 200);
  assert.equal((await call(next.body.access_token)).status, 200);
});

const headers = (c) => ({ Authorization: `Bearer ${c.accessToken}`, Cookie: c.cookie, 'X-Requested-With': 'XMLHttpRequest' });
const connectorOf = async (c) => (await api().get('/api/v1/auth/sessions').set({ Host: HOST, ...headers(c) })).body.data
  .filter((s) => s.userAgent === 'Claude connector').sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];

async function assertEnded(c) {
  for (const method of ['initialize', 'tools/list']) {
    const res = await call(c.access_token, method);
    assert.equal(res.status, 401);
    assert.match(res.headers['www-authenticate'], /error="invalid_token".*resource_metadata=/);
  }
  const again = await refresh(c.refresh_token);
  assert.equal(again.status, 400);
  assert.equal(again.body.error, 'invalid_grant');
}

test('signing out of the browser keeps the connector connected', async () => {
  const c = await connect();
  assert.equal((await post('/api/v1/auth/logout', {}, headers(c))).status, 200);
  assert.equal((await call(c.access_token)).status, 200);
  assert.equal((await refresh(c.refresh_token)).status, 200);
});

test('signing out of the connector under Account security ends it', async () => {
  const c = await connect();
  const s = await connectorOf(c);
  const days = (new Date((await db.sys.AuthSession.findOne({ where: { familyId: s.familyId } })).expiresAt) - Date.now()) / 86_400_000;
  assert.ok(days > 6.9 && days <= 7);
  const out = await api().delete(`/api/v1/auth/sessions/${s.familyId}`).set({ Host: HOST, ...headers(c) });
  assert.equal(out.status, 200);
  await assertEnded(c);
});

test('signing out everywhere ends the connector', async () => {
  const c = await connect();
  assert.equal((await post('/api/v1/auth/logout-all', {}, headers(c))).status, 200);
  await assertEnded(c);
});

test('an expired sign-in answers 401', async () => {
  const c = await connect();
  await db.sys.AuthSession.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { tenantId: client.tenant.id, revokedAt: null } });
  assert.equal((await call(c.access_token)).status, 401);
  assert.equal((await refresh(c.refresh_token)).status, 400);
});

test('a deactivated account answers 401', async (t) => {
  const c = await connect();
  const where = { tenantId: client.tenant.id, email: 'owner@lishnu.test' };
  t.after(() => db.sys.User.update({ status: 'ACTIVE' }, { where }));
  await db.sys.User.update({ status: 'DISABLED' }, { where });
  assert.equal((await call(c.access_token)).status, 401);
  assert.equal((await refresh(c.refresh_token)).status, 400);
});

test('missing permission answers 403 and keeps the connection', async (t) => {
  const c = await connect();
  const user = await db.sys.User.findOne({ where: { tenantId: client.tenant.id, email: 'owner@lishnu.test' } });
  const roles = await db.sys.UserRole.findAll({ where: { userId: user.id }, raw: true });
  t.after(() => db.sys.UserRole.bulkCreate(roles));
  await db.sys.UserRole.destroy({ where: { userId: user.id } });
  const res = await call(c.access_token);
  assert.equal(res.status, 403);
  assert.equal(res.body.error, 'access_denied');
  assert.equal((await refresh(c.refresh_token)).status, 200);
});

test('a server fault stays 503 and does not spend the refresh token', async (t) => {
  const c = await connect();
  const original = db.sys.AuthSession.findOne;
  db.sys.AuthSession.findOne = async () => { throw Error('database down'); };
  t.after(() => { db.sys.AuthSession.findOne = original; });
  assert.equal((await call(c.access_token)).status, 503);
  assert.equal((await refresh(c.refresh_token)).status, 503);
  db.sys.AuthSession.findOne = original;
  assert.equal((await refresh(c.refresh_token)).status, 200);
});

test('an administrator files a report for an employee through the connector', async () => {
  const c = await connect();
  const tool = async (name, args) => (await call(c.access_token, 'tools/call', { name, arguments: args })).body.result;
  const headers2 = { Host: HOST, ...headers(c) };
  const token = (await signIn()).accessToken;
  const auth = { ...headers2, Authorization: `Bearer ${token}` };
  const branch = (await api().get('/api/v1/branches').set(auth)).body.data[0];
  const e = (await api().post('/api/v1/employees').set(auth).send({ firstName: 'Mina', lastName: 'Rai', joinedOn: '2024-01-01', branchId: branch.id })).body.data;
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kathmandu' }).format(new Date());
  assert.equal((await tool('my_report', { date })).isError, true); // this login has no employee record
  const before = JSON.parse((await tool('employee_report', { employeeId: e.id, date })).content[0].text).data;
  assert.deepEqual([before.report, before.editable, before.employee.id], [null, true, e.id]);
  const saved = await tool('save_employee_report', { requestId: randomUUID(), employeeId: e.id, date, summary: 'Stock count', hours: 3, submit: true, items: [{ description: 'Counted stock', hours: 3, completed: true }] });
  assert.ok(!saved.isError, JSON.stringify(saved));
  const report = JSON.parse(saved.content[0].text).data;
  assert.deepEqual([report.employee.id, report.status, report.hours], [e.id, 'SUBMITTED', 3]);
  assert.ok(report.filedBy.name);
});
