import { randomBytes, createHash } from 'node:crypto';
import { AccessDenied, SessionEnded } from './errors.js';
import { rpc } from './rpc.js';

const origin = 'https://lishnu.hrms.lishnutech.com';
const resource = origin + '/api/v1/mcp';
const root = '/api/v1/auth/mcp';
const scope = 'merojodi.read';
const random = () => randomBytes(32).toString('base64url');
const digest = s => createHash('sha256').update(s).digest('base64url');
const valid = s => typeof s === 'string' && /^[A-Za-z0-9_-]{43}$/.test(s);
const key = (kind, token) => 'mcp:merojodi:v1:' + kind + ':' + digest(token);
const chatgpt = 'https://chatgpt.com/connector_platform_oauth_redirect';
// Hosted Claude apps (claude.ai, Desktop, mobile) use this public-client callback with DCR and PKCE.
export const claude = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];
const appName = uri => claude.includes(uri) ? 'Claude' : 'ChatGPT';
// Clients registered before Claude support stored a single redirect.
const registered = client => client?.redirects ?? (client?.redirect ? [client.redirect] : []);

const LIFETIME_MS = 7 * 86400000;

export function routes(router, { redis, session, connect, signedIn, read, work, callback, onError = () => {} }) {
  const manage = 'hrms.manage';
  const scopes = work ? [scope, manage] : [scope];
  const redirect = callback || chatgpt;
  if (redirect !== chatgpt &&
      !/^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]+$/.test(redirect)) throw Error('Invalid MCP redirect');
  const redirects = [redirect, ...claude];
  // RFC 8707: clients should send resource; when omitted the only resource here is implied.
  const forUs = r => r === undefined || r === resource;
  const save = async (kind, data, ttl) => {
    const token = random();
    await redis.set(key(kind, token), JSON.stringify(data), 'EX', ttl);
    return token;
  };
  async function get(kind, token, consume = false) {
    if (!valid(token)) return null;
    const k = key(kind, token);
    return JSON.parse(await (consume ? redis.call('GETDEL', k) : redis.get(k)));
  }
  const wrap = fn => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (req.hostname !== new URL(origin).hostname) return res.sendStatus(404);
    try { return await fn(req, res); } catch (err) {
      if (err instanceof AccessDenied) return res.status(403).json({ error: 'access_denied', error_description: err.message });
      onError(err, req);
      return res.status(503).json({ error: 'temporarily_unavailable' });
    }
  };
  const metadata = origin + '/.well-known/oauth-protected-resource/api/v1/mcp';
  // Clients reconnect on 401. Any other status makes them retry a connection that cannot recover.
  const unauthorized = (res, error = '') =>
    res.set('WWW-Authenticate', `Bearer ${error}resource_metadata="${metadata}", scope="${scope}"`).sendStatus(401);
  for (const path of ['/.well-known/oauth-protected-resource', new URL(metadata).pathname]) {
    router.get(path, wrap((_, res) => res.json({ resource, authorization_servers: [origin],
      bearer_methods_supported: ['header'], scopes_supported: scopes })));
  }
  router.get('/.well-known/oauth-authorization-server', wrap((_, res) => res.json({
    issuer: origin, authorization_endpoint: origin + root + '/authorize', token_endpoint: origin + root + '/token',
    registration_endpoint: origin + root + '/register', response_types_supported: ['code'],
    authorization_response_iss_parameter_supported: true, code_challenge_methods_supported: ['S256'],
    grant_types_supported: ['authorization_code', 'refresh_token'], token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...scopes, 'offline_access'],
  })));
  router.post(root + '/register', wrap(async (req, res) => {
    const uris = req.body?.redirect_uris;
    if (!Array.isArray(uris) || uris.length < 1 || uris.length > claude.length || new Set(uris).size !== uris.length ||
        uris.some(u => !redirects.includes(u)) || (uris.length > 1 && uris.some(u => !claude.includes(u))))
      return res.status(400).json({ error: 'invalid_redirect_uri' });
    const client_id = await save('client', { redirects: uris }, 365 * 86400);
    return res.status(201).json({ client_id, redirect_uris: uris, token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] });
  }));
  router.get(root + '/authorize', wrap(async (req, res) => {
    const q = req.query;
    const redirect = q.redirect_uri;
    if (!forUs(q.resource) || !redirects.includes(redirect) || q.response_type !== 'code' ||
        q.code_challenge_method !== 'S256' || !valid(q.code_challenge) ||
        typeof q.state !== 'string' || !q.state || q.state.length > 4096 ||
        (q.scope && (typeof q.scope !== 'string' || q.scope.split(' ').some(s => ![...scopes, 'offline_access'].includes(s)))) ||
        !registered(await get('client', q.client_id)).includes(redirect)) return res.sendStatus(400);
    const name = appName(redirect);
    // Claude requests the scope named in WWW-Authenticate, so the person picks the access level here instead.
    const choose = !!work && name === 'Claude';
    const managing = !choose && !!work && !!q.scope?.split(' ').includes(manage);
    if (managing && q.scope.split(' ').includes(scope)) return res.sendStatus(400);
    const ticket = await save('consent', { managing, choose, client: q.client_id, challenge: q.code_challenge, state: q.state, redirect }, 300);
    res.cookie('mcp_consent', digest(ticket), { path: root, secure: true, httpOnly: true, sameSite: 'strict', maxAge: 300000 });
    res.set('Content-Security-Policy', `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' ${new URL(redirect).origin}`);
    const manageText = `Allow ${name} to read team performance and reports, create and edit projects, assign, comment on and review tasks, link pull requests, replace and submit your reports, file reports for employees if you are an administrator, and review team reports. Changes are audited and can notify colleagues. This applies within your HRMS permissions`;
    const readText = `Allow ${name} to read task titles, assignees, deadlines, statuses and progress visible to your current account`;
    const buttons = choose
      ? '<button name="decision" value="manage">Allow work management</button> <button name="decision" value="allow">Allow read-only access</button>'
      : `<button name="decision" value="allow">Allow ${managing ? 'work management' : 'read-only access'}</button>`;
    return res.type('html').send(`<!doctype html><title>Lishnu HRMS</title><h1>Connect ${choose ? 'Lishnu HRMS' : managing ? 'all accessible HRMS projects' : 'MeroJodi'} to ${name}?</h1>
      <p>Sign in to Lishnu HRMS in another tab first. ${choose ? `Work management: ${manageText}. Read-only: ${readText} in MeroJodi. Either choice lasts` : managing ? manageText : readText} for up to 7 days, also after you sign out of this browser. To disconnect sooner, open Account security in HRMS and sign out of ${name} connector.</p>
      <form method="post" action="${root}/authorize"><input type="hidden" name="ticket" value="${ticket}">
      ${buttons} <button name="decision" value="deny">Cancel</button></form>`);
  }));
  router.post(root + '/authorize', wrap(async (req, res) => {
    const { ticket, decision } = req.body;
    if (req.get('origin') !== origin || !valid(ticket) || req.cookies.mcp_consent !== digest(ticket)) return res.sendStatus(403);
    const c = await get('consent', ticket, true);
    if (!c || !redirects.includes(c.redirect)) return res.sendStatus(400);
    const next = new URL(c.redirect);
    next.searchParams.set('state', c.state);
    next.searchParams.set('iss', origin);
    if (decision === 'allow' || (decision === 'manage' && c.choose)) {
      const managing = c.managing || decision === 'manage';
      const approver = await session(req.cookies.hrms_rt, managing).catch(err => {
        if (err instanceof SessionEnded) return null;
        throw err;
      });
      if (!approver) return res.status(403).send(`Sign in to Lishnu HRMS first, then reconnect from ${appName(c.redirect)}.`);
      const user = await connect({ ...approver, name: `${appName(c.redirect)} connector`, ttlMs: LIFETIME_MS, req });
      const code = await save('code', { ...c, managing, user: managing ? { ...user, work: true } : user, until: Date.now() + LIFETIME_MS }, 60);
      next.searchParams.set('code', code);
    } else next.searchParams.set('error', 'access_denied');
    return res.redirect(303, next.href);
  }));
  router.post(root + '/token', wrap(async (req, res) => {
    const q = req.body;
    const invalid = () => res.status(400).json({ error: 'invalid_grant' });
    if (!forUs(q.resource) || !valid(q.client_id)) return invalid();
    let c;
    if (q.grant_type === 'authorization_code') {
      if (typeof q.code_verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(q.code_verifier)) return invalid();
      c = await get('code', q.code, true);
      if (!c || digest(q.code_verifier) !== c.challenge || q.redirect_uri !== c.redirect) return invalid();
    } else if (q.grant_type === 'refresh_token') {
      const held = await get('refresh', q.refresh_token);
      if (!held || held.client !== q.client_id || !await signedIn(held.user)) return invalid();
      c = await get('refresh', q.refresh_token, true);
    } else return invalid();
    if (!c || c.client !== q.client_id || !redirects.includes(c.redirect)) return invalid();
    const granted = c.user.work ? manage : scope;
    // Claude may repeat its original request scope; the access chosen on the consent page still applies.
    const accepted = [granted, 'offline_access', ...(c.user.work && claude.includes(c.redirect) ? [scope] : [])];
    if ((c.user.work && !work) || (q.scope && (typeof q.scope !== 'string' ||
        q.scope.split(' ').some(s => !accepted.includes(s))))) return invalid();
    const ttl = Math.floor((c.until - Date.now()) / 1000);
    if (ttl < 1) return invalid();
    const expires_in = Math.min(ttl, 1800);
    return res.json({ token_type: 'Bearer', scope: granted, expires_in,
      access_token: await save('access', c.user, expires_in),
      refresh_token: await save('refresh', { user: c.user, until: c.until, client: c.client, redirect: c.redirect }, ttl) });
  }));
  router.post('/api/v1/mcp', wrap(async (req, res) => {
    if (req.get('origin') && ![origin, 'https://chatgpt.com', ...claude.map(u => new URL(u).origin)].includes(req.get('origin'))) return res.sendStatus(403);
    const token = /^Bearer ([\w-]{43})$/.exec(req.get('authorization') || '')?.[1];
    const user = await get('access', token);
    if (!user || (user.work && !work)) return unauthorized(res);
    if (!req.is('application/json')) return res.sendStatus(415);
    let reply;
    try { reply = user.work ? await work(req, user) : await rpc(req.body, () => read(user)); } catch (err) {
      if (err instanceof SessionEnded) return unauthorized(res, 'error="invalid_token", error_description="Sign in to Lishnu HRMS and connect again", ');
      throw err;
    }
    return reply ? res.json(reply) : res.status(202).end();
  }));
  router.all('/api/v1/mcp', (_, res) => res.set('Allow', 'POST').sendStatus(405));
}
