import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Copy, Download, KeyRound, Laptop, LogOut, ShieldCheck, ShieldAlert, Smartphone } from 'lucide-react';
import { Button, Card, CardBody, CardHeader, Badge, Field, Input, Skeleton } from './primitives.jsx';
import { Dialog } from './overlays.jsx';

const digitsOnly = (v) => v.replace(/[^0-9]/g, '').slice(0, 6);

/** Second sign-in step: a 6-digit code from the authenticator app, or a recovery code. */
export function MfaCodeStep({ onSubmit, onCancel, busy, error }) {
  const [recovery, setRecovery] = useState(false);
  const [code, setCode] = useState('');
  const submit = (e) => { e.preventDefault(); onSubmit(code.trim()); };
  return (
    <form onSubmit={submit} className="space-y-4">
      <div className="flex items-start gap-3 rounded-lg bg-brand-50 p-3 text-sm text-brand-900">
        <Smartphone className="mt-0.5 size-4 shrink-0 text-brand-600" />
        <p>{recovery ? 'Enter one of the recovery codes you saved when you turned on two-step verification. Each code works once.' : 'Open your authenticator app and enter the 6-digit code for this account.'}</p>
      </div>
      {recovery ? (
        <Field label="Recovery code" required error={error}><Input autoFocus autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} placeholder="abcde-fghij" /></Field>
      ) : (
        <Field label="Code" required error={error}>
          <Input autoFocus inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(digitsOnly(e.target.value))} placeholder="123456" className="text-center text-lg tracking-[0.4em] tabular-nums" />
        </Field>
      )}
      <Button type="submit" className="w-full" loading={busy} disabled={recovery ? code.trim().length < 10 : code.length !== 6}>Verify</Button>
      <div className="flex items-center justify-between text-sm">
        <button type="button" className="text-brand-700 hover:underline" onClick={() => { setRecovery(!recovery); setCode(''); }}>{recovery ? 'Use the app instead' : 'Lost your phone? Use a recovery code'}</button>
        {onCancel && <button type="button" className="text-ink-500 hover:underline" onClick={onCancel}>Back</button>}
      </div>
    </form>
  );
}

function RecoveryCodes({ codes, onDone }) {
  const [copied, setCopied] = useState(false);
  const text = codes.join('\n');
  const copy = async () => { try { await navigator.clipboard.writeText(text); setCopied(true); } catch { setCopied(false); } };
  const download = () => {
    const url = URL.createObjectURL(new Blob([`Recovery codes for ${window.location.hostname}\nEach code works once.\n\n${text}\n`], { type: 'text/plain' }));
    const a = document.createElement('a'); a.href = url; a.download = 'recovery-codes.txt'; a.click(); URL.revokeObjectURL(url);
  };
  return (
    <div className="space-y-4">
      <p className="text-sm text-ink-700">Save these codes somewhere safe, away from your phone. If you lose your phone, each code lets you sign in once. They will not be shown again.</p>
      <ul className="grid grid-cols-2 gap-2 rounded-lg border border-line bg-subtle p-4 font-mono text-sm text-ink-900">
        {codes.map((c) => <li key={c}>{c}</li>)}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" size="sm" onClick={copy}><Copy className="size-4" />{copied ? 'Copied' : 'Copy'}</Button>
        <Button variant="secondary" size="sm" onClick={download}><Download className="size-4" />Download</Button>
        <Button size="sm" className="ml-auto" onClick={onDone}>I saved them</Button>
      </div>
    </div>
  );
}

function SetupDialog({ api, base, open, onClose, onEnabled }) {
  const [setup, setSetup] = useState(null);
  const [code, setCode] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [codes, setCodes] = useState(null);
  const [showKey, setShowKey] = useState(false);
  useEffect(() => {
    if (!open) return;
    setSetup(null); setCode(''); setErr(''); setCodes(null); setShowKey(false);
    api.post(`${base}/mfa/setup`).then(setSetup).catch((x) => setErr(x.message));
  }, [open, api, base]);
  const confirm = async (e) => {
    e.preventDefault(); setBusy(true); setErr('');
    try { const r = await api.post(`${base}/mfa/enable`, { code }); setCodes(r.recoveryCodes); } catch (x) { setErr(x.message); } finally { setBusy(false); }
  };
  const finish = () => { onEnabled(); onClose(); };
  return (
    <Dialog open={open} onClose={codes ? finish : onClose} title={codes ? 'Save your recovery codes' : 'Turn on two-step verification'}
      description={codes ? undefined : 'Use an authenticator app such as Google Authenticator, Microsoft Authenticator or Authy.'}>
      {codes ? <RecoveryCodes codes={codes} onDone={finish} /> : (
        <form onSubmit={confirm} className="space-y-5">
          <ol className="space-y-5 text-sm text-ink-700">
            <li>
              <p className="font-medium text-ink-900">1. Scan this QR code with the app</p>
              <div className="mt-3 flex flex-col items-center gap-2">
                {setup ? <img alt="QR code for your authenticator app" className="size-44 rounded-lg border border-line bg-white p-2" src={`data:image/svg+xml;utf8,${encodeURIComponent(setup.qrSvg)}`} /> : <Skeleton className="size-44" />}
                {setup && (showKey
                  ? <code className="break-all rounded bg-subtle px-2 py-1 text-center font-mono text-xs text-ink-900">{setup.secret.match(/.{1,4}/g).join(' ')}</code>
                  : <button type="button" className="text-xs text-brand-700 hover:underline" onClick={() => setShowKey(true)}>Can't scan? Enter a key instead</button>)}
              </div>
            </li>
            <li>
              <p className="font-medium text-ink-900">2. Enter the 6-digit code the app shows</p>
              <Field label="Code" required error={err} className="mt-2">
                <Input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(digitsOnly(e.target.value))} placeholder="123456" className="text-center text-lg tracking-[0.4em] tabular-nums" />
              </Field>
            </li>
          </ol>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={onClose}>Cancel</Button>
            <Button type="submit" loading={busy} disabled={!setup || code.length !== 6}>Turn on</Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

function CodeDialog({ open, onClose, title, description, askPassword, submitLabel, destructive, onSubmit, result }) {
  const [v, setV] = useState({ password: '', code: '' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setV({ password: '', code: '' }); setErr(''); } }, [open]);
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setErr('');
    try { await onSubmit(v); } catch (x) { setErr(x.message); } finally { setBusy(false); }
  };
  return (
    <Dialog open={open} onClose={onClose} title={title} description={result ? undefined : description} size="sm">
      {result ?? (
        <form onSubmit={submit} className="space-y-4">
          {askPassword && <Field label="Password" required><Input type="password" autoComplete="current-password" value={v.password} onChange={(e) => setV({ ...v, password: e.target.value })} /></Field>}
          <Field label="Code from your app" required error={err} hint={askPassword ? 'A recovery code also works.' : undefined}>
            <Input autoComplete="one-time-code" value={v.code} onChange={(e) => setV({ ...v, code: e.target.value.slice(0, 20) })} placeholder="123456" />
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={onClose}>Cancel</Button>
            <Button type="submit" variant={destructive ? 'danger' : 'primary'} loading={busy} disabled={v.code.trim().length < 6 || (askPassword && !v.password)}>{submitLabel}</Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

/** Card with two-step verification status and actions. `base` is the auth path ('/auth' in both apps). */
export function TwoStepCard({ api, base = '/auth', onChange }) {
  const [st, setSt] = useState(null);
  const [dlg, setDlg] = useState(null);
  const [newCodes, setNewCodes] = useState(null);
  const load = useCallback(() => api.get(`${base}/mfa`).then(setSt), [api, base]);
  useEffect(() => { load(); }, [load]);
  const changed = () => { load(); onChange?.(); };
  if (!st) return <Skeleton className="h-40" />;
  return (
    <Card>
      <CardHeader title="Two-step verification" description="Ask for a code from your phone, as well as your password, when you sign in."
        actions={st.enabled ? <Badge tone="success" dot>On</Badge> : <Badge tone={st.required ? 'danger' : 'neutral'} dot>Off</Badge>} />
      <CardBody className="space-y-4">
        {st.enabled ? (
          <>
            <div className="flex items-start gap-3">
              <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-success-50 text-success-600"><ShieldCheck className="size-5" /></span>
              <div className="text-sm">
                <p className="font-medium text-ink-900">Your account is protected</p>
                <p className="text-ink-500">{st.recoveryCodesLeft} recovery code{st.recoveryCodesLeft === 1 ? '' : 's'} left.{st.recoveryCodesLeft <= 3 && ' Make new ones soon.'}</p>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" size="sm" onClick={() => setDlg('codes')}><KeyRound className="size-4" />New recovery codes</Button>
              {!st.required && <Button variant="ghost" size="sm" onClick={() => setDlg('off')}>Turn off</Button>}
            </div>
            {st.required && <p className="text-xs text-ink-500">Your company requires two-step verification for your account.</p>}
          </>
        ) : (
          <>
            <div className="flex items-start gap-3">
              <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-warning-50 text-warning-600"><ShieldAlert className="size-5" /></span>
              <p className="text-sm text-ink-700">{st.required ? 'Your company requires two-step verification. Turn it on to keep using the app.' : 'Anyone who learns your password can sign in. Turn this on to stop them.'}</p>
            </div>
            <Button onClick={() => setDlg('setup')}><Smartphone className="size-4" />Turn on</Button>
          </>
        )}
      </CardBody>
      <SetupDialog api={api} base={base} open={dlg === 'setup'} onClose={() => setDlg(null)} onEnabled={changed} />
      <CodeDialog open={dlg === 'codes'} onClose={() => { setDlg(null); setNewCodes(null); changed(); }} title="New recovery codes" description="Your old recovery codes will stop working." submitLabel="Make new codes"
        onSubmit={async ({ code }) => setNewCodes((await api.post(`${base}/mfa/recovery-codes`, { code })).recoveryCodes)}
        result={newCodes && <RecoveryCodes codes={newCodes} onDone={() => { setDlg(null); setNewCodes(null); changed(); }} />} />
      <CodeDialog open={dlg === 'off'} onClose={() => setDlg(null)} title="Turn off two-step verification" description="Your password alone will be enough to sign in." askPassword destructive submitLabel="Turn off"
        onSubmit={async (v) => { await api.post(`${base}/mfa/disable`, v); setDlg(null); changed(); }} />
    </Card>
  );
}

function PasswordCard({ api, base, onChanged }) {
  const [v, setV] = useState({ currentPassword: '', newPassword: '', confirm: '' });
  const [err, setErr] = useState({});
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    if (v.newPassword !== v.confirm) { setErr({ confirm: 'The passwords do not match' }); return; }
    setBusy(true); setErr({});
    try { await api.post(`${base}/password/change`, { currentPassword: v.currentPassword, newPassword: v.newPassword }); onChanged?.(); } catch (x) {
      const d = Object.fromEntries((x.details ?? []).map((i) => [i.path, i.message]));
      setErr(Object.keys(d).length ? d : { form: x.message });
    } finally { setBusy(false); }
  };
  return (
    <Card>
      <CardHeader title="Password" description="Changing it signs you out on every device." />
      <CardBody>
        <form onSubmit={submit} className="grid grid-cols-1 gap-4 sm:grid-cols-3 [&>*]:min-w-0">
          <Field label="Current password" required error={err.currentPassword ?? err.form}><Input type="password" autoComplete="current-password" value={v.currentPassword} onChange={(e) => setV({ ...v, currentPassword: e.target.value })} /></Field>
          <Field label="New password" required error={err.newPassword} hint="At least 10 characters, with upper-case, lower-case and a number"><Input type="password" autoComplete="new-password" value={v.newPassword} onChange={(e) => setV({ ...v, newPassword: e.target.value })} /></Field>
          <Field label="Repeat new password" required error={err.confirm}><Input type="password" autoComplete="new-password" value={v.confirm} onChange={(e) => setV({ ...v, confirm: e.target.value })} /></Field>
          <div className="sm:col-span-3"><Button type="submit" loading={busy} disabled={!v.currentPassword || !v.newPassword}>Change password</Button></div>
        </form>
      </CardBody>
    </Card>
  );
}

const device = (ua = '') => {
  if (/^\w+ connector$/.test(ua ?? '')) return ua; // an app connected through the HRMS connector
  const b = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /iPhone|iPad/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${b} on ${os}` : b;
};

function SessionsCard({ api, base, formatDate }) {
  const [rows, setRows] = useState(null);
  const load = useCallback(() => api.get(`${base}/sessions`).then(setRows), [api, base]);
  useEffect(() => { load(); }, [load]);
  const end = async (id) => { await api.del(`${base}/sessions/${id}`); load(); };
  return (
    <Card>
      <CardHeader title="Where you're signed in" description="Sign out of devices and connected apps you don't recognise." />
      {!rows ? <CardBody><Skeleton className="h-20" /></CardBody> : (
        <ul className="divide-y divide-line">
          {rows.map((s) => (
            <li key={s.familyId} className="flex items-center gap-3 px-5 py-3">
              <Laptop className="size-5 shrink-0 text-ink-400" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-ink-900">{device(s.userAgent)}{s.current && <Badge tone="success" className="ml-2">This device</Badge>}</p>
                <p className="truncate text-xs text-ink-500">Signed in {formatDate(s.createdAt)}{s.ip ? ` · ${s.ip}` : ''}</p>
              </div>
              {!s.current && <Button size="sm" variant="ghost" onClick={() => end(s.familyId)}><LogOut className="size-4" />Sign out</Button>}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/** Account security page body: two-step verification, password and (optionally) signed-in devices. */
export function AccountSecurity({ api, base = '/auth', sessions = true, formatDate = (d) => new Date(d).toLocaleString(), onPasswordChanged, onMfaChange }) {
  return (
    <div className="grid grid-cols-1 gap-4 [&>*]:min-w-0">
      <TwoStepCard api={api} base={base} onChange={onMfaChange} />
      <PasswordCard api={api} base={base} onChanged={onPasswordChanged} />
      {sessions && <SessionsCard api={api} base={base} formatDate={formatDate} />}
    </div>
  );
}

export const MfaEnabledIcon = ({ on }) => (on ? <CheckCircle2 className="size-4 text-success-600" aria-label="Two-step verification on" /> : null);
