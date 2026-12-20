/**
 * Daily HR reminders (worker job `hr-reminders`, 10:00 Kathmandu):
 *  - surveys: people who have not answered, 2 days before and on the closing day
 *  - performance reviews: self reviews, manager reviews and peer feedback, 3 days before,
 *    the day before and on the due date, then every 3 days while overdue (up to 2 weeks)
 *  - approvals: one daily summary for each approver with leave, expense or request items
 *    that have waited more than a day
 * Each reminder goes in-app and by email, and by SMS when the company turned SMS reminders on.
 * Companies switch each kind off in Settings (tenant setting `reminders`).
 */
import { Op } from 'sequelize';
import { app, systemDb, withTenant } from '../../database/index.js';
import { notifyUsers, usersWithPermission, userIdForEmployee } from './notify.js';
import { localDate } from './calendar.js';
import { getTenantContext, evaluateAccess } from '../subscription.service.js';
import { logger } from '../../utils/logger.js';

export const REMINDER_DEFAULTS = { surveys: true, reviews: true, approvals: true };
const DAY = 86_400_000;
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY);

/** When to remind about a due date: 3 days before, the day before, on the day, then every 3 days late for 2 weeks. */
export function dueNudge(due, today) {
  if (!due) return null;
  const left = daysBetween(today, due);
  if (left === 3) return 'is due in 3 days';
  if (left === 1) return 'is due tomorrow';
  if (left === 0) return 'is due today';
  if (left < 0 && -left <= 14 && (-left - 1) % 3 === 0) return `was due on ${due}`;
  return null;
}

/** Send at most one notification with this type and title to a user within 20 hours. */
async function remind(t, userIds, n) {
  let sent = 0;
  for (const userId of [...new Set(userIds.filter(Boolean))]) {
    const recent = await app.Notification.count({ where: { userId, type: n.type, title: n.title, createdAt: { [Op.gt]: new Date(Date.now() - 20 * 3_600_000) } }, transaction: t });
    if (recent) continue;
    await notifyUsers(t, [userId], { ...n, email: true, sms: 'reminders' });
    sent += 1;
  }
  return sent;
}

async function surveyReminders(t, today) {
  const surveys = await app.Survey.findAll({ where: { status: 'OPEN' }, transaction: t });
  let sent = 0;
  for (const s of surveys) {
    let title = null;
    if (s.closesOn) {
      const left = daysBetween(today, s.closesOn);
      if (left === 2) title = `Survey closes in 2 days: ${s.title}`;
      else if (left === 0) title = `Last day to answer: ${s.title}`;
    } else if (s.openedAt && daysBetween(localDate(s.openedAt, 'Asia/Kathmandu'), today) === 3) title = `Reminder: ${s.title}`;
    if (!title) continue;
    const waiting = await app.SurveyParticipant.findAll({ where: { surveyId: s.id, responded: false }, attributes: ['employeeId'], transaction: t });
    const users = await app.User.findAll({ where: { employeeId: waiting.map((p) => p.employeeId), status: 'ACTIVE' }, attributes: ['id'], transaction: t });
    sent += await remind(t, users.map((u) => u.id), { type: 'survey.reminder', title: title.slice(0, 200), body: s.anonymous ? 'It takes a few minutes. Your answers are anonymous.' : 'It takes a few minutes.', link: `/surveys/${s.id}` });
  }
  return sent;
}

async function reviewReminders(t, today) {
  const cycles = await app.AppraisalCycle.findAll({ where: { status: 'ACTIVE' }, transaction: t });
  let sent = 0;
  for (const c of cycles) {
    // Self reviews
    const selfNudge = dueNudge(c.selfReviewDue, today);
    if (selfNudge) {
      const rows = await app.Appraisal.findAll({ where: { cycleId: c.id, status: 'SELF_REVIEW' }, attributes: ['employeeId'], transaction: t });
      const users = await app.User.findAll({ where: { employeeId: rows.map((a) => a.employeeId), status: 'ACTIVE' }, attributes: ['id'], transaction: t });
      sent += await remind(t, users.map((u) => u.id), { type: 'appraisal.reminder', title: `${c.name}: your self review ${selfNudge}`.slice(0, 200), body: 'Rate your goals and competencies, then submit it to your manager.', link: '/me/appraisals' });
    }
    const mgrNudge = dueNudge(c.managerReviewDue, today);
    if (!mgrNudge) continue;
    // Manager reviews, grouped per reviewer. Reviews without a reviewer go to HR.
    const pending = await app.Appraisal.findAll({ where: { cycleId: c.id, status: ['SELF_REVIEW', 'MANAGER_REVIEW'] }, attributes: ['id', 'reviewerId', 'status'], transaction: t });
    const perUser = new Map();
    for (const a of pending) {
      if (a.status === 'SELF_REVIEW' && !(c.selfReviewDue && c.selfReviewDue < today)) continue; // still the employee's turn
      const to = a.reviewerId ? [await userIdForEmployee(t, a.reviewerId)] : await usersWithPermission(t, 'appraisals:approve');
      for (const u of to.filter(Boolean)) perUser.set(u, (perUser.get(u) ?? 0) + 1);
    }
    for (const [userId, n] of perUser) {
      sent += await remind(t, [userId], { type: 'appraisal.reminder', title: `${c.name}: ${n} manager review${n === 1 ? '' : 's'} ${mgrNudge}`.slice(0, 200), body: 'Open the review, rate each goal and competency, then submit it.', link: '/appraisals' });
    }
    // Peer feedback that was asked for and not given
    const asks = await app.AppraisalFeedback.findAll({ where: { submittedAt: null, appraisalId: pending.map((a) => a.id) }, attributes: ['fromEmployeeId'], transaction: t });
    const peers = await app.User.findAll({ where: { employeeId: [...new Set(asks.map((f) => f.fromEmployeeId))], status: 'ACTIVE' }, attributes: ['id'], transaction: t });
    sent += await remind(t, peers.map((u) => u.id), { type: 'appraisal.reminder', title: `${c.name}: feedback you were asked for ${mgrNudge}`.slice(0, 200), body: 'Your answers go to the reviewer, not to the person.', link: '/me/appraisals?tab=feedback' });
  }
  return sent;
}

async function approvalReminders(t, features) {
  const before = new Date(Date.now() - DAY);
  const counts = new Map(); // userId -> { leave, expenses, requests }
  const add = (ids, k) => { for (const u of ids.filter(Boolean)) { const c = counts.get(u) ?? { leave: 0, expenses: 0, requests: 0 }; c[k] += 1; counts.set(u, c); } };
  if (features.includes('leave')) {
    const rows = await app.LeaveRequest.findAll({ where: { status: 'PENDING', createdAt: { [Op.lt]: before } }, attributes: ['employeeId', 'currentLevel'], transaction: t });
    let hr;
    for (const r of rows) {
      if (r.currentLevel <= 1) {
        const emp = await app.Employee.findByPk(r.employeeId, { attributes: ['managerId'], transaction: t });
        const mgr = await userIdForEmployee(t, emp?.managerId);
        if (mgr) { add([mgr], 'leave'); continue; }
      }
      hr ??= await usersWithPermission(t, 'leave:approve');
      add(hr, 'leave');
    }
  }
  if (features.includes('expenses')) {
    const rows = await app.ExpenseClaim.findAll({ where: { status: ['SUBMITTED', 'MANAGER_APPROVED'], createdAt: { [Op.lt]: before } }, attributes: ['status', 'managerUserId', 'createdBy'], transaction: t });
    let fin;
    for (const c of rows) {
      if (c.status === 'SUBMITTED' && c.managerUserId) { add([c.managerUserId], 'expenses'); continue; }
      fin ??= await usersWithPermission(t, 'expenses:approve');
      add(fin.filter((u) => u !== c.createdBy), 'expenses');
    }
  }
  if (features.includes('workflows')) {
    const reqs = await app.WorkflowRequest.findAll({ where: { status: 'PENDING', createdAt: { [Op.lt]: before } }, attributes: ['id'], transaction: t });
    const steps = await app.WorkflowRequestStep.findAll({ where: { status: 'PENDING', requestId: reqs.map((r) => r.id) }, attributes: ['approverIds'], transaction: t });
    for (const s of steps) add(s.approverIds ?? [], 'requests');
  }
  let sent = 0;
  for (const [userId, c] of counts) {
    const total = c.leave + c.expenses + c.requests;
    const parts = [c.leave && `${c.leave} leave`, c.expenses && `${c.expenses} expense claim${c.expenses === 1 ? '' : 's'}`, c.requests && `${c.requests} request${c.requests === 1 ? '' : 's'}`].filter(Boolean);
    const link = c.leave >= c.expenses && c.leave >= c.requests ? '/leave/approvals' : c.expenses >= c.requests ? '/expenses' : '/requests';
    sent += await remind(t, [userId], { type: 'approvals.reminder', title: `${total} item${total === 1 ? '' : 's'} waiting for your approval`, body: `${parts.join(', ')}, waiting more than a day.`, link });
  }
  return sent;
}

/** One tenant, inside its RLS context. */
export async function tenantHrReminders(tenantId, today, features) {
  return withTenant(tenantId, async (t) => {
    const row = await app.TenantSetting.findOne({ where: { key: 'reminders' }, transaction: t });
    const on = { ...REMINDER_DEFAULTS, ...(row?.value ?? {}) };
    const out = { surveys: 0, reviews: 0, approvals: 0 };
    if (on.surveys && features.includes('engagement')) out.surveys = await surveyReminders(t, today);
    if (on.reviews && features.includes('kpi_appraisal')) out.reviews = await reviewReminders(t, today);
    if (on.approvals) out.approvals = await approvalReminders(t, features);
    return out;
  });
}

export async function hrReminders() {
  const tenants = await systemDb.query("SELECT id, timezone FROM tenants WHERE status = 'ACTIVE'", { type: 'SELECT' });
  let processed = 0;
  for (const { id, timezone } of tenants) {
    try {
      const ctx = await getTenantContext(id);
      if (!ctx || ['BLOCKED', 'READ_ONLY'].includes(evaluateAccess(ctx).state)) continue;
      await tenantHrReminders(id, localDate(new Date(), timezone || 'Asia/Kathmandu'), ctx.features ?? []);
      processed += 1;
    } catch (err) { logger.error({ err, tenantId: id }, 'hr reminders failed'); }
  }
  return { processed };
}
