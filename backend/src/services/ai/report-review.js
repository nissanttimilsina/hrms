/**
 * AI review of daily work reports (company setting "work.ai_report_review"). A submitted report is read together
 * with the day's evidence: the tasks it names (their "Done when", status and progress), what the person finished
 * that day, the timer and the hours at work. The AI gives 1 to 5 stars and short, specific feedback, and the report
 * is marked reviewed. A manager can still review it again and change the stars.
 */
import { Op } from 'sequelize';
import { app, systemDb, withTenant } from '../../database/index.js';
import { aiConfig, aiChat } from './assistant.js';
import { notifyUsers } from '../hr/notify.js';
import { label } from '../work.service.js';
import { localDate } from '../hr/calendar.js';
import { getTenantContext, evaluateAccess } from '../subscription.service.js';
import { logger } from '../../utils/logger.js';
import { getQueue, QUEUES } from '../../jobs/queues.js';

export const SETTING = 'work.ai_report_review';
const SETTLE_MS = 15_000;
const PER_RUN = 15;

const SYSTEM = `You review an employee's daily work report for a small software company in Nepal, like a fair team lead.
Return JSON only: {"rating": 1-5, "feedback": string, "scores": {"output": 1-5, "clarity": 1-5, "focus": 1-5}}.
output: how much real work was done for the hours (tasks finished, progress moved, size of the tasks).
clarity: whether the report says concretely what was done, with results, problems and a plan.
focus: whether the time went to the planned, important tasks.
rating: the overall stars, usually close to the average of the three. Use the whole range: 5 = excellent day,
4 = good, 3 = acceptable, 2 = little done or a vague report, 1 = almost nothing done or nothing reported.
feedback: 2 to 4 short sentences in simple English: what was good (name the tasks), and one concrete thing to do
better tomorrow. Be specific and kind. Do not invent work that is not in the evidence.`;

const fmtH = (m) => `${Math.floor(m / 60)} h ${m % 60} min`;

async function evidence(t, r, tz) {
  const items = await app.WorkReportItem.findAll({ where: { reportId: r.id }, include: [{ model: app.Task, as: 'task', attributes: ['id', 'number', 'seq', 'title', 'description', 'status', 'progress', 'estimateHours', 'trackedMinutes'], include: [{ model: app.Project, as: 'project', attributes: ['id', 'code', 'name'] }] }], transaction: t });
  const att = await app.AttendanceRecord.findOne({ where: { employeeId: r.employeeId, workDate: r.reportDate }, attributes: ['clockIn', 'clockOut', 'workedMinutes'], transaction: t });
  const since = new Date(`${r.reportDate}T00:00:00Z`); since.setUTCDate(since.getUTCDate() - 1);
  const finished = (await app.Task.findAll({ where: { assigneeId: r.employeeId, deletedAt: null, status: ['DONE', 'IN_REVIEW'], updatedAt: { [Op.gte]: since } }, attributes: ['id', 'number', 'seq', 'title', 'completedAt', 'updatedAt', 'status'], include: [{ model: app.Project, as: 'project', attributes: ['id', 'code'] }], transaction: t }))
    .filter((k) => localDate(new Date(k.completedAt ?? k.updatedAt), tz) === r.reportDate);
  const timed = (await app.TaskTimeEntry.findAll({ where: { employeeId: r.employeeId, startedAt: { [Op.gte]: since } }, attributes: ['minutes', 'startedAt'], transaction: t }))
    .filter((e) => localDate(new Date(e.startedAt), tz) === r.reportDate).reduce((s, e) => s + (e.minutes ?? 0), 0);
  return [
    `Date: ${r.reportDate}`,
    att?.clockIn ? `At work: ${att.workedMinutes ? fmtH(att.workedMinutes) : 'clocked in'}` : 'Attendance: no check-in recorded',
    timed ? `Timer on tasks: ${fmtH(timed)}` : null,
    `Hours in the report: ${Number(r.hours ?? 0)}`,
    `Summary: ${r.summary || '(none)'}`,
    `Problems: ${r.challenges || '(none)'}`,
    `Plan for tomorrow: ${r.planNext || '(none)'}`,
    items.length ? `Lines:\n${items.map((i) => `- ${i.task ? `${label(i.task)} ${i.task.title} [${i.task.status}, ${i.task.progress}%${i.task.estimateHours ? `, estimate ${Number(i.task.estimateHours)} h` : ''}]` : 'Other work'}: ${i.description} (${Number(i.hours ?? 0)} h${i.completed ? ', finished' : ''})${i.task?.description ? `\n  Task details: ${i.task.description.replace(/\s+/g, ' ').slice(0, 300)}` : ''}`).join('\n')}` : 'Lines: none',
    finished.length ? `Tasks finished that day: ${finished.map((k) => `${label(k)} ${k.title}`).join('; ')}` : 'Tasks finished that day: none',
  ].filter(Boolean).join('\n');
}

async function askAi(text, fetchImpl) {
  const res = await aiChat({ temperature: 0.2, max_tokens: 1500, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: text }] }, { fetchImpl });
  if (!res.ok) throw new Error(`AI ${res.status}`);
  const raw = (await res.json()).choices?.[0]?.message?.content ?? '';
  const out = JSON.parse(raw.replace(/^```(?:json)?|```$/g, '').trim());
  const rating = Math.min(5, Math.max(1, Math.round(Number(out.rating))));
  if (!Number.isFinite(rating)) throw new Error('AI gave no rating');
  const sc = out.scores ?? {};
  const part = (n) => (Number.isFinite(Number(n)) ? Math.min(5, Math.max(1, Math.round(Number(n)))) : null);
  return { rating, feedback: String(out.feedback ?? '').trim().slice(0, 1500), scores: { output: part(sc.output), clarity: part(sc.clarity), focus: part(sc.focus) } };
}

export async function aiReportReviewOn(t) {
  const row = await app.TenantSetting.findOne({ where: { key: SETTING }, transaction: t });
  return row ? !!row.value?.enabled : true; // on unless a manager turned it off
}

/** Review one submitted report. Returns the rating, or null when it was not reviewed. */
export async function reviewReport(t, r, { tz = 'Asia/Kathmandu', fetchImpl = fetch } = {}) {
  if (r.status !== 'SUBMITTED' || !aiConfig().apiKey) return null;
  let v;
  try { v = await askAi(await evidence(t, r, tz), fetchImpl); } catch (err) {
    logger.warn({ err: err.message, reportId: r.id }, 'AI report review failed; will retry');
    return null;
  }
  const breakdown = [v.scores.output && `Work done ${v.scores.output}/5`, v.scores.clarity && `Report ${v.scores.clarity}/5`, v.scores.focus && `Focus ${v.scores.focus}/5`].filter(Boolean).join(' · ');
  const feedback = `${v.feedback}${breakdown ? `\n\n${breakdown}` : ''}\n\nReviewed by AI. Your manager can change this.`;
  await r.update({ status: 'APPROVED', rating: v.rating, feedback, reviewerId: null, reviewedAt: new Date() }, { transaction: t });
  const uid = (await app.User.findOne({ where: { employeeId: r.employeeId }, attributes: ['id'], transaction: t }))?.id;
  if (uid) await notifyUsers(t, [uid], { type: 'work_report', title: `Your report for ${r.reportDate} was reviewed: ${'★'.repeat(v.rating)}${'☆'.repeat(5 - v.rating)}`, body: v.feedback, link: `/work-reports/${r.id}`, email: true });
  return v.rating;
}

/** Reports waiting for review in one company (oldest first). */
export async function reviewWaitingReports(t, { tz, now = new Date(), force = false, fetchImpl = fetch, limit = PER_RUN } = {}) {
  const where = { status: 'SUBMITTED', ...(force ? {} : { submittedAt: { [Op.lte]: new Date(now.getTime() - SETTLE_MS) } }) };
  const reports = await app.WorkReport.findAll({ where, order: [['submittedAt', 'ASC']], limit, transaction: t });
  const out = { reviewed: 0, waiting: 0 };
  for (const r of reports) {
    if (await reviewReport(t, r, { tz, fetchImpl })) out.reviewed += 1; else out.waiting += 1;
  }
  return out;
}

/** Review one report right after it is submitted (queued with a short delay by the report route). */
export async function reviewSubmittedReport({ tenantId, reportId, timezone }) {
  if (!aiConfig().apiKey) return null;
  return withTenant(tenantId, async (t) => {
    if (!(await aiReportReviewOn(t))) return null;
    const r = await app.WorkReport.findByPk(reportId, { transaction: t });
    return r ? reviewReport(t, r, { tz: timezone || 'Asia/Kathmandu' }) : null;
  });
}

/** Queue the review of a just-submitted report a few seconds from now. Falls back to the 5-minute sweep. */
export async function queueReportReview({ tenantId, reportId, timezone }) {
  try {
    const q = getQueue(QUEUES.SUBSCRIPTIONS);
    if (q && aiConfig().apiKey) await q.add('ai-report-review', { tenantId, reportId, timezone }, { delay: 15_000, jobId: `ai-report-review:${reportId}:${Date.now()}`, removeOnComplete: 100, removeOnFail: 100 });
  } catch (err) { logger.warn({ err: err.message }, 'could not queue the report review; the sweep will do it'); }
}

export async function aiReportReviews(now = new Date()) {
  if (!aiConfig().apiKey) return { reviewed: 0 };
  const tenants = await systemDb.query("SELECT id, timezone FROM tenants WHERE status = 'ACTIVE'", { type: 'SELECT' });
  let reviewed = 0;
  for (const { id, timezone } of tenants) {
    try {
      const ctx = await getTenantContext(id);
      if (!ctx?.features.includes('tasks') || evaluateAccess(ctx).state === 'BLOCKED') continue;
      // One report per transaction so a slow AI answer holds nothing else up.
      const ids = await withTenant(id, async (t) => (await aiReportReviewOn(t)
        ? (await app.WorkReport.findAll({ where: { status: 'SUBMITTED', submittedAt: { [Op.lte]: new Date(now.getTime() - SETTLE_MS) } }, attributes: ['id'], order: [['submittedAt', 'ASC']], limit: PER_RUN, transaction: t })).map((r) => r.id)
        : []));
      for (const rid of ids) {
        const ok = await withTenant(id, async (t) => {
          const r = await app.WorkReport.findByPk(rid, { transaction: t });
          return r ? reviewReport(t, r, { tz: timezone || 'Asia/Kathmandu' }) : null;
        });
        if (ok) reviewed += 1;
      }
    } catch (err) { logger.error({ err, tenantId: id }, 'AI report reviews failed'); }
  }
  return { reviewed };
}
