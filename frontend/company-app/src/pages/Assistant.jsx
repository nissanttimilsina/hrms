import { Fragment, useEffect, useRef, useState } from 'react';
import { useQuery, useMutation } from '@tanstack/react-query';
import { Sparkles, SendHorizontal, RotateCcw } from 'lucide-react';
import { Button, Card, EmptyState, Skeleton, Textarea } from '@hrms/shared-ui';
import { api, PageHeader, useAuth } from '../lib.jsx';

const SUGGESTIONS = {
  me: ['How many leave days do I have left?', 'What is my attendance this month?', 'When is the next public holiday?', 'Which of my tasks are due soon?', 'मेरो बिदा कति बाँकी छ?'],
  team: ['Who is on leave this week?', 'Who was late today?', "How does this month's attendance look?"],
};
// Shown only when the company has the module.
const MODULE_SUGGESTIONS = [
  ['expenses', 'me', 'Has my last expense claim been paid?'],
  ['kpi_appraisal', 'me', 'How are my goals going?'],
  ['training', 'me', 'Which training do I still need to do?'],
  ['workflows', 'team', 'Which requests are waiting for my approval?'],
  ['tasks', 'team', 'Who on my team has overdue tasks?'],
];

/** Tiny, safe formatter for the assistant's answers: paragraphs, bullet and numbered lists, **bold**, and pipe tables. */
function Rich({ text }) {
  const inline = (s) => s.split(/(\*\*[^*]+\*\*)/g).map((p, i) => (p.startsWith('**') && p.endsWith('**') ? <strong key={i}>{p.slice(2, -2)}</strong> : <Fragment key={i}>{p}</Fragment>));
  const blocks = []; const lines = text.split('\n'); let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (/^\s*\|.*\|\s*$/.test(l)) {
      const rows = []; while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { rows.push(lines[i]); i += 1; }
      const cells = rows.filter((r) => !/^\s*\|[\s:|-]+\|\s*$/.test(r)).map((r) => r.trim().slice(1, -1).split('|').map((c) => c.trim()));
      blocks.push(
        <div key={i} className="my-2 overflow-x-auto"><table className="min-w-full text-sm"><tbody>
          {cells.map((r, ri) => <tr key={ri} className={ri === 0 ? 'border-b border-line font-medium' : 'border-b border-line last:border-0'}>{r.map((c, ci) => <td key={ci} className="px-2 py-1.5 align-top">{inline(c)}</td>)}</tr>)}
        </tbody></table></div>,
      );
    } else if (/^\s*([-*•]|\d+[.)])\s+/.test(l)) {
      const ordered = /^\s*\d/.test(l); const items = [];
      while (i < lines.length && /^\s*([-*•]|\d+[.)])\s+/.test(lines[i])) { items.push(lines[i].replace(/^\s*([-*•]|\d+[.)])\s+/, '')); i += 1; }
      const L = ordered ? 'ol' : 'ul';
      blocks.push(<L key={i} className={`my-1.5 space-y-0.5 pl-5 ${ordered ? 'list-decimal' : 'list-disc'}`}>{items.map((it, k) => <li key={k}>{inline(it)}</li>)}</L>);
    } else if (l.trim()) {
      blocks.push(<p key={i} className="my-1.5">{inline(l.replace(/^#+\s*/, ''))}</p>); i += 1;
    } else i += 1;
  }
  return <div className="text-sm leading-relaxed text-ink-900">{blocks}</div>;
}

export function Assistant() {
  const a = useAuth();
  const status = useQuery({ queryKey: ['assistant-status'], queryFn: () => api.get('/assistant/status') });
  const [messages, setMessages] = useState([]);
  const [text, setText] = useState('');
  const end = useRef(null);
  const input = useRef(null);
  const send = useMutation({
    mutationFn: (history) => api.post('/assistant/chat', { messages: history.map(({ role, content }) => ({ role, content })) }),
    onSuccess: (r) => setMessages((m) => [...m, { role: 'assistant', content: r.answer || '(no answer)', sources: r.sources }]),
    onError: (e) => setMessages((m) => [...m, { role: 'assistant', content: e.message, error: true }]),
  });
  useEffect(() => { end.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }); }, [messages, send.isPending]);
  const ask = (q) => {
    const content = (q ?? text).trim();
    if (!content || send.isPending) return;
    const history = [...messages.filter((m) => !m.error), { role: 'user', content }];
    setMessages((m) => [...m, { role: 'user', content }]);
    setText('');
    send.mutate(history);
    input.current?.focus();
  };
  const seesTeam = a.can('attendance:approve') || a.can('leave:approve');
  const more = (who) => MODULE_SUGGESTIONS.filter(([f, w]) => w === who && a.feature(f)).map(([, , q]) => q);
  const ideas = [...(a.employeeId ? [...SUGGESTIONS.me, ...more('me')] : []), ...(seesTeam ? [...SUGGESTIONS.team, ...more('team')] : [])];

  if (status.isPending) return <Skeleton className="h-64" />;
  return (
    <div className="flex min-h-[calc(100dvh-10rem)] flex-col">
      <PageHeader title="AI assistant" description="Ask about leave, attendance, payslips, tasks, expenses, goals, training, requests and more, in English or Nepali. It only reads what you are allowed to see, and never approves or decides anything."
        actions={messages.length > 0 && <Button variant="secondary" onClick={() => { setMessages([]); send.reset(); }}><RotateCcw className="size-4" />New chat</Button>} />
      {!status.data?.configured ? (
        <Card><EmptyState icon={<Sparkles className="size-5" />} title="The assistant is not set up yet" description="An administrator needs to add an AI key on the server. Everything else in HRMS works as usual." /></Card>
      ) : (
        <Card className="flex flex-1 flex-col">
          <div className="flex-1 space-y-4 overflow-y-auto p-4 sm:p-6" aria-live="polite">
            {messages.length === 0 && (
              <div className="mx-auto max-w-xl py-6 text-center">
                <div className="mx-auto mb-3 grid size-10 place-items-center rounded-full bg-brand-50 text-brand-700"><Sparkles className="size-5" /></div>
                <p className="font-medium text-ink-900">What would you like to know?</p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  {ideas.map((s) => <button key={s} type="button" onClick={() => ask(s)} className="rounded-full border border-line-strong bg-surface px-3 py-1.5 text-sm text-ink-700 hover:border-brand-500 hover:text-brand-700">{s}</button>)}
                </div>
              </div>
            )}
            {messages.map((m, i) => (m.role === 'user' ? (
              <div key={i} className="flex justify-end"><div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm bg-brand-600 px-4 py-2.5 text-sm text-white">{m.content}</div></div>
            ) : (
              <div key={i} className="flex gap-3">
                <div className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-full bg-brand-50 text-brand-700"><Sparkles className="size-4" /></div>
                <div className="min-w-0 max-w-[85%]">
                  {m.error ? <p role="alert" className="rounded-md bg-danger-50 px-3 py-2 text-sm text-danger-700">{m.content}</p> : <Rich text={m.content} />}
                  {m.sources?.length > 0 && <p className="mt-1 text-xs text-ink-500">Looked at: {m.sources.join(', ')}</p>}
                </div>
              </div>
            )))}
            {send.isPending && (
              <div className="flex gap-3"><div className="grid size-7 shrink-0 place-items-center rounded-full bg-brand-50 text-brand-700"><Sparkles className="size-4 animate-pulse" /></div>
                <p className="pt-1 text-sm text-ink-500">Looking at your HRMS data…</p></div>
            )}
            <div ref={end} />
          </div>
          <form className="border-t border-line p-3 sm:p-4" onSubmit={(e) => { e.preventDefault(); ask(); }}>
            <div className="flex items-end gap-2">
              <Textarea ref={input} rows={1} aria-label="Your question" placeholder="Ask a question…" value={text} maxLength={4000}
                onChange={(e) => setText(e.target.value)} className="max-h-40 min-h-10 resize-none"
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask(); } }} />
              <Button type="submit" aria-label="Send" loading={send.isPending} disabled={!text.trim()}><SendHorizontal className="size-4" /></Button>
            </div>
            <p className="mt-2 text-xs text-ink-500">AI can make mistakes. Check important numbers on their page before acting on them.</p>
          </form>
        </Card>
      )}
    </div>
  );
}
