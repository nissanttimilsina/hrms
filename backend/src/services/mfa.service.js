import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import QRCode from 'qrcode';
import { env } from '../config/env.js';
import { cache } from './redis.js';
import { sha256 } from '../utils/crypto.js';
import { Unauthorized } from '../utils/errors.js';

/**
 * Two-step verification with an authenticator app (TOTP, RFC 6238: SHA-1, 6 digits, 30-second steps),
 * plus one-time recovery codes for a lost phone.
 *  - The shared secret is stored encrypted (field-crypto, AES-256-GCM) in users.mfa_secret_enc.
 *  - Recovery codes are stored only as sha256 hashes and each works once.
 *  - A code that was accepted cannot be used again within its window (replay guard in Redis).
 */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP = 30;
const DIGITS = 6;

export function base32Encode(buf) {
  let bits = 0; let value = 0; let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0; let value = 0; const out = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

export const newSecret = () => base32Encode(crypto.randomBytes(20));

/** The code an authenticator app shows for this secret at a given 30-second counter. */
export function totpAt(secret, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** DIGITS).padStart(DIGITS, '0');
}
export const counterNow = (ms = Date.now()) => Math.floor(ms / 1000 / STEP);

/** Accepts the current code and one step either side (phone clocks drift). Returns the matched counter or null. */
export function matchTotp(secret, code, ms = Date.now()) {
  const c = String(code ?? '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const now = counterNow(ms);
  for (const k of [now, now - 1, now + 1]) {
    if (crypto.timingSafeEqual(Buffer.from(totpAt(secret, k)), Buffer.from(c))) return k;
  }
  return null;
}

/** matchTotp plus a replay guard: the same code is accepted only once per user. */
export async function useTotp(userKey, secret, code) {
  const k = matchTotp(secret, code);
  if (k == null) return false;
  const key = `mfa:used:${userKey}:${k}`;
  if (await cache.get(key)) return false;
  await cache.set(key, true, STEP * 3);
  return true;
}

export function otpauthUrl({ secret, account, issuer = 'Lishnu HRMS' }) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP}`;
}

export const qrSvg = (text) => QRCode.toString(text, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });

// --------------------------------------------------------------------------- recovery codes
const normCode = (c) => String(c ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
export function newRecoveryCodes(n = 10) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from({ length: n }, () => {
    const b = crypto.randomBytes(10);
    const s = [...b].map((x) => alphabet[x % alphabet.length]).join('');
    return `${s.slice(0, 5)}-${s.slice(5)}`;
  });
}
export const hashRecovery = (c) => sha256(`mfa-recovery:${normCode(c)}`);
/** Returns the remaining hashes if the code matched one, otherwise null. */
export function spendRecovery(hashes, code) {
  const n = normCode(code);
  if (n.length !== 10) return null;
  const h = hashRecovery(n);
  return (hashes ?? []).includes(h) ? hashes.filter((x) => x !== h) : null;
}

// --------------------------------------------------------------------------- sign-in challenge
const CHALLENGE_TTL = 5 * 60;
const MAX_ATTEMPTS = 5;

/** Short-lived token that proves the password step passed. It cannot be used as an access token. */
export function signChallenge({ subjectType, userId, tenantId }) {
  return jwt.sign({ typ: 'mfa_challenge', st: subjectType, ...(tenantId && { tid: tenantId }), jti: crypto.randomUUID() }, env.JWT_ACCESS_SECRET, {
    algorithm: 'HS256', subject: userId, audience: 'mfa', issuer: env.JWT_ISSUER, expiresIn: CHALLENGE_TTL,
  });
}

export async function readChallenge(token, subjectType) {
  let c;
  try {
    c = jwt.verify(token, env.JWT_ACCESS_SECRET, { algorithms: ['HS256'], audience: 'mfa', issuer: env.JWT_ISSUER });
  } catch {
    throw Unauthorized('Your sign-in took too long. Please enter your password again.', 'MFA_CHALLENGE_EXPIRED');
  }
  if (c.typ !== 'mfa_challenge' || c.st !== subjectType) throw Unauthorized('Please sign in again.', 'MFA_CHALLENGE_EXPIRED');
  if (await cache.get(`mfa:done:${c.jti}`)) throw Unauthorized('Please sign in again.', 'MFA_CHALLENGE_EXPIRED');
  const tries = ((await cache.get(`mfa:tries:${c.jti}`)) ?? 0) + 1;
  await cache.set(`mfa:tries:${c.jti}`, tries, CHALLENGE_TTL);
  if (tries > MAX_ATTEMPTS) throw Unauthorized('Too many wrong codes. Please sign in again.', 'MFA_TOO_MANY_ATTEMPTS');
  return { userId: c.sub, tenantId: c.tid ?? null, jti: c.jti };
}
export const finishChallenge = (jti) => cache.set(`mfa:done:${jti}`, true, CHALLENGE_TTL);
