import { useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ResponsiveContainer, ComposedChart, Area, Line, XAxis, YAxis, Tooltip, CartesianGrid, ReferenceLine } from 'recharts';
import { AlertTriangle, ArrowLeft, CheckCircle2, FileWarning, Hourglass, TrendingDown, Sparkles, Bot } from 'lucide-react';
import { Card, CardBody, CardHeader, Skeleton, EmptyState, Badge, Button, useToast, cn, formatBS } from '@hrms/shared-ui';
import { api, useAuth, PageHeader, dt } from '../lib.jsx';
import { projectTasksPath } from './Work.jsx';

const Key = ({ k }) => <span className="inline-flex shrink-0 items-center rounded-md bg-ink-900 px-1.5 py-0.5 text-[11px] font-semibold tracking-wide text-white">{k}</span>;
const bsShort = (ymd) => { try { return formatBS(ymd).replace(/ \d{4}$/, ''); } catch { return ymd.slice(5); } };

export function TrackBadge({ h }) {
  if (h.remaining === 0) return <Badge tone="success">Finished</Badge>;
  if (h.onTrack === true) return <Badge tone="success">On track</Badge>;
  if (h.onTrack === false) return <Badge tone="danger">Behind</Badge>;
  return <Badge tone="neutral">No deadline</Badge>;
}

export function trackLine(h) {
  if (h.remaining === 0) return 'All tasks are done.';
  if (h.onTrack === false) return h.projectedFinish ? `At this speed it finishes on ${dt(h.projectedFinish)}, after the deadline (${dt(h.endsOn)}).` : 'Nothing was finished in the last 5 working days.';
  if (h.onTrack === true) return h.projectedFinish ? `Expected to finish on ${dt(h.projectedFinish)}.` : 'On track.';
  return 'Set an end date on the project to see whether it is on track.';
}

/** Remaining tasks per day (area) against the ideal line to the deadline. */
export function BurnDown({ h, height = 260, compact }) {
  const data = h.series.map((s) => ({ ...s, label: bsShort(s.date) }));
  return (
    <div style={{ height }} className="w-full">
      <ResponsiveContainer>
        <ComposedChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: compact ? -28 : -12 }}>
          <defs><linearGradient id={`bd-${h.id}`} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="var(--color-brand-500)" stopOpacity={0.35} /><stop offset="100%" stopColor="var(--color-brand-500)" stopOpacity={0.02} /></linearGradient></defs>
          {!compact && <CartesianGrid stroke="var(--color-line)" vertical={false} />}
          <XAxis dataKey="label" tick={{ fontSize: 11, fill: 'var(--color-ink-500)' }} tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={24} hide={compact} />
          <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: 'var(--color-ink-500)' }} tickLine={false} axisLine={false} hide={compact} />
          {!compact && <Tooltip formatter={(v, n) => [v, n === 'remaining' ? 'Tasks left' : 'Plan']} labelFormatter={(l, p) => (p?.[0] ? dt(p[0].payload.date) : l)} contentStyle={{ borderRadius: 8, border: '1px solid var(--color-line)', fontSize: 12 }} />}
          <Area type="monotone" dataKey="remaining" stroke="var(--color-brand-600)" strokeWidth={2} fill={`url(#bd-${h.id})`} connectNulls={false} isAnimationActive={false} dot={compact ? false : { r: 3, fill: 'var(--color-brand-600)', strokeWidth: 0 }} />
          <Line type="linear" dataKey="ideal" stroke="var(--color-ink-400)" strokeDasharray="5 4" dot={false} strokeWidth={1.5} isAnimationActive={false} />
          {!compact && h.endsOn && <ReferenceLine x={bsShort(h.endsOn)} stroke="var(--color-danger-600)" strokeDasharray="3 3" label={{ value: 'Deadline', position: 'insideTopRight', fontSize: 11, fill: 'var(--color-danger-600)' }} />}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

function ProjectHealthCard({ h, onOpen }) {
  return (
    <Card className="overflow-hidden">
      <div className="h-1" style={{ background: h.color }} />
      <CardBody className="space-y-3 py-4">
        <div className="flex items-center gap-2"><button type="button" onClick={onOpen} className="min-w-0 flex-1 truncate text-left font-semibold text-ink-900 hover:text-brand-700">{h.name}</button><TrackBadge h={h} /></div>
        <div className="flex items-end gap-3">
          <p className="text-3xl font-semibold tabular-nums text-ink-900">{h.percent}%</p>
          <p className="pb-1 text-sm text-ink-500">{h.remaining} of {h.total} left</p>
        </div>
        <div className="grid grid-cols-3 gap-2 text-center">
          <div className="rounded-lg bg-subtle px-2 py-2"><p className="text-base font-semibold tabular-nums">{h.perDay}</p><p className="text-[11px] text-ink-500">done a day</p></div>
          <div className={cn('rounded-lg px-2 py-2', h.needPerDay != null && h.needPerDay > h.perDay ? 'bg-warning-50' : 'bg-subtle')}><p className="text-base font-semibold tabular-nums">{h.needPerDay ?? '—'}</p><p className="text-[11px] text-ink-500">needed a day</p></div>
          <div className={cn('rounded-lg px-2 py-2', h.behindBy ? 'bg-danger-50' : 'bg-subtle')}><p className={cn('text-base font-semibold tabular-nums', h.behindBy && 'text-danger-700')}>{h.behindBy ?? '—'}</p><p className="text-[11px] text-ink-500">behind plan</p></div>
        </div>
        <p className={cn('text-xs', h.onTrack === false ? 'font-medium text-danger-600' : 'text-ink-500')}>{trackLine(h)}</p>
        <Button size="sm" variant="secondary" onClick={onOpen}><TrendingDown className="size-4" />Burn-down</Button>
      </CardBody>
    </Card>
  );
}

function PersonCard({ p, onOpen }) {
  return (
    <Card>
      <CardBody className="space-y-3 py-4">
        <div className="flex items-center gap-2">
          <span className="grid size-8 shrink-0 place-items-center rounded-full bg-brand-100 text-xs font-semibold text-brand-700">{p.employee.name.split(' ').map((x) => x[0]).slice(0, 2).join('')}</span>
          <button type="button" onClick={onOpen} className="min-w-0 flex-1 truncate text-left font-semibold text-ink-900 hover:text-brand-700">{p.employee.name}</button>
          {p.dayType === 'LEAVE' && <Badge tone="info">On leave</Badge>}
          {p.blocked.length > 0 && <Badge tone="danger">Stuck</Badge>}
        </div>
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-ink-500">Today</p>
          {p.current ? <p className="mt-1 flex min-w-0 items-center gap-2 text-sm"><Key k={p.current.key} /><span className="truncate text-ink-900">{p.current.title}</span></p> : <p className="mt-1 text-sm text-ink-500">Nothing ready to start</p>}
          {p.today.length > 1 && <p className="mt-1 text-xs text-ink-500">then {p.today.slice(1).map((k) => k.key).join(', ')}</p>}
        </div>
        <div className="grid grid-cols-2 gap-3 text-sm">
          <div><p className="text-xs text-ink-500">Finished last working day</p><p className="mt-0.5 font-medium text-ink-900">{p.doneYesterday.length ? p.doneYesterday.map((k) => k.key).join(', ') : <span className="text-ink-400">None</span>}</p></div>
          <div><p className="text-xs text-ink-500">Finished today</p><p className="mt-0.5 font-medium text-success-700">{p.doneToday.length ? p.doneToday.map((k) => k.key).join(', ') : <span className="text-ink-400">None yet</span>}</p></div>
        </div>
        {p.blocked.map((k) => <p key={k.id} className="flex items-start gap-2 rounded-lg bg-danger-50 px-3 py-2 text-xs text-danger-700"><AlertTriangle className="mt-px size-3.5 shrink-0" /><span><b>{k.key}</b> {k.blockedReason ?? 'blocked'}</span></p>)}
        {p.review.length > 0 && <p className="flex items-center gap-2 rounded-lg bg-warning-50 px-3 py-2 text-xs text-warning-700"><Hourglass className="size-3.5 shrink-0" />Waiting for review: {p.review.map((k) => k.key).join(', ')}</p>}
        {p.waiting.length > 0 && <p className="text-xs text-ink-500">Waiting on others: {p.waiting.map((k) => `${k.key} needs ${k.waitingOn.map((w) => w.key).join(', ')}`).join('; ')}</p>}
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
          {p.report ? <span className="flex items-center gap-1 text-success-700"><CheckCircle2 className="size-3.5" />Report sent{p.report.hours ? ` · ${p.report.hours} h` : ''}</span> : <span className="flex items-center gap-1 text-warning-700"><FileWarning className="size-3.5" />No report for the last working day</span>}
          {p.overdue > 0 && <span className="text-danger-600">{p.overdue} overdue</span>}
        </div>
      </CardBody>
    </Card>
  );
}

/** Whole-team view on Team today when no person is picked. */
export function TeamOverview({ onPick }) {
  const nav = useNavigate();
  const { data: s, isPending, error } = useQuery({ queryKey: ['team-summary'], queryFn: () => api.get('/tasks/team-summary'), refetchInterval: 60_000 });
  if (isPending) return <Skeleton className="h-96" />;
  if (error) return <EmptyState title="Could not load the team" description={error.message} />;
  if (!s.people.length) return <EmptyState title="No open work" description="When tasks are assigned, each person's day shows here." />;
  return (
    <div className="space-y-6">
      {s.projects.length > 0 && (
        <section>
          <h2 className="mb-3 text-sm font-semibold text-ink-700">Projects</h2>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3 [&>*]:min-w-0">{s.projects.map((h) => <ProjectHealthCard key={h.id} h={h} onOpen={() => nav(`/projects/${h.id}/progress`)} />)}</div>
        </section>
      )}
      <section>
        <h2 className="mb-3 text-sm font-semibold text-ink-700">People <span className="font-normal text-ink-500">· last working day {dt(s.yesterday)}</span></h2>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3 [&>*]:min-w-0">{s.people.map((p) => <PersonCard key={p.employee.id} p={p} onOpen={() => onPick(p.employee.id)} />)}</div>
      </section>
    </div>
  );
}

/** Run the automatic review now on the project's tasks waiting for review. */
function ReviewNow({ projectId }) {
  const toast = useToast();
  const qc = useQueryClient();
  const { data: list } = useQuery({ queryKey: ['projects'], queryFn: () => api.get('/projects') });
  const p = (list ?? []).find((x) => x.id === projectId);
  const run = useMutation({
    mutationFn: () => api.post(`/projects/${projectId}/review-now`),
    onSuccess: (r) => {
      qc.invalidateQueries(); 
      const parts = [r.approved && `${r.approved} approved`, r.changes && `${r.changes} sent back`, r.waiting && `${r.waiting} still waiting`].filter(Boolean);
      toast.success(parts.length ? `Review done: ${parts.join(', ')}` : 'Nothing was waiting for review', r.waiting ? 'Tasks with running checks are decided when the checks finish.' : undefined);
    },
    onError: (e) => toast.error('Could not run the review', e.message),
  });
  if (!p?.autoReview) return null;
  return <Button variant="secondary" loading={run.isPending} onClick={() => run.mutate()}><Bot className="size-4" />Review now</Button>;
}

/** Project progress page: burn-down chart, speed and expected finish. */
export function ProjectProgress() {
  const a = useAuth();
  const { id } = useParams();
  const nav = useNavigate();
  const { data: h, isPending, error } = useQuery({ queryKey: ['project-health', id], queryFn: () => api.get(`/projects/${id}/health`), refetchInterval: 60_000 });
  if (isPending) return <Skeleton className="h-96" />;
  if (error) return <EmptyState title="Project not found" description={error.message} />;
  const stats = [
    ['Done', `${h.done} of ${h.total}`, `${h.percent}%`],
    ['Speed', `${h.perDay} a day`, 'last 5 working days'],
    ['Needed', h.needPerDay != null ? `${h.needPerDay} a day` : '—', h.workDaysLeft != null ? `${h.workDaysLeft} working day${h.workDaysLeft === 1 ? '' : 's'} left` : 'no deadline'],
    ['Expected finish', h.projectedFinish ? dt(h.projectedFinish) : '—', h.endsOn ? `deadline ${dt(h.endsOn)}` : 'no deadline'],
  ];
  return (
    <>
      <button type="button" onClick={() => nav(-1)} className="mb-3 inline-flex items-center gap-1.5 text-sm text-ink-500 hover:text-ink-900"><ArrowLeft className="size-4" />Back</button>
      <PageHeader title={<span className="flex items-center gap-3">{h.name}<TrackBadge h={h} /></span>} description={trackLine(h)}
        actions={<>{a.can('projects:edit') && <ReviewNow projectId={h.id} />}{a.feature('ai_assistant') && a.can('projects:edit') && <Button variant="secondary" onClick={() => nav(`/projects/${h.id}/ai-details`)}><Sparkles className="size-4" />Write task details with AI</Button>}<Button variant="secondary" onClick={() => nav(projectTasksPath(a, h.id))}>View tasks</Button></>} />
      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4 [&>*]:min-w-0">
        {stats.map(([l, v, sub]) => <Card key={l}><CardBody className="py-4"><p className="text-xs text-ink-500">{l}</p><p className="mt-1 text-lg font-semibold text-ink-900">{v}</p><p className="text-xs text-ink-500">{sub}</p></CardBody></Card>)}
      </div>
      <Card>
        <CardHeader title="Burn-down" description="Tasks left at the end of each day (blue) against the plan to finish by the deadline (dashed). Above the dashed line means behind." />
        <CardBody>
          <BurnDown h={h} height={320} />
          {h.behindBy > 0 && <p className="mt-3 rounded-lg bg-danger-50 px-3 py-2 text-sm text-danger-700">{h.behindBy} task{h.behindBy === 1 ? '' : 's'} behind plan today. To finish on time the team needs {h.needPerDay} a day; it is doing {h.perDay}.</p>}
        </CardBody>
      </Card>
    </>
  );
}
