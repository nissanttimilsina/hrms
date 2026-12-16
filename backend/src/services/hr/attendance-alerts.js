/**
 * Daily attendance follow-up (worker, every morning, for the previous day):
 * - employees: missing check-out, no attendance on a working day (missing check-in / absence), late arrival;
 * - managers + HR: someone reached the monthly repeated-lateness threshold;
 * - HR: one summary line for the day.
 * Follows each company's attendance policy switches. Idempotent per day.
 */
import { Op } from 'sequelize';
import { systemDb, withTenant, app } from '../../database/index.js';
import { getTenantContext, evaluateAccess } from '../subscription.service.js';
import { getPolicy, loadCalendar } from './attendance.js';
import { notifyUsers, usersWithPermission, userIdForEmployee } from './notify.js';
import { localDate, addDays, toBS, bsMonthRange, localMinutes, timeToMinutes } from './calendar.js';
import { logger } from '../../utils/logger.js';
import { wrapUpDraft } from '../task-extras.js';

async function once(t, userIds, n) {
  const ids = [...new Set(userIds.filter(Boolean))];
  const fresh = [];
  for (const id of ids) if (!(await app.Notification.count({ where: { userId: id, type: n.type, title: n.title }, transaction: t }))) fresh.push(id);
  if (fresh.length) await notifyUsers(t, fresh, n);
  return fresh.length;
}

export async function tenantAttendanceAlerts(tenantId, date) {
  return withTenant(tenantId, async (t) => {
    const policy = await getPolicy(t);
    const [emps, records, leaves, cal] = [
      await app.Employee.findAll({ where: { deletedAt: null, status: { [Op.ne]: 'TERMINATED' }, joinedOn: { [Op.lte]: date }, [Op.or]: [{ exitedOn: null }, { exitedOn: { [Op.gte]: date } }] }, attributes: ['id', 'firstName', 'lastName', 'branchId', 'shiftId', 'managerId'], transaction: t }),
      await app.AttendanceRecord.findAll({ where: { workDate: date }, transaction: t }),
      await app.LeaveRequest.findAll({ where: { status: 'APPROVED', startDate: { [Op.lte]: date }, endDate: { [Op.gte]: date } }, attributes: ['employeeId', 'halfDay'], transaction: t }),
      await loadCalendar(t, { from: date, to: date, policy }),
    ];
    const rec = new Map(records.map((r) => [r.employeeId, r]));
    const onLeave = new Set(leaves.filter((l) => !l.halfDay).map((l) => l.employeeId));
    const bs = toBS(date);
    const month = bsMonthRange(bs.year, bs.month);
    const counts = { late: 0, absent: 0, missingOut: 0, repeated: 0 };
    for (const e of emps) {
      const r = rec.get(e.id);
      const day = cal.dayType(e, date);
      const me = await userIdForEmployee(t, e.id);
      const name = `${e.firstName} ${e.lastName}`;
      if (r?.clockIn && !r.clockOut) {
        counts.missingOut += 1;
        if (policy.notifyMissingPunch) await once(t, [me], { type: 'attendance.missing_punch', title: `No check-out recorded on ${date}`, body: 'If you forgot to check out, request a correction so your hours are counted.', link: '/me/attendance', email: true });
      }
      if (!r && day.type === 'WORKING' && !onLeave.has(e.id)) {
        counts.absent += 1;
        if (policy.notifyMissingPunch) await once(t, [me], { type: 'attendance.missing_punch', title: `No attendance recorded on ${date}`, body: 'If you worked, request a correction. If you were away, apply for leave.', link: '/me/attendance', email: true });
      }
      if (r?.lateMinutes > 0) {
        counts.late += 1;
        if (policy.notifyLate) await once(t, [me], { type: 'attendance.late', title: `Late arrival on ${date}: ${r.lateMinutes} min`, body: 'Late arrivals are counted under your company attendance policy.', link: '/me/attendance' });
        if (policy.repeatedLateThreshold > 0) {
          const n = await app.AttendanceRecord.count({ where: { employeeId: e.id, workDate: { [Op.between]: [month.start, date] }, lateMinutes: { [Op.gt]: 0 } }, transaction: t });
          if (n === policy.repeatedLateThreshold) {
            counts.repeated += 1;
            const hr = await usersWithPermission(t, 'attendance:approve');
            await once(t, [await userIdForEmployee(t, e.managerId), ...hr], { type: 'attendance.repeated_late', title: `${name} has been late ${n} times in ${bs.monthName}`, body: 'This reached the repeated-lateness threshold in your attendance policy.', link: '/attendance', email: true });
          }
        }
      }
    }
    if (counts.late + counts.absent + counts.missingOut) {
      await once(t, await usersWithPermission(t, 'attendance:configure'), {
        type: 'attendance.daily_summary', title: `Attendance ${date}: ${counts.late} late, ${counts.absent} without attendance, ${counts.missingOut} missing check-out`,
        body: 'Open the attendance register for details.', link: `/attendance?date=${date}`,
      });
    }
    return counts;
  });
}

export async function attendanceAlerts(now = new Date()) {
  const date = addDays(localDate(now), -1);
  const tenants = await systemDb.query("SELECT id FROM tenants WHERE status = 'ACTIVE'", { type: 'SELECT' });
  let processed = 0;
  for (const { id } of tenants) {
    try {
      const ctx = await getTenantContext(id);
      if (!ctx?.features.includes('attendance') || evaluateAccess(ctx).state === 'BLOCKED') continue;
      await tenantAttendanceAlerts(id, date);
      processed += 1;
    } catch (err) { logger.error({ err, tenantId: id }, 'attendance alerts failed'); }
  }
  return { date, processed };
}

/**
 * Check-out reminder (worker, every 5 minutes): when a person's shift has ended (plus the company's chosen delay)
 * and they are still checked in, send them one email and in-app reminder for the day. Only people who checked in
 * and have not checked out; nobody on leave, on a weekly off or a holiday gets one. Reminders are not sent more
 * than 3 hours after the shift ends (e.g. after the worker was down), and night shifts are skipped.
 */
export async function tenantClockOutReminders(tenantId, now = new Date(), tz = 'Asia/Kathmandu') {
  return withTenant(tenantId, async (t) => {
    const policy = await getPolicy(t);
    if (policy.clockOutReminder === false) return { sent: 0 };
    const date = localDate(now, tz);
    const nowMin = localMinutes(now, tz);
    const open = await app.AttendanceRecord.findAll({ where: { workDate: date, clockIn: { [Op.ne]: null }, clockOut: null }, transaction: t });
    if (!open.length) return { sent: 0 };
    const emps = await app.Employee.findAll({ where: { id: open.map((r) => r.employeeId), deletedAt: null, status: { [Op.ne]: 'TERMINATED' } }, attributes: ['id', 'branchId', 'shiftId'], transaction: t });
    const cal = await loadCalendar(t, { from: date, to: date, policy });
    let sent = 0;
    for (const e of emps) {
      const sch = cal.scheduleOn(e, date);
      const start = timeToMinutes(sch.start); const end = timeToMinutes(sch.end);
      if (end <= start) continue; // night shift
      const due = end + (policy.clockOutReminderMinutes ?? 0);
      if (nowMin < due || nowMin > due + 180) continue;
      let today = '';
      try {
        const d = await wrapUpDraft(t, e.id, { tz, now });
        const done = d.items.filter((i) => i.completed); const moving = d.items.filter((i) => !i.completed);
        if (d.items.length) {
          today = ['', 'Today you:', ...done.map((i) => `- finished ${i.key} ${i.title}`), ...moving.map((i) => `- worked on ${i.key} ${i.title} (${i.progress}%)`),
            '', 'When you check out, this is filled in as your daily report. Check it, add anything missing and submit.'].join('\n');
        }
      } catch { /* the reminder still goes out without the summary */ }
      sent += await once(t, [await userIdForEmployee(t, e.id)], {
        type: 'attendance.clock_out_reminder', title: `Time to check out (${sch.end}, ${date})`,
        body: `Your working day ended at ${sch.end}. Please check out in Lishnu HRMS so today's hours are recorded. If you are working late, you can ignore this and check out when you finish.${today}`,
        link: '/me/attendance?wrap=1', email: true, cta: 'Check out now',
      });
    }
    return { sent };
  });
}

export async function clockOutReminders(now = new Date()) {
  const tenants = await systemDb.query("SELECT id, timezone FROM tenants WHERE status = 'ACTIVE'", { type: 'SELECT' });
  let sent = 0;
  for (const { id, timezone } of tenants) {
    try {
      const ctx = await getTenantContext(id);
      if (!ctx?.features.includes('attendance') || evaluateAccess(ctx).state === 'BLOCKED') continue;
      sent += (await tenantClockOutReminders(id, now, timezone || 'Asia/Kathmandu')).sent;
    } catch (err) { logger.error({ err, tenantId: id }, 'clock-out reminders failed'); }
  }
  return { sent };
}
