// Gives AI Office (a separate Lishnu Tech product) its own HRMS login: a role with only
// what it needs, an employee called "AI Office" that its work is assigned to, and a password.
// Run by ai-office-account.sh inside the api container. Running it again gives a new
// password and signs the old one out; nothing is made twice.
// Only the code for AI Office goes to stdout. Everything else is for people, on stderr.
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const load = (file) => import(new URL(`src/${file}`, pathToFileURL(`${process.cwd()}/`)));
const say = (text) => process.stderr.write(`${text}\n`);
const slug = process.env.AI_OFFICE_WORKSPACE || 'lishnu';
const email = (process.env.AI_OFFICE_EMAIL || 'ai-office@lishnutech.com').trim().toLowerCase();

const ROLE = { key: 'custom_ai_office', name: 'AI Office' };
const GRANTS = ['tasks:view', 'tasks:create', 'tasks:edit', 'projects:view', 'projects:create', 'attendance:view'];
// Every day is off, so that it is never counted as absent and gets no reminders.
const SHIFT = { name: 'No attendance (AI Office)', startTime: '10:00', endTime: '17:00', breakMinutes: 60, graceMinutes: 10, weeklyOffs: ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'], isDefault: false };

class Stop extends Error {}

async function main() {
  const { app, sys, withTenant } = await load('database/index.js');
  const { env } = await load('config/env.js');
  const { getTenantContext, assertWithinLimit } = await load('services/subscription.service.js');
  const { hashPassword } = await load('services/password.service.js');
  const { revokeAllForUser } = await load('services/auth.service.js');
  const { audit } = await load('services/audit.service.js');
  const { createEmployee } = await load('modules/employees/employees.routes.js');
  const { localDate } = await load('services/hr/calendar.js');

  const tenant = await sys.Tenant.findOne({ where: { slug } });
  if (!tenant || tenant.status !== 'ACTIVE') throw new Stop(`There is no active workspace called "${slug}".`);
  const tenantId = tenant.id;
  const ctx = await getTenantContext(tenantId, { fresh: true });
  if (!ctx.features.includes('attendance')) say('Note: attendance is not in this workspace\'s plan, so AI Office will not know who is at work.');
  const password = `Ai1-${randomBytes(24).toString('base64url')}`;
  const passwordHash = await hashPassword(password);

  const user = await withTenant(tenantId, async (transaction) => {
    const policy = (await app.TenantSetting.findOne({ where: { key: 'security.require_mfa' }, transaction }))?.value;
    if (policy === 'everyone') throw new Stop('This workspace asks everyone for two-step verification, and AI Office cannot do that. Decide this first under Settings, Security.');

    const [role, isNewRole] = await app.Role.findOrCreate({ where: { key: ROLE.key }, defaults: { ...ROLE, tenantId, isSystem: false, description: 'For the AI Office account only: tasks, projects and attendance.' }, transaction });
    const permissions = await app.Permission.findAll({ where: { key: GRANTS }, transaction });
    if (permissions.length !== GRANTS.length) throw new Stop('This version of HRMS does not have all the permissions AI Office needs.');
    await app.RolePermission.destroy({ where: { roleId: role.id }, transaction });
    await app.RolePermission.bulkCreate(permissions.map((p) => ({ tenantId, roleId: role.id, permissionId: p.id, scope: 'COMPANY', branchIds: [] })), { transaction });

    let account = await app.User.findOne({ where: { email }, transaction, lock: transaction.LOCK.UPDATE });
    if (account) {
      const roles = await app.UserRole.findAll({ where: { userId: account.id }, transaction });
      if (roles.some((r) => r.roleId !== role.id)) throw new Stop(`${email} belongs to someone else in HRMS. Choose another address: AI_OFFICE_EMAIL=... in front of the command.`);
    } else {
      await assertWithinLimit(ctx, 'users', transaction);
      account = await app.User.create({ tenantId, email, fullName: 'AI Office', status: 'INVITED' }, { transaction });
    }

    let employee = account.employeeId && await app.Employee.findOne({ where: { id: account.employeeId, deletedAt: null }, transaction });
    if (!employee) {
      const [shift] = await app.Shift.findOrCreate({ where: { name: SHIFT.name }, defaults: { ...SHIFT, tenantId }, transaction });
      const req = { auth: { tenantId, ctx, userId: null } };
      employee = await createEmployee(req, transaction, { firstName: 'AI', lastName: 'Office', workEmail: email, status: 'ACTIVE', employmentType: 'CONTRACT', shiftId: shift.id, joinedOn: localDate(new Date(), ctx.tenant.timezone) });
    }

    await account.update({ passwordHash, status: 'ACTIVE', employeeId: employee.id, emailVerifiedAt: account.emailVerifiedAt ?? new Date(), failedLogins: 0, lockedUntil: null }, { transaction });
    await app.UserRole.findOrCreate({ where: { userId: account.id, roleId: role.id }, defaults: { tenantId }, transaction });
    await audit({ transaction, tenantId, actor: { type: 'SYSTEM' }, action: 'user.ai_office_account', entityType: 'user', entityId: account.id, after: { email, role: role.key, newRole: isNewRole } });
    say(`HRMS account ready: ${email}, employee ${employee.employeeCode}, role "${role.name}".`);
    return account;
  });
  await revokeAllForUser({ subjectType: 'TENANT', userId: user.id, reason: 'password_changed' });

  const url = process.env.AI_OFFICE_HRMS_URL || `https://${slug}.${env.ROOT_DOMAIN}`;
  process.stdout.write(`hrms1.${Buffer.from(`${url}\n${email}\n${password}\n`).toString('base64url')}\n`);
}

let code = 0;
try {
  await main();
} catch (e) {
  code = 1;
  say(`STOPPED: ${e instanceof Stop || e.status ? e.message : e.stack}`);
}
process.stdout.write('', () => process.exit(code)); // the database and queue connections would keep it open
