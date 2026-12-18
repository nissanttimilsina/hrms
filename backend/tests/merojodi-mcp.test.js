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
  routes(router, { redis, session: c => c === 'test-only' && { userId: 'A' }, read: u => { assert.equal(u.userId, 'A'); return sample; } });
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
  assert.ok((await token(refresh)).value.access_token);
  assert.equal((await token(refresh)).statusCode, 400);
});
