import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { routes } from '../src/modules/mcp/oauth.js';
import { rpc } from '../src/modules/mcp/rpc.js';

const origin = 'https://lishnu.hrms.lishnutech.com';
const resource = origin + '/api/v1/mcp';
const root = '/api/v1/auth/mcp/';
const redirect_uri = 'https://chatgpt.com/connector_platform_oauth_redirect';
const call = (name, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
const sample = [{ assignee: 'A', status: 'DONE', overdue: false }, { assignee: 'B', status: 'TODO', overdue: true }];

test('only scoped reads, status totals and filters', async () => {
  for (const msg of [call('edit'), call('merojodi_tasks', { project: 'OTHER' }), call('merojodi_tasks', { page: -2 })]) {
    assert.equal((await rpc(msg, assert.fail)).error.code, -32602);
  }
  const result = async msg => JSON.parse((await rpc(msg, () => sample)).result.content[0].text);
  assert.equal((await result(call('merojodi_progress'))).people[0].statuses.DONE, 1);
  assert.deepEqual((await result(call('merojodi_tasks', { overdueOnly: true }))).tasks, [sample[1]]);
});

test('OAuth consent, PKCE, token rotation and protected RPC', async () => {
  const handlers = new Map(), db = new Map(), cookies = { hrms_rt: 'test-only' };
  const router = { get: (p, f) => handlers.set('GET ' + p, f), post: (p, f) => handlers.set('POST ' + p, f), all() {} };
  const redis = { get: k => db.get(k) ?? null, set: (k, v) => db.set(k, v),
    call(cmd, k) { assert.equal(cmd, 'GETDEL'); const v = this.get(k); db.delete(k); return v; } };
  routes(router, { redis, work: async (_, u) => ({ managed: u.work }), session: async c => c === 'test-only' && { userId: 'A' }, connect: async ({ userId }) => ({ userId }), signedIn: async () => true, read: u => { assert.equal(u.userId, 'A'); return sample; } });
  async function request(path, body, headers = {}, method = 'POST') {
    const res = { statusCode: 200, set() { return this; }, type() { return this; }, status(n) { this.statusCode = n; return this; },
      json(v) { this.value = v; }, send(v) { this.value = v; }, sendStatus(n) { this.statusCode = n; },
      cookie(k, v) { cookies[k] = v; }, redirect(n, url) { this.statusCode = n; this.url = new URL(url); } };
    await handlers.get(method + ' ' + path)({ hostname: new URL(origin).hostname, body, query: body, cookies, get: k => headers[k], is: () => true }, res);
    return res;
  }
  assert.equal((await request('/api/v1/mcp', {})).statusCode, 401);
  assert.equal((await request(root + 'register', { redirect_uris: ['https://example.org'] })).statusCode, 400);
  const { client_id } = (await request(root + 'register', { redirect_uris: [redirect_uri] })).value;
  const code_verifier = 'x'.repeat(48);
  const q = { client_id, resource, state: 'state', redirect_uri, response_type: 'code', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(code_verifier).digest('base64url') };
  const grant = async () => {
    const page = await request(root + 'authorize', q, {}, 'GET');
    const ticket = page.value.match(/name="ticket" value="([^"]+)"/)[1];
    const form = { ticket, decision: 'allow' };
    assert.equal((await request(root + 'authorize', form, { origin: 'https://example.org' })).statusCode, 403);
    const consent = await request(root + 'authorize', form, { origin });
    assert.equal(consent.url.searchParams.get('state'), q.state);
    return { client_id, resource, redirect_uri, code_verifier, grant_type: 'authorization_code', code: consent.url.searchParams.get('code') };
  };
  const token = b => request(root + 'token', b);
  assert.equal((await token({ ...await grant(), code_verifier: 'b'.repeat(48) })).statusCode, 400);
  const input = await grant();
  const { access_token, refresh_token } = (await token(input)).value;
  assert.equal((await token(input)).statusCode, 400);
  const headers = { authorization: 'Bearer ' + access_token };
  assert.equal((await request('/api/v1/mcp', call('merojodi_tasks'), headers)).value.result.content.length, 1);
  const refresh = { client_id, resource, grant_type: 'refresh_token', refresh_token };
  const rotated = (await token(refresh)).value;
  assert.equal(rotated.scope, 'merojodi.read');
  assert.equal((await token({ ...refresh, refresh_token: rotated.refresh_token, scope: 'hrms.manage' })).statusCode, 400);
  assert.equal((await request('/api/v1/mcp', call('update_task'), headers)).value.error.code, -32602);
  q.scope = 'hrms.manage';
  const management = (await token(await grant())).value;
  assert.equal(management.scope, 'hrms.manage');
  const auth = { authorization: 'Bearer ' + management.access_token };
  assert.equal((await request('/api/v1/mcp', call('tasks'), auth)).value.managed, true);
  assert.equal((await token({ ...refresh, refresh_token: management.refresh_token })).value.scope, 'hrms.manage');
  assert.equal((await token(refresh)).statusCode, 400);
});


test('management rejects route injection, read-only writes and duplicate requests before dispatch', async t => {
  process.env.NODE_ENV = 'test';
  process.env.JWT_ACCESS_SECRET ??= createHash('sha256').update('isolated-test-only').digest('hex');
  const { redis: connection } = await import('../src/services/redis.js');
  t.after(() => connection?.disconnect());
  const { workRpc } = await import('../src/modules/mcp/work.js');
  const id = 'f0752a44-b235-4492-a704-a24a95ac36cb';
  const args = { requestId: id, id, progress: 50 };
  const auth = { access: { state: 'READ_ONLY' } };
  const run = (a, redis) => workRpc({ body: call('update_task', a) }, auth, redis);
  for (const a of [{ ...args, id: '../' }, { ...args, tenantId: id }, { ...args, progress: 101 }, { id }])
    assert.equal((await run(a)).error.code, -32602);
  assert.match((await run(args)).result.content[0].text, /read-only/);
  auth.access.state = 'ACTIVE';
  auth.grants = new Map();
  const denied = await run(args, { set: async () => 'OK' });
  assert.match(denied.result.content[0].text, /FORBIDDEN/);
  const duplicate = await run(args, { set: async (...params) => { assert.equal(params.at(-1), 'NX'); return null; } });
  assert.match(duplicate.result.content[0].text, /Already attempted/);
  const list = await workRpc({ body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } }, auth);
  assert.equal(list.result.tools.length, 18);
  assert.ok(list.result.tools.every(t => t.annotations.readOnlyHint || t.inputSchema.required.includes('requestId')));
});

function harness(opts = {}) {
  const work = 'work' in opts ? opts.work : async (_, u) => ({ managed: u.work });
  const handlers = new Map(), db = new Map(), cookies = { hrms_rt: 'test-only' };
  const router = { get: (p, f) => handlers.set('GET ' + p, f), post: (p, f) => handlers.set('POST ' + p, f), all() {} };
  const redis = { get: k => db.get(k) ?? null, set: (k, v) => db.set(k, v),
    call(cmd, k) { assert.equal(cmd, 'GETDEL'); const v = this.get(k); db.delete(k); return v; } };
  routes(router, { redis, work, session: async c => c === 'test-only' && { userId: 'A' }, connect: async ({ userId }) => ({ userId }), signedIn: async () => true, read: () => sample });
  async function request(path, body, headers = {}, method = 'POST') {
    const res = { statusCode: 200, headers: {}, set(k, v) { this.headers[k] = v; return this; }, type() { return this; },
      status(n) { this.statusCode = n; return this; }, json(v) { this.value = v; }, send(v) { this.value = v; },
      sendStatus(n) { this.statusCode = n; }, cookie(k, v) { cookies[k] = v; },
      redirect(n, url) { this.statusCode = n; this.url = new URL(url); } };
    await handlers.get(method + ' ' + path)({ hostname: new URL(origin).hostname, body, query: body, cookies, get: k => headers[k], is: () => true }, res);
    return res;
  }
  return { request, db };
}

test('Claude connector: DCR, optional resource, consent choice and scope on refresh', async () => {
  const { request } = harness();
  const claude = 'https://claude.ai/api/mcp/auth_callback';
  for (const uris of [[claude, redirect_uri], [claude, claude], ['https://claude.ai/evil'], []])
    assert.equal((await request(root + 'register', { redirect_uris: uris })).statusCode, 400);
  const reg = await request(root + 'register', { redirect_uris: [claude], token_endpoint_auth_method: 'none' });
  assert.equal(reg.statusCode, 201);
  const { client_id } = reg.value;
  const code_verifier = 'y'.repeat(64);
  // Claude asks for the scope from WWW-Authenticate plus offline_access, and may omit resource.
  const q = { client_id, state: 's', redirect_uri: claude, response_type: 'code', code_challenge_method: 'S256',
    scope: 'merojodi.read offline_access', code_challenge: createHash('sha256').update(code_verifier).digest('base64url') };
  assert.equal((await request(root + 'authorize', { ...q, redirect_uri }, {}, 'GET')).statusCode, 400);
  assert.equal((await request(root + 'authorize', { ...q, resource: 'https://example.org/mcp' }, {}, 'GET')).statusCode, 400);
  const consent = async decision => {
    const page = await request(root + 'authorize', q, {}, 'GET');
    assert.match(page.value, /to Claude\?/);
    assert.match(page.value, /value="manage"/);
    assert.match(page.headers['Content-Security-Policy'], /form-action 'self' https:\/\/claude\.ai$/);
    const ticket = page.value.match(/name="ticket" value="([^"]+)"/)[1];
    const back = await request(root + 'authorize', { ticket, decision }, { origin });
    assert.equal(back.url.origin + back.url.pathname, claude);
    assert.equal(back.url.searchParams.get('iss'), origin);
    return back.url.searchParams.get('code');
  };
  const exchange = async code => (await request(root + 'token', { client_id, code, code_verifier, redirect_uri: claude, grant_type: 'authorization_code' })).value;
  const managed = await exchange(await consent('manage'));
  assert.equal(managed.scope, 'hrms.manage');
  const mcp = await request('/api/v1/mcp', call('tasks'), { authorization: 'Bearer ' + managed.access_token, origin: 'https://claude.ai' });
  assert.equal(mcp.value.managed, true);
  const refreshed = await request(root + 'token', { client_id, grant_type: 'refresh_token', refresh_token: managed.refresh_token, scope: 'merojodi.read offline_access' });
  assert.equal(refreshed.value.scope, 'hrms.manage');
  const readOnly = await exchange(await consent('allow'));
  assert.equal(readOnly.scope, 'merojodi.read');
  assert.equal((await request(root + 'token', { client_id, grant_type: 'refresh_token', refresh_token: readOnly.refresh_token, scope: 'hrms.manage' })).statusCode, 400);
  const denied = await request('/api/v1/mcp', call('tasks'), { authorization: 'Bearer ' + readOnly.access_token });
  assert.equal(denied.value.error.code, -32602);
  // A code issued for Claude cannot be redeemed with the ChatGPT callback.
  const code = await consent('allow');
  assert.equal((await request(root + 'token', { client_id, code, code_verifier, redirect_uri, grant_type: 'authorization_code' })).statusCode, 400);
});

test('Claude without work tools sees read-only consent; old ChatGPT clients keep working', async () => {
  const { request, db } = harness({ work: undefined });
  const { client_id } = (await request(root + 'register', { redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] })).value;
  const page = await request(root + 'authorize', { client_id, state: 's', redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    response_type: 'code', code_challenge_method: 'S256', code_challenge: 'z'.repeat(43) }, {}, 'GET');
  assert.doesNotMatch(page.value, /value="manage"/);
  const ticket = page.value.match(/name="ticket" value="([^"]+)"/)[1];
  const forged = await request(root + 'authorize', { ticket, decision: 'manage' }, { origin });
  assert.equal(forged.url.searchParams.get('error'), 'access_denied');
  // Registrations stored before this change hold a single redirect.
  const legacy = (await request(root + 'register', { redirect_uris: [redirect_uri] })).value.client_id;
  const stored = [...db.keys()].find(k => db.get(k) === JSON.stringify({ redirects: [redirect_uri] }));
  db.set(stored, JSON.stringify({ redirect: redirect_uri }));
  const legacyPage = await request(root + 'authorize', { client_id: legacy, resource, state: 's', redirect_uri, response_type: 'code',
    code_challenge_method: 'S256', code_challenge: 'z'.repeat(43) }, {}, 'GET');
  assert.match(legacyPage.value, /to ChatGPT\?/);
  assert.match(legacyPage.headers['Content-Security-Policy'], /form-action 'self' https:\/\/chatgpt\.com$/);
});
