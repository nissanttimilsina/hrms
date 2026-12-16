import { useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { TeamOverview } from './TeamSummary.jsx';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowRight, CheckCircle2, Clock3, Copy, Hourglass, ListOrdered, Play, Send, Sun } from 'lucide-react';
import { Button, Card, CardBody, CardHeader, Skeleton, EmptyState, Field, Select, Textarea, Badge, Dialog, useToast, cn } from '@hrms/shared-ui';
import { api, useAuth, useAction, PageHeader, dt } from '../lib.jsx';
import { StatusPill, PriorityFlag, ProgressBar, DueLabel, TaskText, useAssignees } from './Work.jsx';
import { branchName } from './Github.jsx';
import { TimerButton } from './TaskExtras.jsx';

const est = (k) => (k.estimateHours ? `${k.estimateHours} h` : null);
const mins = (m) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}` : `${m} min`);

/** Key chip: MJ-12, the same everywhere. */
const Key = ({ k, className }) => <span className={cn('inline-flex shrink-0 items-center rounded-md bg-ink-900 px-1.5 py-0.5 text-[11px] font-semibold tracking-wide text-white', className)}>{k}</span>;

const Step = ({ n, state }) => (
  <span className={cn('grid size-7 shrink-0 place-items-center rounded-full text-xs font-semibold tabular-nums',
    state === 'now' ? 'bg-brand-600 text-white' : state === 'done' ? 'bg-success-600 text-white' : 'border border-line-strong bg-white text-ink-700')}>
    {state === 'done' ? <CheckCircle2 className="size-4" /> : n}
  </span>
);

function TaskRow({ k, n, state, onOpen }) {
  return (
    <li>
      <button type="button" onClick={onOpen} className={cn('flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-subtle', state === 'now' && 'bg-brand-50 hover:bg-brand-50')}>
        <Step n={n} state={state} />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2">
            <Key k={k.key} />
            <span className={cn('truncate text-sm font-medium', state === 'done' ? 'text-ink-500 line-through' : 'text-ink-900')}>{k.title}</span>
          </span>
          <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-500">
            {k.project && <span className="flex items-center gap-1.5"><span className="size-2 rounded-full" style={{ background: k.project.color }} />{k.project.name}</span>}
            {est(k) && <span className="flex items-center gap-1"><Clock3 className="size-3.5" />{est(k)}</span>}
            {state !== 'done' && k.dueOn && <DueLabel task={k} short />}
          </span>
        </span>
        {state === 'now' ? <Badge tone="brand">Now</Badge> : state !== 'done' && k.status !== 'TODO' && <StatusPill value={k.status} />}
      </button>
    </li>
  );
}

export function Today() {
  const a = useAuth();
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const [sp, setSp] = useSearchParams();
  const canPick = a.can('tasks:create') && a.wide('tasks:view');
  const { data: people = [] } = useAssignees(canPick);
  const loc = useLocation();
  const teamMode = loc.pathname === '/team-today';
  const who = sp.get('employeeId') ?? '';
  const self = !who || who === a.employeeId;
  const { data: d, isPending, error } = useQuery({
    queryKey: ['day-plan', who], queryFn: () => api.get(`/tasks/today${who ? `?employeeId=${who}` : ''}`),
    refetchInterval: 30_000, enabled: !!(who || (a.employeeId && !teamMode)),
  });
  const [prompt, setPrompt] = useState(null);
  const [note, setNote] = useState('');
  const patch = useAction(({ id, ...b }) => api.patch(`/tasks/${id}`, b), {
    invalidate: [['day-plan'], '/tasks', ['tasks-summary'], ['task']],
    onDone: () => { setPrompt(null); setNote(''); },
  });
  const startTimed = useAction((k) => api.post(`/tasks/${k.id}/timer/start`), { invalidate: [['day-plan'], '/tasks', ['tasks-summary'], ['task']] });

  const picker = canPick && people.length > 1 && (
    <div className="w-56"><Select aria-label="Whose day" value={who || (teamMode ? '' : a.employeeId) || ''} onChange={(e) => setSp((p) => { if (e.target.value && (teamMode || e.target.value !== a.employeeId)) p.set('employeeId', e.target.value); else p.delete('employeeId'); return p; })}
      placeholder={teamMode ? 'Whole team' : 'Choose a person'} options={people.map((p) => ({ value: p.id, label: p.id === a.employeeId ? `${p.name} (me)` : p.name }))} /></div>
  );
  const pick = (id) => setSp((p) => { if (id) p.set('employeeId', id); else p.delete('employeeId'); return p; });
  if (teamMode && !who) {
    return (
      <>
        <PageHeader title="Team today" description="Each person's work for today, what they finished, what is stuck, and whether projects will finish on time." actions={picker} />
        <TeamOverview onPick={pick} />
      </>
    );
  }
  if (!a.employeeId && !who) {
    return (<><PageHeader title="Today" actions={picker} /><EmptyState icon={<Sun className="size-5" />} title="Choose a person" description="Your login is not linked to an employee profile. Pick someone to see their day." /></>);
  }
  if (isPending) return <><PageHeader title="Today" actions={picker} /><Skeleton className="h-96" /></>;
  if (error) return <><PageHeader title="Today" actions={picker} /><EmptyState title="Could not load the plan" description={error.message} /></>;

  const cur = d.current;
  const first = self ? 'You' : d.employee.name.split(' ')[0];
  const offDay = d.day.type !== 'WORKING';
  const offText = d.day.type === 'HOLIDAY' ? `Today is a holiday${d.day.holiday ? ` (${d.day.holiday})` : ''}.` : d.day.type === 'WEEKLY_OFF' ? 'Today is a weekly holiday.' : d.day.type === 'LEAVE' ? `${self ? 'You are' : `${first} is`} on leave today.` : null;

  const finish = (k) => {
    const review = k.requiresReview && self;
    setPrompt({ k, status: 'DONE', title: review ? `Send ${k.key} for review` : `Mark ${k.key} as done`, label: 'What did you do? (optional)', button: review ? 'Send for review' : 'Mark as done' });
  };
  const save = () => {
    const { k, status } = prompt;
    patch.mutate({ id: k.id, status, ...(status === 'BLOCKED' ? { blockedReason: note.trim() } : {}), ...(note.trim() && { note: note.trim() }) }, {
      onSuccess: (r) => {
        const nextTask = d.today.find((x) => x.id !== k.id && x.status !== 'IN_PROGRESS') ?? d.next[0];
        if (status === 'BLOCKED') toast.info(`${k.key} marked as blocked`, 'The person who assigned it has been told.');
        else toast.success(r.status === 'IN_REVIEW' ? `${k.key} sent for review` : `${k.key} done`, nextTask ? `Next: ${nextTask.key} ${nextTask.title}` : 'Nothing else planned for today.');
      },
    });
  };
  const start = (k) => (self
    ? startTimed.mutate(k, { onSuccess: () => toast.success(`Started ${k.key}`, 'The timer is running. Copy the branch name and work on that branch.') })
    : patch.mutate({ id: k.id, status: 'IN_PROGRESS' }, { onSuccess: () => toast.success(`Started ${k.key}`) }));
  const copy = async (k) => { try { await navigator.clipboard.writeText(branchName(k)); toast.success('Branch name copied', branchName(k)); } catch { toast.error('Could not copy. Select the name and copy it.'); } };
  const canAct = () => self || a.can('tasks:create');
  const listN = d.today.length;

  return (
    <>
      <PageHeader title={self ? 'Today' : `${d.employee.name} · today`}
        description={`${dt(d.date)} · ${offDay ? offText : `${mins(d.day.minutes)} working day (${d.day.start}–${d.day.end})${d.day.halfDayLeave ? ', half-day leave' : ''}`}`}
        actions={picker} />

      {offDay && <p className="mb-4 rounded-lg border border-line bg-white px-4 py-3 text-sm text-ink-700">{offText} Below is what comes next{self ? ' when you are back' : ''}.</p>}

      <div className="grid grid-cols-1 gap-5 [&>*]:min-w-0 lg:grid-cols-[1fr_20rem]">
        <div className="space-y-5">
          {/* ------------------------------------------------ do this now */}
          {cur ? (
            <Card className="overflow-hidden border-brand-200">
              <div className="flex flex-wrap items-center gap-2 border-b border-brand-100 bg-brand-50 px-5 py-3">
                <span className="text-xs font-semibold uppercase tracking-wide text-brand-700">{cur.status === 'IN_PROGRESS' ? 'Working on now' : 'Start with this'}</span>
                <span className="ml-auto text-xs text-brand-700">{cur.project && cur.seq ? `Task ${cur.seq}${cur.projectSize ? ` of ${cur.projectSize}` : ''} in ${cur.project.name}` : `Task 1 of ${listN} today`}</span>
              </div>
              <CardBody className="space-y-4 py-5">
                <div className="flex flex-wrap items-center gap-2"><Key k={cur.key} className="px-2 text-xs" /><StatusPill value={cur.status} /><PriorityFlag value={cur.priority} />{cur.dueOn && <DueLabel task={cur} />}{est(cur) && <span className="inline-flex items-center gap-1 text-xs text-ink-500"><Clock3 className="size-3.5" />Estimate {est(cur)}</span>}</div>
                <h2 className="text-xl font-semibold leading-snug text-ink-900">{cur.title}</h2>
                <div>
                  <p className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-ink-500">What to do</p>
                  <TaskText text={cur.description} />
                </div>
                {a.feature('api_integrations') && (
                  <div className="flex min-w-0 items-center gap-2 rounded-lg bg-canvas px-3 py-2">
                    <span className="shrink-0 text-xs text-ink-500">Branch</span>
                    <code className="min-w-0 flex-1 truncate text-xs text-ink-900" title={branchName(cur)}>{branchName(cur)}</code>
                    <Button size="sm" variant="ghost" onClick={() => copy(cur)} aria-label="Copy branch name"><Copy className="size-4" /><span className="hidden sm:inline">Copy</span></Button>
                  </div>
                )}
                <div className="flex flex-wrap gap-2 border-t border-line pt-4">
                  {canAct(cur) && cur.status === 'TODO' && <Button loading={patch.isPending || startTimed.isPending} onClick={() => start(cur)}><Play className="size-4" />Start this task</Button>}
                  {canAct(cur) && cur.status === 'IN_PROGRESS' && <Button loading={patch.isPending} onClick={() => finish(cur)}>{cur.requiresReview && self ? <><Send className="size-4" />Send for review</> : <><CheckCircle2 className="size-4" />Mark as done</>}</Button>}
                  {self && cur.status === 'IN_PROGRESS' && <TimerButton taskId={cur.id} startedAt={d.timer?.taskId === cur.id ? d.timer.startedAt : null} onChange={() => qc.invalidateQueries({ queryKey: ['day-plan'] })} size="md" />}
                  {canAct(cur) && <Button variant="secondary" onClick={() => setPrompt({ k: cur, status: 'BLOCKED', title: `What is blocking ${cur.key}?`, label: 'Reason', required: true, button: 'Mark as blocked' })}><AlertTriangle className="size-4" />I am stuck</Button>}
                  <Button variant="ghost" onClick={() => nav(`/tasks/${cur.id}`)}>Open task<ArrowRight className="size-4" /></Button>
                </div>
              </CardBody>
            </Card>
          ) : (
            <Card><CardBody className="py-10">
              <EmptyState icon={<CheckCircle2 className="size-5" />} title={d.review.length || d.blocked.length ? 'Nothing to start right now' : 'All clear'}
                description={d.review.length ? `${d.review.length} task${d.review.length === 1 ? ' is' : 's are'} waiting for review. Ask for new work if you are free.` : 'No open tasks. New tasks you are given will appear here.'} />
            </CardBody></Card>
          )}

          {/* ------------------------------------------------ today's list */}
          <Card>
            <CardHeader title={offDay ? 'Next working day' : "Today's list"}
              description={listN ? `${listN} task${listN === 1 ? '' : 's'} in order, about ${mins(d.plannedMinutes)} of work. Do them from top to bottom.` : 'Nothing planned.'} />
            <CardBody className="px-2 py-2 sm:px-3">
              {listN || d.doneToday.length ? (
                <ol className="space-y-0.5">
                  {d.today.map((k, i) => <TaskRow key={k.id} k={k} n={i + 1} state={i === 0 ? 'now' : 'todo'} onOpen={() => nav(`/tasks/${k.id}`)} />)}
                  {d.doneToday.map((k) => <TaskRow key={k.id} k={k} state="done" onOpen={() => nav(`/tasks/${k.id}`)} />)}
                </ol>
              ) : <p className="px-3 py-4 text-sm text-ink-500">Nothing planned for today.</p>}
            </CardBody>
          </Card>

          {d.next.length > 0 && (
            <Card>
              <CardHeader title="After that" description={`${d.nextCount} more task${d.nextCount === 1 ? '' : 's'} in the queue, in order.`}
                actions={self && <Link to="/my-work/tasks" className="whitespace-nowrap text-sm font-medium text-brand-700 hover:underline">All my tasks</Link>} />
              <CardBody className="px-2 py-2 sm:px-3">
                <ol className="space-y-0.5">{d.next.map((k, i) => <TaskRow key={k.id} k={k} n={listN + i + 1} state="todo" onOpen={() => nav(`/tasks/${k.id}`)} />)}</ol>
                {d.nextCount > d.next.length && <p className="px-3 pb-2 pt-1 text-xs text-ink-500">and {d.nextCount - d.next.length} more.</p>}
              </CardBody>
            </Card>
          )}
        </div>

        <aside className="space-y-5">
          <Card>
            <CardBody className="space-y-3 py-4">
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="rounded-lg bg-success-50 px-2 py-2.5"><p className="text-xl font-semibold tabular-nums text-success-700">{d.doneToday.length}</p><p className="text-[11px] text-success-700">Done today</p></div>
                <div className="rounded-lg bg-brand-50 px-2 py-2.5"><p className="text-xl font-semibold tabular-nums text-brand-700">{listN}</p><p className="text-[11px] text-brand-700">Left today</p></div>
                <div className={cn('rounded-lg px-2 py-2.5', d.overdue ? 'bg-danger-50' : 'bg-subtle')}><p className={cn('text-xl font-semibold tabular-nums', d.overdue ? 'text-danger-700' : 'text-ink-700')}>{d.overdue}</p><p className={cn('text-[11px]', d.overdue ? 'text-danger-700' : 'text-ink-500')}>Overdue</p></div>
              </div>
            </CardBody>
          </Card>

          {d.projects.map((p) => {
            const mine = p.mine.total ? Math.round((p.mine.done / p.mine.total) * 100) : 0;
            const all = p.all.total ? Math.round((p.all.done / p.all.total) * 100) : 0;
            const left = p.endsOn ? Math.round((new Date(p.endsOn) - new Date(d.date)) / 86_400_000) : null;
            return (
              <Card key={p.id}>
                <CardBody className="space-y-3 py-4">
                  <div className="flex items-center gap-2"><span className="size-2.5 rounded-full" style={{ background: p.color }} /><p className="min-w-0 flex-1 truncate font-semibold text-ink-900">{p.name}</p>{p.code && <Key k={p.code} />}</div>
                  <div>
                    <div className="flex justify-between text-xs text-ink-500"><span>{self ? 'Your tasks' : `${first}'s tasks`}</span><span className="tabular-nums">{p.mine.done} of {p.mine.total} done</span></div>
                    <ProgressBar value={mine} className="mt-1.5 h-2" />
                  </div>
                  <div>
                    <div className="flex justify-between text-xs text-ink-500"><span>Whole project</span><span className="tabular-nums">{all}%</span></div>
                    <ProgressBar value={all} className="mt-1.5 h-2" tone="bg-ink-400" />
                  </div>
                  {left != null && <p className={cn('text-xs', left < 0 ? 'font-medium text-danger-600' : left <= 3 ? 'font-medium text-warning-700' : 'text-ink-500')}>{left < 0 ? `${-left} day${left === -1 ? '' : 's'} past the deadline` : left === 0 ? 'Deadline is today' : `${left} day${left === 1 ? '' : 's'} to the deadline (${dt(p.endsOn)})`}</p>}
                </CardBody>
              </Card>
            );
          })}

          {d.waiting.length > 0 && (
            <Card>
              <CardHeader title="Waiting on others" description="These start when the work they need is done. You will be told." />
              <CardBody className="space-y-2.5 py-3">
                {d.waiting.map((k) => (
                  <Link key={k.id} to={`/tasks/${k.id}`} className="block rounded-lg border border-line px-3 py-2 text-sm hover:bg-subtle">
                    <span className="flex min-w-0 items-center gap-2"><Key k={k.key} /><span className="truncate font-medium text-ink-900">{k.title}</span></span>
                    <span className="mt-1 block text-xs text-ink-500">Waiting for {k.waitingOn.map((w) => `${w.assignee?.name?.split(' ')[0] ?? 'someone'}'s ${w.key}`).join(', ')}</span>
                  </Link>
                ))}
              </CardBody>
            </Card>
          )}

          {(d.review.length > 0 || d.blocked.length > 0) && (
            <Card>
              <CardHeader title="Waiting" />
              <CardBody className="space-y-3 py-3">
                {d.blocked.map((k) => <Link key={k.id} to={`/tasks/${k.id}`} className="block rounded-lg bg-danger-50 px-3 py-2 text-sm"><span className="flex items-center gap-2"><Key k={k.key} /><span className="truncate font-medium text-danger-700">{k.title}</span></span>{k.blockedReason && <span className="mt-1 block text-xs text-danger-700">Blocked: {k.blockedReason}</span>}</Link>)}
                {d.review.map((k) => <Link key={k.id} to={`/tasks/${k.id}`} className="flex items-center gap-2 rounded-lg bg-warning-50 px-3 py-2 text-sm"><Hourglass className="size-4 shrink-0 text-warning-700" /><Key k={k.key} /><span className="truncate text-warning-700">{k.title}</span></Link>)}
              </CardBody>
            </Card>
          )}

          <Card>
            <CardHeader title="How it works" />
            <CardBody className="py-3">
              <ol className="space-y-2.5 text-sm text-ink-700">
                <li className="flex gap-2.5"><ListOrdered className="mt-0.5 size-4 shrink-0 text-brand-600" /><span>Tasks are numbered in each project, like <b>MJ-1, MJ-2</b>. Do them in that order.</span></li>
                <li className="flex gap-2.5"><Play className="mt-0.5 size-4 shrink-0 text-brand-600" /><span>Press <b>Start this task</b>, then copy the branch name and work on that branch.</span></li>
                <li className="flex gap-2.5"><CheckCircle2 className="mt-0.5 size-4 shrink-0 text-brand-600" /><span>When it is finished, press <b>Mark as done</b>. The next task comes up by itself.</span></li>
                <li className="flex gap-2.5"><AlertTriangle className="mt-0.5 size-4 shrink-0 text-brand-600" /><span>Stuck? Press <b>I am stuck</b> and say why, so it can be sorted out.</span></li>
              </ol>
            </CardBody>
          </Card>
        </aside>
      </div>

      <Dialog open={!!prompt} onClose={() => setPrompt(null)} title={prompt?.title} size="sm"
        footer={<><Button variant="secondary" onClick={() => setPrompt(null)}>Cancel</Button><Button loading={patch.isPending} disabled={prompt?.required && !note.trim()} onClick={save}>{prompt?.button ?? 'Save'}</Button></>}>
        <Field label={prompt?.label} required={prompt?.required}><Textarea rows={3} autoFocus value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      </Dialog>
    </>
  );
}
