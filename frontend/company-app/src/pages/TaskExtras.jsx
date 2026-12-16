import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { CheckSquare, Link2, Pause, Play, Plus, Trash2, X, Hourglass, Sparkles, ArrowLeft } from 'lucide-react';
import { Button, Card, CardBody, CardHeader, Input, Textarea, Checkbox, Dialog, Skeleton, useToast, cn } from '@hrms/shared-ui';
import { api, PageHeader } from '../lib.jsx';

const STATUS_TXT = { TODO: 'To do', IN_PROGRESS: 'In progress', BLOCKED: 'Blocked', IN_REVIEW: 'In review', DONE: 'Done', CANCELLED: 'Cancelled' };

/** Minutes since a moment, ticking every 20 seconds. */
export function useElapsed(startedAt) {
  const calc = () => (startedAt ? Math.max(0, Math.floor((Date.now() - new Date(startedAt)) / 60_000)) : 0);
  const [m, setM] = useState(calc);
  useEffect(() => { setM(calc()); if (!startedAt) return undefined; const id = setInterval(() => setM(calc()), 20_000); return () => clearInterval(id); }, [startedAt]); // eslint-disable-line react-hooks/exhaustive-deps
  return m;
}
export const hm = (m) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
export const spent = (m) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}` : `${m} min`);

/** Start / pause the timer for a task (assignee only). */
export function TimerButton({ taskId, startedAt, onChange, size = 'sm', disabled }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const m = useElapsed(startedAt);
  const run = async (fn, msg) => { setBusy(true); try { await fn(); onChange?.(); if (msg) toast.success(msg); } catch (e) { toast.error('Could not change the timer', e.message); } finally { setBusy(false); } };
  if (startedAt) {
    return <Button size={size} variant="secondary" loading={busy} onClick={() => run(() => api.post('/tasks/timer/stop'), 'Timer paused')}><Pause className="size-4" /><span className="tabular-nums">{hm(m)}</span> Pause</Button>;
  }
  return <Button size={size} variant="secondary" disabled={disabled} loading={busy} onClick={() => run(() => api.post(`/tasks/${taskId}/timer/start`), 'Timer started')}><Play className="size-4" />Start timer</Button>;
}

/** Turn "- step" or "1. step" lines in the task details into checklist steps. */
export const stepsFromText = (text) => String(text ?? '').split('\n').map((l) => l.trim().match(/^(?:[-*•]|\d{1,2}[.)])\s+(.+)$/)?.[1]).filter(Boolean).slice(0, 50);

export function TaskChecklist({ task, canUpdate, onChange }) {
  const toast = useToast();
  const [items, setItems] = useState(task.checklist ?? []);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => setItems(task.checklist ?? []), [task.checklist]);
  const call = async (fn) => { setBusy(true); try { const r = await fn(); setItems(Array.isArray(r) ? r : r.checklist); onChange?.(); } catch (e) { toast.error('Could not save the step', e.message); } finally { setBusy(false); } };
  const done = items.filter((i) => i.done).length;
  const fromText = stepsFromText(task.description);
  if (!items.length && !canUpdate) return null;
  return (
    <Card>
      <CardHeader title="Steps" description={items.length ? `${done} of ${items.length} done. Ticking steps updates the progress.` : 'Break the task into small steps. Ticking them updates the progress by itself.'} />
      <CardBody className="space-y-3">
        {items.length > 0 && (
          <>
            <div className="h-1.5 overflow-hidden rounded-full bg-subtle"><div className="h-full rounded-full bg-success-600 transition-all" style={{ width: `${(done / items.length) * 100}%` }} /></div>
            <ul className="space-y-1">
              {items.map((i) => (
                <li key={i.id} className="group flex items-center gap-2.5 rounded-md px-1 py-1 hover:bg-subtle">
                  <input type="checkbox" className="size-4 shrink-0 rounded border-line-strong accent-success-600" checked={i.done} disabled={!canUpdate || busy} aria-label={i.title}
                    onChange={(e) => { const v = e.target.checked; setItems((xs) => xs.map((x) => (x.id === i.id ? { ...x, done: v } : x))); call(() => api.patch(`/tasks/${task.id}/checklist/${i.id}`, { done: v })); }} />
                  <span className={cn('min-w-0 flex-1 text-sm', i.done ? 'text-ink-400 line-through' : 'text-ink-900')}>{i.title}</span>
                  {canUpdate && <button type="button" onClick={() => call(() => api.del(`/tasks/${task.id}/checklist/${i.id}`))} className="rounded p-1 text-ink-400 opacity-0 hover:text-danger-600 focus:opacity-100 group-hover:opacity-100" aria-label={`Remove ${i.title}`}><Trash2 className="size-3.5" /></button>}
                </li>
              ))}
            </ul>
          </>
        )}
        {canUpdate && (
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (text.trim()) call(async () => { const r = await api.post(`/tasks/${task.id}/checklist`, { title: text.trim() }); setText(''); return r; }); }}>
            <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Add a step, e.g. Build the form" aria-label="New step" />
            <Button type="submit" variant="secondary" disabled={!text.trim()} loading={busy}><Plus className="size-4" />Add</Button>
          </form>
        )}
        {canUpdate && !items.length && fromText.length > 1 && (
          <Button variant="ghost" size="sm" onClick={() => call(() => api.post(`/tasks/${task.id}/checklist`, { titles: fromText }))}><CheckSquare className="size-4" />Make {fromText.length} steps from the details</Button>
        )}
      </CardBody>
    </Card>
  );
}

const DepRow = ({ d, onRemove }) => (
  <li className="flex min-w-0 items-center gap-2 rounded-md px-1 py-1.5 hover:bg-subtle">
    <span className={cn('size-2 shrink-0 rounded-full', d.status === 'DONE' ? 'bg-success-600' : d.status === 'BLOCKED' ? 'bg-danger-600' : 'bg-warning-600')} />
    <Link to={`/tasks/${d.id}`} className="flex min-w-0 flex-1 items-center gap-2 text-sm">
      <span className="shrink-0 rounded-md bg-ink-900 px-1.5 py-0.5 text-[11px] font-semibold text-white">{d.key}</span>
      <span className={cn('truncate', d.status === 'DONE' ? 'text-ink-400 line-through' : 'text-ink-900')}>{d.title}</span>
    </Link>
    <span className="hidden shrink-0 text-xs text-ink-500 sm:inline">{d.assignee?.name?.split(' ')[0]} · {STATUS_TXT[d.status]}</span>
    {onRemove && <button type="button" onClick={onRemove} className="rounded p-1 text-ink-400 hover:text-danger-600" aria-label={`Remove link to ${d.key}`}><X className="size-3.5" /></button>}
  </li>
);

/** "Waits for" and "Holding up" links. Managers can add by key (MJ-9) and remove. */
export function TaskDependencies({ task, canManage, onChange }) {
  const toast = useToast();
  const [deps, setDeps] = useState({ waitingOn: task.waitingOn ?? [], blocks: task.blocks ?? [] });
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => setDeps({ waitingOn: task.waitingOn ?? [], blocks: task.blocks ?? [] }), [task.waitingOn, task.blocks]);
  const call = async (fn) => { setBusy(true); try { setDeps(await fn()); onChange?.(); return true; } catch (e) { toast.error('Could not change the link', e.message); return false; } finally { setBusy(false); } };
  const open = deps.waitingOn.filter((d) => !['DONE', 'CANCELLED'].includes(d.status));
  if (!deps.waitingOn.length && !deps.blocks.length && !canManage) return null;
  return (
    <Card>
      <CardHeader title="Waiting on" description={open.length ? `Can start when ${open.map((d) => `${d.key} (${d.assignee?.name?.split(' ')[0] ?? '—'})`).join(' and ')} ${open.length === 1 ? 'is' : 'are'} done.` : deps.waitingOn.length ? 'Everything it waited for is done.' : 'Other tasks that must be finished first.'} />
      <CardBody className="space-y-3">
        {open.length > 0 && <p className="flex items-start gap-2 rounded-lg bg-warning-50 px-3 py-2 text-sm text-warning-700"><Hourglass className="mt-0.5 size-4 shrink-0" />Not ready yet. It stays out of today's list until then, and {task.assignee?.name?.split(' ')[0] ?? 'the assignee'} is told when it can start.</p>}
        {deps.waitingOn.length > 0 && <ul>{deps.waitingOn.map((d) => <DepRow key={d.linkId} d={d} onRemove={canManage && (() => call(() => api.del(`/tasks/${task.id}/dependencies/${d.linkId}`)))} />)}</ul>}
        {canManage && (
          <form className="flex gap-2" onSubmit={async (e) => { e.preventDefault(); if (key.trim() && await call(() => api.post(`/tasks/${task.id}/dependencies`, { dependsOn: key.trim() }))) setKey(''); }}>
            <Input value={key} onChange={(e) => setKey(e.target.value)} placeholder="Task key, e.g. MJ-9" aria-label="Task it waits for" />
            <Button type="submit" variant="secondary" disabled={!key.trim()} loading={busy}><Link2 className="size-4" />Add</Button>
          </form>
        )}
        {deps.blocks.length > 0 && (
          <div>
            <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-500">Holding up</p>
            <ul>{deps.blocks.map((d) => <DepRow key={d.linkId} d={d} onRemove={canManage && (() => call(() => api.del(`/tasks/${task.id}/dependencies/${d.linkId}`)))} />)}</ul>
          </div>
        )}
      </CardBody>
    </Card>
  );
}

// --------------------------------------------------------------------------- AI-written details
/** Ask the AI for "what to do" on one task, edit it, then save it (and optionally the steps). */
export function AiDraftDialog({ task, open, onClose, onSaved }) {
  const toast = useToast();
  const [draft, setDraft] = useState(null);
  const [text, setText] = useState('');
  const [withSteps, setWithSteps] = useState(true);
  const [state, setState] = useState('idle'); // idle | loading | saving
  const [err, setErr] = useState(null);
  const generate = async () => {
    setState('loading'); setErr(null);
    try { const d = await api.post(`/tasks/${task.id}/ai-draft`); setDraft(d); setText(d.details); } catch (e) { setErr(e.message); } finally { setState('idle'); }
  };
  useEffect(() => { if (open) { setDraft(null); setText(''); generate(); } }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const canSteps = draft?.steps?.length > 0 && !(task.checklist?.length);
  const save = async () => {
    setState('saving');
    try {
      await api.patch(`/tasks/${task.id}`, { description: text.trim() });
      if (canSteps && withSteps) await api.post(`/tasks/${task.id}/checklist`, { titles: draft.steps });
      toast.success('Details saved'); onSaved?.(); onClose();
    } catch (e) { toast.error('Could not save', e.message); } finally { setState('idle'); }
  };
  return (
    <Dialog open={open} onClose={onClose} size="lg" title={`Write ${task.key} with AI`} description="A draft from the task title, the project and its other tasks. Read it, change anything, then save. Nothing is saved until you do."
      footer={<><Button variant="ghost" className="mr-auto" onClick={generate} loading={state === 'loading'} disabled={state !== 'idle'}><Sparkles className="size-4" />Try again</Button><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={save} loading={state === 'saving'} disabled={!text.trim() || state !== 'idle'}>Save details</Button></>}>
      {state === 'loading' && !draft && <div className="space-y-2"><Skeleton className="h-4 w-3/4" /><Skeleton className="h-4 w-full" /><Skeleton className="h-4 w-5/6" /><Skeleton className="h-4 w-2/3" /></div>}
      {err && <p className="rounded-lg bg-danger-50 px-3 py-2 text-sm text-danger-700">{err}</p>}
      {draft && (
        <div className="space-y-3">
          <Textarea rows={12} value={text} onChange={(e) => setText(e.target.value)} aria-label="Task details" />
          {canSteps && <Checkbox checked={withSteps} onChange={(e) => setWithSteps(e.target.checked)} label={`Also add the ${draft.steps.length} steps as a checklist`} />}
        </div>
      )}
    </Dialog>
  );
}

/** Project page: draft details for every task that has none (8 at a time), review, save the ones you want. */
export function ProjectAiDetails() {
  const { id } = useParams();
  const nav = useNavigate();
  const toast = useToast();
  const [rows, setRows] = useState([]);
  const [left, setLeft] = useState(null);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const { data: project } = useQuery({ queryKey: ['project-health', id], queryFn: () => api.get(`/projects/${id}/health`) });
  const more = async () => {
    setBusy(true);
    try {
      const r = await api.post(`/projects/${id}/ai-drafts`, { skip: rows.map((x) => x.taskId) });
      setRows((xs) => [...xs, ...r.drafts.map((d) => ({ ...d, text: d.details ?? '', pick: !d.error, steps: d.steps ?? [], saved: false }))]);
      setLeft(r.left);
    } catch (e) { toast.error('Could not write drafts', e.message); } finally { setBusy(false); }
  };
  const set = (taskId, patch) => setRows((xs) => xs.map((x) => (x.taskId === taskId ? { ...x, ...patch } : x)));
  const picked = rows.filter((x) => x.pick && !x.saved && x.text.trim());
  const saveAll = async () => {
    setSaving(true); let n = 0;
    for (const r of picked) {
      try {
        await api.patch(`/tasks/${r.taskId}`, { description: r.text.trim() });
        if (r.steps.length) await api.post(`/tasks/${r.taskId}/checklist`, { titles: r.steps }).catch(() => {});
        set(r.taskId, { saved: true }); n += 1;
      } catch (e) { set(r.taskId, { error: e.message }); }
    }
    setSaving(false); toast.success(`Saved details for ${n} task${n === 1 ? '' : 's'}`);
  };
  return (
    <>
      <button type="button" onClick={() => nav(-1)} className="mb-3 inline-flex items-center gap-1.5 text-sm text-ink-500 hover:text-ink-900"><ArrowLeft className="size-4" />Back</button>
      <PageHeader title={`Write task details with AI${project ? `: ${project.name}` : ''}`}
        description="For tasks with no details or only a line. Each draft has steps and a 'Done when' line. Read and edit them; only the ones you tick are saved."
        actions={<>{picked.length > 0 && <Button onClick={saveAll} loading={saving}><CheckSquare className="size-4" />Save {picked.length} selected</Button>}</>} />
      {rows.length === 0 && (
        <Card><CardBody className="py-10 text-center">
          <Sparkles className="mx-auto size-6 text-brand-600" />
          <p className="mt-3 font-medium text-ink-900">Draft details for up to 8 tasks at a time</p>
          <p className="mx-auto mt-1 max-w-md text-sm text-ink-500">Only the project name and description, task titles and job titles are sent to the AI service. Nothing changes until you save.</p>
          <Button className="mt-4" onClick={more} loading={busy}><Sparkles className="size-4" />Write drafts</Button>
        </CardBody></Card>
      )}
      <div className="space-y-4">
        {rows.map((r) => (
          <Card key={r.taskId} className={cn(r.saved && 'opacity-70')}>
            <CardBody className="space-y-3 py-4">
              <div className="flex min-w-0 items-center gap-2">
                <input type="checkbox" className="size-4 shrink-0 accent-brand-600" checked={r.pick} disabled={r.saved || !!r.error && !r.text} onChange={(e) => set(r.taskId, { pick: e.target.checked })} aria-label={`Save ${r.key}`} />
                <span className="shrink-0 rounded-md bg-ink-900 px-1.5 py-0.5 text-[11px] font-semibold text-white">{r.key}</span>
                <Link to={`/tasks/${r.taskId}`} className="min-w-0 flex-1 truncate font-medium text-ink-900 hover:text-brand-700">{r.title}</Link>
                {r.saved && <span className="text-xs font-medium text-success-700">Saved</span>}
              </div>
              {r.error ? <p className="text-sm text-danger-600">{r.error}</p> : <Textarea rows={8} value={r.text} disabled={r.saved} onChange={(e) => set(r.taskId, { text: e.target.value })} aria-label={`Details for ${r.key}`} />}
              {!r.error && r.steps.length > 0 && <p className="text-xs text-ink-500">The {r.steps.length} steps are also added as a checklist.</p>}
            </CardBody>
          </Card>
        ))}
      </div>
      {rows.length > 0 && (
        <div className="mt-4 flex flex-wrap items-center gap-3">
          {left > 0 && <Button variant="secondary" onClick={more} loading={busy}><Sparkles className="size-4" />Write the next {Math.min(8, left)} ({left} left)</Button>}
          {left === 0 && <p className="text-sm text-ink-500">Every task without details now has a draft.</p>}
        </div>
      )}
    </>
  );
}
