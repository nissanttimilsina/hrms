import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Bell, MessageSquareText, Send } from 'lucide-react';
import { Button, Card, CardBody, CardHeader, Field, Input, Select, Checkbox, Skeleton, Badge } from '@hrms/shared-ui';
import { api, useAction } from '../lib.jsx';

const REMINDERS = [
  ['surveys', 'Surveys', 'People who have not answered: 2 days before a survey closes and on its last day.'],
  ['reviews', 'Performance reviews', 'Self reviews, manager reviews and requested feedback: 3 days before, the day before and on the due date, then every 3 days while late.'],
  ['approvals', 'Waiting approvals', 'One summary a day for each approver when leave, expense claims or requests have waited more than a day.'],
];

/** Settings → Reminders (on/off per kind) and SMS (the company's own Sparrow or Aakash account). */
export function NotificationSettings({ settings, edit, onSaved }) {
  const on = { surveys: true, reviews: true, approvals: true, ...(settings.reminders ?? {}) };
  const save = useAction((value) => api.put('/settings/reminders', { value }), { success: 'Reminders updated', onDone: onSaved });
  return (
    <div className="mb-4 grid grid-cols-1 items-start gap-4 lg:grid-cols-2 [&>*]:min-w-0">
      <Card>
        <CardHeader title="Reminders" description="Sent at 10:00 each morning in the app and by email." actions={<Bell className="size-4 text-ink-400" />} />
        <CardBody className="space-y-3">
          {REMINDERS.map(([k, label, hint]) => (
            <label key={k} className="flex cursor-pointer items-start gap-3 rounded-lg border border-line p-3 hover:bg-subtle/60">
              <input type="checkbox" className="mt-0.5 size-4 accent-brand-600" checked={on[k]} disabled={!edit || save.isPending} onChange={(e) => save.mutate({ ...on, [k]: e.target.checked })} />
              <span className="min-w-0"><span className="block text-sm font-medium text-ink-900">{label}</span><span className="block text-xs text-ink-500">{hint}</span></span>
            </label>
          ))}
        </CardBody>
      </Card>
      <SmsSettings edit={edit} />
    </div>
  );
}

function SmsSettings({ edit }) {
  const { data, isPending, refetch } = useQuery({ queryKey: ['sms-settings'], queryFn: () => api.get('/sms') });
  const [v, setV] = useState(null);
  const [phone, setPhone] = useState('');
  const save = useAction((body) => api.put('/sms', body), { success: (r) => (r.provider ? 'SMS settings saved' : 'SMS turned off'), onDone: () => { setV(null); refetch(); } });
  const test = useAction(() => api.post('/sms/test', { phone }), { success: 'Test SMS sent. Check the phone.' });
  if (isPending) return <Card><CardBody><Skeleton className="h-56" /></CardBody></Card>;
  const cur = v ?? { provider: data.provider ?? '', sender: data.sender ?? '', token: '', events: data.provider ? data.events : { reminders: true, leave: true } };
  const set = (patch) => setV({ ...cur, ...patch });
  const changed = !!v;
  const needsToken = cur.provider && (cur.provider !== data.provider || !data.tokenSet);
  const submit = () => save.mutate(cur.provider
    ? { provider: cur.provider, ...(cur.provider === 'SPARROW' && { sender: cur.sender }), ...(cur.token && { token: cur.token }), events: cur.events }
    : { provider: null });
  return (
    <Card>
      <CardHeader title="SMS" description="Text messages from your company's own Sparrow SMS or Aakash SMS account. They use that account's credit."
        actions={data.provider ? <Badge tone="success">On</Badge> : <MessageSquareText className="size-4 text-ink-400" />} />
      <CardBody className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 [&>*]:min-w-0">
          <Field label="Provider">
            <Select value={cur.provider} disabled={!edit} onChange={(e) => set({ provider: e.target.value, token: '' })}
              options={[{ value: '', label: 'Off' }, ...data.providers.map((p) => ({ value: p.key, label: p.label }))]} />
          </Field>
          {cur.provider === 'SPARROW' && (
            <Field label="Sender ID" hint="The identity Sparrow approved for you">
              <Input value={cur.sender} disabled={!edit} maxLength={20} placeholder="e.g. Lishnu" onChange={(e) => set({ sender: e.target.value })} />
            </Field>
          )}
        </div>
        {cur.provider && (
          <>
            <Field label="API token" required={needsToken} hint={data.tokenSet && cur.provider === data.provider ? `A token ending in ${data.tokenHint} is saved. Leave empty to keep it.` : `From your ${cur.provider === 'SPARROW' ? 'Sparrow SMS' : 'Aakash SMS'} dashboard. It is stored encrypted and never shown again.`}>
              <Input type="password" autoComplete="off" value={cur.token} disabled={!edit} onChange={(e) => set({ token: e.target.value })} placeholder={data.tokenSet && cur.provider === data.provider ? '••••••••' : ''} />
            </Field>
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1 text-sm font-medium text-ink-700">Send by SMS</legend>
              <Checkbox label="Reminders (surveys, reviews, approvals)" checked={cur.events.reminders} disabled={!edit} onChange={(e) => set({ events: { ...cur.events, reminders: e.target.checked } })} />
              <Checkbox label="Leave approved or rejected" checked={cur.events.leave} disabled={!edit} onChange={(e) => set({ events: { ...cur.events, leave: e.target.checked } })} />
              <p className="text-xs text-ink-500">Goes to the mobile number on each employee's profile. People without a Nepali mobile number get email and in-app only.</p>
            </fieldset>
          </>
        )}
        {edit && (
          <div className="flex flex-wrap gap-2">
            <Button loading={save.isPending} disabled={!changed || (needsToken && !cur.token.trim())} onClick={submit}>Save</Button>
            {changed && <Button variant="secondary" onClick={() => setV(null)}>Cancel</Button>}
          </div>
        )}
        {edit && data.provider && !changed && (
          <div className="border-t border-line pt-4">
            <p className="mb-2 text-sm font-medium text-ink-700">Send a test message</p>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input className="sm:max-w-56" inputMode="tel" placeholder="98XXXXXXXX" aria-label="Mobile number for the test" value={phone} onChange={(e) => setPhone(e.target.value)} />
              <Button variant="secondary" loading={test.isPending} disabled={phone.replace(/\D/g, '').length < 10} onClick={() => test.mutate()}><Send className="size-4" />Send test</Button>
            </div>
          </div>
        )}
      </CardBody>
    </Card>
  );
}
