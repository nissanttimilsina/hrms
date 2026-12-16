import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { GitPullRequest, GitMerge, GitPullRequestClosed, GitPullRequestDraft, CircleDot, CircleCheck, GitCommitHorizontal, Tag, Eye, RefreshCw, Unlink, ExternalLink, Link2, ArrowLeft, CheckCircle2, XCircle, Loader2, ThumbsUp, MessageSquareWarning } from 'lucide-react';
import { Button, Card, CardBody, CardHeader, DataTable, Skeleton, EmptyState, Field, Input, Select, Checkbox, Badge, ConfirmDialog, Stat, Dialog, Textarea, useToast, cn } from '@hrms/shared-ui';
import { api, useAuth, useAction, PageHeader, dt } from '../lib.jsx';

// ------------------------------------------------------------------ shared bits
const STATE = {
  OPEN: { label: 'Open', tone: 'success', Icon: GitPullRequest },
  DRAFT: { label: 'Draft', tone: 'neutral', Icon: GitPullRequestDraft },
  MERGED: { label: 'Merged', tone: 'brand', Icon: GitMerge },
  CLOSED: { label: 'Closed', tone: 'danger', Icon: GitPullRequestClosed },
};
const ISSUE_STATE = { OPEN: { label: 'Open', tone: 'success', Icon: CircleDot }, CLOSED: { label: 'Closed', tone: 'neutral', Icon: CircleCheck } };
const itemState = (i) => (i.kind === 'ISSUE' ? ISSUE_STATE[i.state] ?? ISSUE_STATE.OPEN : STATE[i.state === 'OPEN' && i.draft ? 'DRAFT' : i.state] ?? STATE.OPEN);

const EVENT = {
  PR_OPENED: [GitPullRequest, 'opened pull request'], PR_MERGED: [GitMerge, 'merged pull request'], PR_CLOSED: [GitPullRequestClosed, 'closed pull request'],
  REVIEW: [Eye, 'reviewed'], ISSUE_OPENED: [CircleDot, 'opened issue'], ISSUE_CLOSED: [CircleCheck, 'closed issue'], PUSH: [GitCommitHorizontal, 'pushed'], RELEASE: [Tag, 'published release'],
};
function Note({ tone = 'info', title, children }) {
  const c = tone === 'warning' ? 'border-warning-600/30 bg-warning-50 text-warning-700' : 'border-brand-200 bg-brand-50 text-ink-700';
  return <div className={cn('rounded-lg border p-4 text-sm', c)}>{title && <p className="mb-1 font-semibold text-ink-900">{title}</p>}<div className="leading-relaxed">{children}</div></div>;
}
const person = (p) => (p ? p.employee?.name ?? `@${p.login}` : 'Someone');
const relative = (iso) => {
  const m = Math.round((Date.now() - new Date(iso)) / 60_000);
  if (m < 60) return `${Math.max(m, 1)} min ago`;
  if (m < 1440) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} d ago`;
};

function Feed({ items }) {
  if (!items?.length) return <p className="text-sm text-ink-500">Nothing yet. Activity appears here as your team works on GitHub.</p>;
  return (
    <ol className="space-y-3">
      {items.map((e, i) => {
        const [Ico, verb] = EVENT[e.kind] ?? [CircleDot, 'did'];
        return (
          <li key={i} className="flex gap-3 text-sm">
            <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-full bg-subtle text-ink-700"><Ico className="size-3.5" /></span>
            <div className="min-w-0">
              <p className="text-ink-700"><span className="font-medium text-ink-900">{person(e.actor)}</span> {verb}{e.kind === 'PUSH' ? ` ${e.commits} commit${e.commits === 1 ? '' : 's'}` : ''}{e.number ? ` #${e.number}` : ''} {e.url ? <a href={e.url} target="_blank" rel="noreferrer" className="text-brand-700 hover:underline">{e.title}</a> : e.title}</p>
              <p className="text-xs text-ink-500">{e.repo} · {relative(e.at)}</p>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function Trend({ weeks }) {
  const max = Math.max(1, ...weeks.map((w) => w.prsMerged + w.issuesClosed));
  return (
    <div>
      <div className="flex h-32 items-end gap-2" role="img" aria-label={`Pull requests merged per week: ${weeks.map((w) => w.prsMerged).join(', ')}`}>
        {weeks.map((w) => (
          <div key={w.weekStart} className="flex h-full flex-1 flex-col justify-end gap-0.5" title={`Week of ${dt(w.weekStart)}: ${w.prsMerged} merged, ${w.issuesClosed} issues closed`}>
            <div className="rounded-t bg-ink-400/40" style={{ height: `${(w.issuesClosed / max) * 100}%` }} />
            <div className="rounded-t bg-brand-600" style={{ height: `${(w.prsMerged / max) * 100}%`, minHeight: w.prsMerged ? 3 : 0 }} />
          </div>
        ))}
      </div>
      <div className="mt-2 flex items-center gap-4 text-xs text-ink-500"><span className="flex items-center gap-1.5"><span className="size-2.5 rounded-sm bg-brand-600" />Pull requests merged</span><span className="flex items-center gap-1.5"><span className="size-2.5 rounded-sm bg-ink-400/40" />Issues closed</span><span className="ml-auto">Last 8 weeks</span></div>
    </div>
  );
}

function Totals({ totals, days }) {
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6 [&>*]:min-w-0">
      <Stat label="Open pull requests" value={totals.openPrs} />
      <Stat label={`Merged (${days} d)`} value={totals.prsMerged} />
      <Stat label={`Reviews (${days} d)`} value={totals.reviews} />
      <Stat label="Open issues" value={totals.openIssues} />
      <Stat label={`Issues closed (${days} d)`} value={totals.issuesClosed} />
      <Stat label={`Commits to main (${days} d)`} value={totals.commits} />
    </div>
  );
}

function PeopleTable({ rows, loading }) {
  return (
    <DataTable rows={rows} loading={loading} rowKey="login"
      empty={<EmptyState title="No GitHub activity in this period" />}
      columns={[
        { key: 'who', header: 'Person', render: (r) => <span>{r.employee?.name ?? <span className="text-ink-500">@{r.login} <span className="text-xs">(not linked to anyone)</span></span>}</span> },
        { key: 'prsOpened', header: 'PRs opened', align: 'right' }, { key: 'prsMerged', header: 'PRs merged', align: 'right' },
        { key: 'reviews', header: 'Reviews', align: 'right' }, { key: 'issuesClosed', header: 'Issues closed', align: 'right' }, { key: 'commits', header: 'Commits to main', align: 'right' },
      ]} />
  );
}
const PEOPLE_NOTE = 'Shows what was shipped and reviewed, as context for conversations. Numbers like these say little about quality or effort, so they are not a performance score.';

/** Shows that the page refreshes itself, and when it last did. */
function LiveDot({ at }) {
  const [, tick] = useState(0);
  useEffect(() => { const i = setInterval(() => tick((n) => n + 1), 15_000); return () => clearInterval(i); }, []);
  if (!at) return null;
  const s = Math.round((Date.now() - at) / 1000);
  return <span className="flex items-center gap-1.5 text-xs text-ink-500" title="Updates automatically"><span className="size-2 animate-pulse rounded-full bg-success-600" />Live · updated {s < 20 ? 'just now' : s < 90 ? `${s} s ago` : `${Math.round(s / 60)} min ago`}</span>;
}

function DaysPicker({ value, onChange }) {
  return <Select aria-label="Period" className="w-40" value={String(value)} onChange={(e) => onChange(Number(e.target.value))} options={[{ value: '7', label: 'Last 7 days' }, { value: '30', label: 'Last 30 days' }, { value: '90', label: 'Last 90 days' }]} />;
}

// ------------------------------------------------------------------ Integrations page (admins)
export function Integrations() {
  const a = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const [sp, setSp] = useSearchParams();
  const { data, isPending } = useQuery({ queryKey: ['github'], queryFn: () => api.get('/integrations/github') });
  const { data: projects = [] } = useQuery({ queryKey: ['projects'], queryFn: () => api.get('/projects') });
  const { data: staff = [] } = useQuery({ queryKey: ['employees-mini'], queryFn: () => api.get('/employees?pageSize=100&sort=firstName&order=asc') });
  const [off, setOff] = useState(null);
  const [map, setMap] = useState({ employeeId: '', login: '' });
  const refresh = () => qc.invalidateQueries({ queryKey: ['github'] });
  const connect = useAction(() => api.post('/integrations/github/connect', {}), { onDone: (r) => { window.location.href = r.url; } });
  const sync = useAction(() => api.post('/integrations/github/sync', {}), { success: 'Sync started. New data appears within a few minutes.', onDone: refresh });
  const repo = useAction(({ id, ...b }) => api.patch(`/integrations/github/repos/${id}`, b), { success: 'Saved', onDone: refresh });
  const setPerson = useAction((b) => api.put('/integrations/github/people', b), { success: 'Saved', onDone: () => { refresh(); setMap({ employeeId: '', login: '' }); } });
  const disconnect = useAction((id) => api.del(`/integrations/github/installations/${id}`), { success: 'GitHub disconnected', onDone: () => { refresh(); setOff(null); } });

  useEffect(() => {
    const s = sp.get('github');
    if (!s) return;
    if (s === 'connected') toast.success('GitHub connected. Your repositories, pull requests and issues are being loaded.');
    else if (s === 'taken') toast.error('That GitHub account is already connected to another company');
    else toast.error('GitHub could not be connected. Please try again.');
    setSp({}, { replace: true });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (isPending) return <Skeleton className="h-64" />;
  const connected = data.installations.length > 0;
  const linked = new Set(data.people.map((p) => p.employee.id));
  return (
    <>
      <PageHeader title="Integrations" description="Connect the tools your team already uses." />
      <Card>
        <CardHeader title={<span className="flex items-center gap-2"><GitPullRequest className="size-5" />GitHub</span>}
          description="Pull requests and issues appear on tasks and projects; tasks move when pull requests are opened and merged."
          actions={connected && <div className="flex gap-2"><Button size="sm" variant="secondary" loading={sync.isPending} onClick={() => sync.mutate()}><RefreshCw className="size-4" />Sync now</Button><Button size="sm" variant="secondary" onClick={() => connect.mutate()} loading={connect.isPending}>Add an account</Button></div>} />
        <CardBody className="space-y-6">
          {!data.configured ? (
            <Note tone="warning" title="Not set up on this server yet">The server administrator needs to add the GitHub App settings. After that, you can connect here.</Note>
          ) : !connected ? (
            <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-sm text-ink-700">Install the Lishnu HRMS app on your GitHub account or organisation and choose which repositories it can read. It only reads; it never changes your code.</p>
              <Button onClick={() => connect.mutate()} loading={connect.isPending}>Connect GitHub</Button>
            </div>
          ) : (
            <ul className="divide-y divide-line rounded-lg border border-line">
              {data.installations.map((i) => (
                <li key={i.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
                  <span className="font-medium text-ink-900">@{i.account}</span>
                  <Badge tone={i.suspended ? 'warning' : 'success'}>{i.suspended ? 'Suspended on GitHub' : 'Connected'}</Badge>
                  <span className="text-ink-500">{i.lastSyncedAt ? `Synced ${relative(i.lastSyncedAt)}` : 'First sync running…'}</span>
                  <Button size="sm" variant="ghost" className="ml-auto text-danger-600" onClick={() => setOff(i)}><Unlink className="size-4" />Disconnect</Button>
                </li>
              ))}
            </ul>
          )}

          {connected && (
            <section>
              <h3 className="text-sm font-semibold text-ink-900">Repositories</h3>
              <p className="mt-0.5 text-xs text-ink-500">Link each repository to a project to see its activity there. "New issues become tasks" assigns them to the linked person on GitHub, or else to the project lead.</p>
              <div className="mt-3">
                <DataTable rows={data.repos} rowKey="id" empty={<EmptyState title="No repositories yet" description="They appear after the first sync, or add them in the app's settings on GitHub." />}
                  columns={[
                    { key: 'fullName', header: 'Repository', render: (r) => <a href={r.url} target="_blank" rel="noreferrer" className="font-medium text-brand-700 hover:underline">{r.fullName}</a> },
                    { key: 'project', header: 'Project', render: (r) => <Select aria-label={`Project for ${r.fullName}`} className="min-w-44" value={r.project?.id ?? ''} placeholder="No project" options={projects.map((p) => ({ value: p.id, label: p.name }))} onChange={(e) => repo.mutate({ id: r.id, projectId: e.target.value || null, ...(e.target.value ? {} : { issuesToTasks: false }) })} /> },
                    { key: 'issues', header: 'New issues become tasks', render: (r) => <Checkbox label={r.issuesToTasks ? 'On' : 'Off'} checked={r.issuesToTasks} disabled={!r.project} onChange={(e) => repo.mutate({ id: r.id, issuesToTasks: e.target.checked })} /> },
                  ]} />
              </div>
            </section>
          )}

          {connected && (
            <section>
              <h3 className="text-sm font-semibold text-ink-900">Who is who on GitHub</h3>
              <p className="mt-0.5 text-xs text-ink-500">Link employees to their GitHub usernames so activity shows their names. People can also add their own username in My profile.</p>
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end [&>*]:min-w-0">
                <Field label="Employee"><Select value={map.employeeId} placeholder="Choose a person" options={staff.filter((e) => !linked.has(e.id)).map((e) => ({ value: e.id, label: `${e.firstName} ${e.lastName}` }))} onChange={(e) => setMap({ ...map, employeeId: e.target.value })} /></Field>
                <Field label="GitHub username"><Input value={map.login} placeholder="e.g. sita-dev" list="gh-unmatched" onChange={(e) => setMap({ ...map, login: e.target.value.replace(/^@/, '') })} /></Field>
                <Button disabled={!map.employeeId || !map.login} loading={setPerson.isPending} onClick={() => setPerson.mutate({ employeeId: map.employeeId, login: map.login })}>Link</Button>
                <datalist id="gh-unmatched">{data.unmatched.map((u) => <option key={u.login} value={u.login} />)}</datalist>
              </div>
              {data.unmatched.length > 0 && <p className="mt-2 text-xs text-ink-500">Seen on GitHub but not linked yet: {data.unmatched.slice(0, 12).map((u) => `@${u.login}`).join(', ')}</p>}
              {data.people.length > 0 && (
                <ul className="mt-3 divide-y divide-line rounded-lg border border-line">
                  {data.people.map((p) => (
                    <li key={p.id} className="flex items-center gap-3 px-4 py-2.5 text-sm">
                      <span className="font-medium text-ink-900">{p.employee.name}</span><span className="text-ink-500">@{p.login}</span>
                      {a.can('settings:configure') && <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setPerson.mutate({ employeeId: p.employee.id, login: null })}>Remove</Button>}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          <Note tone="info" title="Linking tasks to pull requests">Put the task key, such as <b>MJ-12</b> (or <b>T-42</b>), in the pull request title, description or branch name (for example <code>feature/MJ-12-login</code>). Each task has a Copy branch name button. The task then shows the pull request, moves to In review when it is opened, and to Done when it is merged (or stays In review if the task needs sign-off). You can also paste a pull request address on the task.</Note>
        </CardBody>
      </Card>
      <ConfirmDialog open={!!off} onCancel={() => setOff(null)} onConfirm={() => disconnect.mutate(off.id)} loading={disconnect.isPending} destructive confirmLabel="Disconnect"
        title={`Disconnect @${off?.account}?`} description="Its repositories are removed from HRMS. Links already on tasks stay in their history. To stop GitHub sending updates, also uninstall the app in your GitHub settings." />
    </>
  );
}

// ------------------------------------------------------------------ project GitHub page
export function ProjectGithub() {
  const { id } = useParams();
  const [days, setDays] = useState(7);
  const { data, isPending, error, dataUpdatedAt } = useQuery({ queryKey: ['github-project', id, days], queryFn: () => api.get(`/integrations/github/projects/${id}?days=${days}`), refetchInterval: 30_000 });
  if (isPending) return <Skeleton className="h-96" />;
  if (error) return <EmptyState title="Not available" description={error.message} />;
  const itemRow = (i) => {
    const s = itemState(i);
    return (
      <li key={`${i.kind}${i.repo}${i.number}`} className="flex flex-wrap items-start gap-x-3 gap-y-1 px-4 py-3 text-sm">
        <s.Icon className={cn('mt-0.5 size-4 shrink-0', i.draft ? 'text-ink-400' : 'text-success-700')} aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <a href={i.url} target="_blank" rel="noreferrer" className="font-medium text-ink-900 hover:text-brand-700">{i.title}</a>
          <p className="text-xs text-ink-500">{i.repo}#{i.number} · by {person(i.author)} · open {i.ageDays} d{i.reviewers?.length ? ` · review: ${i.reviewers.map((r) => `@${r}`).join(', ')}` : ''}</p>
        </div>
        {i.draft && <Badge tone="neutral">Draft</Badge>}
        {i.ageDays >= 7 && !i.draft && i.kind === 'PR' && <Badge tone="warning">Waiting {i.ageDays} d</Badge>}
        {i.task && <Link to={`/tasks/${i.task.id}`} className="text-xs font-medium text-brand-700 hover:underline">{i.task.key}</Link>}
      </li>
    );
  };
  return (
    <>
      <Link to="/projects" className="mb-3 inline-flex items-center gap-1.5 text-sm text-ink-500 hover:text-ink-900"><ArrowLeft className="size-4" />Projects</Link>
      <PageHeader title={<span className="flex items-center gap-2"><span className="size-3 rounded-full" style={{ background: data.project.color }} />{data.project.name} on GitHub</span>}
        description={data.repos.length ? data.repos.map((r) => r.fullName).join(', ') : 'No repository linked yet'} actions={<div className="flex items-center gap-3"><LiveDot at={dataUpdatedAt} /><DaysPicker value={days} onChange={setDays} /></div>} />
      {!data.repos.length ? (
        <Card><EmptyState icon={<GitPullRequest className="size-5" />} title="No repository linked to this project" description="An administrator can link repositories in Integrations." /></Card>
      ) : (
        <div className="space-y-5">
          <Totals totals={data.totals} days={data.days} />
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2 [&>*]:min-w-0">
            <Card><CardHeader title="Shipping trend" /><CardBody><Trend weeks={data.trend} /></CardBody></Card>
            <Card><CardHeader title="Latest activity" /><CardBody className="max-h-80 overflow-y-auto"><Feed items={data.recent} /></CardBody></Card>
          </div>
          <Card><CardHeader title={`Open pull requests (${data.openPrs.length})`} description="Oldest first, so nothing waits too long for review." />
            {data.openPrs.length ? <ul className="divide-y divide-line">{data.openPrs.map(itemRow)}</ul> : <CardBody><p className="text-sm text-ink-500">No open pull requests.</p></CardBody>}</Card>
          <Card><CardHeader title={`Open issues (${data.totals.openIssues})`} />
            {data.openIssues.length ? <ul className="divide-y divide-line">{data.openIssues.map(itemRow)}</ul> : <CardBody><p className="text-sm text-ink-500">No open issues.</p></CardBody>}</Card>
          <Card><CardHeader title="People" description={PEOPLE_NOTE} /><PeopleTable rows={data.people} /></Card>
        </div>
      )}
    </>
  );
}

// ------------------------------------------------------------------ team-wide engineering activity (managers)
export function EngineeringActivity() {
  const [days, setDays] = useState(7);
  const { data, isPending, dataUpdatedAt } = useQuery({ queryKey: ['github-activity', days], queryFn: () => api.get(`/integrations/github/activity?days=${days}`), refetchInterval: 60_000 });
  return (
    <>
      <PageHeader title="Engineering activity" description="Across all connected repositories." actions={<div className="flex items-center gap-3"><LiveDot at={dataUpdatedAt} /><DaysPicker value={days} onChange={setDays} /></div>} />
      {isPending ? <Skeleton className="h-96" /> : (
        <div className="space-y-5">
          <Totals totals={data.totals} days={data.days} />
          {data.trend.length > 0 && (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-2 [&>*]:min-w-0">
              <Card><CardHeader title="Shipping trend" /><CardBody><Trend weeks={data.trend} /></CardBody></Card>
              <Card><CardHeader title="Latest activity" /><CardBody className="max-h-80 overflow-y-auto"><Feed items={data.recent} /></CardBody></Card>
            </div>
          )}
          <Card><CardHeader title="People" description={PEOPLE_NOTE} /><PeopleTable rows={data.people} /></Card>
        </div>
      )}
    </>
  );
}

// ------------------------------------------------------------------ on a task
/** Branch name that links a pull request to the task by itself, e.g. feature/MJ-12-login-page. */
export const branchName = (task) => `feature/${task.key}-${String(task.title).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)}`.replace(/-$/, '');

const CHECKS = {
  success: { label: 'Checks passed', cls: 'text-success-700', Icon: CheckCircle2 },
  failure: { label: 'Checks failed', cls: 'text-danger-600', Icon: XCircle },
  pending: { label: 'Checks running', cls: 'text-warning-700', Icon: Loader2 },
};
function ChecksLine({ i }) {
  const c = CHECKS[i.checksState];
  if (!c && !i.reviewState) return null;
  const failed = (i.checks ?? []).filter((x) => ['failure', 'timed_out', 'cancelled', 'action_required', 'error'].includes(x.conclusion));
  return (
    <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      {c && <a href={`${i.url}/checks`} target="_blank" rel="noreferrer" className={cn('inline-flex items-center gap-1 font-medium hover:underline', c.cls)}><c.Icon className={cn('size-3.5', i.checksState === 'pending' && 'animate-spin')} />{c.label}{failed.length ? `: ${failed.map((x) => x.name).join(', ')}` : ''}</a>}
      {i.reviewState === 'approved' && <span className="inline-flex items-center gap-1 font-medium text-success-700"><ThumbsUp className="size-3.5" />Approved</span>}
      {i.reviewState === 'changes_requested' && <span className="inline-flex items-center gap-1 font-medium text-warning-700"><MessageSquareWarning className="size-3.5" />Changes requested</span>}
    </p>
  );
}

export function TaskGithub({ task, canUpdate, canManage, onChange }) {
  const [review, setReview] = useState(null); // { item, event }
  const [note, setNote] = useState('');
  const sendReview = useAction(({ item, event, body }) => api.post(`/tasks/${task.id}/github/${item.id}/review`, { event, ...(body && { body }) }), {
    success: (r) => (r.state === 'approved' ? 'Approved on GitHub' : 'Changes requested on GitHub'), onDone: () => { setReview(null); setNote(''); onChange(); },
  });
  const [url, setUrl] = useState('');
  const link = useAction((u) => api.post(`/tasks/${task.id}/github`, { url: u }), { success: 'Linked', onDone: () => { setUrl(''); onChange(); } });
  const unlink = useAction((itemId) => api.del(`/tasks/${task.id}/github/${itemId}`), { success: 'Unlinked', onDone: onChange });
  const items = task.github ?? [];
  const toast = useToast();
  const branch = branchName(task);
  const copy = async () => { try { await navigator.clipboard.writeText(branch); toast.success('Branch name copied'); } catch { toast.error('Could not copy. Select the name and copy it.'); } };
  if (!items.length && !canUpdate) return null;
  return (
    <Card>
      <CardHeader title="GitHub" description={items.length ? undefined : 'Start work on a branch with this name and the pull request links itself. The task then moves to In review when it is opened and to Done when it is merged.'} />
      {canUpdate && (
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-5 py-3">
          <code className="min-w-0 flex-1 truncate rounded-md bg-subtle px-2.5 py-1.5 text-xs text-ink-900" title={branch}>{branch}</code>
          <Button size="sm" variant="secondary" onClick={copy}>Copy branch name</Button>
        </div>
      )}
      {items.length > 0 && (
        <ul className="divide-y divide-line">
          {items.map((i) => {
            const s = itemState(i);
            return (
              <li key={i.id} className="flex items-start gap-3 px-5 py-3 text-sm">
                <s.Icon className="mt-0.5 size-4 shrink-0 text-ink-500" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <a href={i.url} target="_blank" rel="noreferrer" className="font-medium text-ink-900 hover:text-brand-700">{i.title} <ExternalLink className="inline size-3 text-ink-400" /></a>
                  <p className="text-xs text-ink-500">{i.repo}#{i.number} · @{i.author}{i.mergedAt ? ` · merged ${dt(i.mergedAt, true)}` : i.closedAt ? ` · closed ${dt(i.closedAt, true)}` : ` · opened ${dt(i.openedAt, true)}`}{i.additions != null ? ` · +${i.additions} −${i.deletions}` : ''}</p>
                  {i.kind === 'PR' && <ChecksLine i={i} />}
                  {canManage && i.kind === 'PR' && i.state === 'OPEN' && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      <Button size="sm" variant="secondary" onClick={() => setReview({ item: i, event: 'APPROVE' })}><ThumbsUp className="size-4" />Approve</Button>
                      <Button size="sm" variant="secondary" onClick={() => setReview({ item: i, event: 'REQUEST_CHANGES' })}><MessageSquareWarning className="size-4" />Ask for changes</Button>
                    </div>
                  )}
                </div>
                <Badge tone={s.tone}>{s.label}</Badge>
                {canUpdate && <Button size="sm" variant="ghost" aria-label={`Unlink #${i.number}`} onClick={() => unlink.mutate(i.id)}><Unlink className="size-4" /></Button>}
              </li>
            );
          })}
        </ul>
      )}
      {canUpdate && (
        <CardBody className={items.length ? 'border-t border-line' : ''}>
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (url.trim()) link.mutate(url.trim()); }}>
            <Input aria-label="Pull request or issue address" placeholder="https://github.com/owner/repo/pull/12" value={url} onChange={(e) => setUrl(e.target.value)} />
            <Button type="submit" variant="secondary" loading={link.isPending} disabled={!url.trim()}><Link2 className="size-4" />Link</Button>
          </form>
        </CardBody>
      )}
      <Dialog open={!!review} onClose={() => setReview(null)} size="sm"
        title={review?.event === 'APPROVE' ? `Approve pull request #${review?.item.number}?` : `Ask for changes on #${review?.item.number}`}
        description={review?.event === 'APPROVE' ? 'Your approval is posted on GitHub with your name. When it is merged, the task moves to Done.' : 'Your comment is posted on GitHub, the task goes back to In progress and the assignee is told.'}
        footer={<><Button variant="secondary" onClick={() => setReview(null)}>Cancel</Button><Button loading={sendReview.isPending} disabled={review?.event !== 'APPROVE' && !note.trim()} onClick={() => sendReview.mutate({ ...review, body: note.trim() })}>{review?.event === 'APPROVE' ? 'Approve' : 'Send'}</Button></>}>
        <Field label={review?.event === 'APPROVE' ? 'Comment (optional)' : 'What should change?'} required={review?.event !== 'APPROVE'}><Textarea rows={3} autoFocus value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      </Dialog>
    </Card>
  );
}

// ------------------------------------------------------------------ in My profile
export function MyGithub() {
  const a = useAuth();
  const { data, isPending } = useQuery({ queryKey: ['github-me'], queryFn: () => api.get('/integrations/github/me'), enabled: a.feature('api_integrations') && !!a.employeeId });
  const [v, setV] = useState(null);
  const save = useAction((login) => api.put('/integrations/github/me', { login }), { success: 'Saved', invalidate: [['github-me']], onDone: () => setV(null) });
  if (!a.feature('api_integrations') || !a.employeeId || isPending) return null;
  const val = v ?? data?.login ?? '';
  return (
    <Card>
      <CardHeader title="GitHub username" description="So your pull requests, reviews and issues show your name in HRMS." />
      <CardBody>
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); save.mutate(val.trim() || null); }}>
          <Input aria-label="GitHub username" placeholder="e.g. sita-dev" value={val} onChange={(e) => setV(e.target.value.replace(/^@/, ''))} />
          <Button type="submit" variant="secondary" loading={save.isPending} disabled={val === (data?.login ?? '')}>Save</Button>
        </form>
        {save.error && <p className="mt-2 text-sm text-danger-600">{save.error.message}</p>}
      </CardBody>
    </Card>
  );
}
