/**
 * AI HR assistant. The model never touches the database: it can only call the tools below, and every tool is
 * a read-only request to this same API, made with the asking user's own session. So the assistant sees exactly
 * what that person could see in the app (their data scope, their permissions, their company) and nothing more.
 *
 * Provider: any OpenAI-compatible chat completions API with tool calling. Defaults to Groq's free tier, which
 * does not train on API data; set AI_API_KEY (and optionally AI_BASE_URL, AI_MODEL) on the server.
 */
import http from 'node:http';
import { localDate, toBS, addDays } from '../hr/calendar.js';
import { logger } from '../../utils/logger.js';

export const aiConfig = () => ({
  apiKey: process.env.AI_API_KEY || '',
  baseUrl: (process.env.AI_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, ''),
  model: process.env.AI_MODEL || 'openai/gpt-oss-120b',
});

/*
 * Providers retire models (Groq shut down llama-3.3-70b-versatile on 16 Aug 2026). When the configured model is
 * gone, ask the provider which models it has, switch to the best available one for the life of the process and
 * log it, so the AI keeps working until AI_MODEL is updated.
 */
const PREFERRED = ['openai/gpt-oss-120b', 'qwen/qwen3.6-27b', 'openai/gpt-oss-20b', 'meta-llama/llama-4-maverick-17b-128e-instruct'];
const NOT_CHAT = /whisper|tts|guard|embed|orpheus|playai|distil|speech|vision-only|compound/i;
let liveModel = null;
export const resetLiveModel = () => { liveModel = null; };

async function pickModel(cfg, fetchImpl, failed) {
  try {
    const res = await fetchImpl(`${cfg.baseUrl}/models`, { headers: { authorization: `Bearer ${cfg.apiKey}` }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    const ids = ((await res.json()).data ?? []).map((m) => m.id).filter((id) => id && id !== failed && !NOT_CHAT.test(id));
    return PREFERRED.find((id) => ids.includes(id)) ?? ids[0] ?? null;
  } catch { return null; }
}

/** Extra settings some model families need (gpt-oss reasons first: keep that short so the answer fits). */
const tune = (model, payload) => (/gpt-oss/.test(model) ? { reasoning_effort: 'low', ...payload } : payload);

/**
 * POST /chat/completions with the configured model, falling back to an available model if the provider says the
 * model does not exist. Returns the fetch Response (or a Response-like object for a failure already read).
 */
export async function aiChat(payload, { fetchImpl = fetch, timeout = 45_000 } = {}) {
  const cfg = aiConfig();
  const call = (model) => fetchImpl(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({ ...tune(model, payload), model }),
    signal: AbortSignal.timeout(timeout),
  });
  const model = liveModel ?? cfg.model;
  const res = await call(model);
  if (res.ok || ![400, 404].includes(res.status)) return res;
  const text = await res.text().catch(() => '');
  if (res.status === 404 || /model.*(not.?found|decommission|does not exist|not supported)/i.test(text)) {
    const next = await pickModel(cfg, fetchImpl, model);
    if (next) {
      logger.warn({ from: model, to: next }, 'AI model not available; switched. Set AI_MODEL to keep this choice.');
      liveModel = next;
      return call(next);
    }
  }
  logger.warn({ status: res.status, body: text.slice(0, 300), model }, 'AI provider error');
  return { ok: false, status: res.status, text: async () => text, json: async () => JSON.parse(text || '{}') };
}

const DATE = { type: 'string', description: 'AD date YYYY-MM-DD' };
const fn = (name, description, properties = {}, required = []) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });

/** Tool -> API request. Each returns [path, query]. */
const TOOLS = {
  get_my_profile: { def: fn('get_my_profile', "The user's own employee profile: name, code, designation, department, branch, manager, joining date, shift."), call: () => ['/employees/me'] },
  get_my_leave_balance: { def: fn('get_my_leave_balance', "The user's own leave balances for the current fiscal year, per leave type."), call: () => ['/leave/balances/me'] },
  get_leave_types: { def: fn('get_leave_types', 'Leave types of the company and their rules (paid or not, days per year, half days allowed, approvals).'), call: () => ['/leave/types'] },
  list_leave_requests: {
    def: fn('list_leave_requests', 'Leave requests the user may see. mine=true for only their own. Managers and HR also see their team or company.', {
      mine: { type: 'boolean' }, status: { type: 'string', enum: ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'] }, from: DATE, to: DATE,
    }),
    call: (a) => ['/leave/requests', pick(a, ['mine', 'status', 'from', 'to'])],
  },
  who_is_on_leave: { def: fn('who_is_on_leave', 'Approved leave between two dates (inclusive), for the people the user may see.', { from: DATE, to: DATE }, ['from', 'to']), call: (a) => ['/leave/calendar', pick(a, ['from', 'to'])] },
  get_holidays: { def: fn('get_holidays', 'Public holidays of the current fiscal year.'), call: () => ['/leave/holidays'] },
  get_my_attendance: { def: fn('get_my_attendance', "The user's own attendance records and totals between two dates (max 62 days).", { from: DATE, to: DATE }, ['from', 'to']), call: (a) => ['/attendance/me', pick(a, ['from', 'to'])] },
  get_attendance_on_day: { def: fn('get_attendance_on_day', 'Daily attendance register for one date: who is present, late, on leave or not in yet, for the people the user may see.', { date: DATE }), call: (a) => ['/attendance/daily', pick(a, ['date'])] },
  get_attendance_summary: { def: fn('get_attendance_summary', 'Per-person attendance summary between two dates (max 62 days): working days, present, late, half-day and full-day leave, absent, holidays, weekly offs. Same figures payroll uses.', { from: DATE, to: DATE }, ['from', 'to']), call: (a) => ['/attendance/summary', pick(a, ['from', 'to'])] },
  get_attendance_rules: { def: fn('get_attendance_rules', 'Company attendance rules: office hours, grace minutes, weekly offs, half-day threshold, deductions.'), call: () => ['/attendance/policy'] },
  get_my_payslips: { def: fn('get_my_payslips', "The user's own payslips (gross, deductions, tax, net per month). Never other people's pay."), call: () => ['/payroll/payslips/me'] },
  list_my_tasks: { def: fn('list_my_tasks', 'Tasks assigned to the user that are not done, with due dates and projects.'), call: () => ['/tasks', { view: 'mine', status: 'open', pageSize: 50 }] },
  search_people: { def: fn('search_people', 'Company directory search by name: designation, department, branch, work email, phone where visible.', { search: { type: 'string' } }, ['search']), call: (a) => ['/directory', pick(a, ['search'])] },
  get_dashboard: { def: fn('get_dashboard', "The user's home dashboard: today's status, pending approvals, announcements, birthdays."), call: () => ['/dashboard'] },
};
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o?.[k] !== undefined && o[k] !== null && o[k] !== '').map((k) => [k, o[k]]));

/** Keep tool output small: drop ids and timestamps the model does not need, cap the size. */
function compact(value, depth = 0) {
  if (Array.isArray(value)) return value.slice(0, 60).map((v) => compact(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(id|.*Id|tenant.*|createdAt|updatedAt|deletedAt|meta|inMeta|outMeta|tokenHash|avatar.*|photo.*)$/.test(k) && k !== 'employeeId') continue;
      if (depth > 5) continue;
      out[k] = compact(v, depth + 1);
    }
    return out;
  }
  return value;
}
const clip = (s, n = 9000) => (s.length > n ? `${s.slice(0, n)}… (truncated)` : s);

/** An HTTP server on the loopback for the app itself, so tools go through the normal routes and permissions. */
const loopbacks = new WeakMap();
function loopback(expressApp) {
  let p = loopbacks.get(expressApp);
  if (!p) {
    p = new Promise((resolve) => { const s = http.createServer(expressApp); s.listen(0, '127.0.0.1', () => resolve(s.address().port)); s.unref(); });
    loopbacks.set(expressApp, p);
  }
  return p;
}

// node:http rather than fetch: fetch drops the Host header, and the workspace is chosen by host name.
function get(port, path, headers) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers, timeout: 20_000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', reject);
    r.end();
  });
}

export function apiCaller(req) {
  return async (path, query = {}) => {
    const port = await loopback(req.app);
    const qs = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString();
    const res = await get(port, `/api/v1${path}${qs ? `?${qs}` : ''}`, {
      authorization: req.get('authorization'), host: req.get('host'), 'x-forwarded-host': req.hostname,
      'x-forwarded-for': req.ip, 'x-forwarded-proto': req.protocol, 'x-requested-with': 'XMLHttpRequest', accept: 'application/json',
    });
    let body = {};
    try { body = JSON.parse(res.body); } catch { /* not JSON */ }
    if (res.status >= 400) return { error: res.status === 403 ? 'The user does not have access to this information.' : (body?.error?.message ?? `Request failed (${res.status})`) };
    return { data: compact(body.data), ...(body.meta?.total != null && { total: body.meta.total }) };
  };
}

function systemPrompt({ name, companyName, roles, tz }) {
  const today = localDate(new Date(), tz);
  const bs = toBS(today);
  const weekday = new Intl.DateTimeFormat('en-GB', { weekday: 'long', timeZone: 'UTC' }).format(new Date(`${today}T00:00:00Z`));
  return [
    `You are the HR assistant inside Lishnu HRMS for ${companyName}. You are talking to ${name} (roles: ${roles.join(', ') || 'employee'}).`,
    `Today is ${weekday}, ${bs.day} ${bs.monthName} ${bs.year} BS (${today} AD). Yesterday was ${addDays(today, -1)}. The company uses the Nepali calendar: write dates as "28 Mangsir 2083 (14 Dec 2026)". Tools take AD dates.`,
    'Rules:',
    '- Answer only from tool results. Never guess numbers, names, dates or policies. If a tool does not give the answer, say so and point to the right page in HRMS.',
    '- Use the tools whenever the question is about this company, its people or the user. Call several tools if needed.',
    '- If a tool says the user does not have access, tell them plainly that they cannot see that information. Never try to get around it.',
    "- Never reveal anyone's salary or pay except the user's own. Never give medical or personal details of other people.",
    '- You can explain, summarise and draft (for example a leave reason or a job description), but you never approve, reject or decide anything about hiring, pay, promotion or discipline: people decide.',
    '- Reply in the language the user writes in (English or Nepali, including romanised Nepali). Be short and clear; use a small list or table when it helps.',
  ].join('\n');
}

/**
 * Run one assistant turn. history: [{ role: 'user'|'assistant', content }]. Returns { answer, used: [toolNames] }.
 */
export async function ask({ history, callApi, who, fetchImpl = fetch }) {
  const messages = [{ role: 'system', content: systemPrompt(who) }, ...history.slice(-12)];
  const used = [];
  for (let round = 0; round < 6; round += 1) {
    const res = await aiChat({ messages, tools: Object.values(TOOLS).map((t) => t.def), tool_choice: 'auto', temperature: 0.2, max_tokens: 2500 }, { fetchImpl });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      logger.warn({ status: res.status, body: text.slice(0, 300) }, 'AI provider error');
      const e = new Error(res.status === 429 ? 'The AI service is busy (free limit reached). Please try again in a minute.' : 'The AI service did not answer. Please try again.');
      e.status = res.status === 429 ? 429 : 502;
      throw e;
    }
    const msg = (await res.json()).choices?.[0]?.message;
    if (!msg) throw Object.assign(new Error('The AI service gave an empty answer.'), { status: 502 });
    const calls = msg.tool_calls ?? [];
    if (!calls.length) return { answer: (msg.content ?? '').trim(), used };
    messages.push({ role: 'assistant', content: msg.content ?? '', tool_calls: calls });
    for (const c of calls) {
      const tool = TOOLS[c.function?.name];
      let result;
      if (!tool) result = { error: `Unknown tool ${c.function?.name}` };
      else {
        let args = {};
        try { args = JSON.parse(c.function.arguments || '{}'); } catch { /* ignore bad arguments */ }
        const [path, query] = tool.call(args);
        result = await callApi(path, query);
        used.push(c.function.name);
      }
      messages.push({ role: 'tool', tool_call_id: c.id, content: clip(JSON.stringify(result)) });
    }
  }
  return { answer: 'Sorry, I could not finish that. Please ask in a simpler way.', used };
}

export const TOOL_LABELS = {
  get_my_profile: 'your profile', get_my_leave_balance: 'your leave balance', get_leave_types: 'leave types', list_leave_requests: 'leave requests',
  who_is_on_leave: 'leave calendar', get_holidays: 'holidays', get_my_attendance: 'your attendance', get_attendance_on_day: 'daily attendance',
  get_attendance_summary: 'attendance summary', get_attendance_rules: 'attendance rules', get_my_payslips: 'your payslips', list_my_tasks: 'your tasks',
  search_people: 'directory', get_dashboard: 'dashboard',
};
