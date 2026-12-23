import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ResponsiveContainer, ComposedChart, Bar, Line, XAxis, YAxis, Tooltip, CartesianGrid, Legend } from 'recharts';
import {
  AlertTriangle, ArrowLeft, Calendar, CalendarDays, Repeat, Sparkles, CheckCircle2, CircleDot, Clock3, Flag, FolderKanban, GitPullRequest, LayoutGrid, List, MessageSquare, Plus, Search, Send, Star, Trash2, X, Download,
} from 'lucide-react';
import { Button, Card, CardBody, CardHeader, DataTable, Skeleton, EmptyState, Field, Input, Select, Textarea, Badge, Checkbox, Dialog, ConfirmDialog, useToast, cn } from '@hrms/shared-ui';
import { api, useAuth, useList, useAction, FormDialog, PageHeader, dt, hours, timeOf, todayKtm, addDays } from '../lib.jsx';
import { TaskGithub } from './Github.jsx';
import { TaskChecklist, TaskDependencies, TimerButton, spent, AiDraftDialog } from './TaskExtras.jsx';
import { TaskAttachments, TaskCalendar, RecurringBadge } from './TaskPlanning.jsx';
import { useDownload } from './kit.jsx';

// =========================================================================== shared bits
export const STATUS = {
  TODO: { label: 'To do', cls: 'bg-subtle text-ink-700', dot: 'bg-ink-400' },
  IN_PROGRESS: { label: 'In progress', cls: 'bg-brand-50 text-brand-700', dot: 'bg-brand-500' },
  BLOCKED: { label: 'Blocked', cls: 'bg-danger-50 text-danger-700', dot: 'bg-danger-600' },
  IN_REVIEW: { label: 'In review', cls: 'bg-warning-50 text-warning-700', dot: 'bg-warning-600' },
  DONE: { label: 'Done', cls: 'bg-success-50 text-success-700', dot: 'bg-success-600' },
  CANCELLED: { label: 'Cancelled', cls: 'bg-subtle text-ink-500', dot: 'bg-ink-400' },
};
export const PRIORITY = {
  URGENT: { label: 'Urgent', cls: 'text-danger-600' },
  HIGH: { label: 'High', cls: 'text-warning-600' },
  MEDIUM: { label: 'Medium', cls: 'text-brand-600' },
  LOW: { label: 'Low', cls: 'text-ink-400' },
};
const REPORT_STATUS = {
  DRAFT: { label: 'Draft', tone: 'neutral' },
  SUBMITTED: { label: 'Awaiting review', tone: 'warning' },
  CHANGES_REQUESTED: { label: 'Changes requested', tone: 'danger' },
  APPROVED: { label: 'Approved', tone: 'success' },
};
const BOARD = ['TODO', 'IN_PROGRESS', 'BLOCKED', 'IN_REVIEW', 'DONE'];

export const StatusPill = ({ value }) => {
  const s = STATUS[value] ?? STATUS.TODO;
  return <span className={cn('inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium', s.cls)}><span className={cn('size-1.5 rounded-full', s.dot)} />{s.label}</span>;
};
export const PriorityFlag = ({ value, withLabel = true }) => {
  const p = PRIORITY[value] ?? PRIORITY.MEDIUM;
  return <span className={cn('inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium', p.cls)} title={`${p.label} priority`}><Flag className="size-3.5" />{withLabel && p.label}</span>;
};
export const ProgressBar = ({ value, className, tone }) => (
  <div className={cn('h-1.5 w-full overflow-hidden rounded-full bg-subtle', className)} role="progressbar" aria-valuenow={value} aria-valuemin={0} aria-valuemax={100}>
    <div className={cn('h-full rounded-full transition-all', tone ?? (value >= 100 ? 'bg-success-600' : 'bg-brand-500'))} style={{ width: `${Math.min(100, value ?? 0)}%` }} />
  </div>
);
const daysBetween = (a, b) => Math.round((new Date(b) - new Date(a)) / 86_400_000);
export function DueLabel({ task, short }) {
  if (!task.dueOn) return <span className="text-xs text-ink-400">No due date</span>;
  const open = !['DONE', 'CANCELLED'].includes(task.status);
  const d = daysBetween(todayKtm(), task.dueOn);
  if (open && d < 0) return <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium text-danger-600"><AlertTriangle className="size-3.5" />{short ? `${-d}d late` : `Overdue by ${-d} day${d === -1 ? '' : 's'}`}</span>;
  if (open && d === 0) return <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium text-warning-700"><Clock3 className="size-3.5" />Due today</span>;
  if (open && d === 1) return <span className="whitespace-nowrap text-xs text-ink-700">Due tomorrow</span>;
  if (short && open && d > 1 && d <= 14) return <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs text-ink-500"><Calendar className="size-3.5" />In {d} days</span>;
  if (short) return <span className="inline-flex min-w-0 items-center gap-1 text-xs text-ink-500"><Calendar className="size-3.5 shrink-0" /><span className="truncate">{dt(task.dueOn)}</span></span>;
  return <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs text-ink-500"><Calendar className="size-3.5" />{dt(task.dueOn)}</span>;
}
export const Stars = ({ value, size = 'size-4' }) => (
  <span className="inline-flex" aria-label={value ? `${value} out of 5` : 'Not rated'}>
    {[1, 2, 3, 4, 5].map((i) => <Star key={i} className={cn(size, i <= (value ?? 0) ? 'fill-warning-600 text-warning-600' : 'text-line-strong')} />)}
  </span>
);
const Avatar = ({ name, className }) => {
  const init = (name ?? '?').split(' ').map((x) => x[0]).slice(0, 2).join('').toUpperCase();
  return <span className={cn('grid size-7 shrink-0 place-items-center rounded-full bg-brand-100 text-[11px] font-semibold text-brand-700', className)} title={name}>{init}</span>;
};

/** Task details written as plain text, shown readably: bullet and numbered lines become lists, "Done when:"-style
 *  labels stand out, and links can be clicked. */
const LABEL_LINE = /^([A-Z][A-Za-z /&-]{1,30}):\s*(.*)$/;
const linkify = (text) => String(text).split(/(https?:\/\/[^\s)]+)/g).map((part, i) => (/^https?:\/\//.test(part)
  ? <a key={i} href={part} target="_blank" rel="noreferrer" className="break-all font-medium text-brand-700 underline underline-offset-2">{part}</a> : part));
export function TaskText({ text, className }) {
  if (!text?.trim()) return <p className={cn('text-sm text-ink-400', className)}>No details added.</p>;
  const blocks = []; let list = null;
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    const bullet = line.match(/^[-*•]\s+(.*)$/); const num = line.match(/^(\d{1,2})[.)]\s+(.*)$/);
    if (bullet || num) {
      const kind = num ? 'ol' : 'ul';
      if (!list || list.kind !== kind) { list = { kind, items: [] }; blocks.push(list); }
      list.items.push(num ? num[2] : bullet[1]);
      continue;
    }
    list = null;
    if (!line) { blocks.push({ kind: 'gap' }); continue; }
    const lab = line.match(LABEL_LINE);
    blocks.push(lab && !/^https?$/i.test(lab[1]) ? { kind: 'label', label: lab[1], text: lab[2] } : { kind: 'p', text: line });
  }
  return (
    <div className={cn('space-y-2 text-sm leading-relaxed text-ink-700', className)}>
      {blocks.map((b, i) => {
        if (b.kind === 'gap') return <div key={i} className="h-1" />;
        if (b.kind === 'ul') return <ul key={i} className="list-disc space-y-1 pl-5">{b.items.map((x, j) => <li key={j}>{linkify(x)}</li>)}</ul>;
        if (b.kind === 'ol') return <ol key={i} className="list-decimal space-y-1 pl-5">{b.items.map((x, j) => <li key={j}>{linkify(x)}</li>)}</ol>;
        if (b.kind === 'label') return <p key={i}><span className="font-semibold text-ink-900">{b.label}:</span>{b.text ? <> {linkify(b.text)}</> : null}</p>;
        return <p key={i}>{linkify(b.text)}</p>;
      })}
    </div>
  );
}
/** Managers see every task of a project; others see their own tasks in it. */
export const projectTasksPath = (a, id) => (a.wide('tasks:view') ? `/tasks?view=all&projectId=${id}` : `/my-work/tasks?projectId=${id}`);
/** "Task 12 of 157 in MeroJodi" */
export const orderLine = (t) => (t.project && t.seq ? `Task ${t.seq}${t.projectSize ? ` of ${t.projectSize}` : ''} in ${t.project.name}` : null);

export function useAssignees(enabled) {
  return useQuery({ queryKey: ['assignees'], queryFn: () => api.get('/tasks/assignees'), enabled, staleTime: 60_000 });
}
function useProjects() {
  return useQuery({ queryKey: ['projects'], queryFn: () => api.get('/projects'), staleTime: 20_000, refetchInterval: 60_000 });
}

/** Create / edit task dialog. */
export function TaskDialog({ open, onClose, task, defaultAssignee, onSaved }) {
  const a = useAuth();
  const canAssign = a.can('tasks:create');
  const { data: people = [] } = useAssignees(open && canAssign);
  const { data: projects = [] } = useProjects();
  const save = useAction((b) => (task ? api.patch(`/tasks/${task.id}`, b) : api.post('/tasks', b)), {
    success: (r) => (task ? 'Task updated' : `${r.key} created and assigned to ${r.assignee.name ?? 'you'}`),
    invalidate: ['/tasks', ['tasks-summary'], ['task'], ['projects'], ['dash-tasks']],
    onDone: (r) => { onClose(); onSaved?.(r); },
  });
  const initial = task
    ? { ...task, assigneeId: task.assignee.id, projectId: task.project?.id ?? '', estimateHours: task.estimateHours ?? '', position: task.seq ?? '' }
    : { priority: 'MEDIUM', assigneeId: defaultAssignee ?? a.employeeId ?? '' };
  return (
    <FormDialog open={open} onClose={onClose} title={task ? `Edit ${task.key}` : 'New task'} description={task ? undefined : 'The person you assign it to is notified by email and in the app.'}
      initial={initial} submitLabel={task ? 'Save changes' : 'Create task'} loading={save.isPending} error={save.error}
      fields={[
        { name: 'title', label: 'Title', required: true, span: 2, placeholder: 'e.g. Prepare the Mangsir sales report' },
        { name: 'description', label: 'Details', type: 'textarea', rows: 4, placeholder: 'What needs to be done, links, acceptance criteria' },
        { name: 'assigneeId', label: 'Assign to', type: 'select', required: true, options: people.map((p) => ({ value: p.id, label: p.id === a.employeeId ? `${p.name} (me)` : p.name })), placeholder: 'Choose a person', emptyHint: 'You can only assign tasks to yourself.' },
        { name: 'projectId', label: 'Project', type: 'select', options: projects.filter((p) => p.status === 'ACTIVE' || p.id === task?.project?.id).map((p) => ({ value: p.id, label: p.name })), placeholder: 'No project' },
        { name: 'priority', label: 'Priority', type: 'select', options: Object.entries(PRIORITY).map(([value, p]) => ({ value, label: p.label })) },
        { name: 'estimateHours', label: 'Estimated hours', type: 'number', nullable: true },
        { name: 'startOn', label: 'Start', type: 'date' },
        { name: 'dueOn', label: 'Due', type: 'date' },
        task?.project && task.seq && { name: 'position', label: `Order in ${task.project.name}`, type: 'number', hint: `Now ${task.key}. 1 is first; the tasks after it move down one place.` },
        { name: 'requiresReview', type: 'checkbox', checkLabel: 'Needs my review before it counts as done', span: 2 },
      ].filter(Boolean)}
      onSubmit={(b) => {
        const body = { ...b, projectId: b.projectId || null, dueOn: b.dueOn ? b.dueOn.slice(0, 10) : null, startOn: b.startOn ? b.startOn.slice(0, 10) : null, requiresReview: !!b.requiresReview };
        const keys = ['title', 'description', 'assigneeId', 'projectId', 'priority', 'estimateHours', 'startOn', 'dueOn', 'requiresReview'];
        const orig = task ? { ...task, assigneeId: task.assignee.id, projectId: task.project?.id ?? null } : {};
        const same = (k) => (k === 'estimateHours' ? Number(body[k] ?? -1) === Number(orig[k] ?? -1) : (body[k] ?? null) === (orig[k] ?? null));
        const out = Object.fromEntries(keys.filter((k) => body[k] !== undefined && (!task || !same(k))).map((k) => [k, body[k]]));
        if (task?.seq && b.position && Number(b.position) !== task.seq && out.projectId === undefined) out.position = Number(b.position);
        save.mutate(out);
      }} />
  );
}

// =========================================================================== tasks: list + board
const VIEWS = [['mine', 'My tasks'], ['team', 'Team'], ['created', 'Assigned by me'], ['all', 'All']];

const STATUS_TABS = [['open', 'Open'], ['TODO', 'To do'], ['IN_PROGRESS', 'In progress'], ['BLOCKED', 'Blocked'], ['IN_REVIEW', 'In review'], ['DONE', 'Done'], ['', 'All']];
const DUE_OPTIONS = [{ value: 'overdue', label: 'Overdue' }, { value: 'today', label: 'Due today' }, { value: 'week', label: 'Next 7 days' }, { value: 'none', label: 'No due date' }];

/** Everyone with open work, as chips: click one to see only their tasks. */
function PeopleStrip({ people, value, onChange }) {
  if (!people?.length) return null;
  const chip = (active) => cn('flex shrink-0 items-center gap-2 rounded-full border py-1 pl-1 pr-3 text-sm transition', active ? 'border-brand-600 bg-brand-50 text-brand-800' : 'border-line bg-white text-ink-700 hover:border-brand-500');
  return (
    <div className="-mx-4 mb-3 flex gap-2 overflow-x-auto px-4 pb-1 md:mx-0 md:flex-wrap md:overflow-visible md:px-0" role="group" aria-label="Filter by person">
      <button type="button" onClick={() => onChange(undefined)} aria-pressed={!value} className={cn(chip(!value), 'pl-3')}>Everyone</button>
      {people.map((p) => (
        <button key={p.id} type="button" onClick={() => onChange(value === p.id ? undefined : p.id)} aria-pressed={value === p.id} className={chip(value === p.id)} title={`${p.name}: ${p.open} open${p.overdue ? `, ${p.overdue} overdue` : ''}`}>
          <Avatar name={p.name} className="size-6 text-[10px]" />
          <span className="whitespace-nowrap">{p.name.split(' ')[0]}</span>
          <span className="rounded-full bg-subtle px-1.5 text-xs tabular-nums text-ink-600">{p.open}</span>
          {p.overdue > 0 && <span className="rounded-full bg-danger-50 px-1.5 text-xs tabular-nums text-danger-700">{p.overdue} late</span>}
        </button>
      ))}
    </div>
  );
}

/** One task as a card (phone list and boards). */
function TaskCard({ t, onOpen, showAssignee, showStatus, dragProps, dim }) {
  const done = t.status === 'DONE';
  return (
    <button type="button" onClick={() => onOpen(t)} {...dragProps}
      className={cn('group w-full min-w-0 rounded-lg border bg-white p-3 text-left shadow-card transition hover:-translate-y-px hover:border-brand-500 hover:shadow-md',
        t.overdue ? 'border-danger-600/30' : 'border-line', dim && 'opacity-50')}>
      <div className="flex min-w-0 items-center gap-2">
        <span className="shrink-0 rounded bg-subtle px-1.5 py-px font-mono text-[11px] font-medium text-ink-600">{t.key}</span>
        {showStatus && <StatusPill value={t.status} />}
        <span className="ml-auto shrink-0"><PriorityFlag value={t.priority} withLabel={false} /></span>
      </div>
      <p className={cn('mt-1.5 line-clamp-2 break-words text-sm font-medium', done ? 'text-ink-500' : 'text-ink-900 group-hover:text-brand-700')} title={t.title}>{t.title}</p>
      {t.project && <p className="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-ink-500"><span className="size-1.5 shrink-0 rounded-full" style={{ background: t.project.color }} /><span className="truncate">{t.project.name}</span></p>}
      {t.progress > 0 && !done && <div className="mt-2.5 flex items-center gap-2"><ProgressBar value={t.progress} className="flex-1" /><span className="text-[11px] tabular-nums text-ink-500">{t.progress}%</span></div>}
      <div className="mt-2.5 flex min-w-0 items-center justify-between gap-2">
        <span className="min-w-0">{done ? <span className="inline-flex items-center gap-1 text-xs text-success-700"><CheckCircle2 className="size-3.5" />Done</span> : <DueLabel task={t} short />}</span>
        {showAssignee && <span className="flex min-w-0 shrink items-center gap-1.5 text-xs text-ink-500" title={t.assignee.name}><span className="hidden truncate sm:inline md:hidden xl:inline">{t.assignee.name?.split(' ')[0]}</span><Avatar name={t.assignee.name} className="size-6 text-[10px]" /></span>}
      </div>
    </button>
  );
}

export function Tasks({ mineOnly }) {
  const a = useAuth();
  const [sp, setSp] = useSearchParams();
  const wideView = a.wide('tasks:view');
  const views = VIEWS.filter(([k]) => (k === 'mine' ? !!a.employeeId : wideView || k === 'created'));
  const view = mineOnly ? 'mine' : sp.get('view') ?? (wideView ? (a.employeeId ? 'team' : 'all') : 'mine');
  const [mode, setMode] = useState(() => { try { return localStorage.getItem('tasks.mode') ?? 'list'; } catch { return 'list'; } });
  const [group, setGroup] = useState(() => { try { return localStorage.getItem('tasks.group') ?? 'status'; } catch { return 'status'; } });
  const [creating, setCreating] = useState(sp.get('new') === '1');
  // The board shows every status, so it loads all tasks (not just open ones) in one page.
  const list = useList('/tasks', { view, sort: view === 'mine' ? 'order' : 'dueOn', order: 'asc', ...(mode === 'board' ? { status: undefined, pageSize: 200 } : { status: 'open', pageSize: 50 }), ...(sp.get('projectId') && { projectId: sp.get('projectId') }) }, { refetchInterval: 30_000 }); // status moves from GitHub appear without reloading
  useEffect(() => { list.set({ view, assigneeId: undefined }); }, [view]); // eslint-disable-line react-hooks/exhaustive-deps
  const { data: sum } = useQuery({ queryKey: ['tasks-summary', view], queryFn: () => api.get(`/tasks/summary?view=${view === 'created' ? 'all' : view}`) });
  const { data: projects = [] } = useProjects();
  const switchMode = (m) => { setMode(m); try { localStorage.setItem('tasks.mode', m); } catch { /* private mode */ } if (m === 'board') list.set({ status: undefined, pageSize: 200 }); else list.set({ status: 'open', pageSize: 50 }); };
  const switchGroup = (g) => { setGroup(g); try { localStorage.setItem('tasks.group', g); } catch { /* private mode */ } };
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  // Move a card at once; the server call runs behind it and is undone if it fails.
  const optimistic = async (task, patch, failText) => {
    const key = ['/tasks'];
    await qc.cancelQueries({ queryKey: key });
    const before = qc.getQueriesData({ queryKey: key });
    qc.setQueriesData({ queryKey: key }, (d) => (d?.data ? { ...d, data: d.data.map((k) => (k.id === task.id ? { ...k, ...patch.local } : k)) } : d));
    try {
      await api.patch(`/tasks/${task.id}`, patch.body);
    } catch (e) {
      before.forEach(([k, d]) => qc.setQueryData(k, d));
      toast.error(failText, e.message);
    } finally {
      qc.invalidateQueries({ queryKey: key }); qc.invalidateQueries({ queryKey: ['tasks-summary'] });
    }
  };
  const move = (task, status) => {
    if (task.status === status) return;
    if (status === 'BLOCKED') { toast.info('Say what is blocking it'); nav(`/tasks/${task.id}`); return; }
    optimistic(task, { body: { status }, local: { status } }, 'Could not move the task');
  };
  const reassign = (task, person) => {
    if (task.assignee.id === person.id) return;
    optimistic(task, { body: { assigneeId: person.id }, local: { assignee: { id: person.id, name: person.name } } }, 'Could not reassign the task');
  };
  const chips = sum ? [
    ['Overdue', sum.overdue, { due: 'overdue', status: 'open' }, 'text-danger-600'],
    ['Due today', sum.dueToday, { due: 'today', status: 'open' }, 'text-warning-700'],
    ['In progress', sum.byStatus.IN_PROGRESS, { status: 'IN_PROGRESS', due: undefined }],
    ['Blocked', sum.byStatus.BLOCKED, { status: 'BLOCKED', due: undefined }, 'text-danger-600'],
    ['In review', sum.byStatus.IN_REVIEW, { status: 'IN_REVIEW', due: undefined }],
    ['Done this week', sum.doneThisWeek, { status: 'DONE', due: undefined }, 'text-success-700'],
  ] : [];
  const P = list.params;
  const people = sum?.people ?? [];
  const personName = people.find((p) => p.id === P.assigneeId)?.name;
  const active = [
    P.search && ['search', `“${P.search}”`],
    P.assigneeId && ['assigneeId', personName ?? 'One person'],
    P.priority && ['priority', `${PRIORITY[P.priority]?.label} priority`],
    P.due && ['due', DUE_OPTIONS.find((d) => d.value === P.due)?.label],
    P.projectId && ['projectId', projects.find((p) => p.id === P.projectId)?.name ?? 'Project'],
  ].filter(Boolean);
  const [searchKey, setSearchKey] = useState(0); // remount the search box when filters are cleared
  const clearAll = () => { list.set({ search: undefined, assigneeId: undefined, priority: undefined, due: undefined, projectId: undefined }); setSearchKey((n) => n + 1); };
  const showPeople = view !== 'mine' && people.length > 1;
  return (
    <>
      <PageHeader title={mineOnly ? 'My tasks' : 'Tasks'} description={mineOnly ? 'Everything assigned to you. Update progress here or in your daily report.' : 'Assign work, follow progress and see what is late.'}
        actions={<>
          <div className="flex rounded-lg border border-line bg-white p-0.5" role="group" aria-label="View">
            {[['list', List, 'List'], ['board', LayoutGrid, 'Board'], ['calendar', CalendarDays, 'Calendar']].map(([m, Ico, l]) => (
              <button key={m} type="button" onClick={() => switchMode(m)} aria-pressed={mode === m} className={cn('flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium', mode === m ? 'bg-ink-900 text-white' : 'text-ink-700 hover:bg-subtle')}><Ico className="size-4" />{l}</button>
            ))}
          </div>
          <Button variant="secondary" onClick={() => nav('/tasks/recurring')}><Repeat className="size-4" />Repeating</Button>
          {a.can('tasks:create') && <Button onClick={() => setCreating(true)}><Plus className="size-4" />New task</Button>}
        </>} />
      {!mineOnly && views.length > 1 && (
        <div className="mb-4 flex gap-1 overflow-x-auto border-b border-line" role="tablist">
          {views.map(([k, l]) => <button key={k} type="button" role="tab" aria-selected={view === k} onClick={() => setSp((p) => { p.set('view', k); return p; })} className={cn('-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium', view === k ? 'border-brand-600 text-brand-700' : 'border-transparent text-ink-500 hover:text-ink-900')}>{l}</button>)}
        </div>
      )}
      {sum && (
        <div className="mb-4 grid grid-cols-3 gap-2 lg:grid-cols-6">
          {chips.map(([l, n, f, cls]) => (
            <button key={l} type="button" onClick={() => { if (mode !== 'list') switchMode('list'); list.set(f); }} className={cn('rounded-lg border bg-white px-3 py-2.5 text-left shadow-card transition-colors hover:border-brand-500', n > 0 && cls === 'text-danger-600' ? 'border-danger-600/25' : 'border-line')}>
              <p className={cn('text-xl font-semibold tabular-nums', n > 0 && cls ? cls : 'text-ink-900')}>{n}</p><p className="truncate text-xs text-ink-500">{l}</p>
            </button>
          ))}
        </div>
      )}
      {mode !== 'calendar' && (
        <div className="mb-3 rounded-xl border border-line bg-white p-3 shadow-card">
          <div className="grid grid-cols-2 gap-2 [&>*]:min-w-0 md:flex md:flex-wrap md:items-center">
            <div className="relative col-span-2 md:w-72">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-400" />
              <Input key={searchKey} placeholder="Search title or key (MJ-12)" className="pl-9" defaultValue={P.search ?? ''} onChange={(e) => list.set({ search: e.target.value || undefined })} aria-label="Search tasks" />
            </div>
            {view !== 'mine' && people.length > 0 && <Select className="md:w-44" aria-label="Person" value={P.assigneeId ?? ''} onChange={(e) => list.set({ assigneeId: e.target.value || undefined })} placeholder="Everyone" options={people.map((p) => ({ value: p.id, label: p.name }))} />}
            {projects.length > 0 && <Select className="md:w-44" aria-label="Project" value={P.projectId ?? ''} onChange={(e) => list.set({ projectId: e.target.value || undefined })} placeholder="All projects" options={projects.map((p) => ({ value: p.id, label: p.name }))} />}
            <Select className="md:w-36" aria-label="Priority" value={P.priority ?? ''} onChange={(e) => list.set({ priority: e.target.value || undefined })} placeholder="Any priority" options={Object.entries(PRIORITY).map(([value, p]) => ({ value, label: p.label }))} />
            <Select className="md:w-40" aria-label="Due" value={P.due ?? ''} onChange={(e) => list.set({ due: e.target.value || undefined })} placeholder="Any due date" options={DUE_OPTIONS} />
            {mode === 'board' && view !== 'mine' && (
              <div className="col-span-2 flex rounded-lg border border-line bg-canvas p-0.5 md:ml-auto" role="group" aria-label="Group the board">
                {[['status', 'By status'], ['person', 'By person']].map(([g, l]) => <button key={g} type="button" aria-pressed={group === g} onClick={() => switchGroup(g)} className={cn('flex-1 whitespace-nowrap rounded-md px-3 py-1.5 text-sm font-medium', group === g ? 'bg-white text-ink-900 shadow-card' : 'text-ink-500 hover:text-ink-900')}>{l}</button>)}
              </div>
            )}
          </div>
          {mode === 'list' && (
            <div className="-mx-3 mt-3 flex gap-1 overflow-x-auto border-t border-line px-3 pt-3" role="tablist" aria-label="Status">
              {STATUS_TABS.map(([k, l]) => {
                const on = (P.status ?? '') === k;
                const n = !sum ? null : k === 'open' ? sum.open : k ? sum.byStatus[k] : null;
                return <button key={k || 'all'} type="button" role="tab" aria-selected={on} onClick={() => list.set({ status: k || undefined })} className={cn('flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-sm font-medium transition', on ? 'bg-ink-900 text-white' : 'text-ink-600 hover:bg-subtle')}>{l}{n != null && <span className={cn('rounded-full px-1.5 text-xs tabular-nums', on ? 'bg-white/20' : 'bg-subtle text-ink-500')}>{n}</span>}</button>;
              })}
            </div>
          )}
          {active.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-line pt-3">
              {active.map(([k, l]) => <button key={k} type="button" onClick={() => { list.set({ [k]: undefined }); if (k === 'search') setSearchKey((n) => n + 1); }} className="inline-flex max-w-full items-center gap-1 rounded-full bg-brand-50 py-0.5 pl-2.5 pr-1.5 text-xs font-medium text-brand-700 hover:bg-brand-100"><span className="truncate">{l}</span><X className="size-3.5 shrink-0" /></button>)}
              <button type="button" onClick={clearAll} className="text-xs font-medium text-ink-500 hover:text-ink-900">Clear all</button>
              <span className="ml-auto text-xs text-ink-500">{list.meta?.total ?? list.rows.length} task{(list.meta?.total ?? list.rows.length) === 1 ? '' : 's'}</span>
            </div>
          )}
        </div>
      )}
      {mode !== 'calendar' && showPeople && <PeopleStrip people={people} value={P.assigneeId} onChange={(id) => list.set({ assigneeId: id })} />}
      {mode === 'calendar' ? (
        <TaskCalendar view={view} projectId={P.projectId} />
      ) : mode === 'list' ? (
        <>
          <div className="hidden md:block">
            <DataTable loading={list.loading} rows={list.rows} meta={list.meta} onPage={list.page} sort={P.sort} order={P.order} onSort={(sort, order) => list.set({ sort, order })}
              onRowClick={(r) => nav(`/tasks/${r.id}`)}
              empty={<EmptyState icon={<CheckCircle2 className="size-5" />} title={P.status === 'open' ? 'Nothing open here' : 'No tasks match'} description={active.length ? 'Try removing a filter.' : a.can('tasks:create') ? 'Create a task and assign it to someone.' : 'Tasks assigned to you will appear here.'} action={active.length ? <Button size="sm" variant="secondary" onClick={clearAll}>Clear filters</Button> : a.can('tasks:create') && <Button size="sm" onClick={() => setCreating(true)}><Plus className="size-4" />New task</Button>} />}
              columns={[
                { key: 'order', header: 'Task', sortable: true, render: (r) => (
                  <div className="min-w-0 max-w-md">
                    <p className="flex min-w-0 items-center gap-2"><span className="shrink-0 rounded bg-subtle px-1.5 py-px font-mono text-[11px] font-medium text-ink-600">{r.key}</span><span className="truncate font-medium text-ink-900" title={r.title}>{r.title}</span></p>
                    {r.project && <p className="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-ink-500"><span className="size-2 shrink-0 rounded-full" style={{ background: r.project.color }} /><span className="truncate">{r.project.name}</span></p>}
                  </div>) },
                view !== 'mine' && { key: 'assignee', header: 'Assignee', render: (r) => <span className="flex min-w-0 max-w-[11rem] items-center gap-2"><Avatar name={r.assignee.name} /><span className="truncate">{r.assignee.name}</span></span> },
                { key: 'status', header: 'Status', render: (r) => <StatusPill value={r.status} /> },
                { key: 'priority', header: 'Priority', sortable: true, render: (r) => <PriorityFlag value={r.priority} /> },
                { key: 'progress', header: 'Progress', sortable: true, width: 130, render: (r) => <div className="flex items-center gap-2"><ProgressBar value={r.progress} className="w-16" /><span className="w-8 text-xs tabular-nums text-ink-500">{r.progress}%</span></div> },
                { key: 'dueOn', header: 'Due', sortable: true, render: (r) => <DueLabel task={r} short /> },
              ].filter(Boolean)} />
          </div>
          <div className="space-y-2 md:hidden">
            {list.loading ? <Skeleton className="h-64" /> : !list.rows.length ? (
              <Card><EmptyState icon={<CheckCircle2 className="size-5" />} title={P.status === 'open' ? 'Nothing open here' : 'No tasks match'} description={active.length ? 'Try removing a filter.' : 'Nothing to show.'} action={active.length ? <Button size="sm" variant="secondary" onClick={clearAll}>Clear filters</Button> : null} /></Card>
            ) : list.rows.map((t) => <TaskCard key={t.id} t={t} onOpen={(x) => nav(`/tasks/${x.id}`)} showAssignee={view !== 'mine'} showStatus />)}
            {list.meta?.totalPages > 1 && <div className="flex items-center justify-between pt-2"><Button size="sm" variant="secondary" disabled={P.page <= 1} onClick={() => list.page(P.page - 1)}>Previous</Button><span className="text-xs text-ink-500">Page {P.page} of {list.meta.totalPages}</span><Button size="sm" variant="secondary" disabled={P.page >= list.meta.totalPages} onClick={() => list.page(P.page + 1)}>Next</Button></div>}
          </div>
        </>
      ) : group === 'person' && view !== 'mine' ? (
        <PersonBoard tasks={list.rows} loading={list.loading} people={people} onOpen={(t) => nav(`/tasks/${t.id}`)} onReassign={a.can('tasks:edit') ? reassign : null} />
      ) : (
        <Board tasks={list.rows} loading={list.loading} onOpen={(t) => nav(`/tasks/${t.id}`)} onMove={move} showAssignee={view !== 'mine'} />
      )}
      <TaskDialog open={creating} onClose={() => setCreating(false)} />
    </>
  );
}

const COLUMN_TOP = { TODO: 'border-t-ink-400', IN_PROGRESS: 'border-t-brand-600', BLOCKED: 'border-t-danger-600', IN_REVIEW: 'border-t-warning-600', DONE: 'border-t-success-600' };
const columnCls = (over) => cn('flex min-h-64 w-[82vw] max-w-sm shrink-0 snap-start flex-col rounded-xl border border-t-[3px] bg-canvas p-2 transition-colors', over ? 'border-brand-500 bg-brand-50/50' : 'border-line');

function Board({ tasks, loading, onOpen, onMove, showAssignee }) {
  const [drag, setDrag] = useState(null);
  const [over, setOver] = useState(null);
  if (loading) return <div className="grid gap-3 md:grid-cols-5">{BOARD.map((s) => <Skeleton key={s} className="h-80" />)}</div>;
  return (
    // Phones: one column at a time, swipe sideways. Desktop: five columns side by side.
    <div className="-mx-4 flex snap-x snap-mandatory gap-3 overflow-x-auto px-4 pb-3 md:mx-0 md:grid md:snap-none md:grid-cols-5 md:overflow-visible md:px-0">
      {BOARD.map((s) => {
        const items = tasks.filter((t) => t.status === s);
        const late = items.filter((t) => t.overdue).length;
        return (
          <section key={s} aria-label={STATUS[s].label}
            onDragOver={(e) => { e.preventDefault(); setOver(s); }} onDragLeave={() => setOver(null)}
            onDrop={(e) => { e.preventDefault(); setOver(null); if (drag) onMove(drag, s); setDrag(null); }}
            className={cn(columnCls(over === s), 'md:w-auto md:max-w-none md:shrink md:min-w-0', COLUMN_TOP[s])}>
            <header className="flex items-center justify-between gap-2 px-1.5 pb-2 pt-1">
              <span className="flex min-w-0 items-center gap-2 text-sm font-semibold text-ink-900"><span className={cn('size-2 shrink-0 rounded-full', STATUS[s].dot)} /><span className="truncate">{STATUS[s].label}</span></span>
              <span className="flex shrink-0 items-center gap-1">
                {late > 0 && s !== 'DONE' && <span className="whitespace-nowrap rounded-full bg-danger-50 px-1.5 text-[11px] font-medium text-danger-700" title={`${late} overdue`}>{late} late</span>}
                <span className="rounded-full bg-white px-2 text-xs font-medium tabular-nums text-ink-500 ring-1 ring-line">{items.length}</span>
              </span>
            </header>
            <div className="flex flex-1 flex-col gap-2">
              {items.map((t) => <TaskCard key={t.id} t={t} onOpen={onOpen} showAssignee={showAssignee} dim={drag?.id === t.id} dragProps={{ draggable: true, onDragStart: () => setDrag(t), onDragEnd: () => setDrag(null) }} />)}
              {!items.length && <p className="rounded-lg border border-dashed border-line px-2 py-6 text-center text-xs text-ink-400">{s === 'BLOCKED' ? 'Nothing blocked' : 'Drop tasks here'}</p>}
            </div>
          </section>
        );
      })}
    </div>
  );
}

/** One column per person: see everyone's load side by side; drag a card to someone else to reassign it. */
function PersonBoard({ tasks, loading, people, onOpen, onReassign }) {
  const [drag, setDrag] = useState(null);
  const [over, setOver] = useState(null);
  if (loading) return <div className="grid gap-3 md:grid-cols-4">{[1, 2, 3, 4].map((s) => <Skeleton key={s} className="h-80" />)}</div>;
  const ids = [...new Set([...people.map((p) => p.id), ...tasks.map((t) => t.assignee.id)])];
  const cols = ids.map((id) => ({ id, name: people.find((p) => p.id === id)?.name ?? tasks.find((t) => t.assignee.id === id)?.assignee.name ?? 'Someone', items: tasks.filter((t) => t.assignee.id === id && t.status !== 'CANCELLED') }))
    .filter((c) => c.items.length || people.some((p) => p.id === c.id));
  if (!cols.length) return <Card><EmptyState icon={<CheckCircle2 className="size-5" />} title="No tasks match" description="Try removing a filter." /></Card>;
  const ORDER = { BLOCKED: 0, IN_PROGRESS: 1, TODO: 2, IN_REVIEW: 3, DONE: 4 };
  return (
    <div className="-mx-4 flex snap-x snap-mandatory gap-3 overflow-x-auto px-4 pb-3 md:mx-0 md:px-0">
      {cols.map((c) => {
        const open = c.items.filter((t) => t.status !== 'DONE');
        const late = open.filter((t) => t.overdue).length;
        const hrs = open.reduce((n, t) => n + (t.estimateHours ?? 0), 0);
        const items = [...c.items].sort((x, y) => (ORDER[x.status] ?? 9) - (ORDER[y.status] ?? 9) || String(x.dueOn ?? '9').localeCompare(String(y.dueOn ?? '9')));
        return (
          <section key={c.id} aria-label={c.name}
            onDragOver={(e) => { if (onReassign) { e.preventDefault(); setOver(c.id); } }} onDragLeave={() => setOver(null)}
            onDrop={(e) => { e.preventDefault(); setOver(null); if (drag && onReassign) onReassign(drag, c); setDrag(null); }}
            className={cn(columnCls(over === c.id), 'border-t-brand-600 md:w-72')}>
            <header className="flex items-center gap-2 px-1.5 pb-2 pt-1">
              <Avatar name={c.name} className="size-8 text-xs" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-ink-900">{c.name}</p>
                <p className="text-xs text-ink-500">{open.length} open{hrs ? ` · ${Math.round(hrs)} h` : ''}</p>
              </div>
              {late > 0 && <span className="shrink-0 whitespace-nowrap rounded-full bg-danger-50 px-1.5 text-[11px] font-medium text-danger-700">{late} late</span>}
            </header>
            <div className="flex flex-1 flex-col gap-2">
              {items.map((t) => <TaskCard key={t.id} t={t} onOpen={onOpen} showStatus dim={drag?.id === t.id} dragProps={onReassign ? { draggable: true, onDragStart: () => setDrag(t), onDragEnd: () => setDrag(null) } : {}} />)}
              {!items.length && <p className="rounded-lg border border-dashed border-line px-2 py-6 text-center text-xs text-ink-400">{onReassign ? 'Free. Drop a task here to give it to them.' : 'No tasks'}</p>}
            </div>
          </section>
        );
      })}
    </div>
  );
}

// =========================================================================== task detail
const ACT_ICON = { GITHUB: GitPullRequest, CREATED: Plus, COMMENT: MessageSquare, STATUS: CircleDot, PROGRESS: CircleDot, ASSIGNED: CircleDot, EDITED: CircleDot, REPORT: Send };
function activityText(a) {
  if (a.kind === 'CREATED') return `created the task${a.to?.assignee ? ` and assigned it to ${a.to.assignee}` : ''}`;
  if (a.kind === 'STATUS') return <>moved it from <b>{STATUS[a.from?.status]?.label}</b> to <b>{STATUS[a.to?.status]?.label}</b>{a.to?.progress != null && a.from?.progress !== a.to.progress ? ` (${a.to.progress}%)` : ''}</>;
  if (a.kind === 'PROGRESS') return <>updated progress from {a.from?.progress}% to <b>{a.to?.progress}%</b></>;
  if (a.kind === 'ASSIGNED') return <>reassigned it to <b>{a.to?.assignee}</b></>;
  if (a.kind === 'EDITED') return a.body ? a.body[0].toLowerCase() + a.body.slice(1) : '';
  if (a.kind === 'REPORT') return 'logged work in a daily report';
  if (a.kind === 'GITHUB') return 'linked work';
  if (a.kind === 'ATTACHMENT') return a.body ? a.body[0].toLowerCase() + a.body.slice(1) : 'changed the files';
  return 'commented';
}

export function TaskDetail() {
  const a = useAuth();
  const { id } = useParams();
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const { data: t, isPending, error } = useQuery({ queryKey: ['task', id], queryFn: () => api.get(`/tasks/${id}`), refetchInterval: 30_000 }); // picks up GitHub changes on its own
  const [editing, setEditing] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [del, setDel] = useState(false);
  const [comment, setComment] = useState('');
  const [prompt, setPrompt] = useState(null); // { status, title, label, required }
  const [note, setNote] = useState('');
  const [progress, setProgress] = useState(null);
  const refresh = () => { qc.invalidateQueries({ queryKey: ['task', id] }); qc.invalidateQueries({ queryKey: ['/tasks'] }); qc.invalidateQueries({ queryKey: ['tasks-summary'] }); qc.invalidateQueries({ queryKey: ['dash-tasks'] }); };
  const patch = useAction((b) => api.patch(`/tasks/${id}`, b), { onDone: () => { refresh(); setPrompt(null); setNote(''); setProgress(null); } });
  const addComment = useAction((body) => api.post(`/tasks/${id}/comments`, { body }), { onDone: () => { refresh(); setComment(''); } });
  const remove = useAction(() => api.del(`/tasks/${id}`), { success: 'Task deleted', invalidate: ['/tasks', ['tasks-summary']], onDone: () => nav('/tasks') });
  if (isPending) return <Skeleton className="h-96" />;
  if (error) return <EmptyState title="Task not found" description="It may have been deleted, or it is not assigned to you." action={<Button variant="secondary" onClick={() => nav(-1)}>Go back</Button>} />;
  const ab = t.abilities;
  const open = !['DONE', 'CANCELLED'].includes(t.status);
  const go = (status, extra = {}) => patch.mutate({ status, ...extra }, { onSuccess: () => toast.success(`Moved to ${STATUS[status].label.toLowerCase()}`) });
  const actions = [];
  if (ab.canUpdate && open) {
    if (t.status === 'TODO') actions.push(['Start work', () => go('IN_PROGRESS'), 'primary']);
    if (t.status === 'BLOCKED') actions.push(['Unblock', () => go('IN_PROGRESS'), 'primary']);
    if (t.status !== 'BLOCKED') actions.push(['Blocked', () => setPrompt({ status: 'BLOCKED', title: 'What is blocking this task?', label: 'Reason', required: true }), 'secondary']);
    if (t.status === 'IN_REVIEW' && ab.canManage) {
      actions.push(['Approve and close', () => go('DONE'), 'primary']);
      actions.push(['Request changes', () => setPrompt({ status: 'IN_PROGRESS', title: 'What should be changed?', label: 'Changes needed', required: true }), 'secondary']);
    } else if (t.status !== 'IN_REVIEW') {
      actions.push([t.requiresReview && !ab.canManage ? 'Submit for review' : 'Mark as done', () => setPrompt({ status: 'DONE', title: t.requiresReview && !ab.canManage ? 'Submit for review' : 'Mark as done', label: 'Note (optional)' }), t.status === 'TODO' ? 'secondary' : 'primary']);
    }
  }
  if (!open && ab.canManage) actions.push(['Reopen', () => go('IN_PROGRESS', { progress: Math.min(t.progress, 90) }), 'secondary']);
  const p = progress ?? t.progress;
  return (
    <>
      <button type="button" onClick={() => nav(-1)} className="mb-3 inline-flex items-center gap-1.5 text-sm text-ink-500 hover:text-ink-900"><ArrowLeft className="size-4" />Back</button>
      <div className="grid grid-cols-1 [&>*]:min-w-0 gap-5 lg:grid-cols-[1fr_20rem]">
        <div className="space-y-5">
          <Card>
            <CardBody className="space-y-4 py-5">
              <div className="flex flex-wrap items-center gap-2 text-sm"><span className="rounded-md bg-ink-900 px-2 py-0.5 text-xs font-semibold tracking-wide text-white">{t.key}</span><StatusPill value={t.status} /><PriorityFlag value={t.priority} />{t.overdue && <Badge tone="danger">Overdue</Badge>}{t.requiresReview && <Badge tone="brand">Needs review</Badge>}<RecurringBadge task={t} /></div>
              <div>
                <h1 className="text-xl font-semibold text-ink-900">{t.title}</h1>
                {orderLine(t) && <p className="mt-1 text-sm text-ink-500">{orderLine(t)}</p>}
              </div>
              <TaskText text={t.description} />
              {t.status === 'BLOCKED' && t.blockedReason && <p className="flex items-start gap-2 rounded-lg bg-danger-50 p-3 text-sm text-danger-700"><AlertTriangle className="mt-0.5 size-4 shrink-0" />{t.blockedReason}</p>}
              {(actions.length > 0 || (ab.isAssignee && t.status === 'IN_PROGRESS')) && (
                <div className="flex flex-wrap gap-2 border-t border-line pt-4">
                  {actions.map(([l, fn, v]) => <Button key={l} variant={v} size="sm" loading={patch.isPending} onClick={fn}>{l}</Button>)}
                  {ab.isAssignee && t.status === 'IN_PROGRESS' && <TimerButton taskId={t.id} startedAt={t.timer?.startedAt} onChange={refresh} />}
                </div>
              )}
            </CardBody>
          </Card>

          <TaskChecklist task={t} canUpdate={ab.canUpdate && open} onChange={refresh} />
          <TaskAttachments task={t} onChange={refresh} />
          <TaskDependencies task={t} canManage={ab.canManage} onChange={refresh} />

          {ab.canUpdate && open && !t.checklist?.length && (
            <Card>
              <CardHeader title="Progress" description="Move the slider to how far the work is, then save. It is also updated from your daily report." />
              <CardBody>
                <div className="flex items-center gap-4">
                  <input type="range" min={0} max={100} step={5} value={p} onChange={(e) => setProgress(Number(e.target.value))} className="flex-1 accent-[var(--color-brand-600)]" aria-label="Progress" />
                  <span className="w-12 text-right text-lg font-semibold tabular-nums">{p}%</span>
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {[25, 50, 75, 100].map((v) => <button key={v} type="button" onClick={() => setProgress(v)} className={cn('rounded-md border px-2.5 py-1 text-xs font-medium', p === v ? 'border-brand-600 bg-brand-50 text-brand-700' : 'border-line text-ink-700 hover:bg-subtle')}>{v}%</button>)}
                  <Input className="min-w-48 flex-1" placeholder="What did you do? (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
                  <Button size="sm" disabled={progress == null || progress === t.progress} loading={patch.isPending} onClick={() => patch.mutate({ progress: p, ...(note && { note }) }, { onSuccess: () => toast.success('Progress saved') })}>Save progress</Button>
                </div>
              </CardBody>
            </Card>
          )}

          {a.feature('api_integrations') && <TaskGithub task={t} canUpdate={ab.canUpdate} canManage={ab.canManage} onChange={refresh} />}

          <Card>
            <CardHeader title="Activity" description={`${t.activity.length} update${t.activity.length === 1 ? '' : 's'}`} />
            <CardBody>
              <ol className="relative space-y-4 border-l border-line pl-6">
                {t.activity.map((x) => {
                  const Ico = ACT_ICON[x.kind] ?? CircleDot;
                  return (
                    <li key={x.id} className="relative">
                      <span className={cn('absolute -left-[33px] grid size-6 place-items-center rounded-full border-2 border-white', x.kind === 'COMMENT' ? 'bg-brand-100 text-brand-700' : x.kind === 'REPORT' ? 'bg-success-50 text-success-700' : 'bg-subtle text-ink-500')}><Ico className="size-3" /></span>
                      <p className="text-sm text-ink-700"><span className="font-medium text-ink-900">{x.author?.name ?? (x.to?.by === 'AI manager' ? 'AI manager' : x.body?.startsWith('AI review') ? 'AI reviewer' : x.kind === 'GITHUB' || x.body?.startsWith('By GitHub') ? 'GitHub' : 'System')}</span> {activityText(x)} <span className="text-xs text-ink-400">· {dt(x.at, true)}</span></p>
                      {x.body && !['EDITED', 'ATTACHMENT'].includes(x.kind) && <p className={cn('mt-1.5 whitespace-pre-wrap text-sm', x.kind === 'COMMENT' ? 'rounded-lg bg-canvas px-3 py-2 text-ink-900' : 'text-ink-500')}>{x.body}</p>}
                    </li>
                  );
                })}
              </ol>
              <form className="mt-5 flex gap-2" onSubmit={(e) => { e.preventDefault(); if (comment.trim()) addComment.mutate(comment.trim()); }}>
                <Textarea rows={2} value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Write a comment, ask a question or share an update" aria-label="Comment" />
                <Button type="submit" className="self-end" loading={addComment.isPending} disabled={!comment.trim()}>Comment</Button>
              </form>
            </CardBody>
          </Card>
        </div>

        <aside className="space-y-5">
          <Card>
            <CardBody className="space-y-4 text-sm">
              <div><p className="text-xs text-ink-500">Assigned to</p><p className="mt-1 flex items-center gap-2 font-medium"><Avatar name={t.assignee.name} />{t.assignee.name}</p></div>
              <div><p className="text-xs text-ink-500">Assigned by</p><p className="mt-1 font-medium">{t.createdBy.name ?? '—'}</p></div>
              {t.project && <div><p className="text-xs text-ink-500">Project</p><p className="mt-1 flex items-center gap-2 font-medium"><span className="size-2.5 rounded-full" style={{ background: t.project.color }} />{t.project.name}</p></div>}
              <div className="grid grid-cols-2 gap-3">
                <div><p className="text-xs text-ink-500">Start</p><p className="mt-1 font-medium">{dt(t.startOn)}</p></div>
                <div><p className="text-xs text-ink-500">Due</p><p className="mt-1 font-medium">{dt(t.dueOn)}</p>{open && t.dueOn && daysBetween(todayKtm(), t.dueOn) <= 1 && <DueLabel task={t} />}</div>
              </div>
              <div>
                <div className="flex justify-between text-xs text-ink-500"><span>Progress</span><span className="tabular-nums">{t.progress}%</span></div>
                <ProgressBar value={t.progress} className="mt-1.5 h-2" />
              </div>
              <div>
                <div className="flex justify-between text-xs text-ink-500"><span>Hours logged</span><span className="tabular-nums">{t.loggedHours}{t.estimateHours ? ` of ${t.estimateHours}` : ''} h</span></div>
                {t.estimateHours > 0 && <ProgressBar value={(t.loggedHours / t.estimateHours) * 100} className="mt-1.5 h-2" tone={t.loggedHours > t.estimateHours ? 'bg-warning-600' : 'bg-ink-400'} />}
              </div>
              {t.trackedMinutes > 0 && <div className="flex justify-between text-xs text-ink-500"><span>Time on the timer</span><span className="tabular-nums font-medium text-ink-900">{spent(t.trackedMinutes)}</span></div>}
              {t.completedAt && <div><p className="text-xs text-ink-500">Completed</p><p className="mt-1 font-medium">{dt(t.completedAt, true)}</p></div>}
              <p className="text-xs text-ink-400">Created {dt(t.createdAt, true)}</p>
            </CardBody>
          </Card>
          {ab.canManage && a.feature('ai_assistant') && <Button variant="secondary" className="w-full" onClick={() => setAiOpen(true)}><Sparkles className="size-4" />{t.description ? 'Rewrite details with AI' : 'Write details with AI'}</Button>}
          {(ab.canManage || ab.canDelete) && (
            <div className="flex gap-2">
              {ab.canManage && <Button variant="secondary" className="flex-1" onClick={() => setEditing(true)}>Edit task</Button>}
              {ab.canDelete && <Button variant="ghost" className="text-danger-600 hover:bg-danger-50" onClick={() => setDel(true)} aria-label="Delete task"><Trash2 className="size-4" /></Button>}
            </div>
          )}
        </aside>
      </div>
      <TaskDialog open={editing} onClose={() => setEditing(false)} task={t} onSaved={refresh} />
      {ab.canManage && a.feature('ai_assistant') && <AiDraftDialog task={t} open={aiOpen} onClose={() => setAiOpen(false)} onSaved={refresh} />}
      <ConfirmDialog open={del} onCancel={() => setDel(false)} onConfirm={() => remove.mutate()} loading={remove.isPending} destructive confirmLabel="Delete task" title={`Delete ${t.key}?`} description="The task and its activity are removed from lists and reports. Hours already reported stay in the daily reports." />
      <Dialog open={!!prompt} onClose={() => setPrompt(null)} title={prompt?.title} size="sm"
        footer={<><Button variant="secondary" onClick={() => setPrompt(null)}>Cancel</Button><Button loading={patch.isPending} disabled={prompt?.required && !note.trim()} onClick={() => patch.mutate({ status: prompt.status, ...(prompt.status === 'BLOCKED' ? { blockedReason: note.trim() } : {}), ...(note.trim() && { note: note.trim() }) }, { onSuccess: (r) => toast.success(`Moved to ${STATUS[r.status].label.toLowerCase()}`) })}>Save</Button></>}>
        <Field label={prompt?.label} required={prompt?.required}><Textarea rows={3} autoFocus value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      </Dialog>
    </>
  );
}

// =========================================================================== daily report (employee)
const blankItem = (task) => ({ key: Math.random().toString(36).slice(2), taskId: task?.id ?? '', description: '', hours: '', progress: task ? task.progress : '', completed: false });

/** My daily report, or with `person` ({ id, name }) one an administrator files for them. */
export function DailyReport({ person = null, picker = null }) {
  const [sp, setSp] = useSearchParams();
  const date = sp.get('date') ?? todayKtm();
  const goTo = (d) => setSp((p) => { p.set('date', d); return p; });
  const base = person ? `/work-reports/for/${person.id}` : '/work-reports/mine';
  const qc = useQueryClient();
  const toast = useToast();
  const { data, isPending, error } = useQuery({ queryKey: ['my-report', person?.id ?? 'me', date], queryFn: () => api.get(`${base}?date=${date}`) });
  const [form, setForm] = useState(null);
  useEffect(() => {
    if (!data) return;
    const r = data.report;
    setForm({
      summary: r?.summary ?? '', challenges: r?.challenges ?? '', planNext: r?.planNext ?? '',
      items: r?.items?.length ? r.items.map((i) => ({ key: i.id, taskId: i.task?.id ?? '', description: i.description, hours: i.hours || '', progress: i.progress ?? '', completed: i.completed }))
        : data.tasks.filter((t) => t.status === 'IN_PROGRESS').slice(0, 5).map((t) => blankItem(t)),
    });
  }, [data]);
  const save = useAction((submit) => api.put(`${base}/${date}`, {
    summary: form.summary || null, challenges: form.challenges || null, planNext: form.planNext || null, submit,
    items: form.items.filter((i) => i.description.trim() || i.taskId).map((i) => {
      const task = data.tasks.find((t) => t.id === i.taskId);
      return { taskId: i.taskId || null, description: i.description.trim() || (task ? `Worked on ${task.title}` : 'Work'), hours: Number(i.hours) || 0, progress: i.progress === '' ? null : Number(i.progress), completed: !!i.completed };
    }),
  }), {
    success: (r, submit) => (!submit ? 'Draft saved' : person ? `Report submitted for ${person.name}` : 'Report submitted to your manager'),
    onDone: () => { qc.invalidateQueries({ queryKey: ['my-report'] }); qc.invalidateQueries({ queryKey: ['/work-reports'] }); qc.invalidateQueries({ queryKey: ['missing-reports'] }); qc.invalidateQueries({ queryKey: ['dash-report'] }); qc.invalidateQueries({ queryKey: ['/tasks'] }); qc.invalidateQueries({ queryKey: ['dash-tasks'] }); },
  });
  if (error) return <EmptyState title="Daily reports are not available" description={error.message} />;
  if (isPending || !form) return <Skeleton className="h-96" />;
  const r = data.report;
  const editable = data.editable;
  const used = new Set(form.items.map((i) => i.taskId).filter(Boolean));
  const total = form.items.reduce((s, i) => s + (Number(i.hours) || 0), 0);
  const setItem = (key, patchItem) => setForm((f) => ({ ...f, items: f.items.map((i) => (i.key === key ? { ...i, ...patchItem } : i)) }));
  const att = data.attendance;
  const minDate = addDays(todayKtm(), -14);
  return (
    <>
      <PageHeader title={person ? 'File a report for someone' : 'Daily work report'} description={person ? `${person.name} is told about it, and the report shows that you filed it.` : 'What you worked on, what you finished and what got in the way. Your manager reviews it and gives feedback.'}
        actions={<div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" disabled={date <= minDate} onClick={() => goTo(addDays(date, -1))} aria-label="Previous day">‹</Button>
          <Input type="date" value={date} min={minDate} max={todayKtm()} onChange={(e) => e.target.value && goTo(e.target.value)} className="w-64" aria-label="Report date" />
          <Button variant="secondary" size="sm" disabled={date >= todayKtm()} onClick={() => goTo(addDays(date, 1))} aria-label="Next day">›</Button>
        </div>} />

      {picker}
      <div className="grid grid-cols-1 [&>*]:min-w-0 gap-5 lg:grid-cols-[1fr_19rem]">
        <div className="space-y-5">
          {data.writtenByEmployee && <p className="rounded-xl border border-warning-600/20 bg-warning-50 p-4 text-sm text-ink-900">{person.name} {r ? 'wrote the report for this day' : 'has started a draft for this day'}. Only they can change it.</p>}
          {!person && r?.filedBy && <p className="rounded-xl border border-line bg-canvas p-4 text-sm text-ink-700">{r.filedBy.name} filed this report for you.{editable && ' You can change it before it is submitted.'}</p>}
          {r && r.status !== 'DRAFT' && (
            <div className={cn('rounded-xl border p-4', r.status === 'APPROVED' ? 'border-success-600/20 bg-success-50' : r.status === 'CHANGES_REQUESTED' ? 'border-danger-600/20 bg-danger-50' : 'border-warning-600/20 bg-warning-50')}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-semibold text-ink-900">{r.status === 'APPROVED' ? 'Reviewed and approved' : r.status === 'CHANGES_REQUESTED' ? (person ? 'Changes were requested' : 'Your manager asked for changes') : 'Submitted, waiting for review'}</p>
                {r.rating && <Stars value={r.rating} />}
              </div>
              {r.feedback && <p className="mt-2 whitespace-pre-wrap text-sm text-ink-700"><span className="font-medium">{r.reviewer?.name ?? (r.feedback.includes('Reviewed by AI') ? 'AI reviewer' : 'Manager')}:</span> {r.feedback}</p>}
              {r.status === 'SUBMITTED' && <p className="mt-1 text-sm text-ink-700">Submitted {dt(r.submittedAt, true)}. {person ? 'It can be changed only if the reviewer asks for changes.' : 'You can change it only if your manager asks for changes.'}</p>}
            </div>
          )}

          <Card>
            <CardHeader title="Work done" description={`Add each task ${person ? 'they' : 'you'} worked on. Progress and completion are copied to the task when you submit.`} actions={<span className="text-sm font-semibold tabular-nums text-ink-900">{Math.round(total * 100) / 100} h</span>} />
            <CardBody className="space-y-3">
              {form.items.length > 0 && <div className="hidden grid-cols-[1fr_6rem_7rem_2.25rem] gap-2 px-3 text-xs font-medium text-ink-500 sm:grid"><span>Task</span><span>Hours</span><span>Progress after today</span><span /></div>}
              {form.items.map((i) => {
                const task = data.tasks.find((t) => t.id === i.taskId);
                return (
                  <div key={i.key} className="rounded-xl border border-line p-3">
                    <div className="grid gap-2 sm:grid-cols-[1fr_6rem_7rem_auto]">
                      <Select aria-label="Task" disabled={!editable} value={i.taskId} onChange={(e) => { const tk = data.tasks.find((x) => x.id === e.target.value); setItem(i.key, { taskId: e.target.value, progress: tk ? tk.progress : '' }); }}
                        placeholder="Other work (no task)" options={data.tasks.filter((t) => t.id === i.taskId || !used.has(t.id)).map((t) => ({ value: t.id, label: `${t.key} · ${t.title}` }))} />
                      <Input aria-label="Hours" type="number" min={0} max={24} step={0.25} placeholder="Hours" disabled={!editable} value={i.hours} onChange={(e) => setItem(i.key, { hours: e.target.value })} />
                      {task ? <div className="flex items-center gap-1"><Input aria-label="Progress %" type="number" min={0} max={100} step={5} disabled={!editable || i.completed} value={i.completed ? 100 : i.progress} onChange={(e) => setItem(i.key, { progress: e.target.value })} /><span className="text-sm text-ink-500">%</span></div> : <span />}
                      {editable && <Button variant="ghost" size="sm" onClick={() => setForm((f) => ({ ...f, items: f.items.filter((x) => x.key !== i.key) }))} aria-label="Remove line"><X className="size-4" /></Button>}
                    </div>
                    <Textarea rows={2} className="mt-2" disabled={!editable} placeholder={task ? (person ? 'What exactly was done on this task?' : 'What exactly did you do on this task today?') : 'Describe the work (meeting, support, training…)'} value={i.description} onChange={(e) => setItem(i.key, { description: e.target.value })} aria-label="Description" />
                    {task && <div className="mt-2"><Checkbox disabled={!editable} label={task.requiresReview ? 'Finished: send for review' : 'Finished this task'} checked={i.completed} onChange={(e) => setItem(i.key, { completed: e.target.checked })} /></div>}
                  </div>
                );
              })}
              {editable && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button variant="secondary" size="sm" onClick={() => setForm((f) => ({ ...f, items: [...f.items, blankItem()] }))}><Plus className="size-4" />Add work</Button>
                  {data.tasks.filter((t) => !used.has(t.id) && !['DONE', 'CANCELLED'].includes(t.status)).slice(0, 6).map((t) => (
                    <button key={t.id} type="button" onClick={() => setForm((f) => ({ ...f, items: [...f.items, blankItem(t)] }))} className="inline-flex max-w-64 items-center gap-1.5 truncate rounded-full border border-dashed border-line-strong px-3 py-1 text-xs text-ink-700 hover:border-brand-500 hover:text-brand-700"><Plus className="size-3" />{t.key} {t.title}</button>
                  ))}
                </div>
              )}
            </CardBody>
          </Card>

          <Card>
            <CardBody className="grid grid-cols-1 [&>*]:min-w-0 gap-4 py-5">
              <Field label="Summary of the day" hint={person ? 'The main things they completed.' : 'The main things you completed.'}><Textarea rows={3} disabled={!editable} value={form.summary} onChange={(e) => setForm((f) => ({ ...f, summary: e.target.value }))} /></Field>
              <Field label="Challenges or blockers" hint={person ? 'Anything that slowed them down or needs help.' : "Anything that slowed you down or needs your manager's help."}><Textarea rows={3} disabled={!editable} value={form.challenges} onChange={(e) => setForm((f) => ({ ...f, challenges: e.target.value }))} /></Field>
              <Field label="Plan for the next working day"><Textarea rows={2} disabled={!editable} value={form.planNext} onChange={(e) => setForm((f) => ({ ...f, planNext: e.target.value }))} /></Field>
            </CardBody>
            {editable && (
              <div className="flex flex-wrap justify-end gap-2 border-t border-line bg-canvas px-5 py-3">
                <Button variant="secondary" loading={save.isPending && save.variables === false} onClick={() => save.mutate(false)}>Save draft</Button>
                <Button loading={save.isPending && save.variables === true} onClick={() => save.mutate(true)}><Send className="size-4" />{r?.status === 'CHANGES_REQUESTED' ? 'Resubmit report' : 'Submit report'}</Button>
              </div>
            )}
          </Card>
        </div>

        <aside className="space-y-5">
          <Card>
            <CardHeader title={date === todayKtm() ? 'Today' : dt(date)} />
            <CardBody className="text-sm">
              {att ? (
                <dl className="grid grid-cols-2 gap-3">
                  <div><dt className="text-xs text-ink-500">In</dt><dd className="font-medium">{timeOf(att.clockIn)}</dd></div>
                  <div><dt className="text-xs text-ink-500">Out</dt><dd className="font-medium">{timeOf(att.clockOut)}</dd></div>
                  <div><dt className="text-xs text-ink-500">Worked</dt><dd className="font-medium">{hours(att.workedMinutes)}</dd></div>
                  <div><dt className="text-xs text-ink-500">Status</dt><dd className="font-medium">{att.status.replace('_', ' ').toLowerCase()}{att.lateMinutes > 0 && <span className="text-warning-700"> · {att.lateMinutes} min late</span>}</dd></div>
                </dl>
              ) : <p className="text-ink-500">No attendance recorded for this day.</p>}
              {att?.workedMinutes > 0 && total > att.workedMinutes / 60 + 0.5 && <p className="mt-3 rounded-md bg-warning-50 p-2 text-xs text-warning-700">{person ? 'The report has more hours than their attendance shows.' : 'You reported more hours than your attendance shows.'}</p>}
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Recent reports" />
            <ul className="divide-y divide-line">
              {data.recent.length === 0 && <li className="px-5 py-4 text-sm text-ink-500">{person ? 'Their submitted reports will appear here.' : 'Your submitted reports will appear here.'}</li>}
              {data.recent.map((x) => (
                <li key={x.id}><button type="button" onClick={() => goTo(x.date)} className="w-full px-5 py-3 text-left hover:bg-subtle">
                  <div className="flex items-center justify-between gap-2"><span className="text-sm font-medium">{dt(x.date)}</span>{x.rating ? <Stars value={x.rating} size="size-3.5" /> : <Badge tone={REPORT_STATUS[x.status].tone}>{REPORT_STATUS[x.status].label}</Badge>}</div>
                  {x.feedback && <p className="mt-1 line-clamp-2 text-xs text-ink-500">“{x.feedback}”</p>}
                </button></li>
              ))}
            </ul>
          </Card>
        </aside>
      </div>
    </>
  );
}

/** Administrators: choose an employee and file their daily report for them. */
export function FileReport() {
  const a = useAuth();
  const [sp, setSp] = useSearchParams();
  const { data: people, error } = useAssignees(a.can('work_reports:manage'));
  if (!a.can('work_reports:manage')) return <EmptyState title="You cannot file reports for others" description="Only the company owner and administrators can do this." />;
  if (error) return <EmptyState title="Could not load the employees" description={error.message} />;
  if (!people) return <Skeleton className="h-96" />;
  const others = people.filter((p) => p.id !== a.employeeId);
  const person = others.find((p) => p.id === sp.get('employee'));
  const picker = (
    <Card className="mb-5"><CardBody className="py-4">
      <Field label="Employee"><Select value={person?.id ?? ''} onChange={(e) => setSp((p) => { p.set('employee', e.target.value); return p; })} placeholder="Choose an employee" options={others.map((p) => ({ value: p.id, label: `${p.name} (${p.employeeCode})` }))} /></Field>
    </CardBody></Card>
  );
  if (person) return <DailyReport key={person.id} person={person} picker={picker} />;
  return (
    <>
      <PageHeader title="File a report for someone" description="Write a daily report for an employee. They are told about it, and the report shows that you filed it." />
      {picker}
    </>
  );
}

// =========================================================================== review queue (managers)
const RTABS = [['SUBMITTED', 'Awaiting review'], ['CHANGES_REQUESTED', 'Changes requested'], ['APPROVED', 'Approved'], ['ALL', 'All']];
/** Company switch: the AI reviews submitted daily reports and gives stars and feedback. */
function AiReportReview({ onDone }) {
  const a = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const can = a.can('work_reports:approve');
  const { data } = useQuery({ queryKey: ['ai-report-review'], queryFn: () => api.get('/work-reports/ai-review'), enabled: can, retry: false });
  const set = useMutation({ mutationFn: (enabled) => api.put('/work-reports/ai-review', { enabled }), onSuccess: () => qc.invalidateQueries({ queryKey: ['ai-report-review'] }), onError: (e) => toast.error('Could not change it', e.message) });
  const run = useMutation({
    mutationFn: () => api.post('/work-reports/ai-review/run'),
    onSuccess: (r) => { qc.invalidateQueries(); onDone?.(); toast.success(r.reviewed ? `${r.reviewed} report${r.reviewed === 1 ? '' : 's'} reviewed` : 'No report was waiting', r.waiting ? `${r.waiting} could not be reviewed now; they are tried again in a few minutes.` : undefined); },
    onError: (e) => toast.error('Could not review', e.message),
  });
  if (!can || !data) return null;
  const state = !data.ai ? ['neutral', 'Not set up'] : data.enabled ? ['success', 'On'] : ['neutral', 'Off'];
  return (
    <Card className="mb-5">
      <CardBody className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center">
        <span className="grid size-10 shrink-0 place-items-center rounded-full bg-brand-50 text-brand-700"><Sparkles className="size-5" /></span>
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 font-semibold text-ink-900">AI review of daily reports <Badge tone={state[0]}>{state[1]}</Badge></p>
          <p className="mt-0.5 text-sm text-ink-500">{!data.ai ? 'Not available on this server yet. Once the AI key is added, the AI can rate each submitted report with 1 to 5 stars and feedback.' : data.enabled ? `Seconds after a report is submitted, the AI compares it with the day's tasks, timer and hours, then gives 1 to 5 stars and feedback. You can still change the stars.${data.waiting ? ` ${data.waiting} waiting now.` : ''}` : "Turn it on to have every submitted report rated with stars and feedback automatically."}</p>
        </div>
        {(data.ai || data.enabled) && (
          <div className="flex shrink-0 items-center gap-3">
            {data.enabled && data.ai && <Button size="sm" variant="secondary" loading={run.isPending} onClick={() => run.mutate()}>Review now</Button>}
            <Button size="sm" variant={data.enabled ? 'secondary' : 'primary'} loading={set.isPending} onClick={() => set.mutate(!data.enabled)}>{data.enabled ? 'Turn off' : 'Turn on'}</Button>
          </div>
        )}
      </CardBody>
    </Card>
  );
}

export function WorkReports() {
  const a = useAuth();
  const nav = useNavigate();
  const [range, setRange] = useState({ from: addDays(todayKtm(), -30), to: todayKtm() });
  const list = useList('/work-reports', { status: 'SUBMITTED', ...range, pageSize: 50 });
  const { data: missing } = useQuery({ queryKey: ['missing-reports'], queryFn: () => api.get('/work-reports/missing'), retry: false });
  return (
    <>
      <PageHeader title="Work reports" description="Review your team's daily reports, rate them and leave feedback."
        actions={a.can('work_reports:manage') && <Button variant="secondary" onClick={() => nav('/work-reports/file')}><Plus className="size-4" />File for an employee</Button>} />
      <AiReportReview onDone={() => list.refetch?.()} />
      <div className="grid grid-cols-1 [&>*]:min-w-0 gap-5 lg:grid-cols-[1fr_17rem]">
        <div>
          <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
            <div className="flex max-w-full gap-1 overflow-x-auto border-b border-line" role="tablist">
              {RTABS.map(([k, l]) => <button key={k} type="button" role="tab" aria-selected={list.params.status === k} onClick={() => list.set({ status: k })} className={cn('-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium', list.params.status === k ? 'border-brand-600 text-brand-700' : 'border-transparent text-ink-500 hover:text-ink-900')}>{l}</button>)}
            </div>
            <div className="grid w-full grid-cols-1 gap-2 [&>*]:min-w-0 sm:flex sm:w-auto sm:items-center">
              <label className="block text-xs font-medium text-ink-500 sm:flex sm:items-center sm:gap-2"><span className="mb-1 block sm:mb-0">From</span><Input type="date" className="w-full sm:w-72" value={range.from} max={range.to} onChange={(e) => { const v = { ...range, from: e.target.value }; setRange(v); list.set(v); }} /></label>
              <label className="block text-xs font-medium text-ink-500 sm:flex sm:items-center sm:gap-2"><span className="mb-1 block sm:mb-0">To</span><Input type="date" className="w-full sm:w-72" value={range.to} max={todayKtm()} onChange={(e) => { const v = { ...range, to: e.target.value }; setRange(v); list.set(v); }} /></label>
            </div>
          </div>
          {list.loading ? <Skeleton className="h-64" /> : !list.rows.length ? (
            <Card><EmptyState icon={<CheckCircle2 className="size-5" />} title={list.params.status === 'SUBMITTED' ? 'All caught up' : 'No reports'} description={list.params.status === 'SUBMITTED' ? 'There are no reports waiting for your review.' : 'Nothing in this period.'} /></Card>
          ) : (
            <div className="space-y-2">
              {list.rows.map((r) => (
                <button key={r.id} type="button" onClick={() => nav(`/work-reports/${r.id}`)} className="flex w-full gap-4 rounded-xl border border-line bg-white p-4 text-left shadow-card transition hover:border-brand-500">
                  <Avatar name={r.employee.name} className="size-9 text-xs" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1"><span className="font-semibold text-ink-900">{r.employee.name}</span><span className="text-sm text-ink-500">{dt(r.date)}</span><Badge tone={REPORT_STATUS[r.status].tone}>{REPORT_STATUS[r.status].label}</Badge></div>
                    <p className="mt-1 line-clamp-2 text-sm text-ink-700">{r.summary || r.items.map((i) => i.description).join(' · ') || 'No summary'}</p>
                    {r.challenges && <p className="mt-1 flex items-start gap-1.5 text-xs text-warning-700"><AlertTriangle className="mt-px size-3.5 shrink-0" /><span className="line-clamp-1">{r.challenges}</span></p>}
                  </div>
                  <div className="shrink-0 text-right"><p className="text-sm font-semibold tabular-nums">{r.hours} h</p><p className="text-xs text-ink-500">{r.items.length} item{r.items.length === 1 ? '' : 's'}</p>{r.rating && <Stars value={r.rating} size="size-3.5" />}</div>
                </button>
              ))}
              {list.meta?.totalPages > 1 && <div className="flex justify-end gap-2 pt-2"><Button size="sm" variant="secondary" disabled={list.params.page <= 1} onClick={() => list.page(list.params.page - 1)}>Previous</Button><Button size="sm" variant="secondary" disabled={list.params.page >= list.meta.totalPages} onClick={() => list.page(list.params.page + 1)}>Next</Button></div>}
            </div>
          )}
        </div>
        <aside>
          <Card>
            <CardHeader title="Not submitted today" description="At work today, no report yet." />
            <ul className="divide-y divide-line">
              {!missing && <li className="px-5 py-4"><Skeleton className="h-6" /></li>}
              {missing?.employees.length === 0 && <li className="px-5 py-4 text-sm text-ink-500">Everyone at work today has reported.</li>}
              {missing?.employees.map((e) => <li key={e.id} className="flex items-center gap-2.5 px-5 py-2.5 text-sm"><Avatar name={e.name} className="size-6" />{e.name}</li>)}
            </ul>
          </Card>
        </aside>
      </div>
    </>
  );
}

export function WorkReportDetail() {
  const { id } = useParams();
  const nav = useNavigate();
  const qc = useQueryClient();
  const { data: r, isPending, error } = useQuery({ queryKey: ['work-report', id], queryFn: () => api.get(`/work-reports/${id}`) });
  const [rating, setRating] = useState(0);
  const [feedback, setFeedback] = useState('');
  const [err, setErr] = useState('');
  useEffect(() => { if (r) { setRating(r.rating ?? 0); setFeedback(r.feedback ?? ''); } }, [r]);
  const review = useAction((decision) => api.post(`/work-reports/${id}/review`, { decision, ...(rating && { rating }), ...(feedback.trim() && { feedback: feedback.trim() }) }), {
    success: (x, d) => (d === 'APPROVE' ? 'Report approved' : 'Changes requested'),
    onDone: () => { qc.invalidateQueries({ queryKey: ['work-report', id] }); qc.invalidateQueries({ queryKey: ['/work-reports'] }); },
  });
  if (isPending) return <Skeleton className="h-96" />;
  if (error) return <EmptyState title="Report not found" action={<Button variant="secondary" onClick={() => nav(-1)}>Go back</Button>} />;
  const att = r.attendance;
  const decide = (d) => {
    if (d === 'APPROVE' && !rating) { setErr('Choose a rating from 1 to 5'); return; }
    if (d === 'REQUEST_CHANGES' && !feedback.trim()) { setErr('Say what needs to change'); return; }
    setErr(''); review.mutate(d);
  };
  return (
    <>
      <button type="button" onClick={() => nav(-1)} className="mb-3 inline-flex items-center gap-1.5 text-sm text-ink-500 hover:text-ink-900"><ArrowLeft className="size-4" />Back</button>
      <div className="mb-5 flex flex-wrap items-center gap-4">
        <Avatar name={r.employee.name} className="size-11 text-sm" />
        <div><h1 className="text-xl font-semibold">{r.employee.name}</h1><p className="text-sm text-ink-500">Daily report for {dt(r.date)}{r.submittedAt && ` · submitted ${dt(r.submittedAt, true)}`}{r.filedBy && ` · filed by ${r.filedBy.name}`}</p></div>
        <Badge tone={REPORT_STATUS[r.status].tone} className="ml-auto">{REPORT_STATUS[r.status].label}</Badge>
      </div>
      <div className="grid grid-cols-1 [&>*]:min-w-0 gap-5 lg:grid-cols-[1fr_20rem]">
        <div className="space-y-5">
          <Card>
            <CardHeader title="Work done" actions={<span className="text-sm font-semibold tabular-nums">{r.hours} h</span>} />
            <ul className="divide-y divide-line">
              {r.items.map((i) => (
                <li key={i.id} className="flex gap-4 px-5 py-3.5">
                  <div className="min-w-0 flex-1">
                    {i.task ? <Link to={`/tasks/${i.task.id}`} className="text-sm font-medium text-brand-700 hover:underline">{i.task.key} · {i.task.title}</Link> : <p className="text-sm font-medium text-ink-900">Other work</p>}
                    <p className="mt-0.5 whitespace-pre-wrap text-sm text-ink-700">{i.description}</p>
                  </div>
                  <div className="shrink-0 text-right text-sm">
                    <p className="font-semibold tabular-nums">{i.hours} h</p>
                    {i.completed ? <Badge tone="success">Finished</Badge> : i.progress != null && <p className="text-xs text-ink-500">{i.progress}% done</p>}
                  </div>
                </li>
              ))}
              {!r.items.length && <li className="px-5 py-4 text-sm text-ink-500">No itemised work.</li>}
            </ul>
          </Card>
          <Card>
            <CardBody className="space-y-4 py-5 text-sm">
              <div><p className="text-xs font-medium text-ink-500">Summary</p><p className="mt-1 whitespace-pre-wrap text-ink-900">{r.summary || '—'}</p></div>
              <div><p className="text-xs font-medium text-ink-500">Challenges</p>{r.challenges ? <p className="mt-1 whitespace-pre-wrap rounded-lg bg-warning-50 p-3 text-ink-900">{r.challenges}</p> : <p className="mt-1 text-ink-400">None reported</p>}</div>
              <div><p className="text-xs font-medium text-ink-500">Plan for next day</p><p className="mt-1 whitespace-pre-wrap text-ink-900">{r.planNext || '—'}</p></div>
            </CardBody>
          </Card>
        </div>
        <aside className="space-y-5">
          {r.canReview ? (
            <Card>
              <CardHeader title={r.status === 'APPROVED' ? 'Update your review' : 'Your review'} />
              <CardBody className="space-y-4">
                <div>
                  <p className="mb-1.5 text-sm font-medium">Rating</p>
                  <div className="flex gap-1" role="radiogroup" aria-label="Rating">
                    {[1, 2, 3, 4, 5].map((n) => <button key={n} type="button" role="radio" aria-checked={rating === n} aria-label={`${n} star${n > 1 ? 's' : ''}`} onClick={() => setRating(n)} className="rounded p-0.5 hover:bg-subtle"><Star className={cn('size-7', n <= rating ? 'fill-warning-600 text-warning-600' : 'text-line-strong')} /></button>)}
                  </div>
                  <p className="mt-1 text-xs text-ink-500">{['', 'Needs a lot of improvement', 'Below expectations', 'Meets expectations', 'Good work', 'Excellent'][rating]}</p>
                </div>
                <Field label="Feedback"><Textarea rows={4} value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder="What went well, what to improve, answers to their challenges" /></Field>
                {err && <p role="alert" className="text-sm text-danger-600">{err}</p>}
                <div className="flex flex-col gap-2">
                  <Button loading={review.isPending && review.variables === 'APPROVE'} onClick={() => decide('APPROVE')}><CheckCircle2 className="size-4" />Approve</Button>
                  {r.status === 'SUBMITTED' && <Button variant="secondary" loading={review.isPending && review.variables === 'REQUEST_CHANGES'} onClick={() => decide('REQUEST_CHANGES')}>Ask for changes</Button>}
                </div>
              </CardBody>
            </Card>
          ) : (r.rating || r.feedback) && (
            <Card><CardHeader title="Review" /><CardBody className="space-y-2 text-sm">{r.rating && <Stars value={r.rating} />}{r.feedback && <p className="whitespace-pre-wrap">{r.feedback}</p>}<p className="text-xs text-ink-500">{r.reviewer?.name ?? (r.feedback?.includes('Reviewed by AI') ? 'AI reviewer' : '')} · {dt(r.reviewedAt, true)}</p></CardBody></Card>
          )}
          <Card>
            <CardHeader title="That day" />
            <CardBody className="space-y-3 text-sm">
              {att ? <p>In {timeOf(att.clockIn)} · Out {timeOf(att.clockOut)} · {hours(att.workedMinutes)}{att.lateMinutes > 0 && <span className="text-warning-700"> · {att.lateMinutes} min late</span>}</p> : <p className="text-ink-500">No attendance record.</p>}
              <p className="text-ink-700">{r.context.openTasks} open task{r.context.openTasks === 1 ? '' : 's'}{r.context.overdue > 0 && <span className="text-danger-600"> · {r.context.overdue} overdue</span>}</p>
              <Link to={`/performance/${r.employee.id}`} className="inline-flex text-sm font-medium text-brand-700 hover:underline">View performance</Link>
            </CardBody>
          </Card>
        </aside>
      </div>
    </>
  );
}

// =========================================================================== performance
const RANGES = [[7, 'Last 7 days'], [30, 'Last 30 days'], [90, 'Last 90 days']];
export const ScorePill = ({ score }) => {
  if (score == null) return <span className="text-xs text-ink-400">No data</span>;
  const tone = score >= 80 ? 'bg-success-50 text-success-700' : score >= 60 ? 'bg-brand-50 text-brand-700' : score >= 40 ? 'bg-warning-50 text-warning-700' : 'bg-danger-50 text-danger-700';
  return <span className={cn('inline-flex min-w-10 justify-center rounded-md px-2 py-0.5 text-sm font-semibold tabular-nums', tone)}>{score}</span>;
};
const pctText = (v) => (v == null ? '—' : `${v}%`);

export function Performance() {
  const nav = useNavigate();
  const [days, setDays] = useState(30);
  const [dept, setDept] = useState('');
  const from = addDays(todayKtm(), -(days - 1));
  const { data: depts = [] } = useQuery({ queryKey: ['departments'], queryFn: () => api.get('/departments?pageSize=100') });
  const { data, isPending } = useQuery({ queryKey: ['performance', days, dept], queryFn: () => api.get(`/performance?from=${from}&to=${todayKtm()}${dept ? `&departmentId=${dept}` : ''}`) });
  const [sort, setSort] = useState({ key: 'score', order: 'desc' });
  const rows = useMemo(() => {
    const get = { score: (r) => r.score ?? -1, name: (r) => r.employee.name, completed: (r) => r.tasks.completed, overdue: (r) => r.tasks.overdue, onTime: (r) => r.tasks.onTimeRate ?? -1, reports: (r) => r.reports.rate ?? -1, rating: (r) => r.reports.avgRating ?? -1 }[sort.key];
    return [...(data?.rows ?? [])].sort((a, b) => (get(a) > get(b) ? 1 : get(a) < get(b) ? -1 : 0) * (sort.order === 'asc' ? 1 : -1));
  }, [data, sort]);
  const t = data?.totals;
  return (
    <>
      <PageHeader title="Performance" description="Delivery, daily reporting, manager ratings and punctuality for the people you manage."
        actions={<>
          <div className="w-44"><Select aria-label="Department" value={dept} onChange={(e) => setDept(e.target.value)} placeholder="All departments" options={(Array.isArray(depts) ? depts : []).map((d) => ({ value: d.id, label: d.name }))} /></div>
          <div className="flex rounded-lg border border-line bg-white p-0.5">{RANGES.map(([d, l]) => <button key={d} type="button" onClick={() => setDays(d)} className={cn('rounded-md px-3 py-1.5 text-sm font-medium', days === d ? 'bg-ink-900 text-white' : 'text-ink-700 hover:bg-subtle')}>{l}</button>)}</div>
        </>} />
      {t && (
        <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-5">
          {[['Average score', t.avgScore ?? '—'], ['Tasks completed', t.completed], ['Overdue now', t.overdue], ['Reports submitted', t.reportsSubmitted], ['Awaiting your review', t.awaitingReview]].map(([l, v]) => (
            <Card key={l} className="p-4"><p className="text-xs text-ink-500">{l}</p><p className="mt-1 text-2xl font-semibold tabular-nums">{v}</p></Card>
          ))}
        </div>
      )}
      <DataTable loading={isPending} rows={rows.map((r) => ({ ...r, id: r.employee.id }))} sort={sort.key} order={sort.order} onSort={(key, order) => setSort({ key, order })}
        onRowClick={(r) => nav(`/performance/${r.employee.id}`)}
        empty={<EmptyState title="No one to show" description="Performance appears once people have tasks, reports or attendance in this period." />}
        columns={[
          { key: 'name', header: 'Employee', sortable: true, render: (r) => <span className="flex items-center gap-2.5"><Avatar name={r.employee.name} /><span><span className="block font-medium text-ink-900">{r.employee.name}</span><span className="text-xs text-ink-500">{[r.employee.designation, r.employee.department].filter(Boolean).join(' · ') || r.employee.employeeCode}</span></span></span> },
          { key: 'score', header: 'Score', sortable: true, render: (r) => <ScorePill score={r.score} /> },
          { key: 'completed', header: 'Done', sortable: true, align: 'right', render: (r) => <span className="tabular-nums">{r.tasks.completed}</span> },
          { key: 'onTime', header: 'On time', sortable: true, align: 'right', render: (r) => <span className="tabular-nums">{pctText(r.tasks.onTimeRate)}</span> },
          { key: 'overdue', header: 'Overdue', sortable: true, align: 'right', render: (r) => <span className={cn('tabular-nums', r.tasks.overdue > 0 && 'font-medium text-danger-600')}>{r.tasks.overdue}</span> },
          { key: 'reports', header: 'Reports', sortable: true, align: 'right', render: (r) => <span className="tabular-nums">{r.reports.submitted}{r.reports.expected ? <span className="text-ink-400">/{r.reports.expected}</span> : ''}</span> },
          { key: 'rating', header: 'Rating', sortable: true, render: (r) => (r.reports.avgRating ? <span className="flex items-center gap-1.5"><Stars value={Math.round(r.reports.avgRating)} size="size-3.5" /><span className="text-xs tabular-nums text-ink-500">{r.reports.avgRating}</span></span> : <span className="text-xs text-ink-400">—</span>) },
          { key: 'late', header: 'Late', align: 'right', render: (r) => <span className="tabular-nums">{r.attendance.late}</span> },
        ]} />
      <p className="mt-3 text-xs text-ink-500">Score (0–100) combines tasks finished by their due date (35%), daily reports submitted on days at work (25%), manager ratings (25%) and punctuality (15%). Only indicators with data are counted, and at least two are needed for a score.</p>
    </>
  );
}

export function EmployeePerformance({ self }) {
  const params = useParams();
  const a = useAuth();
  const id = self ? a.employeeId : params.id;
  const nav = useNavigate();
  const [days, setDays] = useState(30);
  const [pdfBusy, setPdfBusy] = useState(false);
  const download = useDownload();
  const from = addDays(todayKtm(), -(days - 1));
  const { data: d, isPending, error } = useQuery({ queryKey: ['emp-perf', id, days], queryFn: () => api.get(`/performance/employees/${id}?from=${from}&to=${todayKtm()}`), enabled: !!id });
  if (!id) return <EmptyState title="Not linked to an employee record" description="Ask HR to link your login to your employee profile." />;
  if (isPending) return <Skeleton className="h-96" />;
  if (error) return <EmptyState title="Not available" description={error.message} />;
  const ind = [
    ['Tasks finished on time', pctText(d.tasks?.onTimeRate), `${d.tasks?.onTime ?? 0} of ${d.tasks?.completed ?? 0} completed with a due date`],
    ['Daily reports', pctText(d.reports?.rate), `${d.reports?.submitted ?? 0} submitted for ${d.reports?.expected ?? 0} working days (today counts once its report is in)`],
    ['Average rating', d.reports?.avgRating ? `${d.reports.avgRating} / 5` : '—', `${d.reports?.rated ?? 0} report${d.reports?.rated === 1 ? '' : 's'} rated`],
    ['Punctuality', pctText(d.attendance?.punctuality), `${d.attendance?.late ?? 0} late of ${d.attendance?.present ?? 0} days`],
  ];
  return (
    <>
      {!self && <button type="button" onClick={() => nav(-1)} className="mb-3 inline-flex items-center gap-1.5 text-sm text-ink-500 hover:text-ink-900"><ArrowLeft className="size-4" />Back</button>}
      <PageHeader title={self ? 'My performance' : d.employee?.name ?? 'Performance'} description={self ? 'How your work is going, based on your tasks, daily reports, feedback and attendance.' : [d.employee?.designation, d.employee?.department].filter(Boolean).join(' · ')}
        actions={<>
          <div className="flex rounded-lg border border-line bg-white p-0.5">{RANGES.map(([n, l]) => <button key={n} type="button" onClick={() => setDays(n)} className={cn('rounded-md px-3 py-1.5 text-sm font-medium', days === n ? 'bg-ink-900 text-white' : 'text-ink-700 hover:bg-subtle')}>{l}</button>)}</div>
          <Button variant="secondary" loading={pdfBusy} onClick={async () => { setPdfBusy(true); await download(`/performance/employees/${id}/pdf?from=${from}&to=${todayKtm()}`, `performance-${d.employee?.employeeCode ?? 'me'}-${from}-to-${todayKtm()}.pdf`); setPdfBusy(false); }}><Download className="size-4" />PDF</Button>
        </>} />
      <div className="grid grid-cols-1 [&>*]:min-w-0 gap-5 lg:grid-cols-[18rem_1fr]">
        <Card className="flex flex-col items-center justify-center p-6 text-center">
          <ScoreRing score={d.score} />
          <p className="mt-3 text-sm font-medium text-ink-900">Performance score</p>
          <p className="mt-1 text-xs text-ink-500">{d.score == null ? 'Not enough data yet. A score needs at least two of: tasks with due dates, daily reports, ratings and attendance.' : d.score >= 80 ? 'Excellent' : d.score >= 60 ? 'Good' : d.score >= 40 ? 'Needs attention' : 'Needs support'}</p>
        </Card>
        <div className="grid gap-3 sm:grid-cols-2">
          {ind.map(([l, v, h]) => <Card key={l} className="p-4"><p className="text-xs text-ink-500">{l}</p><p className="mt-1 text-2xl font-semibold tabular-nums">{v}</p><p className="mt-1 text-xs text-ink-500">{h}</p></Card>)}
        </div>
      </div>
      <div className="mt-5 grid grid-cols-1 [&>*]:min-w-0 gap-5 lg:grid-cols-[1fr_22rem]">
        <Card>
          <CardHeader title="Last 8 weeks" description="Tasks completed per week and average rating" />
          <CardBody className="h-72">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={d.trend.map((w) => ({ ...w, label: w.week.slice(5) }))}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e5e7eb" />
                <XAxis dataKey="label" tick={{ fontSize: 12 }} tickLine={false} />
                <YAxis yAxisId="l" allowDecimals={false} tick={{ fontSize: 12 }} tickLine={false} axisLine={false} width={28} />
                <YAxis yAxisId="r" orientation="right" domain={[0, 5]} ticks={[0, 1, 2, 3, 4, 5]} tick={{ fontSize: 12 }} tickLine={false} axisLine={false} width={24} />
                <Tooltip /><Legend wrapperStyle={{ fontSize: 12 }} />
                <Bar yAxisId="l" dataKey="completed" name="Tasks completed" fill="#2453d6" radius={[4, 4, 0, 0]} />
                <Line yAxisId="r" dataKey="rating" name="Avg rating" stroke="#d97706" strokeWidth={2} connectNulls dot={{ r: 3 }} />
              </ComposedChart>
            </ResponsiveContainer>
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="Recent feedback" />
          <ul className="divide-y divide-line">
            {d.feedback.length === 0 && <li className="px-5 py-4 text-sm text-ink-500">No reviewed reports yet.</li>}
            {d.feedback.map((f) => (
              <li key={f.id} className="px-5 py-3">
                <div className="flex items-center justify-between gap-2"><Link to={`/work-reports/${f.id}`} className="text-sm font-medium hover:text-brand-700">{dt(f.date)}</Link>{f.rating ? <Stars value={f.rating} size="size-3.5" /> : <Badge tone={REPORT_STATUS[f.status]?.tone}>{REPORT_STATUS[f.status]?.label}</Badge>}</div>
                {f.feedback && <p className="mt-1 text-sm text-ink-700">“{f.feedback}”</p>}
                <p className="mt-0.5 text-xs text-ink-400">{f.reviewer}</p>
              </li>
            ))}
          </ul>
        </Card>
      </div>
      <div className="mt-5 grid grid-cols-2 gap-3 md:grid-cols-4">
        {[['Open tasks', d.tasks?.open ?? 0], ['Overdue', d.tasks?.overdue ?? 0], ['Blocked', d.tasks?.blocked ?? 0], ['Hours reported', d.reports?.hours ?? 0]].map(([l, v]) => <Card key={l} className="p-4"><p className="text-xs text-ink-500">{l}</p><p className="mt-1 text-xl font-semibold tabular-nums">{v}</p></Card>)}
      </div>
    </>
  );
}

export function ScoreRing({ score, size = 120 }) {
  const r = 52; const c = 2 * Math.PI * r;
  const v = score ?? 0;
  const color = score == null ? '#cbd5e1' : v >= 80 ? '#16a34a' : v >= 60 ? '#2453d6' : v >= 40 ? '#d97706' : '#dc2626';
  return (
    <svg width={size} height={size} viewBox="0 0 120 120" role="img" aria-label={score == null ? 'No score' : `Score ${score} of 100`}>
      <circle cx="60" cy="60" r={r} fill="none" stroke="#eef1f6" strokeWidth="10" />
      <circle cx="60" cy="60" r={r} fill="none" stroke={color} strokeWidth="10" strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c * (1 - v / 100)} transform="rotate(-90 60 60)" style={{ transition: 'stroke-dashoffset .6s ease' }} />
      <text x="60" y="66" textAnchor="middle" className="fill-ink-900" style={{ fontSize: 28, fontWeight: 600 }}>{score ?? '—'}</text>
    </svg>
  );
}

// =========================================================================== projects
const SEGMENTS = [['DONE', 'Done', 'bg-success-600'], ['IN_REVIEW', 'In review', 'bg-info-600'], ['IN_PROGRESS', 'In progress', 'bg-brand-600'], ['BLOCKED', 'Blocked', 'bg-danger-600'], ['TODO', 'To do', 'bg-ink-400/30']];
const ago = (iso) => { const m = Math.round((Date.now() - new Date(iso)) / 60_000); return m < 60 ? `${Math.max(m, 1)} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`; };
const initialsOf = (n) => n.split(' ').filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();

function ProjectCard({ p, a, nav, status, onEdit }) {
  const by = p.tasks.byStatus ?? { DONE: p.tasks.done, TODO: p.tasks.open };
  const active = SEGMENTS.reduce((s, [k]) => s + (by[k] ?? 0), 0);
  const daysLeft = p.endsOn ? Math.round((Date.parse(`${p.endsOn}T00:00:00Z`) - Date.parse(`${todayKtm()}T00:00:00Z`)) / 86_400_000) : null;
  const gh = p.github;
  const liveGh = gh?.lastActivityAt && Date.now() - new Date(gh.lastActivityAt) < 24 * 3600_000;
  return (
    <Card className="group flex flex-col overflow-hidden transition-shadow hover:shadow-pop">
      <div className="h-1.5" style={{ background: p.color }} aria-hidden="true" />
      <div className="flex flex-1 flex-col p-5">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <button type="button" onClick={() => nav(projectTasksPath(a, p.id))} className="text-left font-semibold leading-snug text-ink-900 hover:text-brand-700">{p.name}</button>
            <p className="mt-0.5 text-xs text-ink-500">{[p.code, p.lead?.name && `Lead: ${p.lead.name}`].filter(Boolean).join(' · ')}</p>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1"><Badge tone={status[1]}>{status[0]}</Badge>{p.autoReview && <Badge tone="brand">Auto review</Badge>}</div>
        </div>
        {p.description && <p className="mt-3 line-clamp-2 text-sm text-ink-700">{p.description}</p>}

        <div className="mt-4">
          <div className="flex items-baseline justify-between">
            <p className="text-2xl font-semibold tabular-nums text-ink-900">{p.tasks.percent}%<span className="ml-1.5 text-xs font-normal text-ink-500">done</span></p>
            <p className="text-xs text-ink-500">{p.tasks.done} of {p.tasks.done + p.tasks.open} tasks</p>
          </div>
          <div className="mt-2 flex h-2.5 overflow-hidden rounded-full bg-subtle" role="img" aria-label={SEGMENTS.map(([k, l]) => `${l} ${by[k] ?? 0}`).join(', ')}>
            {active > 0 && SEGMENTS.map(([k, , c]) => (by[k] ? <div key={k} className={c} style={{ width: `${(by[k] / active) * 100}%` }} /> : null))}
          </div>
          <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-ink-500">
            {SEGMENTS.map(([k, l, c]) => (by[k] ? <span key={k} className="flex items-center gap-1.5"><span className={cn('size-2 rounded-full', c)} />{l} {by[k]}</span> : null))}
          </div>
        </div>

        <div className="mt-4 grid grid-cols-3 gap-2 rounded-lg bg-subtle p-3 text-center [&>*]:min-w-0">
          <div><p className="text-lg font-semibold tabular-nums text-ink-900">{p.tasks.doneThisWeek ?? 0}</p><p className="text-[11px] text-ink-500">done this week</p></div>
          <div><p className={cn('text-lg font-semibold tabular-nums', p.tasks.overdue ? 'text-danger-600' : 'text-ink-900')}>{p.tasks.overdue ?? 0}</p><p className="text-[11px] text-ink-500">overdue</p></div>
          <div>
            <p className={cn('text-lg font-semibold tabular-nums', daysLeft != null && daysLeft < 0 ? 'text-danger-600' : daysLeft != null && daysLeft <= 3 ? 'text-warning-700' : 'text-ink-900')}>{daysLeft == null ? '—' : Math.abs(daysLeft)}</p>
            <p className="text-[11px] text-ink-500">{daysLeft == null ? 'no target' : daysLeft < 0 ? 'days late' : daysLeft === 0 ? 'due today' : 'days left'}</p>
          </div>
        </div>
        {p.endsOn && <p className="mt-2 text-xs text-ink-500">Target {dt(p.endsOn)}</p>}

        {p.team?.length > 0 && (
          <div className="mt-4 flex items-center gap-2">
            <div className="flex -space-x-2">
              {p.team.slice(0, 5).map((m) => <span key={m.id} title={`${m.name}: ${m.tasks} task${m.tasks === 1 ? '' : 's'}`} className="grid size-7 place-items-center rounded-full border-2 border-surface bg-brand-100 text-[10px] font-semibold text-brand-700">{initialsOf(m.name)}</span>)}
            </div>
            <span className="truncate text-xs text-ink-500">{p.team.slice(0, 3).map((m) => m.name.split(' ')[0]).join(', ')}{p.team.length > 3 ? ` +${p.team.length - 3}` : ''}</span>
          </div>
        )}

        {a.feature('api_integrations') && (
          <button type="button" onClick={() => nav(`/projects/${p.id}/github`)} className="mt-4 flex items-center gap-3 rounded-lg border border-line px-3 py-2.5 text-left text-sm hover:border-brand-500">
            <GitPullRequest className="size-4 shrink-0 text-ink-500" aria-hidden="true" />
            {gh ? (
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-ink-900">{gh.repos.map((r) => r.fullName.split('/')[1]).join(', ')}</span>
                <span className="block text-xs text-ink-500">{gh.openPrs} open PR{gh.openPrs === 1 ? '' : 's'} · {gh.mergedThisWeek} merged this week{gh.lastActivityAt ? ` · active ${ago(gh.lastActivityAt)}` : ''}</span>
              </span>
            ) : <span className="flex-1 text-xs text-ink-500">No GitHub repository linked{a.can('settings:configure') ? ' · link one in Integrations' : ''}</span>}
            {liveGh && <span className="flex items-center gap-1 text-[11px] font-medium text-success-700"><span className="size-1.5 animate-pulse rounded-full bg-success-600" />Live</span>}
          </button>
        )}

        <div className="mt-auto flex gap-2 pt-4">
          <Button size="sm" variant="secondary" className="flex-1" onClick={() => nav(projectTasksPath(a, p.id))}>{a.wide('tasks:view') ? `View tasks (${p.tasks.open} open)` : 'My tasks in it'}</Button>
          <Button size="sm" variant="secondary" onClick={() => nav(`/projects/${p.id}/progress`)} aria-label="Burn-down and progress">Progress</Button>
          {a.can('projects:edit') && <Button size="sm" variant="ghost" onClick={onEdit}>Edit</Button>}
        </div>
      </div>
    </Card>
  );
}

export function Projects() {
  const a = useAuth();
  const nav = useNavigate();
  const { data = [], isPending } = useProjects();
  const [dlg, setDlg] = useState(null);
  const { data: people = [] } = useQuery({ queryKey: ['employees-mini'], queryFn: () => api.get('/employees?pageSize=100&sort=firstName&order=asc'), enabled: !!dlg });
  const save = useAction((b) => (dlg?.id ? api.patch(`/projects/${dlg.id}`, b) : api.post('/projects', b)), { success: 'Project saved', invalidate: [['projects']], onDone: () => setDlg(null) });
  const STATUS_P = { ACTIVE: ['Active', 'success'], ON_HOLD: ['On hold', 'warning'], COMPLETED: ['Completed', 'brand'], ARCHIVED: ['Archived', 'neutral'] };
  return (
    <>
      <PageHeader title="Projects" description="Group related tasks and follow how far each project is." actions={a.can('projects:create') && <Button onClick={() => setDlg({})}><FolderKanban className="size-4" />New project</Button>} />
      {isPending ? <Skeleton className="h-48" /> : !data.length ? (
        <Card><EmptyState icon={<FolderKanban className="size-5" />} title="No projects yet" description="Projects are optional. Use them to group tasks for a client, a launch or a department goal." action={a.can('projects:create') && <Button size="sm" onClick={() => setDlg({})}>New project</Button>} /></Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 2xl:grid-cols-3 [&>*]:min-w-0">
          {data.map((p) => <ProjectCard key={p.id} p={p} a={a} nav={nav} status={STATUS_P[p.status]} onEdit={() => setDlg(p)} />)}
        </div>
      )}
      <FormDialog open={!!dlg} onClose={() => setDlg(null)} title={dlg?.id ? 'Edit project' : 'New project'} initial={dlg?.id ? { ...dlg, leadEmployeeId: dlg.leadEmployeeId ?? '', autoReviewHours: String(dlg.autoReviewHours ?? 24) } : { color: '#2453d6', status: 'ACTIVE', autoReview: false, autoReviewHours: '24' }}
        loading={save.isPending} error={save.error}
        fields={[
          { name: 'name', label: 'Name', required: true }, { name: 'code', label: 'Short code', placeholder: 'e.g. WEB' },
          { name: 'description', label: 'Description', type: 'textarea', rows: 3 },
          { name: 'leadEmployeeId', label: 'Project lead', type: 'select', options: (people ?? []).map((e) => ({ value: e.id, label: `${e.firstName} ${e.lastName}` })), placeholder: 'No lead' },
          { name: 'status', label: 'Status', type: 'select', options: Object.entries(STATUS_P).map(([value, [label]]) => ({ value, label })) },
          { name: 'startsOn', label: 'Start', type: 'date' }, { name: 'endsOn', label: 'Target end', type: 'date' },
          { name: 'autoReview', type: 'checkbox', checkLabel: 'Automatic review: the AI checks tasks sent for review against their "Done when" and marks them done, or sends them back with what is missing. Tasks at 100% or with every step ticked are sent for review by themselves.', span: 2 },
          { name: 'autoReviewHours', label: 'Without an AI key, approve after', type: 'select', options: [[4, '4 hours'], [8, '8 hours'], [24, '1 day'], [48, '2 days'], [72, '3 days']].map(([value, label]) => ({ value: String(value), label })), hint: 'Used only when no AI key is set on the server' },
          { name: 'color', label: 'Colour', type: 'select', options: [['#2453d6', 'Blue'], ['#16a34a', 'Green'], ['#d97706', 'Amber'], ['#dc2626', 'Red'], ['#7c3aed', 'Purple'], ['#0891b2', 'Teal'], ['#475569', 'Slate']].map(([value, label]) => ({ value, label })) },
        ]}
        onSubmit={(b) => save.mutate({ ...b, autoReview: !!b.autoReview, autoReviewHours: Number(b.autoReviewHours || 24), code: b.code ? b.code.toUpperCase() : null, leadEmployeeId: b.leadEmployeeId || null, startsOn: b.startsOn ? b.startsOn.slice(0, 10) : null, endsOn: b.endsOn ? b.endsOn.slice(0, 10) : null })} />
    </>
  );
}
