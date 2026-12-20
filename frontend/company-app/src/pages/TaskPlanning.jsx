import { useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, CalendarDays, ChevronLeft, ChevronRight, Download, FileImage, FileSpreadsheet, FileText, Paperclip, Pause, Play, Plus, Repeat, Trash2, Upload } from 'lucide-react';
import { Badge, Button, Card, CardBody, CardHeader, ConfirmDialog, Dialog, EmptyState, Field, Input, Select, Skeleton, Textarea, Checkbox, useToast, cn, toBS, fromBS, bsMonthRange, BS_MONTHS } from '@hrms/shared-ui';
import { api, useAuth, PageHeader, dt, todayKtm, addDays } from '../lib.jsx';

// =========================================================================== attachments
const kb = (n) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
const fileIcon = (m) => (m.startsWith('image/') ? FileImage : m.includes('sheet') || m === 'text/csv' ? FileSpreadsheet : FileText);

/** Files on a task: anyone who can see the task can add; the uploader or a manager can remove. */
export function TaskAttachments({ task, onChange }) {
  const a = useAuth();
  const toast = useToast();
  const input = useRef(null);
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState(false);
  const files = task.attachments ?? [];
  const send = async (list) => {
    if (!list?.length) return;
    setBusy(true);
    try {
      for (const f of list) {
        const fd = new FormData(); fd.append('file', f);
        await api.post(`/tasks/${task.id}/attachments`, fd);
      }
      onChange?.();
    } catch (e) { toast.error('Could not attach the file', e.details?.[0]?.message ?? e.message); } finally { setBusy(false); if (input.current) input.current.value = ''; }
  };
  const remove = async (f) => { try { await api.del(`/tasks/${task.id}/attachments/${f.id}`); onChange?.(); } catch (e) { toast.error('Could not remove the file', e.message); } };
  return (
    <Card>
      <CardHeader title="Files" description={files.length ? `${files.length} attached` : 'Screenshots, documents or spreadsheets for this task'}
        actions={<Button size="sm" variant="secondary" loading={busy} onClick={() => input.current?.click()}><Paperclip className="size-4" />Attach</Button>} />
      <CardBody className="space-y-2">
        <input ref={input} type="file" multiple className="hidden" accept=".pdf,.png,.jpg,.jpeg,.gif,.webp,.docx,.xlsx,.pptx,.txt,.csv,.md" onChange={(e) => send([...e.target.files])} />
        {files.length > 0 && (
          <ul className="divide-y divide-line rounded-lg border border-line">
            {files.map((f) => {
              const Ico = fileIcon(f.mimeType);
              const mine = f.uploadedBy?.id === a.me.user.id;
              return (
                <li key={f.id} className="flex items-center gap-3 px-3 py-2.5">
                  <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-brand-50 text-brand-600"><Ico className="size-4" /></span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-ink-900">{f.filename}</p>
                    <p className="truncate text-xs text-ink-500">{kb(f.sizeBytes)} · {f.uploadedBy?.name ?? 'Someone'} · {dt(f.createdAt)}</p>
                  </div>
                  <Button size="sm" variant="ghost" aria-label={`Download ${f.filename}`} onClick={() => api.download(`/tasks/${task.id}/attachments/${f.id}`, f.filename)}><Download className="size-4" /></Button>
                  {(mine || task.abilities?.canManage) && <Button size="sm" variant="ghost" aria-label={`Remove ${f.filename}`} onClick={() => remove(f)}><Trash2 className="size-4" /></Button>}
                </li>
              );
            })}
          </ul>
        )}
        <button type="button" onClick={() => input.current?.click()}
          onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)} onDrop={(e) => { e.preventDefault(); setDrag(false); send([...e.dataTransfer.files]); }}
          className={cn('flex w-full flex-col items-center gap-1 rounded-lg border border-dashed px-4 py-5 text-center text-sm transition-colors', drag ? 'border-brand-500 bg-brand-50 text-brand-700' : 'border-line-strong text-ink-500 hover:border-brand-500 hover:text-brand-700')}>
          <Upload className="size-5" />
          <span>Drop files here or click to choose</span>
          <span className="text-xs text-ink-400">PDF, images, Word, Excel, PowerPoint, text or CSV</span>
        </button>
      </CardBody>
    </Card>
  );
}

// =========================================================================== calendar (Bikram Sambat months)
const WEEK = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const PRI = { URGENT: 'border-l-danger-600', HIGH: 'border-l-warning-600', MEDIUM: 'border-l-brand-500', LOW: 'border-l-line-strong' };
const adDay = (ymd) => Number(ymd.slice(8, 10));
const weekdayOf = (ymd) => new Date(`${ymd}T00:00:00Z`).getUTCDay();

/** Month grid of tasks by due date, with dates that repeating schedules will create shown faded. */
export function TaskCalendar({ view, projectId }) {
  const nav = useNavigate();
  const t0 = toBS(todayKtm());
  const [m, setM] = useState({ year: t0.year, month: t0.month });
  const range = bsMonthRange(m.year, m.month);
  const td = todayKtm();
  const params = new URLSearchParams({ view, dueFrom: range.start, dueTo: range.end, pageSize: '200', sort: 'dueOn', order: 'asc', ...(projectId && { projectId }) });
  const { data: tasks, isPending } = useQuery({ queryKey: ['/tasks', 'calendar', params.toString()], queryFn: () => api.get(`/tasks?${params}`) });
  const { data: occ } = useQuery({ queryKey: ['task-occurrences', range.start], queryFn: () => api.get(`/tasks/recurring/occurrences?from=${range.start}&to=${range.end}`), enabled: range.end >= td });
  const days = useMemo(() => { const out = []; for (let d = range.start; d <= range.end; d = addDays(d, 1)) out.push(d); return out; }, [range.start, range.end]);
  const byDay = useMemo(() => {
    const map = {};
    for (const k of tasks ?? []) (map[k.dueOn] ??= []).push({ ...k, kind: 'task' });
    for (const o of occ ?? []) if (!projectId || o.project?.id === projectId) (map[o.dueOn] ??= []).push({ ...o, id: `${o.recurrenceId}-${o.date}`, kind: 'planned' });
    return map;
  }, [tasks, occ, projectId]);
  const step = (n) => setM(({ year, month }) => { const x = month + n; return { year: year + Math.floor(x / 12), month: ((x % 12) + 12) % 12 }; });
  const lead = weekdayOf(range.start);
  const Chip = ({ k }) => (
    <button type="button" onClick={() => (k.kind === 'task' ? nav(`/tasks/${k.id}`) : nav('/tasks/recurring'))} title={k.kind === 'planned' ? `Will be created by a repeating schedule: ${k.title}` : k.title}
      className={cn('block w-full truncate rounded border-l-2 px-1.5 py-0.5 text-left text-[11px] leading-4', PRI[k.priority] ?? PRI.MEDIUM,
        k.kind === 'planned' ? 'border-dashed bg-white text-ink-500 ring-1 ring-line' : k.status === 'DONE' ? 'bg-success-50 text-ink-500 line-through' : k.dueOn < td ? 'bg-danger-50 text-danger-700' : 'bg-brand-50 text-ink-900')}>
      {k.kind === 'planned' && <Repeat className="mr-1 inline size-3" />}{k.title}
    </button>
  );
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
        <div className="flex items-center gap-2">
          <Button size="sm" variant="ghost" aria-label="Previous month" onClick={() => step(-1)}><ChevronLeft className="size-4" /></Button>
          <h2 className="min-w-40 text-center text-base font-semibold text-ink-900">{BS_MONTHS[m.month]} {m.year}</h2>
          <Button size="sm" variant="ghost" aria-label="Next month" onClick={() => step(1)}><ChevronRight className="size-4" /></Button>
          {(m.year !== t0.year || m.month !== t0.month) && <Button size="sm" variant="secondary" onClick={() => setM({ year: t0.year, month: t0.month })}>This month</Button>}
        </div>
        <div className="flex flex-wrap items-center gap-3 text-xs text-ink-500">
          <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-sm bg-brand-50 ring-1 ring-brand-200" />Due</span>
          <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-sm bg-danger-50 ring-1 ring-danger-600/30" />Overdue</span>
          <span className="flex items-center gap-1.5"><Repeat className="size-3" />From a repeating schedule</span>
        </div>
      </div>
      {isPending ? <CardBody><Skeleton className="h-96" /></CardBody> : (
        <>
          {/* Desktop and tablet: month grid */}
          <div className="hidden sm:block">
            <div className="grid grid-cols-7 border-b border-line bg-subtle text-center text-xs font-medium text-ink-500">{WEEK.map((w) => <div key={w} className="py-2">{w}</div>)}</div>
            <div className="grid grid-cols-7">
              {Array.from({ length: lead }).map((_, i) => <div key={`x${i}`} className="min-h-28 border-b border-r border-line bg-canvas" />)}
              {days.map((d) => {
                const items = byDay[d] ?? [];
                const isToday = d === td;
                return (
                  <div key={d} className={cn('min-h-28 border-b border-r border-line p-1.5', weekdayOf(d) === 6 && 'bg-canvas')}>
                    <div className="mb-1 flex items-baseline justify-between">
                      <span className={cn('grid size-6 place-items-center rounded-full text-sm font-medium', isToday ? 'bg-brand-600 text-white' : 'text-ink-900')}>{toBS(d).day}</span>
                      <span className="text-[10px] text-ink-400">{adDay(d)}</span>
                    </div>
                    <div className="space-y-0.5">
                      {items.slice(0, 3).map((k) => <Chip key={k.id} k={k} />)}
                      {items.length > 3 && <p className="px-1 text-[11px] text-ink-500">+{items.length - 3} more</p>}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
          {/* Phone: agenda */}
          <ul className="divide-y divide-line sm:hidden">
            {days.filter((d) => byDay[d]?.length).map((d) => (
              <li key={d} className="px-4 py-3">
                <p className={cn('mb-1.5 text-xs font-semibold', d === td ? 'text-brand-700' : 'text-ink-500')}>{dt(d)}{d === td ? ' · Today' : ''}</p>
                <div className="space-y-1">{byDay[d].map((k) => <Chip key={k.id} k={k} />)}</div>
              </li>
            ))}
            {!days.some((d) => byDay[d]?.length) && <EmptyState icon={<CalendarDays className="size-5" />} title="Nothing due this month" />}
          </ul>
        </>
      )}
    </Card>
  );
}

// =========================================================================== repeating schedules
const FREQ = { DAILY: 'Daily', WEEKLY: 'Weekly', MONTHLY: 'Monthly' };
const DAYS = [['SUN', 'Sun'], ['MON', 'Mon'], ['TUE', 'Tue'], ['WED', 'Wed'], ['THU', 'Thu'], ['FRI', 'Fri'], ['SAT', 'Sat']];
const ordinal = (n) => (n >= 32 ? 'last day' : `${n}${[, 'st', 'nd', 'rd'][n % 10 > 3 || [11, 12, 13].includes(n % 100) ? 0 : n % 10] ?? 'th'}`);
export function describeRule(r) {
  const every = (unit) => (r.everyN > 1 ? `Every ${r.everyN} ${unit}s` : `Every ${unit}`);
  if (r.frequency === 'DAILY') return `${every('day')}${r.weekdays?.length && r.weekdays.length < 7 ? `, ${r.weekdays.map((w) => w[0] + w.slice(1).toLowerCase()).join(', ')}` : ''}`;
  if (r.frequency === 'WEEKLY') return `${every('week')} on ${(r.weekdays ?? []).map((w) => w[0] + w.slice(1).toLowerCase()).join(', ')}`;
  return `${every('month')} on the ${ordinal(r.monthDay)} (${r.monthCalendar === 'AD' ? 'English' : 'Nepali'} calendar)`;
}

function RecurrenceDialog({ open, onClose, onSaved }) {
  const a = useAuth();
  const toast = useToast();
  const { data: people = [] } = useQuery({ queryKey: ['assignees'], queryFn: () => api.get('/tasks/assignees'), enabled: open && a.can('tasks:create'), staleTime: 60_000 });
  const { data: projects = [] } = useQuery({ queryKey: ['projects'], queryFn: () => api.get('/projects'), enabled: open, staleTime: 20_000 });
  const blank = { title: '', description: '', assigneeId: a.employeeId ?? '', projectId: '', priority: 'MEDIUM', frequency: 'WEEKLY', everyN: 1, weekdays: [], monthDay: 1, monthCalendar: 'BS', dueAfterDays: 0, startsOn: todayKtm(), endsOn: '', checklist: '' };
  const [v, setV] = useState(blank);
  const [err, setErr] = useState({});
  const [busy, setBusy] = useState(false);
  const set = (p) => setV((x) => ({ ...x, ...p }));
  const ruleKey = JSON.stringify([v.frequency, v.everyN, v.weekdays, v.monthDay, v.monthCalendar, v.startsOn, v.endsOn]);
  const { data: preview } = useQuery({
    queryKey: ['rule-preview', ruleKey], enabled: open && !!v.startsOn && (v.frequency !== 'MONTHLY' || !!v.monthDay), retry: false,
    queryFn: () => api.post('/tasks/recurring/preview', { frequency: v.frequency, everyN: Number(v.everyN) || 1, weekdays: v.weekdays, monthDay: v.frequency === 'MONTHLY' ? Number(v.monthDay) : null, monthCalendar: v.monthCalendar, startsOn: v.startsOn, endsOn: v.endsOn || null }),
  });
  const save = async (e) => {
    e.preventDefault(); setBusy(true); setErr({});
    try {
      await api.post('/tasks/recurring', {
        title: v.title, description: v.description || null, assigneeId: v.assigneeId || undefined, projectId: v.projectId || null, priority: v.priority,
        frequency: v.frequency, everyN: Number(v.everyN) || 1, weekdays: v.frequency === 'MONTHLY' ? [] : v.weekdays, monthDay: v.frequency === 'MONTHLY' ? Number(v.monthDay) : null,
        monthCalendar: v.monthCalendar, dueAfterDays: Number(v.dueAfterDays) || 0, startsOn: v.startsOn, endsOn: v.endsOn || null,
        checklist: v.checklist.split('\n').map((s) => s.trim()).filter(Boolean),
      });
      toast.success('Repeating task saved');
      setV(blank); onSaved?.(); onClose();
    } catch (x) { setErr({ ...Object.fromEntries((x.details ?? []).map((d) => [d.path, d.message])), form: x.message }); } finally { setBusy(false); }
  };
  const toggleDay = (d) => set({ weekdays: v.weekdays.includes(d) ? v.weekdays.filter((x) => x !== d) : [...v.weekdays, d] });
  return (
    <Dialog open={open} onClose={onClose} size="lg" title="New repeating task" description="A new task is created on each date. It starts that day and is due after the number of days you choose.">
      <form onSubmit={save} className="space-y-5">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 [&>*]:min-w-0">
          <Field label="Title" required error={err.title} className="sm:col-span-2"><Input value={v.title} onChange={(e) => set({ title: e.target.value })} placeholder="e.g. Weekly payroll check" /></Field>
          <Field label="Assign to" required error={err.assigneeId}><Select value={v.assigneeId} onChange={(e) => set({ assigneeId: e.target.value })} placeholder="Choose a person" options={people.map((p) => ({ value: p.id, label: p.name }))} /></Field>
          <Field label="Project"><Select value={v.projectId} onChange={(e) => set({ projectId: e.target.value })} placeholder="No project" options={projects.map((p) => ({ value: p.id, label: p.name }))} /></Field>
        </div>
        <fieldset className="space-y-4 rounded-lg border border-line p-4">
          <legend className="px-1 text-sm font-medium text-ink-900">Repeat</legend>
          <div className="flex flex-wrap gap-1 rounded-lg bg-subtle p-1" role="group" aria-label="How often">
            {Object.entries(FREQ).map(([k, l]) => <button key={k} type="button" aria-pressed={v.frequency === k} onClick={() => set({ frequency: k })} className={cn('flex-1 rounded-md px-3 py-1.5 text-sm font-medium', v.frequency === k ? 'bg-white text-ink-900 shadow-card' : 'text-ink-500 hover:text-ink-900')}>{l}</button>)}
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3 [&>*]:min-w-0">
            <Field label={`Every how many ${v.frequency === 'DAILY' ? 'days' : v.frequency === 'WEEKLY' ? 'weeks' : 'months'}`}><Input type="number" min={1} max={52} value={v.everyN} onChange={(e) => set({ everyN: e.target.value })} /></Field>
            {v.frequency === 'MONTHLY' && <>
              <Field label="On day" error={err.monthDay}><Select value={String(v.monthDay)} onChange={(e) => set({ monthDay: Number(e.target.value) })} options={[...Array.from({ length: 31 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) })), { value: '32', label: 'Last day' }]} /></Field>
              <Field label="Calendar"><Select value={v.monthCalendar} onChange={(e) => set({ monthCalendar: e.target.value })} options={[{ value: 'BS', label: 'Nepali (BS) months' }, { value: 'AD', label: 'English (AD) months' }]} /></Field>
            </>}
          </div>
          {v.frequency !== 'MONTHLY' && (
            <div>
              <p className="mb-1.5 text-sm font-medium text-ink-900">{v.frequency === 'WEEKLY' ? 'On these days' : 'Only on these days (optional)'}</p>
              <div className="flex flex-wrap gap-1.5">{DAYS.map(([k, l]) => <button key={k} type="button" aria-pressed={v.weekdays.includes(k)} onClick={() => toggleDay(k)} className={cn('h-9 w-12 rounded-md border text-sm font-medium', v.weekdays.includes(k) ? 'border-brand-600 bg-brand-600 text-white' : 'border-line-strong text-ink-700 hover:bg-subtle')}>{l}</button>)}</div>
              {v.frequency === 'DAILY' && <button type="button" className="mt-1.5 text-xs text-brand-700 hover:underline" onClick={() => set({ weekdays: ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI'] })}>Sunday to Friday</button>}
            </div>
          )}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3 [&>*]:min-w-0">
            <Field label="Starts" required error={err.startsOn}><Input type="date" value={v.startsOn} onChange={(e) => set({ startsOn: e.target.value?.slice(0, 10) })} /></Field>
            <Field label="Ends (optional)" error={err.endsOn}><Input type="date" value={v.endsOn} onChange={(e) => set({ endsOn: e.target.value?.slice(0, 10) ?? '' })} /></Field>
            <Field label="Due after (days)" hint="0 = the same day"><Input type="number" min={0} max={365} value={v.dueAfterDays} onChange={(e) => set({ dueAfterDays: e.target.value })} /></Field>
          </div>
          {preview?.dates?.length > 0 && (
            <div className="rounded-md bg-brand-50 px-3 py-2 text-xs text-brand-900">
              <p className="font-medium">Next dates</p>
              <p className="mt-0.5">{preview.dates.map((d) => dt(d)).join(' · ')}</p>
            </div>
          )}
        </fieldset>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 [&>*]:min-w-0">
          <Field label="Priority"><Select value={v.priority} onChange={(e) => set({ priority: e.target.value })} options={[['URGENT', 'Urgent'], ['HIGH', 'High'], ['MEDIUM', 'Medium'], ['LOW', 'Low']].map(([value, label]) => ({ value, label }))} /></Field>
          <Field label="Details"><Input value={v.description} onChange={(e) => set({ description: e.target.value })} placeholder="Optional" /></Field>
          <Field label="Steps (one per line)" hint="Each new task gets these steps" className="sm:col-span-2"><Textarea rows={3} value={v.checklist} onChange={(e) => set({ checklist: e.target.value })} placeholder={'Collect attendance\nCheck overtime\nSend to finance'} /></Field>
        </div>
        {err.form && !Object.keys(err).some((k) => k !== 'form') && <p className="text-sm text-danger-600">{err.form}</p>}
        <div className="flex justify-end gap-2"><Button variant="secondary" onClick={onClose}>Cancel</Button><Button type="submit" loading={busy} disabled={!v.title.trim()}>Save</Button></div>
      </form>
    </Dialog>
  );
}

/** List of repeating schedules the person can see, with pause/resume and delete. */
export function RecurringTasks() {
  const a = useAuth();
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const [creating, setCreating] = useState(false);
  const [del, setDel] = useState(null);
  const { data: rules, isPending } = useQuery({ queryKey: ['task-recurring'], queryFn: () => api.get('/tasks/recurring') });
  const refresh = () => { qc.invalidateQueries({ queryKey: ['task-recurring'] }); qc.invalidateQueries({ queryKey: ['/tasks'] }); qc.invalidateQueries({ queryKey: ['task-occurrences'] }); };
  const toggle = async (r) => { try { await api.patch(`/tasks/recurring/${r.id}`, { active: !r.active }); toast.success(r.active ? 'Paused' : 'Resumed'); refresh(); } catch (e) { toast.error('Could not change it', e.message); } };
  const remove = async () => { try { await api.del(`/tasks/recurring/${del.id}`); toast.success('Repeating task deleted'); setDel(null); refresh(); } catch (e) { toast.error('Could not delete it', e.message); } };
  const canChange = (r) => r.createdBy === a.me.user.id || (a.can('tasks:create') && r.assignee?.id !== a.employeeId);
  return (
    <>
      <button type="button" onClick={() => nav('/tasks')} className="mb-3 inline-flex items-center gap-1.5 text-sm text-ink-500 hover:text-ink-900"><ArrowLeft className="size-4" />Tasks</button>
      <PageHeader title="Repeating tasks" description="Work that comes back on a schedule: weekly checks, monthly payroll, daily calls. Each date creates a normal task."
        actions={a.can('tasks:create') && <Button onClick={() => setCreating(true)}><Plus className="size-4" />New repeating task</Button>} />
      {isPending ? <Skeleton className="h-64" /> : !rules.length ? (
        <Card><EmptyState icon={<Repeat className="size-5" />} title="No repeating tasks yet" description="Set one up once and the task is created for you on every date." action={a.can('tasks:create') && <Button size="sm" onClick={() => setCreating(true)}><Plus className="size-4" />New repeating task</Button>} /></Card>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 [&>*]:min-w-0">
          {rules.map((r) => (
            <Card key={r.id} className={cn(!r.active && 'opacity-70')}>
              <CardBody className="space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate font-semibold text-ink-900">{r.title}</p>
                    <p className="mt-0.5 flex items-center gap-1.5 text-sm text-ink-500"><Repeat className="size-3.5 shrink-0" />{describeRule(r)}</p>
                  </div>
                  {r.active ? <Badge tone="success" dot>Active</Badge> : <Badge dot>Paused</Badge>}
                </div>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-sm">
                  <dt className="text-ink-500">Assigned to</dt><dd className="truncate text-ink-900">{r.assignee?.name}</dd>
                  {r.project && <><dt className="text-ink-500">Project</dt><dd className="flex items-center gap-1.5 truncate text-ink-900"><span className="size-2 rounded-full" style={{ background: r.project.color }} />{r.project.name}</dd></>}
                  <dt className="text-ink-500">Next</dt><dd className="text-ink-900">{r.nextRunOn ? dt(r.nextRunOn) : r.active ? 'Ended' : '—'}</dd>
                  <dt className="text-ink-500">Created so far</dt><dd className="text-ink-900">{r.runs} task{r.runs === 1 ? '' : 's'}</dd>
                </dl>
                {canChange(r) && (
                  <div className="flex gap-2 border-t border-line pt-3">
                    <Button size="sm" variant="secondary" onClick={() => toggle(r)}>{r.active ? <><Pause className="size-4" />Pause</> : <><Play className="size-4" />Resume</>}</Button>
                    <Button size="sm" variant="ghost" onClick={() => setDel(r)}><Trash2 className="size-4" />Delete</Button>
                  </div>
                )}
              </CardBody>
            </Card>
          ))}
        </div>
      )}
      <RecurrenceDialog open={creating} onClose={() => setCreating(false)} onSaved={refresh} />
      <ConfirmDialog open={!!del} onCancel={() => setDel(null)} onConfirm={remove} destructive confirmLabel="Delete" title={`Delete "${del?.title ?? ''}"?`} description="No new tasks will be created. Tasks it already created stay as they are." />
    </>
  );
}

export const RecurringBadge = ({ task }) => (task.recurrence ? <Link to="/tasks/recurring" className="inline-flex"><Badge tone="info"><Repeat className="size-3" />{FREQ[task.recurrence.frequency]}</Badge></Link> : null);
