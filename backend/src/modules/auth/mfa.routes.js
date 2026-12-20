import { z } from 'zod';
import { app, sys, systemDb } from '../../database/index.js';
import * as auth from '../../services/auth.service.js';
import * as mfa from '../../services/mfa.service.js';
import { verifyPassword } from '../../services/password.service.js';
import { encryptField, decryptField } from '../../services/hr/field-crypto.js';
import { cache } from '../../services/redis.js';
import { audit } from '../../services/audit.service.js';
import { validate, loginLimiter } from '../../middleware/common.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { BadRequest, Conflict } from '../../utils/errors.js';

const CODE = z.string().trim().min(6).max(20);
const PENDING_TTL = 15 * 60;

/**
 * Two-step verification endpoints, mounted on both the company and the Super Admin auth routers:
 *   POST /login/mfa            finish sign-in with a code (no access token yet)
 *   GET  /mfa                  status for the signed-in person
 *   POST /mfa/setup            new secret + QR code (kept in Redis until confirmed)
 *   POST /mfa/enable           confirm with a code; returns recovery codes once
 *   POST /mfa/recovery-codes   replace recovery codes (needs a current code)
 *   POST /mfa/disable          turn off (needs password and a code; refused when company policy requires it)
 */
export function mountMfaRoutes(router, { subjectType, authenticate, sendTokens, required = async () => false }) {
  const isTenant = subjectType === 'TENANT';
  const actorType = isTenant ? 'TENANT_USER' : 'PLATFORM_USER';
  const withUser = (req, fn) => (isTenant
    ? req.tx(async (t) => fn(await app.User.findByPk(req.auth.userId, { transaction: t, lock: t.LOCK.UPDATE }), t))
    : systemDb.transaction(async (t) => fn(await sys.PlatformUser.findByPk(req.auth.userId, { transaction: t, lock: t.LOCK.UPDATE }), t)));
  const log = (req, t, action, after) => audit({ transaction: t, tenantId: isTenant ? req.auth.tenantId : null, actor: { type: actorType, id: req.auth.userId }, action, entityType: 'user', entityId: req.auth.userId, after, req });
  const pendingKey = (req) => `mfa:pending:${subjectType}:${req.auth.userId}`;
  const checkCode = async (req, u, code) => {
    if (!(await mfa.useTotp(`${subjectType}:${u.id}`, decryptField(u.mfaSecretEnc), code))) {
      throw BadRequest('That code is not right. Check the time on your phone and try again.', [{ path: 'code', message: 'Wrong code' }]);
    }
  };

  router.post('/login/mfa', loginLimiter, validate({ body: z.object({ mfaToken: z.string().min(20).max(2000), code: CODE }).strict() }), asyncHandler(async (req, res) => {
    const out = await auth.completeMfaLogin({ subjectType, ...req.body, req });
    return sendTokens(req, res, out.tokens, {
      user: { id: out.user.id, email: out.user.email, fullName: out.user.fullName },
      ...(out.usedRecoveryCode && { usedRecoveryCode: true, recoveryCodesLeft: out.recoveryCodesLeft }),
    });
  }));

  router.get('/mfa', authenticate, asyncHandler(async (req, res) => {
    const out = await withUser(req, async (u) => ({ enabled: !!u.mfaEnabledAt, enabledAt: u.mfaEnabledAt, recoveryCodesLeft: u.mfaEnabledAt ? u.mfaRecoveryHashes.length : 0 }));
    return ok(res, { ...out, required: await required(req) });
  }));

  router.post('/mfa/setup', authenticate, asyncHandler(async (req, res) => {
    const email = await withUser(req, async (u) => {
      if (u.mfaEnabledAt) throw Conflict('Two-step verification is already on. Turn it off first to move it to a new phone.', 'MFA_ALREADY_ON');
      return u.email;
    });
    const secret = mfa.newSecret();
    await cache.set(pendingKey(req), secret, PENDING_TTL);
    const url = mfa.otpauthUrl({ secret, account: email, issuer: isTenant ? `${req.auth.ctx.tenant.name} HRMS` : 'Lishnu HRMS Admin' });
    return ok(res, { secret, otpauthUrl: url, qrSvg: await mfa.qrSvg(url), expiresInSeconds: PENDING_TTL });
  }));

  router.post('/mfa/enable', authenticate, validate({ body: z.object({ code: CODE }).strict() }), asyncHandler(async (req, res) => {
    const secret = await cache.get(pendingKey(req));
    if (!secret) throw BadRequest('The set-up took too long. Start again to get a new QR code.');
    if (!(await mfa.useTotp(`${subjectType}:${req.auth.userId}`, secret, req.body.code))) {
      throw BadRequest('That code is not right. Check the time on your phone and try again.', [{ path: 'code', message: 'Wrong code' }]);
    }
    const codes = mfa.newRecoveryCodes();
    await withUser(req, async (u, t) => {
      if (u.mfaEnabledAt) throw Conflict('Two-step verification is already on.', 'MFA_ALREADY_ON');
      await u.update({ mfaSecretEnc: encryptField(secret), mfaEnabledAt: new Date(), mfaRecoveryHashes: codes.map(mfa.hashRecovery) }, { transaction: t });
      await log(req, t, 'auth.mfa_enabled');
    });
    await cache.del(pendingKey(req));
    return ok(res, { enabled: true, recoveryCodes: codes });
  }));

  router.post('/mfa/recovery-codes', authenticate, validate({ body: z.object({ code: CODE }).strict() }), asyncHandler(async (req, res) => {
    const codes = mfa.newRecoveryCodes();
    await withUser(req, async (u, t) => {
      if (!u.mfaEnabledAt) throw BadRequest('Two-step verification is not on.');
      await checkCode(req, u, req.body.code);
      await u.update({ mfaRecoveryHashes: codes.map(mfa.hashRecovery) }, { transaction: t });
      await log(req, t, 'auth.mfa_recovery_codes_replaced');
    });
    return ok(res, { recoveryCodes: codes });
  }));

  router.post('/mfa/disable', authenticate, validate({ body: z.object({ password: z.string().min(1).max(128), code: CODE }).strict() }), asyncHandler(async (req, res) => {
    if (await required(req)) throw Conflict('Your company requires two-step verification for your account, so it cannot be turned off.', 'MFA_REQUIRED');
    await withUser(req, async (u, t) => {
      if (!u.mfaEnabledAt) throw BadRequest('Two-step verification is not on.');
      if (!(await verifyPassword(u.passwordHash, req.body.password))) throw BadRequest('Password is incorrect', [{ path: 'password', message: 'Incorrect password' }]);
      const left = mfa.spendRecovery(u.mfaRecoveryHashes, req.body.code);
      if (!left) await checkCode(req, u, req.body.code);
      await u.update({ mfaSecretEnc: null, mfaEnabledAt: null, mfaRecoveryHashes: [] }, { transaction: t });
      await log(req, t, 'auth.mfa_disabled');
    });
    return ok(res, { enabled: false });
  }));
}

/** Used by an administrator when someone lost their phone and their recovery codes. Signs them out everywhere. */
export async function resetMfa({ subjectType, userId, t }) {
  const Model = subjectType === 'TENANT' ? app.User : sys.PlatformUser;
  const u = await Model.findByPk(userId, { transaction: t });
  if (!u) return null;
  await u.update({ mfaSecretEnc: null, mfaEnabledAt: null, mfaRecoveryHashes: [] }, { transaction: t });
  return u;
}
