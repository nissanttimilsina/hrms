/**
 * GitHub App client: app JWT (RS256, no extra dependency), installation tokens (cached), REST calls,
 * webhook signature checks and the signed "state" that ties an installation to a company.
 *
 * Server settings: GITHUB_APP_ID, GITHUB_APP_SLUG, GITHUB_APP_PRIVATE_KEY (the .pem contents, or the same
 * base64-encoded), GITHUB_WEBHOOK_SECRET. GITHUB_API_URL is only for tests.
 */
import crypto from 'node:crypto';
import { env } from '../../config/env.js';

export const ghConfig = () => {
  let key = process.env.GITHUB_APP_PRIVATE_KEY || '';
  if (key && !key.includes('BEGIN')) key = Buffer.from(key, 'base64').toString('utf8');
  key = key.replace(/\\n/g, '\n');
  return {
    appId: process.env.GITHUB_APP_ID || '', slug: process.env.GITHUB_APP_SLUG || '', privateKey: key,
    webhookSecret: process.env.GITHUB_WEBHOOK_SECRET || '',
    apiUrl: (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, ''),
    webUrl: (process.env.GITHUB_WEB_URL || 'https://github.com').replace(/\/$/, ''),
  };
};
export const ghConfigured = () => { const c = ghConfig(); return !!(c.appId && c.slug && c.privateKey && c.webhookSecret); };

const b64url = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

export function appJwt(now = Math.floor(Date.now() / 1000)) {
  const c = ghConfig();
  const unsigned = `${b64url({ alg: 'RS256', typ: 'JWT' })}.${b64url({ iat: now - 60, exp: now + 540, iss: c.appId })}`;
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(c.privateKey).toString('base64url');
  return `${unsigned}.${sig}`;
}

async function request(path, { token, method = 'GET', body } = {}) {
  const c = ghConfig();
  const res = await fetch(path.startsWith('http') ? path : `${c.apiUrl}${path}`, {
    method,
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'lishnu-hrms', authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) { const e = new Error(`GitHub ${method} ${path}: ${res.status} ${data?.message ?? ''}`.trim()); e.status = res.status; throw e; }
  return { data, link: res.headers.get('link') };
}

/** As the app itself (installation details). */
export const asApp = (path, opts) => request(path, { ...opts, token: appJwt() }).then((r) => r.data);

const tokens = new Map(); // installationId -> { token, expiresAt }
export async function installationToken(installationId) {
  const hit = tokens.get(String(installationId));
  if (hit && hit.expiresAt - Date.now() > 60_000) return hit.token;
  const data = await asApp(`/app/installations/${installationId}/access_tokens`, { method: 'POST' });
  tokens.set(String(installationId), { token: data.token, expiresAt: Date.parse(data.expires_at) });
  return data.token;
}

/** As an installation; follows pagination up to `maxPages`. `pick` selects the array from a page (e.g. repositories). */
export async function asInstallation(installationId, path, { maxPages = 5, pick } = {}) {
  const token = await installationToken(installationId);
  let url = path; const out = [];
  for (let i = 0; i < maxPages && url; i += 1) {
    const { data, link } = await request(url, { token });
    const items = pick ? pick(data) : data;
    if (!Array.isArray(items)) return data;
    out.push(...items);
    url = /<([^>]+)>;\s*rel="next"/.exec(link ?? '')?.[1] ?? null;
  }
  return out;
}

/** One call as an installation (e.g. POST a review). */
export async function installationCall(installationId, path, { method = 'GET', body } = {}) {
  const token = await installationToken(installationId);
  return (await request(path, { token, method, body })).data;
}

export function verifyWebhook(raw, signature) {
  const secret = ghConfig().webhookSecret;
  if (!secret || !signature?.startsWith('sha256=') || !Buffer.isBuffer(raw)) return false;
  const expected = Buffer.from(`sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`);
  const given = Buffer.from(signature);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

/** Signed, short-lived state for the install link: which company and user started it. */
const stateKey = () => crypto.createHash('sha256').update(`github-state:${env.JWT_ACCESS_SECRET}`).digest();
export function signState({ tenantId, userId }, ttlMs = 30 * 60_000) {
  const body = b64url({ t: tenantId, u: userId, e: Date.now() + ttlMs });
  return `${body}.${crypto.createHmac('sha256', stateKey()).update(body).digest('base64url')}`;
}
export function readState(state) {
  const [body, sig] = String(state ?? '').split('.');
  if (!body || !sig) return null;
  const good = crypto.createHmac('sha256', stateKey()).update(body).digest('base64url');
  if (good.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(good), Buffer.from(sig))) return null;
  const s = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  return s.e > Date.now() ? { tenantId: s.t, userId: s.u } : null;
}

export const installUrl = (state) => `${ghConfig().webUrl}/apps/${ghConfig().slug}/installations/new?state=${encodeURIComponent(state)}`;
