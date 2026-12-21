import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowRightLeft, Bot, CalendarClock, CheckCircle2, Flag, ListPlus, MessageSquare, RotateCcw, Sparkles, X } from 'lucide-react';
import { Badge, Button, Card, CardBody, CardHeader, EmptyState, Field, Select, Skeleton, Textarea, useToast, cn } from '@hrms/shared-ui';
import { api, PageHeader, dt } from '../lib.jsx';

const MODES = [
  ['OFF', 'Off', 'The AI manager does nothing on its own. You can still run it and plan projects.'],
  ['SUGGEST', 'Suggest', 'Twice a day it reviews the team and suggests changes. A manager applies them.'],
  ['AUTO', 'Autopilot', 'Twice a day it reviews the team and makes the changes itself. Every change is logged and can be undone.'],
];
const TYPE = {
  reassign: { icon: ArrowRightLeft, tone: 'bg-brand-50 text-brand-700' },
  due: { icon: CalendarClock, tone: 'bg-warning-50 text-warning-700' },
  priority: { icon: Flag, tone: 'bg-danger-50 text-danger-700' },
  nudge: { icon: MessageSquare, tone: 'bg-info-50 text-info-600' },
};
const STATUS = {
  DONE: ['success', 'Done'], SUGGESTED: ['brand', 'Suggested'], UNDONE: ['neutral', 'Undone'], DISMISSED: ['neutral', 'Dismissed'], SKIPPED: ['warning', 'Skipped'],
};
const slotName = (s) => (s === 'MORNING' ? 'Morning review' : s === 'AFTERNOON' ? 'Afternoon review' : 'Run by a manager');

function actionText(a) {
  if (a.type === 'reassign') return <>Move <b>{a.taskKey}</b> {a.taskTitle} from {a.fromName ?? 'its owner'} to <b>{a.toName}</b></>;
  if (a.type === 'due') return <>New due date for <b>{a.taskKey}</b> {a.taskTitle}: <b>{dt(a.dueOn)}</b>{a.fromDueOn ? <span className="text-ink-500"> (was {dt(a.fromDueOn)})</span> : null}</>;
  if (a.type === 'priority') return <>Priority of <b>{a.taskKey}</b> {a.taskTitle}: <b>{a.priority.toLowerCase()}</b> <span className="text-ink-500">(was {a.fromPriority.toLowerCase()})</span></>;
  return <>Follow-up on <b>{a.taskKey}</b> {a.taskTitle}: “{a.message}”</>;
}

function ActionRow({ a, index, brief, onChange }) {
  const toast = useToast();
  const act = useMutation({
    mutationFn: (what) => api.post(`/ai-manager/briefs/${brief.id}/actions/${index}/${what}`),
    onSuccess: (b, what) => { onChange(b); toast.success(what === 'undo' ? 'Change undone' : what === 'apply' ? 'Change made' : 'Suggestion dismissed'); },
    onError: (e) => toast.error('Could not do that', e.message),
  });
  const T = TYPE[a.type] ?? TYPE.nudge;
  const [tone, label] = STATUS[a.status] ?? ['neutral', a.status];
  return (
    <li className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-start">
      <span className={cn('grid size-9 shrink-0 place-items-center rounded-full', T.tone)}><T.icon className="size-4" /></span>
      <div className="min-w-0 flex-1">
        <p className="text-sm text-ink-900"><Link to={`/tasks/${a.taskId}`} className="hover:underline">{actionText(a)}</Link></p>
        {a.reason && <p className="mt-0.5 text-sm text-ink-500">{a.reason}</p>}
        {a.note && <p className="mt-0.5 text-xs text-warning-700">{a.note}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Badge tone={tone}>{label}</Badge>
        {a.status === 'SUGGESTED' && <>
          <Button size="sm" loading={act.isPending && act.variables === 'apply'} onClick={() => act.mutate('apply')}>Apply</Button>
          <Button size="sm" variant="ghost" aria-label="Dismiss" onClick={() => act.mutate('dismiss')}><X className="size-4" /></Button>
        </>}
        {a.status === 'DONE' && a.type !== 'nudge' && <Button size="sm" variant="secondary" loading={act.isPending} onClick={() => act.mutate('undo')}><RotateCcw className="size-3.5" />Undo</Button>}
      </div>
    </li>
  );
}

function Brief({ brief, onChange }) {
  const done = brief.actions.filter((a) => a.status === 'DONE').length;
  return (
    <Card>
      <CardBody className="flex gap-4 py-5">
        <span className="grid size-11 shrink-0 place-items-center rounded-full bg-brand-600 text-white"><Bot className="size-5" /></span>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium text-ink-500">{slotName(brief.slot)} · {dt(brief.createdAt, true)}</p>
          <p className="mt-1 text-lg font-semibold text-ink-900">{brief.headline}</p>
          {brief.stats && <p className="mt-1 text-sm text-ink-500">{brief.stats.people} people · {brief.stats.openTasks} open tasks{brief.stats.behind ? ` · ${brief.stats.behind} project${brief.stats.behind === 1 ? '' : 's'} behind` : ''}{done ? ` · ${done} change${done === 1 ? '' : 's'} made` : ''}</p>}
        </div>
      </CardBody>
      {brief.risks?.length > 0 && (
        <div className="border-t border-line px-5 py-4">
          <p className="mb-2 text-xs font-medium uppercase tracking-wide text-ink-500">Risks</p>
          <ul className="space-y-1.5">{brief.risks.map((r) => <li key={r} className="flex items-start gap-2 text-sm text-ink-700"><AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning-600" />{r}</li>)}</ul>
        </div>
      )}
      <div className="border-t border-line">
        <p className="px-5 pt-4 text-xs font-medium uppercase tracking-wide text-ink-500">Actions</p>
        {brief.actions.length ? (
          <ul className="divide-y divide-line">{brief.actions.map((a, i) => <ActionRow key={`${a.taskId}-${a.type}`} a={a} index={i} brief={brief} onChange={onChange} />)}</ul>
        ) : <p className="flex items-center gap-2 px-5 pb-5 pt-2 text-sm text-ink-500"><CheckCircle2 className="size-4 text-success-600" />Nothing needed changing.</p>}
      </div>
    </Card>
  );
}

function ModeCard({ data }) {
  const qc = useQueryClient();
  const toast = useToast();
  const set = useMutation({
    mutationFn: (mode) => api.put('/ai-manager/mode', { mode }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ai-manager'] }),
    onError: (e) => toast.error('Could not change it', e.message),
  });
  return (
    <Card>
      <CardHeader title="How it works" description={data.canConfigure ? 'Choose how much the AI manager may do.' : 'Only people who manage settings can change this.'} />
      <CardBody className="space-y-2">
        {MODES.map(([k, l, d]) => (
          <button key={k} type="button" disabled={!data.canConfigure || set.isPending} onClick={() => set.mutate(k)}
            className={cn('w-full rounded-lg border p-3 text-left transition', data.mode === k ? 'border-brand-600 bg-brand-50' : 'border-line hover:border-brand-500', !data.canConfigure && 'cursor-default hover:border-line')}>
            <span className="flex items-center justify-between gap-2 text-sm font-semibold text-ink-900">{l}{data.mode === k && <CheckCircle2 className="size-4 text-brand-600" />}</span>
            <span className="mt-0.5 block text-xs text-ink-500">{d}</span>
          </button>
        ))}
        <p className="pt-1 text-xs text-ink-500">It never deletes or cancels work and does not touch anything outside tasks. Runs around 9:00 and 14:00 on working days.</p>
      </CardBody>
    </Card>
  );
}

function Planner({ ai }) {
  const toast = useToast();
  const qc = useQueryClient();
  const { data: projects } = useQuery({ queryKey: ['projects'], queryFn: () => api.get('/projects'), staleTime: 20_000 });
  const [projectId, setProjectId] = useState('');
  const [goal, setGoal] = useState('');
  const [result, setResult] = useState(null);
  const plan = useMutation({
    mutationFn: () => api.post('/ai-manager/plan', { projectId, goal }),
    onSuccess: (r) => { setResult(r); setGoal(''); qc.invalidateQueries(); toast.success(`${r.tasks.length} tasks created`); },
    onError: (e) => toast.error('Could not plan it', e.message),
  });
  const list = (Array.isArray(projects) ? projects : projects?.items ?? []).filter((p) => !['DONE', 'CANCELLED', 'ARCHIVED'].includes(p.status));
  return (
    <Card>
      <CardHeader title="Plan a project with AI" description="Describe what you want. The AI breaks it into tasks, picks people by role and workload, sets the order and dates, and creates them." />
      <CardBody className="space-y-3">
        <Field label="Project" hint={projects && !list.length ? <>No open projects yet. <Link to="/projects" className="text-brand-700 hover:underline">Create one</Link> first.</> : undefined}><Select value={projectId} onChange={(e) => setProjectId(e.target.value)} placeholder="Choose a project" options={list.map((p) => ({ value: p.id, label: p.name }))} /></Field>
        <Field label="Goal" hint="For example: Add eSewa and Khalti payments for plan upgrades, with receipts by email."><Textarea rows={4} value={goal} onChange={(e) => setGoal(e.target.value)} maxLength={4000} /></Field>
        <Button disabled={!ai || !projectId || goal.trim().length < 10} loading={plan.isPending} onClick={() => plan.mutate()}><ListPlus className="size-4" />Plan and create tasks</Button>
        {plan.isPending && <p className="text-xs text-ink-500">This takes up to a minute.</p>}
        {result && (
          <div className="rounded-lg border border-line">
            {result.summary && <p className="border-b border-line px-4 py-3 text-sm text-ink-700">{result.summary}</p>}
            <ul className="divide-y divide-line">
              {result.tasks.map((k) => (
                <li key={k.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-sm">
                  <Link to={`/tasks/${k.id}`} className="min-w-0 flex-1 font-medium text-brand-700 hover:underline">{k.key} · {k.title}</Link>
                  <span className="text-ink-500">{k.assignee}</span>
                  {k.dueOn && <span className="text-xs text-ink-500">due {dt(k.dueOn)}</span>}
                  {k.waitsFor.length > 0 && <span className="text-xs text-ink-400">after {k.waitsFor.join(', ')}</span>}
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardBody>
    </Card>
  );
}

export function AiManager() {
  const qc = useQueryClient();
  const toast = useToast();
  const { data, isPending, error } = useQuery({ queryKey: ['ai-manager'], queryFn: () => api.get('/ai-manager'), retry: false });
  const [openId, setOpenId] = useState(null);
  const { data: picked } = useQuery({ queryKey: ['ai-manager', 'brief', openId], queryFn: () => api.get(`/ai-manager/briefs/${openId}`), enabled: !!openId });
  const run = useMutation({
    mutationFn: () => api.post('/ai-manager/run'),
    onSuccess: (b) => { setOpenId(null); qc.setQueryData(['ai-manager'], (d) => d && { ...d, latest: b }); qc.invalidateQueries(); toast.success('Team reviewed', b.headline); },
    onError: (e) => toast.error('Could not run it', e.message),
  });
  const onChange = (b) => { qc.setQueryData(['ai-manager', 'brief', b.id], b); qc.invalidateQueries({ queryKey: ['ai-manager'] }); };
  if (isPending) return <Skeleton className="h-96" />;
  if (error) return <EmptyState icon={<Bot className="size-5" />} title="AI manager" description={error.message} />;
  const brief = openId ? picked : data.latest;
  return (
    <>
      <PageHeader title="AI manager" description="Reviews the whole team's work twice a day: who is overloaded, what is late or stuck, and what to change."
        actions={<Button loading={run.isPending} disabled={!data.ai} onClick={() => run.mutate()}><Sparkles className="size-4" />Review the team now</Button>} />
      {!data.ai && <Card className="mb-5"><CardBody className="py-4 text-sm text-ink-700">The AI is not set up on this server yet. Once the AI key is added, the AI manager can review the team and plan projects.</CardBody></Card>}
      <div className="grid grid-cols-1 gap-5 [&>*]:min-w-0 lg:grid-cols-[1fr_20rem]">
        <div className="space-y-5">
          {run.isPending ? <Card><CardBody className="py-10 text-center text-sm text-ink-500"><Bot className="mx-auto mb-2 size-6 animate-pulse text-brand-600" />Reading every task, person and project…</CardBody></Card>
            : brief ? <Brief brief={brief} onChange={onChange} />
              : <Card><EmptyState icon={<Bot className="size-5" />} title="No review yet" description={data.mode === 'OFF' ? 'Turn on Suggest or Autopilot, or review the team now.' : 'The first review runs at the next 9:00 or 14:00 on a working day.'} /></Card>}
          <Planner ai={data.ai} />
        </div>
        <aside className="space-y-5">
          <ModeCard data={data} />
          {data.recent.length > 0 && (
            <Card>
              <CardHeader title="Earlier reviews" />
              <ul className="divide-y divide-line">
                {data.recent.map((r) => (
                  <li key={r.id}><button type="button" onClick={() => setOpenId(r.id === data.latest?.id ? null : r.id)} className={cn('w-full px-5 py-3 text-left hover:bg-subtle', (openId ? openId === r.id : data.latest?.id === r.id) && 'bg-brand-50')}>
                    <span className="block text-xs text-ink-500">{dt(r.createdAt, true)} · {slotName(r.slot)}</span>
                    <span className="mt-0.5 line-clamp-2 block text-sm text-ink-900">{r.headline}</span>
                    {(r.done > 0 || r.suggested > 0) && <span className="mt-1 block text-xs text-ink-500">{[r.done && `${r.done} made`, r.suggested && `${r.suggested} waiting`].filter(Boolean).join(' · ')}</span>}
                  </button></li>
                ))}
              </ul>
            </Card>
          )}
        </aside>
      </div>
    </>
  );
}
