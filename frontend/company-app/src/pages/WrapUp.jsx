import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, Clock3, Plus, Trash2 } from 'lucide-react';
import { Button, Dialog, Field, Input, Textarea, Checkbox, Skeleton, Badge, useToast, cn } from '@hrms/shared-ui';
import { api, hours } from '../lib.jsx';

/**
 * "What did you do today?" shown when checking out. Filled in from today's task activity and timer; one click
 * submits it as the daily report and checks out.
 */
export function WrapUpDialog({ open, onClose, onCheckOut, busy }) {
  const toast = useToast();
  const { data: d, isPending, error } = useQuery({ queryKey: ['wrap-up'], queryFn: () => api.get('/work-reports/mine/draft'), enabled: open, staleTime: 0, gcTime: 0 });
  const [items, setItems] = useState([]);
  const [summary, setSummary] = useState('');
  const [challenges, setChallenges] = useState('');
  const [planNext, setPlanNext] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!d) return;
    setItems(d.items.map((i) => ({ ...i, k: i.taskId })));
    setSummary(d.summary ?? ''); setChallenges(d.challenges ?? ''); setPlanNext(d.planNext ?? '');
  }, [d]);
  const set = (k, patch) => setItems((xs) => xs.map((x) => (x.k === k ? { ...x, ...patch } : x)));
  const total = items.reduce((s, i) => s + (Number(i.hours) || 0), 0);

  const submit = async () => {
    setSaving(true);
    try {
      await api.put(`/work-reports/mine/${d.date}`, {
        summary: summary.trim() || null, challenges: challenges.trim() || null, planNext: planNext.trim() || null, submit: true,
        items: items.filter((i) => i.description.trim()).map((i) => ({ taskId: i.taskId ?? null, description: i.description.trim(), hours: Number(i.hours) || 0, progress: i.progress ?? null, completed: !!i.completed })),
      });
      toast.success('Daily report submitted');
      await onCheckOut();
    } catch (e) { toast.error('Could not submit the report', e.message); } finally { setSaving(false); }
  };

  const locked = d && !d.editable;
  return (
    <Dialog open={open} onClose={onClose} size="lg" title="Before you check out: what did you do today?"
      description={d ? `${d.workedMinutes ? `${hours(d.workedMinutes)} at work today. ` : ''}This is filled in from your tasks${d.timedMinutes ? ' and timer' : ''}. Check it, change anything, then submit.` : undefined}
      footer={locked
        ? <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={busy} onClick={onCheckOut}>Check out</Button></>
        : <>
          <Button variant="ghost" onClick={onCheckOut} loading={busy && !saving} className="mr-auto">Check out without report</Button>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button loading={saving || (busy && saving)} disabled={!d || (!items.some((i) => i.description.trim()) && !summary.trim())} onClick={submit}><CheckCircle2 className="size-4" />Submit and check out</Button>
        </>}>
      {isPending && <Skeleton className="h-64" />}
      {error && <p className="text-sm text-danger-600">{error.message}</p>}
      {locked && <p className="rounded-lg bg-success-50 px-3 py-2.5 text-sm text-success-700">Today's report is already {d.report.status === 'APPROVED' ? 'approved' : 'submitted'}. You can check out.</p>}
      {d && !locked && (
        <div className="space-y-4">
          {items.length === 0 && <p className="rounded-lg bg-canvas px-3 py-2.5 text-sm text-ink-700">No task updates today. Write what you did below, or add a line.</p>}
          <ul className="space-y-2.5">
            {items.map((i) => (
              <li key={i.k} className={cn('rounded-lg border px-3 py-2.5', i.completed ? 'border-success-600/30 bg-success-50/40' : 'border-line')}>
                <div className="flex min-w-0 items-center gap-2">
                  {i.key && <span className="shrink-0 rounded-md bg-ink-900 px-1.5 py-0.5 text-[11px] font-semibold text-white">{i.key}</span>}
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink-900">{i.title ?? 'Other work'}</span>
                  {i.timedMinutes > 0 && <Badge tone="brand"><Clock3 className="mr-1 size-3" />{hours(i.timedMinutes)} timed</Badge>}
                  <button type="button" onClick={() => setItems((xs) => xs.filter((x) => x.k !== i.k))} className="rounded p-1 text-ink-400 hover:bg-subtle hover:text-danger-600" aria-label="Remove line"><Trash2 className="size-4" /></button>
                </div>
                <Textarea rows={2} className="mt-2" value={i.description} onChange={(e) => set(i.k, { description: e.target.value })} aria-label="What you did" placeholder="What you did" />
                <div className="mt-2 flex flex-wrap items-center gap-3">
                  <label className="flex items-center gap-2 text-sm text-ink-700">Hours <Input type="number" min={0} max={24} step={0.25} value={i.hours} onChange={(e) => set(i.k, { hours: e.target.value })} className="w-20" aria-label="Hours" /></label>
                  {i.taskId && <Checkbox checked={!!i.completed} onChange={(e) => set(i.k, { completed: e.target.checked, progress: e.target.checked ? 100 : i.progress })} label="Finished" />}
                  {i.taskId && !i.completed && <span className="text-xs text-ink-500">{i.progress}% done</span>}
                </div>
              </li>
            ))}
          </ul>
          <Button variant="secondary" size="sm" onClick={() => setItems((xs) => [...xs, { k: Math.random().toString(36).slice(2), description: '', hours: '', completed: false }])}><Plus className="size-4" />Add other work</Button>
          <p className="text-right text-sm text-ink-500">Total <b className="tabular-nums text-ink-900">{total.toFixed(2).replace(/\.?0+$/, '')} h</b></p>
          <Field label="Summary"><Textarea rows={2} value={summary} onChange={(e) => setSummary(e.target.value)} /></Field>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 [&>*]:min-w-0">
            <Field label="Problems or blockers"><Textarea rows={3} value={challenges} onChange={(e) => setChallenges(e.target.value)} placeholder="Anything that slowed you down" /></Field>
            <Field label="Plan for tomorrow"><Textarea rows={3} value={planNext} onChange={(e) => setPlanNext(e.target.value)} /></Field>
          </div>
        </div>
      )}
    </Dialog>
  );
}
