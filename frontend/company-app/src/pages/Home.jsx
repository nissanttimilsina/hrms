import { useForYou } from './ForYou.jsx';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, Tooltip, CartesianGrid, PieChart, Pie, Cell } from 'recharts';
import { AlertTriangle, ArrowRight, CalendarDays, CheckCircle2, ChevronRight, CircleSlash, ClipboardList, Clock3, FileSignature, FileText, ListTodo, MessageSquareQuote, Plus, Receipt, Send, UserCheck, Users, UserX, Wallet } from 'lucide-react';
import { Card, CardBody, CardHeader, Skeleton, EmptyState, Badge, Button, cn } from '@hrms/shared-ui';
import { api, useAuth, dt, todayKtm, addDays } from '../lib.jsx';
import { ClockWidget } from './Time.jsx';
import { StatusPill, PriorityFlag, ProgressBar, DueLabel, Stars, ScoreRing } from './Work.jsx';
import { ExpensesCard } from './Expenses.jsx';
import { usePendingLetters } from './Letters.jsx';

const TONE = {
  brand: { chip: 'bg-brand-50 text-brand-600', bar: 'bg-brand-500' },
  danger: { chip: 'bg-danger-50 text-danger-600', bar: 'bg-danger-600', value: 'text-danger-600' },
  warning: { chip: 'bg-warning-50 text-warning-600', bar: 'bg-warning-600', value: 'text-warning-700' },
  success: { chip: 'bg-success-50 text-success-600', bar: 'bg-success-600' },
};

/** A number with a label. Coloured accents only light up when the number needs action (above zero). */
const Tile = ({ label, value, hint, to, tone = 'brand', icon: Icon }) => {
  const t = TONE[tone] ?? TONE.brand;
  const hot = typeof value === 'number' && value > 0;
  const body = (
    <Card className={cn('relative h-full overflow-hidden p-4 transition duration-150', to && 'hover:-translate-y-0.5 hover:border-line-strong hover:shadow-pop')}>
      {hot && t.value && <span aria-hidden="true" className={cn('absolute inset-x-0 top-0 h-0.5', t.bar)} />}
      <div className="flex items-start justify-between gap-2">
        <p className="text-[13px] font-medium leading-snug text-ink-500">{label}</p>
        {Icon && <span className={cn('grid size-8 shrink-0 place-items-center rounded-lg', t.chip)}><Icon className="size-4" /></span>}
      </div>
      <p className={cn('mt-2 text-[28px] font-semibold leading-none tracking-tight tabular-nums text-ink-900', hot && t.value)}>{value}</p>
      {hint && <p className="mt-2 text-xs text-ink-500">{hint}</p>}
    </Card>
  );
  return to ? <Link to={to} className="block rounded-lg">{body}</Link> : body;
};
const SectionTitle = ({ children, description, action }) => (
  <div className="mb-3 flex items-end justify-between gap-3">
    <div><h2 className="text-base font-semibold text-ink-900">{children}</h2>{description && <p className="mt-0.5 text-sm text-ink-500">{description}</p>}</div>
    {action}
  </div>
);
const CardLink = ({ to, children }) => <Link to={to} className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-sm font-medium text-brand-700 hover:underline">{children}<ChevronRight className="size-4" /></Link>;

const AVATAR = ['bg-brand-50 text-brand-700', 'bg-success-50 text-success-700', 'bg-warning-50 text-warning-700', 'bg-info-50 text-info-600', 'bg-danger-50 text-danger-700'];
const Initials = ({ name = '' }) => {
  const parts = name.trim().split(/\s+/);
  const ini = ((parts[0]?.[0] ?? '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase() || '?';
  const tone = AVATAR[[...name].reduce((s, ch) => s + ch.charCodeAt(0), 0) % AVATAR.length];
  return <span aria-hidden="true" className={cn('grid size-9 shrink-0 place-items-center rounded-full text-xs font-semibold', tone)}>{ini}</span>;
};

/** Approvals and hand-offs waiting for this person, shown as links in the welcome banner. */
function useWaiting(d) {
  const a = useAuth();
  const canExpenses = a.feature('expenses') && a.can('expenses:approve');
  const canLetters = a.can('letters:approve');
  const { data: ex } = useQuery({ queryKey: ['expense-summary'], queryFn: () => api.get('/expenses/summary'), enabled: canExpenses, retry: false });
  const { data: letters } = usePendingLetters(canLetters);
  return [
    d?.pendingLeave > 0 && { key: 'leave', value: d.pendingLeave, label: d.pendingLeave === 1 ? 'leave request to approve' : 'leave requests to approve', to: '/leave/approvals', icon: CalendarDays },
    d?.pendingCorrections > 0 && { key: 'corr', value: d.pendingCorrections, label: d.pendingCorrections === 1 ? 'attendance correction' : 'attendance corrections', to: '/leave/approvals', icon: Clock3 },
    canExpenses && ex?.queue > 0 && { key: 'ex', value: ex.queue, label: ex.queue === 1 ? 'expense claim to approve' : 'expense claims to approve', to: '/expenses', icon: Receipt },
    canExpenses && ex?.toPay > 0 && { key: 'pay', value: ex.toPay, label: ex.toPay === 1 ? 'approved claim to pay' : 'approved claims to pay', to: '/expenses', icon: Wallet },
    canLetters && letters?.length > 0 && { key: 'lt', value: letters.length, label: letters.length === 1 ? 'letter to issue' : 'letters to issue', to: '/letters', icon: FileSignature },
  ].filter(Boolean);
}

function Welcome({ greeting, name, date, summary, actions, waiting, tasks }) {
  return (
    <section className="relative overflow-hidden rounded-xl bg-gradient-to-br from-brand-600 via-brand-700 to-brand-900 px-5 py-6 text-white shadow-pop sm:px-8 sm:py-7">
      <span aria-hidden="true" className="pointer-events-none absolute -right-16 -top-24 size-72 rounded-full bg-white/10" />
      <span aria-hidden="true" className="pointer-events-none absolute -bottom-32 right-40 size-64 rounded-full bg-white/5" />
      <div className="relative flex flex-wrap items-start justify-between gap-5">
        <div className="min-w-0">
          <p className="text-sm font-medium text-white/70">{date}</p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-white sm:text-[28px]">{greeting}, {name}</h1>
          {summary && <p className="mt-1.5 max-w-xl text-sm text-white/85">{summary}</p>}
        </div>
        {actions.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {actions.map((x) => (
              <button key={x.label} type="button" onClick={x.onClick} className={cn('inline-flex h-9 items-center gap-2 rounded-md px-3.5 text-sm font-medium transition-colors', x.primary ? 'bg-white text-brand-700 shadow-card hover:bg-brand-50' : 'bg-white/10 text-white ring-1 ring-white/25 hover:bg-white/20')}>
                <x.icon className="size-4" />{x.label}
              </button>
            ))}
          </div>
        )}
      </div>
      {(waiting.length > 0 || tasks.length > 0) && (
        <div className="relative mt-6 border-t border-white/15 pt-4">
          <p className="mb-2.5 text-xs font-medium text-white/70">Waiting for you</p>
          <div className="flex flex-wrap gap-2">
            {waiting.map((w) => (
              <Link key={w.key} to={w.to} className="group inline-flex items-center gap-2 rounded-full bg-white/10 py-1.5 pl-1.5 pr-3 text-sm ring-1 ring-white/20 transition-colors hover:bg-white/20">
                <span className="grid h-6 min-w-6 place-items-center rounded-full bg-white px-1.5 text-xs font-semibold tabular-nums text-brand-700">{w.value}</span>
                <span>{w.label}</span>
                <ArrowRight className="size-3.5 text-white/70 transition-transform group-hover:translate-x-0.5" />
              </Link>
            ))}
            {tasks.map((x) => (
              <Link key={x.to + x.text} to={x.to} className="group inline-flex items-center gap-2 rounded-full bg-white/10 py-1.5 pl-1.5 pr-3 text-sm ring-1 ring-white/20 transition-colors hover:bg-white/20">
                <span className="grid size-6 place-items-center rounded-full bg-white text-brand-700"><x.icon className="size-3.5" /></span>
                <span>{x.text}</span>
                <ArrowRight className="size-3.5 text-white/70 transition-transform group-hover:translate-x-0.5" />
              </Link>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

const STATUS_COLORS = [['TODO', 'To do', '#94a3b8'], ['IN_PROGRESS', 'In progress', '#3a6ff2'], ['IN_REVIEW', 'In review', '#c2560c'], ['BLOCKED', 'Blocked', '#d1293d'], ['DONE', 'Done', '#0f8a4f']];

/** Team tasks by status, as a donut with a legend. */
function TaskHealth({ sum }) {
  if (!sum) return <Skeleton className="h-56" />;
  const rows = STATUS_COLORS.map(([k, label, fill]) => ({ k, label, fill, value: sum.byStatus?.[k] ?? 0 }));
  const total = rows.reduce((s, r) => s + r.value, 0);
  return (
    <Card>
      <CardHeader title="Task health" description="Team tasks by status" actions={<CardLink to="/tasks?view=team">Board</CardLink>} />
      {!total ? <EmptyState className="py-8" icon={<ListTodo className="size-5" />} title="No team tasks yet" /> : (
        <CardBody className="flex items-center gap-5">
          <div className="relative size-32 shrink-0">
            <ResponsiveContainer>
              <PieChart>
                <Pie data={rows.filter((r) => r.value)} dataKey="value" nameKey="label" innerRadius="70%" outerRadius="100%" paddingAngle={2} stroke="none" isAnimationActive={false}>
                  {rows.filter((r) => r.value).map((r) => <Cell key={r.k} fill={r.fill} />)}
                </Pie>
              </PieChart>
            </ResponsiveContainer>
            <div className="pointer-events-none absolute inset-0 grid place-items-center text-center">
              <div><p className="text-xl font-semibold leading-none tabular-nums text-ink-900">{sum.open}</p><p className="mt-1 text-[11px] text-ink-500">open</p></div>
            </div>
          </div>
          <ul className="min-w-0 flex-1 space-y-2 text-sm">
            {rows.map((r) => (
              <li key={r.k} className="flex items-center gap-2">
                <span className="size-2.5 shrink-0 rounded-full" style={{ background: r.fill }} />
                <span className="flex-1 truncate text-ink-700">{r.label}</span>
                <span className="font-medium tabular-nums text-ink-900">{r.value}</span>
                <span className="w-9 text-right text-xs tabular-nums text-ink-400">{Math.round((r.value / total) * 100)}%</span>
              </li>
            ))}
          </ul>
        </CardBody>
      )}
    </Card>
  );
}

function TodayReport() {
  const nav = useNavigate();
  const { data, isPending } = useQuery({ queryKey: ['dash-report'], queryFn: () => api.get('/work-reports/mine') });
  if (isPending) return <Skeleton className="h-full min-h-32" />;
  const r = data?.report;
  const state = !r ? 'none' : r.status;
  const cfg = {
    none: { title: 'Today\'s report not started', text: 'Record what you worked on, what you finished and any problems.', cta: 'Write report', tone: 'border-line' },
    DRAFT: { title: 'Draft saved', text: `${r?.items.length ?? 0} item(s), ${r?.hours ?? 0} h so far. Submit it before you leave.`, cta: 'Continue', tone: 'border-line' },
    SUBMITTED: { title: 'Submitted', text: 'Waiting for your manager\'s review.', cta: 'View', tone: 'border-warning-600/25 bg-warning-50/50' },
    CHANGES_REQUESTED: { title: 'Changes requested', text: r?.feedback ?? '', cta: 'Update report', tone: 'border-danger-600/25 bg-danger-50/60' },
    APPROVED: { title: 'Approved', text: r?.feedback ?? 'Your manager approved today\'s report.', cta: 'View', tone: 'border-success-600/25 bg-success-50/60' },
  }[state];
  return (
    <Card className={cn('flex h-full flex-col p-4', cfg.tone)}>
      <div className="flex items-center justify-between gap-2"><p className="flex items-center gap-2 text-xs font-medium text-ink-500"><FileText className="size-4" />Daily report</p>{r?.rating && <Stars value={r.rating} size="size-3.5" />}</div>
      <p className="mt-2 font-semibold text-ink-900">{cfg.title}</p>
      <p className="mt-0.5 line-clamp-2 flex-1 text-sm text-ink-700">{cfg.text}</p>
      <Button size="sm" variant={state === 'none' || state === 'DRAFT' || state === 'CHANGES_REQUESTED' ? 'primary' : 'secondary'} className="mt-3 self-start" onClick={() => nav('/my-work/report')}>{state === 'none' && <Send className="size-4" />}{cfg.cta}</Button>
    </Card>
  );
}

function UpNext() {
  const nav = useNavigate();
  const { data: tasks, isPending } = useQuery({ queryKey: ['dash-tasks', 'mine'], queryFn: () => api.get('/tasks?view=mine&status=open&sort=dueOn&order=asc&pageSize=7') });
  return (
    <Card className="h-full">
      <CardHeader title="Up next" description="Your open tasks by due date" actions={<Link to="/my-work/today" className="text-sm font-medium text-brand-700 hover:underline">Today's plan</Link>} />
      {isPending ? <CardBody><Skeleton className="h-40" /></CardBody> : !tasks?.length ? (
        <EmptyState icon={<CheckCircle2 className="size-5" />} title="Nothing open" description="New tasks assigned to you will appear here." />
      ) : (
        <ul className="divide-y divide-line">
          {tasks.map((t) => (
            <li key={t.id}>
              <button type="button" onClick={() => nav(`/tasks/${t.id}`)} className="flex w-full items-center gap-4 px-5 py-3 text-left hover:bg-subtle">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-ink-900"><span className="mr-1.5 text-xs font-normal text-ink-400">{t.key}</span>{t.title}</p>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1"><StatusPill value={t.status} /><PriorityFlag value={t.priority} />{t.project && <span className="flex items-center gap-1 text-xs text-ink-500"><span className="size-1.5 rounded-full" style={{ background: t.project.color }} />{t.project.name}</span>}</div>
                </div>
                <div className="hidden w-28 shrink-0 sm:block"><ProgressBar value={t.progress} /><p className="mt-1 text-right text-[11px] tabular-nums text-ink-500">{t.progress}%</p></div>
                <div className="w-28 shrink-0 text-right [&>span]:whitespace-normal"><DueLabel task={t} /></div>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function MyPerformance({ employeeId }) {
  const from = addDays(todayKtm(), -29);
  const { data: d, isPending } = useQuery({ queryKey: ['emp-perf', employeeId, 30], queryFn: () => api.get(`/performance/employees/${employeeId}?from=${from}&to=${todayKtm()}`) });
  if (isPending) return <Skeleton className="h-full min-h-60" />;
  const rows = [
    ['On-time delivery', d.tasks?.onTimeRate != null ? `${d.tasks.onTimeRate}%` : '—'],
    ['Reports submitted', d.reports?.rate != null ? `${d.reports.rate}%` : '—'],
    ['Average rating', d.reports?.avgRating ? `${d.reports.avgRating} / 5` : '—'],
    ['Punctuality', d.attendance?.punctuality != null ? `${d.attendance.punctuality}%` : '—'],
  ];
  return (
    <Card className="flex h-full flex-col">
      <CardHeader title="My performance" description="Last 30 days" actions={<Link to="/my-work/performance" className="text-sm font-medium text-brand-700 hover:underline">Details</Link>} />
      <CardBody className="flex flex-1 items-center gap-5">
        <ScoreRing score={d.score} size={96} />
        <dl className="flex-1 space-y-2 text-sm">{rows.map(([k, v]) => <div key={k} className="flex justify-between gap-2"><dt className="text-ink-500">{k}</dt><dd className="font-medium tabular-nums">{v}</dd></div>)}</dl>
      </CardBody>
      {d.feedback?.[0]?.feedback && (
        <div className="border-t border-line px-5 py-3">
          <p className="flex items-center gap-1.5 text-xs font-medium text-ink-500"><MessageSquareQuote className="size-3.5" />Latest feedback · {dt(d.feedback[0].date)}</p>
          <p className="mt-1 line-clamp-2 text-sm text-ink-700">“{d.feedback[0].feedback}”</p>
        </div>
      )}
    </Card>
  );
}

function LeaveCard() {
  const { data, isPending } = useQuery({ queryKey: ['my-balances'], queryFn: () => api.get('/leave/balances/me'), retry: false });
  if (isPending) return <Skeleton className="h-full min-h-40" />;
  const list = (data?.balances ?? []).filter((b) => b.tracked && b.entitled > 0).slice(0, 4);
  return (
    <Card className="h-full">
      <CardHeader title="Leave balance" description={data ? `Fiscal year ${data.year}` : undefined} actions={<Link to="/me/leave" className="text-sm font-medium text-brand-700 hover:underline">Apply</Link>} />
      <CardBody className="space-y-3">
        {!list.length && <p className="text-sm text-ink-500">No leave balances yet.</p>}
        {list.map((b) => (
          <div key={b.leaveTypeId}>
            <div className="flex justify-between text-sm"><span className="text-ink-700">{b.name}</span><span className="tabular-nums font-medium">{b.available} <span className="font-normal text-ink-400">of {b.entitled}</span></span></div>
            <ProgressBar value={(b.available / b.entitled) * 100} className="mt-1" tone="bg-success-600" />
          </div>
        ))}
      </CardBody>
    </Card>
  );
}

function TeamSection({ canReview }) {
  const nav = useNavigate();
  const { data: sum } = useQuery({ queryKey: ['tasks-summary', 'team'], queryFn: () => api.get('/tasks/summary?view=team') });
  const { data: attention } = useQuery({ queryKey: ['dash-tasks', 'team'], queryFn: () => api.get('/tasks?view=team&status=open&sort=dueOn&order=asc&pageSize=40') });
  const { data: queue } = useQuery({ queryKey: ['dash-review'], queryFn: () => api.list('/work-reports?status=SUBMITTED&pageSize=5'), enabled: canReview });
  const { data: missing } = useQuery({ queryKey: ['missing-reports'], queryFn: () => api.get('/work-reports/missing'), enabled: canReview, retry: false });
  const td = todayKtm();
  const urgent = (attention ?? []).filter((t) => t.status === 'BLOCKED' || (t.dueOn && t.dueOn <= td));
  const needs = urgent.slice(0, 7);
  return (
    <section>
      <SectionTitle description="Tasks and daily reports from the people you manage" action={<CardLink to="/tasks">Team tasks</CardLink>}>Your team</SectionTitle>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {canReview && <Tile label="Reports to review" value={queue?.meta?.total ?? '…'} to="/work-reports" icon={ClipboardList} tone="warning" />}
        {canReview && <Tile label="No report today" value={missing?.employees.length ?? '…'} hint="At work, not reported" to="/work-reports" icon={FileText} />}
        <Tile label="Overdue tasks" value={sum?.overdue ?? '…'} hint={sum ? `${sum.dueToday} more due today` : undefined} to="/tasks?view=team" icon={AlertTriangle} tone="danger" />
        <Tile label="Blocked" value={sum?.byStatus.BLOCKED ?? '…'} hint={sum ? `${sum.byStatus.IN_REVIEW} in review` : undefined} to="/tasks?view=team" icon={CircleSlash} tone="danger" />
        <Tile label="Done this week" value={sum?.doneThisWeek ?? '…'} hint={sum ? `${sum.open} still open` : undefined} to="/performance" icon={CheckCircle2} tone="success" />
      </div>
      <div className="mt-4 grid grid-cols-1 [&>*]:min-w-0 gap-4 lg:grid-cols-[1.6fr_1fr]">
        <Card className="flex flex-col">
          <CardHeader title="Needs attention" description="Blocked, overdue or due today, oldest first" />
          {!attention ? <CardBody><Skeleton className="h-32" /></CardBody> : !needs.length ? <EmptyState className="flex-1" icon={<CheckCircle2 className="size-5" />} title="Nothing urgent" description="No blocked or overdue tasks in your team." /> : (
            <>
              <ul className="flex-1 divide-y divide-line">
                {needs.map((t) => (
                  <li key={t.id}><button type="button" onClick={() => nav(`/tasks/${t.id}`)} className="flex w-full items-center gap-3 px-5 py-3 text-left transition-colors hover:bg-subtle">
                    <Initials name={t.assignee?.name} />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-ink-900">{t.title}</p>
                      <p className="mt-0.5 flex items-center gap-1.5 truncate text-xs text-ink-500">
                        <span className="truncate">{t.assignee?.name}</span><span className="text-ink-400">·</span><span className="shrink-0">{t.key}</span>
                        {t.project && <><span className="text-ink-400">·</span><span className="size-1.5 shrink-0 rounded-full" style={{ background: t.project.color }} /><span className="truncate">{t.project.name}</span></>}
                      </p>
                    </div>
                    <div className="hidden sm:block"><StatusPill value={t.status} /></div>
                    <div className="w-20 shrink-0 text-right"><DueLabel task={t} short /></div>
                  </button></li>
                ))}
              </ul>
              {urgent.length > needs.length && <Link to="/tasks?view=team" className="block border-t border-line px-5 py-3 text-center text-sm font-medium text-brand-700 hover:bg-subtle">See all team tasks</Link>}
            </>
          )}
        </Card>
        <div className="flex flex-col gap-4">
          <TaskHealth sum={sum} />
          {canReview && (
            <Card>
              <CardHeader title="Waiting for your review" description="Submitted daily reports" actions={<CardLink to="/work-reports">All</CardLink>} />
              {!queue ? <CardBody><Skeleton className="h-24" /></CardBody> : !queue.data.length ? <EmptyState className="py-8" icon={<CheckCircle2 className="size-5" />} title="All caught up" description="No reports waiting." /> : (
                <ul className="divide-y divide-line">
                  {queue.data.map((r) => (
                    <li key={r.id}><button type="button" onClick={() => nav(`/work-reports/${r.id}`)} className="flex w-full items-center gap-3 px-5 py-3 text-left transition-colors hover:bg-subtle">
                      <Initials name={r.employee.name} />
                      <div className="min-w-0 flex-1"><p className="text-sm font-medium text-ink-900">{r.employee.name}</p><p className="truncate text-xs text-ink-500">{dt(r.date)} · {r.summary || r.items.map((i) => i.description).join(', ')}</p></div>
                      <span className="text-xs tabular-nums text-ink-500">{r.hours} h</span><ChevronRight className="size-4 text-ink-400" />
                    </button></li>
                  ))}
                </ul>
              )}
            </Card>
          )}
        </div>
      </div>
    </section>
  );
}

export function Dashboard() {
  const a = useAuth();
  const nav = useNavigate();
  const { data: d, isPending } = useQuery({ queryKey: ['dashboard'], queryFn: () => api.get('/dashboard') });
  const h = new Date().getHours();
  const greeting = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  const tasksOn = a.feature('tasks');
  const me = a.employeeId;
  const isManager = tasksOn && (a.wide('tasks:view') || a.wide('work_reports:view'));
  const canReview = a.can('work_reports:approve');
  const wideStaff = a.wide('employees:view');
  const { data: mine } = useQuery({ queryKey: ['tasks-summary', 'mine'], queryFn: () => api.get('/tasks/summary?view=mine'), enabled: tasksOn && !!me });
  const { data: team } = useQuery({ queryKey: ['tasks-summary', 'team'], queryFn: () => api.get('/tasks/summary?view=team'), enabled: isManager });
  const waiting = useWaiting(d);
  const forYou = useForYou();
  const actions = [
    tasksOn && me && a.can('work_reports:create') && { label: 'Daily report', icon: Send, onClick: () => nav('/my-work/report') },
    a.feature('leave') && me && { label: 'Apply for leave', icon: CalendarDays, onClick: () => nav('/me/leave') },
    tasksOn && a.can('tasks:create') && { label: 'New task', icon: Plus, onClick: () => nav('/tasks?new=1'), primary: true },
  ].filter(Boolean);
  // One plain sentence built only from numbers on this page.
  const waitingCount = waiting.reduce((s, w) => s + w.value, 0) + forYou.reduce((s, x) => s + Number(x.text.match(/^\d+/)?.[0] ?? 1), 0);
  const parts = [];
  if (waitingCount) parts.push(`${waitingCount} item${waitingCount === 1 ? ' is' : 's are'} waiting for you`);
  if (mine?.dueToday) parts.push(`${mine.dueToday} of your tasks ${mine.dueToday === 1 ? 'is' : 'are'} due today`);
  if (team?.overdue) parts.push(`your team has ${team.overdue} overdue task${team.overdue === 1 ? '' : 's'}`);
  const joined = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
  const summary = joined ? `${joined[0].toUpperCase()}${joined.slice(1)}.` : (team || mine) ? 'Nothing needs your attention right now.' : '';
  const date = d ? `${dt(d.today)} · ${d.todayBS} BS` : dt(todayKtm());
  return (
    <>
      <div className="mb-8"><Welcome greeting={greeting} name={a.me.user.fullName.split(' ')[0]} date={date} summary={summary} actions={actions} waiting={waiting} tasks={forYou} /></div>

      <div className="space-y-8">
        {me && (
          <section className="space-y-4">
            <div className={cn('grid grid-cols-1 [&>*]:min-w-0 gap-4', tasksOn ? 'lg:grid-cols-[1.25fr_1fr_1.25fr]' : '')}>
              {a.feature('attendance') && <ClockWidget compact />}
              {tasksOn && a.can('work_reports:create') && <TodayReport />}
              {tasksOn && (
                <div className="grid grid-cols-2 gap-3">
                  <Tile label="Open tasks" value={mine?.open ?? '…'} to="/my-work/tasks" icon={ListTodo} />
                  <Tile label="Due today" value={mine?.dueToday ?? '…'} to="/my-work/tasks" icon={CalendarDays} tone="warning" />
                  <Tile label="Overdue" value={mine?.overdue ?? '…'} to="/my-work/tasks" icon={AlertTriangle} tone="danger" />
                  <Tile label="Done this week" value={mine?.doneThisWeek ?? '…'} to="/my-work/tasks" icon={CheckCircle2} tone="success" />
                </div>
              )}
            </div>
            {tasksOn && (
              <div className="grid grid-cols-1 [&>*]:min-w-0 gap-4 lg:grid-cols-[1.6fr_1fr]">
                <UpNext />
                <div className="flex flex-col gap-4">
                  <MyPerformance employeeId={me} />
                  {a.feature('leave') && a.can('leave:view') && <LeaveCard />}
                  {a.feature('expenses') && a.can('expenses:create') && <ExpensesCard />}
                </div>
              </div>
            )}
            {!tasksOn && a.feature('leave') && a.can('leave:view') && <div className="grid grid-cols-1 [&>*]:min-w-0 gap-4 lg:grid-cols-3"><LeaveCard /></div>}
          </section>
        )}

        {isManager && <TeamSection canReview={canReview} />}

        {isPending ? <Skeleton className="h-64" /> : (
          <section>
            {((wideStaff && d.headcount) || d.attendanceToday) && <SectionTitle description="Attendance and people across the company">Today at work</SectionTitle>}
            {((wideStaff && d.headcount) || d.attendanceToday) && (
              <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3">
                {wideStaff && d.headcount && <Tile label="Employees" value={d.headcount.total} hint={`${d.headcount.joinedThisMonth} joined in 30 days`} to="/employees" icon={Users} />}
                {d.attendanceToday && <Tile label="Present today" value={`${d.attendanceToday.present} / ${d.attendanceToday.total}`} hint={`${d.attendanceToday.late} late`} to="/attendance" icon={UserCheck} tone="success" />}
                {d.attendanceToday && <Tile label="On leave · not in" value={`${d.attendanceToday.onLeave} · ${d.attendanceToday.notIn}`} to="/attendance" icon={UserX} />}
              </div>
            )}
            <div className="grid grid-cols-1 [&>*]:min-w-0 gap-4 lg:grid-cols-3">
              {d.attendanceTrend && (
                <Card className="lg:col-span-2"><CardHeader title="Attendance, last 14 days" /><CardBody className="h-60">
                  {d.attendanceTrend.length ? (
                    <ResponsiveContainer><BarChart data={d.attendanceTrend}><CartesianGrid strokeDasharray="3 3" stroke="#e5e9f0" vertical={false} /><XAxis dataKey="date" tickFormatter={(x) => x.slice(5)} fontSize={11} tickLine={false} /><YAxis allowDecimals={false} fontSize={11} width={30} tickLine={false} axisLine={false} /><Tooltip /><Bar dataKey="present" name="Present" fill="#3a6ff2" radius={[3, 3, 0, 0]} maxBarSize={36} /><Bar dataKey="late" name="Late" fill="#c2560c" radius={[3, 3, 0, 0]} maxBarSize={36} /></BarChart></ResponsiveContainer>
                  ) : <EmptyState title="No attendance yet" description="Clock-ins will appear here." />}
                </CardBody></Card>
              )}
              {wideStaff && d.byDepartment?.length > 0 && (
                <Card><CardHeader title="People by department" /><CardBody className="space-y-2.5 text-sm">
                  {d.byDepartment.map((x) => <div key={x.name} className="flex items-center gap-3"><span className="w-28 truncate">{x.name}</span><div className="h-2 flex-1 rounded-full bg-subtle"><div className="h-full rounded-full bg-brand-500" style={{ width: `${(x.count / Math.max(...d.byDepartment.map((y) => y.count))) * 100}%` }} /></div><span className="w-6 text-right tabular-nums">{x.count}</span></div>)}
                </CardBody></Card>
              )}
              <Card><CardHeader title="Announcements" actions={<Link to="/announcements" className="text-sm font-medium text-brand-700 hover:underline">All</Link>} /><CardBody className="space-y-3">
                {d.announcements.length ? d.announcements.map((x) => <div key={x.id}><p className="text-sm font-medium">{x.pinned && <Badge tone="brand">Pinned</Badge>} {x.title}</p><p className="line-clamp-2 text-sm text-ink-500">{x.body}</p></div>) : <p className="text-sm text-ink-500">No announcements.</p>}
              </CardBody></Card>
              {d.onLeaveToday && <Card><CardHeader title="On leave today" /><CardBody className="space-y-1.5 text-sm">{d.onLeaveToday.length ? d.onLeaveToday.map((x) => <p key={x.name}>{x.name} <span className="text-ink-400">· {x.type} until {dt(x.until)}</span></p>) : <p className="text-ink-500">Everyone is in.</p>}</CardBody></Card>}
              <Card><CardHeader title="Upcoming holidays" /><CardBody className="space-y-1.5 text-sm">{d.upcomingHolidays.length ? d.upcomingHolidays.map((x) => <p key={x.id}>{x.name} <span className="text-ink-400">· {dt(x.date)}</span></p>) : <p className="text-ink-500">No holidays added yet.</p>}</CardBody></Card>
              {(d.birthdays?.length > 0 || d.anniversaries?.length > 0) && (
                <Card><CardHeader title="Celebrations, next 30 days" /><CardBody className="space-y-1.5 text-sm">
                  {d.birthdays.map((b) => <p key={`b${b.id}`}>🎂 {b.name} <span className="text-ink-400">· {b.on ? dt(b.on) : b.date}</span></p>)}
                  {d.anniversaries.map((b) => <p key={`a${b.id}`}>🎉 {b.name} <span className="text-ink-400">· {b.years} year(s) on {b.on ? dt(b.on) : b.date}</span></p>)}
                </CardBody></Card>
              )}
            </div>
          </section>
        )}
      </div>
    </>
  );
}
