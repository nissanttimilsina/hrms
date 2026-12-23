import jwt from 'jsonwebtoken';
import { Op } from 'sequelize';
import { env } from '../config/env.js';
import { app, sys, systemDb, withTenant } from '../database/index.js';
import { hashPassword, verifyPassword, burnVerify } from './password.service.js';
import { cache } from './redis.js';
import { audit } from './audit.service.js';
import { randomToken, sha256, uuid } from '../utils/crypto.js';
import { Unauthorized, BadRequest, Forbidden } from '../utils/errors.js';
import { enqueueEmail } from '../jobs/queues.js';
import { decryptField } from './hr/field-crypto.js';
import * as mfa from './mfa.service.js';

/**
 * Token model
 *  - Access token: JWT (HS256), short-lived (default 15 min). Claims:
 *      sub=userId, aud='tenant'|'platform', tid=tenantId (tenant only), sid=session family id
 *  - Refresh token: 256-bit opaque random string, stored only as sha256 in
 *    auth_sessions. Every refresh ROTATES it (old row revoked 'rotated', new row
 *    in the same family). Presenting an already-rotated token is treated as
 *    theft: the whole family is revoked (reuse detection). The exception is a
 *    replay within ROTATION_GRACE_MS: a reload or a dropped connection can lose
 *    the reply that carried the new cookie, and the browser then repeats the old one.
 *  - Logout / revocation marks the family revoked in DB and in Redis so that
 *    still-valid access tokens of that family are rejected immediately.
 */

const INVALID = () => Unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
const ROTATION_GRACE_MS = 30_000;
const revokedKey = (sid) => `revoked:sid:${sid}`;

// --------------------------------------------------------------------------- tokens
function signAccess({ subjectType, userId, tenantId, familyId }) {
  const aud = subjectType === 'PLATFORM' ? 'platform' : 'tenant';
  return jwt.sign({ typ: 'access', ...(tenantId && { tid: tenantId }), sid: familyId }, env.JWT_ACCESS_SECRET, {
    algorithm: 'HS256', subject: userId, audience: aud, issuer: env.JWT_ISSUER, expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
  });
}

export function verifyAccessToken(token, audience) {
  try {
    const claims = jwt.verify(token, env.JWT_ACCESS_SECRET, { algorithms: ['HS256'], audience, issuer: env.JWT_ISSUER });
    if (claims.typ !== 'access') throw new Error('wrong token type');
    return claims;
  } catch (e) {
    throw Unauthorized(e.name === 'TokenExpiredError' ? 'Access token expired' : 'Invalid access token',
      e.name === 'TokenExpiredError' ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN');
  }
}

export async function isSessionRevoked(familyId) {
  return (await cache.get(revokedKey(familyId))) === true;
}

async function createSession({ subjectType, userId, tenantId = null, familyId = uuid(), req, userAgent = req?.get?.('user-agent'), ttlMs = env.REFRESH_TOKEN_TTL_DAYS * 86_400_000, transaction }) {
  const refreshToken = randomToken(32);
  const session = await sys.AuthSession.create({
    subjectType, userId, tenantId, familyId, tokenHash: sha256(refreshToken),
    expiresAt: new Date(Date.now() + ttlMs),
    userAgent: userAgent?.slice(0, 500), ip: req?.ip,
  }, { transaction });
  return {
    session,
    tokens: {
      accessToken: signAccess({ subjectType, userId, tenantId, familyId }),
      refreshToken,
      expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
    },
  };
}

/**
 * A connected app gets its own session, so signing out of the browser that approved it does not
 * disconnect it. It is listed with the person's devices and ends like any other session: sign out
 * of that device, sign out everywhere, a password change or a disabled account.
 */
export async function createAppSession({ userId, tenantId, name, ttlMs, req }) {
  // The refresh token is dropped here on purpose: nobody can use this session to sign in.
  const { session } = await createSession({ subjectType: 'TENANT', userId, tenantId, userAgent: name, ttlMs, req });
  return { userId, tenantId, familyId: session.familyId };
}

// --------------------------------------------------------------------------- login
async function checkLockAndVerify(user, password, update) {
  if (!user) return burnVerify(password);
  if (user.status !== 'ACTIVE') { await burnVerify(password); return false; }
  if (user.lockedUntil && user.lockedUntil > new Date()) { await burnVerify(password); return false; }
  const ok = await verifyPassword(user.passwordHash, password);
  if (ok) {
    await update({ failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() });
  } else {
    const failed = user.failedLogins + 1;
    const lock = failed >= env.LOGIN_MAX_FAILED_ATTEMPTS;
    await update({
      failedLogins: lock ? 0 : failed,
      lockedUntil: lock ? new Date(Date.now() + env.LOGIN_LOCK_MINUTES * 60_000) : user.lockedUntil,
    });
  }
  return ok;
}

export async function loginTenant({ tenantId, email, password, req }) {
  const tenant = await sys.Tenant.findByPk(tenantId, { attributes: ['status'] });
  if (tenant?.status === 'PENDING') throw Forbidden('Please confirm your email address to activate this workspace.', 'EMAIL_NOT_VERIFIED');
  if (tenant?.status !== 'ACTIVE') throw Forbidden('This workspace is not available', 'TENANT_BLOCKED');
  const user = await withTenant(tenantId, async (t) => {
    const u = await app.User.findOne({ where: { email }, transaction: t });
    const ok = await checkLockAndVerify(u, password, (patch) => u.update(patch, { transaction: t }));
    if (ok && !u.mfaEnabledAt) {
      await app.AuditLog.create({ tenantId, actorType: 'TENANT_USER', actorId: u.id, action: 'auth.login', ip: req?.ip, requestId: req?.id }, { transaction: t });
    }
    return ok ? u : null;
  });
  if (!user) throw INVALID();
  // Two-step verification: the password alone only earns a short challenge token.
  if (user.mfaEnabledAt) return { user, mfaToken: mfa.signChallenge({ subjectType: 'TENANT', userId: user.id, tenantId }) };
  const { tokens } = await createSession({ subjectType: 'TENANT', userId: user.id, tenantId, req });
  return { tokens, user };
}

export async function loginPlatform({ email, password, req }) {
  const u = await sys.PlatformUser.findOne({ where: { email } });
  const ok = await checkLockAndVerify(u, password, (patch) => u.update(patch));
  if (!ok) throw INVALID();
  if (u.mfaEnabledAt) return { user: u, mfaToken: mfa.signChallenge({ subjectType: 'PLATFORM', userId: u.id }) };
  await audit({ actor: { type: 'PLATFORM_USER', id: u.id }, action: 'auth.login', req });
  const { tokens } = await createSession({ subjectType: 'PLATFORM', userId: u.id, req });
  return { tokens, user: u };
}

/** Second step of sign-in: a code from the authenticator app, or a one-time recovery code. */
export async function completeMfaLogin({ subjectType, mfaToken, code, req }) {
  const ch = await mfa.readChallenge(mfaToken, subjectType);
  const isTenant = subjectType === 'TENANT';
  const run = (fn) => (isTenant ? withTenant(ch.tenantId, fn) : systemDb.transaction(fn));
  const Model = isTenant ? app.User : sys.PlatformUser;
  const result = await run(async (t) => {
    const u = await Model.findByPk(ch.userId, { transaction: t, lock: t.LOCK.UPDATE });
    if (!u || u.status !== 'ACTIVE' || !u.mfaEnabledAt) return { error: 'gone' };
    if (isTenant) {
      const tenant = await sys.Tenant.findByPk(ch.tenantId, { attributes: ['status'], transaction: t });
      if (tenant?.status !== 'ACTIVE') return { error: 'gone' };
    }
    let via = 'app';
    if (!(await mfa.useTotp(`${subjectType}:${u.id}`, decryptField(u.mfaSecretEnc), code))) {
      const left = mfa.spendRecovery(u.mfaRecoveryHashes, code);
      if (!left) return { error: 'code' };
      await u.update({ mfaRecoveryHashes: left }, { transaction: t });
      via = 'recovery_code';
    }
    const actor = { type: isTenant ? 'TENANT_USER' : 'PLATFORM_USER', id: u.id };
    await audit({ transaction: t, tenantId: ch.tenantId, actor, action: 'auth.login', after: { mfa: via, recoveryCodesLeft: via === 'recovery_code' ? u.mfaRecoveryHashes.length : undefined }, req });
    return { user: u, via };
  });
  if (result.error === 'gone') throw Unauthorized('Please sign in again.', 'MFA_CHALLENGE_EXPIRED');
  if (result.error) throw BadRequest('That code is not right. Check the time on your phone and try again.', [{ path: 'code', message: 'Wrong code' }]);
  await mfa.finishChallenge(ch.jti);
  const { tokens } = await createSession({ subjectType, userId: result.user.id, tenantId: ch.tenantId, req });
  return { tokens, user: result.user, usedRecoveryCode: result.via === 'recovery_code', recoveryCodesLeft: result.user.mfaRecoveryHashes.length };
}

// --------------------------------------------------------------------------- refresh / revoke
export async function rotateRefreshToken(refreshToken, { req, subjectType, tenantId }) {
  if (!refreshToken) throw Unauthorized('Refresh token missing', 'INVALID_REFRESH');
  const outcome = await systemDb.transaction(async (transaction) => {
    const current = await sys.AuthSession.findOne({
      where: { tokenHash: sha256(refreshToken) }, transaction, lock: transaction.LOCK.UPDATE,
    });
    if (!current || current.subjectType !== subjectType || (tenantId && current.tenantId !== tenantId)) {
      return { error: 'INVALID_REFRESH' };
    }
    if (current.revokedAt) {
      if (current.revokeReason !== 'rotated') return { error: 'INVALID_REFRESH' };
      const live = Date.now() - current.revokedAt.getTime() < ROTATION_GRACE_MS && await sys.AuthSession.count({
        where: { familyId: current.familyId, revokedAt: null, expiresAt: { [Op.gt]: new Date() } }, transaction,
      });
      if (!live) {
        // A rotated token was replayed => assume theft, kill the whole family.
        await revokeFamilyInTx(current.familyId, 'reuse_detected', transaction);
        await audit({ transaction, tenantId: current.tenantId, actor: { type: 'SYSTEM' }, action: 'auth.refresh_reuse_detected', entityType: 'session', entityId: current.familyId, req });
        return { error: 'TOKEN_REUSED', familyId: current.familyId };
      }
      // The lost token counts as rotated too, so a second holder of the family is still caught.
      await revokeFamilyInTx(current.familyId, 'rotated', transaction);
    }
    if (current.expiresAt < new Date()) return { error: 'INVALID_REFRESH' };

    // Subject must still be allowed to log in.
    if (subjectType === 'TENANT') {
      const user = await sys.User.findOne({ where: { id: current.userId, tenantId: current.tenantId }, transaction });
      const tenant = await sys.Tenant.findByPk(current.tenantId, { transaction });
      if (user?.status !== 'ACTIVE' || tenant?.status !== 'ACTIVE') return { error: 'INVALID_REFRESH' };
    } else {
      const user = await sys.PlatformUser.findByPk(current.userId, { transaction });
      if (user?.status !== 'ACTIVE') return { error: 'INVALID_REFRESH' };
    }

    const next = await createSession({
      subjectType, userId: current.userId, tenantId: current.tenantId, familyId: current.familyId, req, transaction,
    });
    // On a repeat keep the first rotation time, or repeats could extend the grace period forever.
    await current.update({ revokedAt: current.revokedAt ?? new Date(), revokeReason: 'rotated', replacedById: next.session.id, lastUsedAt: new Date() }, { transaction });
    return { tokens: next.tokens };
  });

  if (outcome.error === 'TOKEN_REUSED') await markRevokedInCache(outcome.familyId);
  if (outcome.error) throw Unauthorized('Session is no longer valid. Please sign in again.', outcome.error);
  return outcome.tokens;
}

async function revokeFamilyInTx(familyId, reason, transaction) {
  await sys.AuthSession.update(
    { revokedAt: new Date(), revokeReason: reason },
    { where: { familyId, revokedAt: null }, transaction },
  );
}

async function markRevokedInCache(familyId) {
  // Long enough to outlive any access token issued for this family.
  await cache.set(revokedKey(familyId), true, env.ACCESS_TOKEN_TTL_SECONDS + 60);
}

export async function revokeFamily(familyId, reason = 'logout') {
  await systemDb.transaction((t) => revokeFamilyInTx(familyId, reason, t));
  await markRevokedInCache(familyId);
}

export async function revokeAllForUser({ subjectType, userId, reason = 'logout_all' }) {
  const families = await sys.AuthSession.findAll({
    where: { subjectType, userId, revokedAt: null }, attributes: ['familyId'], group: ['familyId'], raw: true,
  });
  await sys.AuthSession.update({ revokedAt: new Date(), revokeReason: reason }, { where: { subjectType, userId, revokedAt: null } });
  await Promise.all(families.map((f) => markRevokedInCache(f.familyId)));
  return families.length;
}

export async function listSessions({ subjectType, userId }) {
  return sys.AuthSession.findAll({
    where: { subjectType, userId, revokedAt: null, expiresAt: { [Op.gt]: new Date() } },
    attributes: ['familyId', 'userAgent', 'ip', 'createdAt', 'lastUsedAt'],
    order: [['createdAt', 'DESC']],
  });
}

// --------------------------------------------------------------------------- password reset / invitations
export async function requestPasswordReset({ subjectType, tenantId = null, email }) {
  const user = subjectType === 'TENANT'
    ? await sys.User.findOne({ where: { tenantId, email, status: 'ACTIVE' } })
    : await sys.PlatformUser.findOne({ where: { email, status: 'ACTIVE' } });
  if (!user) return; // never reveal whether the account exists
  const token = randomToken(32);
  await sys.AuthActionToken.create({
    subjectType, userId: user.id, tenantId, purpose: 'PASSWORD_RESET', tokenHash: sha256(token),
    expiresAt: new Date(Date.now() + env.PASSWORD_RESET_TTL_MINUTES * 60_000),
  });
  const base = subjectType === 'TENANT'
    ? `https://${(await sys.Tenant.findByPk(tenantId)).slug}.${env.ROOT_DOMAIN}`
    : env.ADMIN_URL;
  await enqueueEmail({ tenantId, to: user.email, template: 'auth.password_reset', data: { url: `${base}/reset-password?token=${token}` } });
}

export async function resetPassword({ token, password, subjectType, tenantId = null, req }) {
  const userId = await systemDb.transaction(async (transaction) => {
    const row = await sys.AuthActionToken.findOne({
      where: { tokenHash: sha256(token), purpose: 'PASSWORD_RESET', subjectType, tenantId }, transaction, lock: transaction.LOCK.UPDATE,
    });
    if (!row || row.usedAt || row.expiresAt < new Date()) throw BadRequest('Reset link is invalid or has expired');
    const Model = subjectType === 'TENANT' ? sys.User : sys.PlatformUser;
    await Model.update({ passwordHash: await hashPassword(password), failedLogins: 0, lockedUntil: null }, { where: { id: row.userId }, transaction });
    await row.update({ usedAt: new Date() }, { transaction });
    await audit({ transaction, tenantId, actor: { type: subjectType === 'TENANT' ? 'TENANT_USER' : 'PLATFORM_USER', id: row.userId }, action: 'auth.password_reset', req });
    return row.userId;
  });
  await revokeAllForUser({ subjectType, userId, reason: 'password_reset' });
}

export async function changePassword({ subjectType, tenantId, userId, currentPassword, newPassword, req }) {
  const Model = subjectType === 'TENANT' ? sys.User : sys.PlatformUser;
  const where = subjectType === 'TENANT' ? { id: userId, tenantId } : { id: userId };
  const user = await Model.findOne({ where });
  if (!user || !(await verifyPassword(user.passwordHash, currentPassword))) {
    throw BadRequest('Current password is incorrect', [{ path: 'currentPassword', message: 'Incorrect password' }]);
  }
  await user.update({ passwordHash: await hashPassword(newPassword) });
  await audit({ tenantId, actor: { type: subjectType === 'TENANT' ? 'TENANT_USER' : 'PLATFORM_USER', id: userId }, action: 'auth.password_change', req });
  await revokeAllForUser({ subjectType, userId, reason: 'password_change' });
}

export async function acceptInvitation({ tenantId, token, password, fullName, req }) {
  return systemDb.transaction(async (transaction) => {
    const inv = await sys.TenantInvitation.findOne({ where: { tenantId, tokenHash: sha256(token) }, transaction, lock: transaction.LOCK.UPDATE });
    if (!inv || inv.acceptedAt || inv.expiresAt < new Date()) throw BadRequest('Invitation is invalid or has expired');
    let user = await sys.User.findOne({ where: { tenantId, email: inv.email }, transaction });
    const passwordHash = await hashPassword(password);
    if (user) {
      await user.update({ passwordHash, status: 'ACTIVE', emailVerifiedAt: new Date(), ...(fullName && { fullName }) }, { transaction });
    } else {
      user = await sys.User.create({ tenantId, email: inv.email, fullName: fullName ?? inv.email, passwordHash, status: 'ACTIVE', emailVerifiedAt: new Date() }, { transaction });
    }
    await sys.UserRole.findOrCreate({ where: { userId: user.id, roleId: inv.roleId }, defaults: { tenantId }, transaction });
    await inv.update({ acceptedAt: new Date() }, { transaction });
    await audit({ transaction, tenantId, actor: { type: 'TENANT_USER', id: user.id }, action: 'auth.invitation_accepted', entityType: 'user', entityId: user.id, req });
    return user;
  });
}

