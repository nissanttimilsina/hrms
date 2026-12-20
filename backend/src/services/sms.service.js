import { sys } from '../database/index.js';
import { logger } from '../utils/logger.js';
import { decryptField } from './hr/field-crypto.js';

/**
 * SMS through a Nepali gateway that the company pays for itself (Sparrow SMS or Aakash SMS).
 * The gateway token is stored encrypted in the tenant setting `sms.config` and never returned
 * by the API. Phone numbers and message text are never logged.
 */
export const SMS_PROVIDERS = {
  SPARROW: { label: 'Sparrow SMS', url: 'https://api.sparrowsms.com/v2/sms/' },
  AAKASH: { label: 'Aakash SMS', url: 'https://sms.aakashsms.com/sms/v3/send' },
};
export const SMS_EVENTS = ['reminders', 'leave'];
export const SMS_MAX = 300;

/** A Nepali mobile number as the 10 digits the gateways expect (98XXXXXXXX / 97XXXXXXXX), or null. */
export function nepalMobile(raw) {
  if (!raw) return null;
  let d = String(raw).replace(/[^\d+]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (d.startsWith('00977')) d = d.slice(5);
  else if (d.startsWith('977') && d.length === 13) d = d.slice(3);
  return /^9[78]\d{8}$/.test(d) ? d : null;
}

export const smsText = (title, body) => {
  const s = [title, body].filter(Boolean).join(': ').replace(/\s+/g, ' ').trim();
  return s.length > SMS_MAX ? `${s.slice(0, SMS_MAX - 1)}…` : s;
};

/** Send one message to up to 100 numbers. Returns { ok, sent, error }. Never throws on gateway errors. */
export async function sendSms({ provider, token, sender, to, text, fetchImpl = globalThis.fetch }) {
  const p = SMS_PROVIDERS[provider];
  if (!p || !token) return { ok: false, sent: 0, error: 'SMS is not set up' };
  const numbers = [...new Set(to.map(nepalMobile).filter(Boolean))].slice(0, 100);
  if (!numbers.length) return { ok: false, sent: 0, error: 'No valid Nepali mobile number' };
  const form = new URLSearchParams(provider === 'SPARROW'
    ? { token, from: sender || '', to: numbers.join(','), text }
    : { auth_token: token, to: numbers.join(','), text });
  try {
    const res = await fetchImpl(p.url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form, signal: AbortSignal.timeout(15_000) });
    let json = null;
    try { json = await res.json(); } catch { /* not JSON */ }
    if (provider === 'SPARROW') {
      if (res.ok && Number(json?.response_code ?? 200) === 200) return { ok: true, sent: Number(json?.count ?? numbers.length) };
      return { ok: false, sent: 0, error: String(json?.response ?? `Sparrow SMS answered ${res.status}`).slice(0, 200) };
    }
    if (res.ok && json && json.error === false) return { ok: true, sent: json.data?.valid?.length ?? numbers.length };
    return { ok: false, sent: 0, error: String(json?.message ?? `Aakash SMS answered ${res.status}`).slice(0, 200) };
  } catch (err) {
    return { ok: false, sent: 0, error: err?.name === 'TimeoutError' ? 'The SMS gateway did not answer in time' : 'Could not reach the SMS gateway' };
  }
}

/** The tenant's SMS setup with the token decrypted (worker use only). */
export async function smsConfig(tenantId) {
  const row = await sys.TenantSetting.findOne({ where: { tenantId, key: 'sms.config' } });
  const v = row?.value;
  if (!v?.provider || !v.tokenEnc) return null;
  return { provider: v.provider, sender: v.sender ?? '', events: v.events ?? {}, token: decryptField(v.tokenEnc) };
}

/** Worker job: text the users linked to these ids, when the company has SMS on for this kind of message. */
export async function deliverSms({ tenantId, userIds, text, event }, { fetchImpl } = {}) {
  const cfg = await smsConfig(tenantId);
  if (!cfg || !cfg.events?.[event]) return { skipped: true };
  const users = await sys.User.findAll({ where: { tenantId, id: userIds, status: 'ACTIVE' }, attributes: ['employeeId'] });
  const empIds = users.map((u) => u.employeeId).filter(Boolean);
  if (!empIds.length) return { sent: 0 };
  const emps = await sys.Employee.findAll({ where: { tenantId, id: empIds }, attributes: ['phone'] });
  const to = emps.map((e) => e.phone).filter(Boolean);
  if (!to.length) return { sent: 0 };
  const r = await sendSms({ ...cfg, to, text, fetchImpl });
  if (!r.ok) logger.warn({ tenantId, event, error: r.error }, 'sms not sent');
  else logger.info({ tenantId, event, sent: r.sent }, 'sms sent');
  return r;
}
