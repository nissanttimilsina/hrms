import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resetDatabase, makeTenant, login, as, api, host, teardown, makeUser, ADMIN, PASSWORD } from './helpers/context.js';
import { totpAt, counterNow, base32Encode, newRecoveryCodes, spendRecovery, hashRecovery } from '../src/services/mfa.service.js';
import { redis } from '../src/services/redis.js';

/** A fresh valid code: clears the replay guard so tests can sign in several times inside one 30-second step. */
const code = async (secret) => {
  const keys = await redis.keys('mfa:used:*');
  if (keys.length) await redis.del(...keys);
  return totpAt(secret, counterNow());
};
const tenantLogin = (slug, email, password = PASSWORD) => api().post('/api/v1/auth/login').set('Host', host(slug)).send({ email, password });
const tenantMfa = (slug, body) => api().post('/api/v1/auth/login/mfa').set('Host', host(slug)).send(body);
const authAs = (slug, token) => ({
  get: (p) => api().get(`/api/v1/auth${p}`).set('Host', host(slug)).set('Authorization', `Bearer ${token}`),
  post: (p) => api().post(`/api/v1/auth${p}`).set('Host', host(slug)).set('Authorization', `Bearer ${token}`),
});

async function enable(slug, token) {
  const s = await authAs(slug, token).post('/mfa/setup');
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.match(s.body.data.otpauthUrl, /^otpauth:\/\/totp\//);
  assert.match(s.body.data.qrSvg, /^<svg/);
  const e = await authAs(slug, token).post('/mfa/enable').send({ code: await code(s.body.data.secret) });
  assert.equal(e.status, 200, JSON.stringify(e.body));
  assert.equal(e.body.data.recoveryCodes.length, 10);
  return { secret: s.body.data.secret, recoveryCodes: e.body.data.recoveryCodes };
}

describe('Two-step verification', () => {
  let T; let owner; let ownerMfa;
  before(async () => {
    await resetDatabase();
    T = await makeTenant('mfa');
    owner = await login('mfa', T.ownerEmail);
  });
  after(teardown);

  it('matches the RFC 6238 test vector', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890'));
    assert.equal(secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    assert.equal(totpAt(secret, 1), '287082'); // T = 59 s, last 6 digits of 94287082
    assert.equal(totpAt(secret, 37037036), '081804'); // T = 1111111109 s
  });

  it('recovery codes work once and ignore case and dashes', () => {
    const codes = newRecoveryCodes(3);
    const hashes = codes.map(hashRecovery);
    const left = spendRecovery(hashes, codes[1].toUpperCase().replace('-', ' '));
    assert.equal(left.length, 2);
    assert.equal(spendRecovery(left, codes[1]), null);
  });

  it('rejects a wrong code during set-up and starts off', async () => {
    const st = await authAs('mfa', owner.token).get('/mfa');
    assert.deepEqual([st.body.data.enabled, st.body.data.required], [false, false]);
    await authAs('mfa', owner.token).post('/mfa/setup');
    const e = await authAs('mfa', owner.token).post('/mfa/enable').send({ code: '000000' });
    assert.equal(e.status, 400);
  });

  it('after set-up, the password alone does not sign in', async () => {
    ownerMfa = await enable('mfa', owner.token);
    const me = await as('mfa', owner.token).get('/auth/me');
    assert.equal(me.body.data.user.mfaEnabled, true);
    const r = await tenantLogin('mfa', T.ownerEmail);
    assert.equal(r.status, 200);
    assert.equal(r.body.data.mfaRequired, true);
    assert.equal(r.body.data.accessToken, undefined);
    assert.equal(r.headers['set-cookie'], undefined);
    // The challenge is not an access token.
    const bad = await as('mfa', r.body.data.mfaToken).get('/employees');
    assert.equal(bad.status, 401);
  });

  it('signs in with a code from the app, and a used code cannot be replayed', async () => {
    const r = await tenantLogin('mfa', T.ownerEmail);
    const wrong = await tenantMfa('mfa', { mfaToken: r.body.data.mfaToken, code: '123456' });
    assert.equal(wrong.status, 400);
    const c = await code(ownerMfa.secret);
    const okRes = await tenantMfa('mfa', { mfaToken: r.body.data.mfaToken, code: c });
    assert.equal(okRes.status, 200, JSON.stringify(okRes.body));
    assert.ok(okRes.body.data.accessToken);
    assert.ok(okRes.headers['set-cookie'].some((x) => x.startsWith('hrms_rt=')));
    // The same challenge cannot be used twice, and the same code cannot start a second session.
    const again = await tenantMfa('mfa', { mfaToken: r.body.data.mfaToken, code: c });
    assert.equal(again.status, 401);
    const r2 = await tenantLogin('mfa', T.ownerEmail);
    const replay = await tenantMfa('mfa', { mfaToken: r2.body.data.mfaToken, code: c });
    assert.equal(replay.status, 400);
  });

  it('locks the challenge after five wrong codes', async () => {
    const r = await tenantLogin('mfa', T.ownerEmail);
    for (let i = 0; i < 5; i++) await tenantMfa('mfa', { mfaToken: r.body.data.mfaToken, code: '000000' });
    const sixth = await tenantMfa('mfa', { mfaToken: r.body.data.mfaToken, code: await code(ownerMfa.secret) });
    assert.equal(sixth.status, 401);
    assert.equal(sixth.body.error.code, 'MFA_TOO_MANY_ATTEMPTS');
  });

  it('a recovery code signs in once', async () => {
    const r = await tenantLogin('mfa', T.ownerEmail);
    const okRes = await tenantMfa('mfa', { mfaToken: r.body.data.mfaToken, code: ownerMfa.recoveryCodes[0] });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.data.usedRecoveryCode, true);
    assert.equal(okRes.body.data.recoveryCodesLeft, 9);
    const r2 = await tenantLogin('mfa', T.ownerEmail);
    const twice = await tenantMfa('mfa', { mfaToken: r2.body.data.mfaToken, code: ownerMfa.recoveryCodes[0] });
    assert.equal(twice.status, 400);
  });

  it('company policy blocks admins until they set it up, but not employees', async () => {
    const admin = await makeUser(T.id, { email: 'admin@mfa.test', roles: ['company_admin'] });
    await makeUser(T.id, { email: 'staff@mfa.test', roles: ['employee'] });
    const set = await as('mfa', owner.token).put('/settings/security.require_mfa').send({ value: 'admins' });
    assert.equal(set.status, 200, JSON.stringify(set.body));

    const a = await login('mfa', admin.email);
    const blocked = await as('mfa', a.token).get('/employees');
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.error.code, 'MFA_SETUP_REQUIRED');
    const me = await as('mfa', a.token).get('/auth/me');
    assert.equal(me.status, 200);
    assert.equal(me.body.data.security.mfaSetupRequired, true);
    await enable('mfa', a.token);
    assert.equal((await as('mfa', a.token).get('/employees')).status, 200);

    const s = await login('mfa', 'staff@mfa.test');
    assert.equal((await as('mfa', s.token).get('/auth/me')).body.data.security.mfaRequired, false);
    assert.notEqual((await as('mfa', s.token).get('/dashboard')).status, 403);
  });

  it('cannot be turned off while the company requires it; can be once the policy is off', async () => {
    const off = await authAs('mfa', owner.token).post('/mfa/disable').send({ password: PASSWORD, code: await code(ownerMfa.secret) });
    assert.equal(off.status, 409);
    assert.equal(off.body.error.code, 'MFA_REQUIRED');
    await as('mfa', owner.token).put('/settings/security.require_mfa').send({ value: 'off' });
    const badPw = await authAs('mfa', owner.token).post('/mfa/disable').send({ password: 'nope', code: await code(ownerMfa.secret) });
    assert.equal(badPw.status, 400);
    const done = await authAs('mfa', owner.token).post('/mfa/disable').send({ password: PASSWORD, code: await code(ownerMfa.secret) });
    assert.equal(done.status, 200);
    const r = await tenantLogin('mfa', T.ownerEmail);
    assert.ok(r.body.data.accessToken);
  });

  it('an administrator can reset someone who lost their phone; an employee cannot', async () => {
    const a = await login('mfa', 'admin@mfa.test').catch(() => null);
    assert.equal(a, null); // admin has MFA on, so the plain login helper fails
    const users = await as('mfa', owner.token).get('/users');
    const adminRow = users.body.data.find((u) => u.email === 'admin@mfa.test');
    assert.equal(adminRow.mfaEnabled, true);
    const s = await login('mfa', 'staff@mfa.test');
    assert.equal((await as('mfa', s.token).post(`/users/${adminRow.id}/mfa/reset`)).status, 403);
    const r = await as('mfa', owner.token).post(`/users/${adminRow.id}/mfa/reset`);
    assert.equal(r.status, 200);
    assert.ok((await tenantLogin('mfa', 'admin@mfa.test')).body.data.accessToken);
  });

  it('Super Admin staff can use it too', async () => {
    const r0 = await api().post('/api/v1/admin/auth/login').set('Host', 'admin.hrms.test').send(ADMIN);
    const tok = r0.body.data.accessToken;
    const P = (p) => api().post(`/api/v1/admin/auth${p}`).set('Host', 'admin.hrms.test').set('Authorization', `Bearer ${tok}`);
    const s = await P('/mfa/setup');
    assert.equal(s.status, 200);
    assert.equal((await P('/mfa/enable').send({ code: await code(s.body.data.secret) })).status, 200);
    const r = await api().post('/api/v1/admin/auth/login').set('Host', 'admin.hrms.test').send(ADMIN);
    assert.equal(r.body.data.mfaRequired, true);
    const done = await api().post('/api/v1/admin/auth/login/mfa').set('Host', 'admin.hrms.test').send({ mfaToken: r.body.data.mfaToken, code: await code(s.body.data.secret) });
    assert.equal(done.status, 200);
    assert.ok(done.body.data.accessToken);
    // Turn it off again so other test files can log in as the platform admin.
    const off = await api().post('/api/v1/admin/auth/mfa/disable').set('Host', 'admin.hrms.test').set('Authorization', `Bearer ${done.body.data.accessToken}`)
      .send({ password: ADMIN.password, code: await code(s.body.data.secret) });
    assert.equal(off.status, 200);
  });
});
