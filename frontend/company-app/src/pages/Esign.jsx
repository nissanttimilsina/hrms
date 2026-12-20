import { useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Download, Eraser, FileSignature, ImagePlus, Mail, ShieldCheck, Trash2, XCircle } from 'lucide-react';
import { Button, Card, CardBody, CardHeader, Field, Input, Skeleton, Textarea, Badge, EmptyState, cn, useToast } from '@hrms/shared-ui';
import { api, useAction, npr, dt } from '../lib.jsx';
import { label, useDownload } from './kit.jsx';

// =========================================================================== letterhead images (HR, in the letterhead dialog)
function useImageUrl(kind, fileId) {
  const [url, setUrl] = useState(null);
  useEffect(() => {
    if (!fileId) { setUrl(null); return undefined; }
    let gone = false; let made = null;
    api.raw(`/letters/settings/images/${kind}`, { raw: true }).then(async (res) => {
      if (!res.ok || gone) return;
      made = URL.createObjectURL(await res.blob());
      setUrl(made);
    }).catch(() => {});
    return () => { gone = true; if (made) URL.revokeObjectURL(made); };
  }, [kind, fileId]);
  return url;
}

function ImageSlot({ kind, title, hint, fileId }) {
  const qc = useQueryClient();
  const toast = useToast();
  const input = useRef(null);
  const [busy, setBusy] = useState(false);
  const url = useImageUrl(kind, fileId);
  const upload = async (file) => {
    if (!file) return;
    if (file.size > 1024 * 1024) { toast.error('Image too large', 'Use an image of 1 MB or less.'); return; }
    setBusy(true);
    try {
      const fd = new FormData(); fd.append('file', file);
      await api.post(`/letters/settings/images/${kind}`, fd);
      await qc.invalidateQueries({ queryKey: ['letterhead'] });
      toast.success(`${title} saved`);
    } catch (e) { toast.error('Upload failed', e.message); } finally { setBusy(false); if (input.current) input.current.value = ''; }
  };
  const remove = async () => {
    setBusy(true);
    try { await api.del(`/letters/settings/images/${kind}`); await qc.invalidateQueries({ queryKey: ['letterhead'] }); toast.success(`${title} removed`); } catch (e) { toast.error('Could not remove', e.message); } finally { setBusy(false); }
  };
  return (
    <div className="rounded-lg border border-line p-3">
      <p className="text-sm font-medium text-ink-900">{title}</p>
      <p className="mb-2 text-xs text-ink-500">{hint}</p>
      <div className={cn('grid h-20 place-items-center rounded-md border border-dashed border-line-strong bg-canvas', url && 'bg-white')}>
        {url ? <img src={url} alt={title} className="max-h-16 max-w-[90%] object-contain" /> : <span className="text-xs text-ink-400">{fileId ? 'Loading…' : 'None yet'}</span>}
      </div>
      <input ref={input} type="file" accept="image/png,image/jpeg" className="hidden" onChange={(e) => upload(e.target.files?.[0])} />
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" loading={busy} onClick={() => input.current?.click()}><ImagePlus className="size-4" />{fileId ? 'Replace' : 'Upload'}</Button>
        {fileId && <Button size="sm" variant="ghost" disabled={busy} onClick={remove}><Trash2 className="size-4" />Remove</Button>}
      </div>
    </div>
  );
}

export function LetterheadImages({ head }) {
  return (
    <div className="grid grid-cols-1 gap-3 sm:col-span-2 sm:grid-cols-2 [&>*]:min-w-0">
      <ImageSlot kind="logo" title="Logo" hint="Top right of letters, offer letters and reports. PNG or JPEG, up to 1 MB." fileId={head?.logoFileId} />
      <ImageSlot kind="signature" title="Signature" hint="Printed above the signatory's name. A scan on a white or clear background works best." fileId={head?.signatureFileId} />
    </div>
  );
}

// =========================================================================== offer e-signature (HR, on the candidate page)
export function OfferEsign({ c, canSend, invalidate }) {
  const o = c.offer;
  const e = o.esign;
  const send = useAction(() => api.post(`/recruitment/candidates/${c.id}/offer/esign`, {}), { success: `Sent to ${c.email}`, invalidate });
  if (o.status === 'ACCEPTED' && e?.signedAt) {
    return (
      <div className="rounded-lg bg-success-50 p-3 text-sm">
        <p className="flex items-center gap-2 font-medium text-success-700"><ShieldCheck className="size-4" />Signed electronically</p>
        {e.signature ? <img src={e.signature} alt={`Signature of ${e.signedName}`} className="my-2 max-h-14 rounded bg-white p-1" /> : <p className="my-1 font-serif text-xl italic text-ink-900">{e.signedName}</p>}
        <p className="text-xs text-ink-700">By {e.signedName} on {dt(e.signedAt, true)}{e.ip ? ` from ${e.ip}` : ''}. The offer letter PDF now shows the signature and its record.</p>
      </div>
    );
  }
  if (o.status === 'DECLINED' && e?.declinedAt) {
    return <div className="rounded-lg bg-danger-50 p-3 text-sm text-danger-700"><p className="flex items-center gap-2 font-medium"><XCircle className="size-4" />Declined through the signing link on {dt(e.declinedAt, true)}</p>{o.responseNote && <p className="mt-1 text-ink-700">“{o.responseNote}”</p>}</div>;
  }
  if (o.status !== 'SENT' || !canSend || c.stage !== 'OFFER') return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line p-3">
      <p className="text-xs text-ink-500">{e?.requestedAt ? `Signing link emailed to ${e.sentTo} on ${dt(e.requestedAt, true)}. Sending again replaces the old link.` : 'Email the candidate a private link to read and sign the offer online.'}</p>
      <Button size="sm" variant={e?.requestedAt ? 'ghost' : 'primary'} loading={send.isPending} onClick={() => send.mutate()}><Mail className="size-4" />{e?.requestedAt ? 'Send again' : 'Email for e-signature'}</Button>
    </div>
  );
}

// =========================================================================== public signing page (candidate, no sign-in)
function SignaturePad({ onChange }) {
  const ref = useRef(null);
  const drawing = useRef(false);
  const dirty = useRef(false);
  useEffect(() => {
    const cv = ref.current;
    const ratio = window.devicePixelRatio || 1;
    cv.width = cv.offsetWidth * ratio; cv.height = cv.offsetHeight * ratio;
    const ctx = cv.getContext('2d');
    ctx.scale(ratio, ratio); ctx.lineWidth = 2.2; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#0f1729';
  }, []);
  const pos = (ev) => { const r = ref.current.getBoundingClientRect(); return [ev.clientX - r.left, ev.clientY - r.top]; };
  const down = (ev) => { ev.preventDefault(); ref.current.setPointerCapture(ev.pointerId); drawing.current = true; const ctx = ref.current.getContext('2d'); ctx.beginPath(); ctx.moveTo(...pos(ev)); };
  const move = (ev) => { if (!drawing.current) return; const ctx = ref.current.getContext('2d'); ctx.lineTo(...pos(ev)); ctx.stroke(); dirty.current = true; };
  const up = () => { if (!drawing.current) return; drawing.current = false; if (dirty.current) onChange(ref.current.toDataURL('image/png')); };
  const clear = () => { const cv = ref.current; cv.getContext('2d').clearRect(0, 0, cv.width, cv.height); dirty.current = false; onChange(null); };
  return (
    <div>
      <canvas ref={ref} aria-label="Draw your signature" className="h-32 w-full touch-none rounded-lg border border-line-strong bg-white" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerLeave={up} />
      <button type="button" onClick={clear} className="mt-1 inline-flex items-center gap-1 text-xs text-ink-500 hover:text-ink-900"><Eraser className="size-3.5" />Clear</button>
    </div>
  );
}

export function OfferSign() {
  const { token } = useParams();
  const download = useDownload();
  const { data, isPending, error, refetch } = useQuery({ queryKey: ['offer-sign', token], queryFn: () => api.get(`/offer-sign/${token}`, { auth: false }), retry: false });
  const [name, setName] = useState('');
  const [agree, setAgree] = useState(false);
  const [sig, setSig] = useState(null);
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState('');
  const accept = useAction(() => api.post(`/offer-sign/${token}/accept`, { fullName: name, agree: true, signature: sig }, { auth: false }), { success: 'Thank you. Your acceptance is recorded.', onDone: () => refetch() });
  const decline = useAction(() => api.post(`/offer-sign/${token}/decline`, { reason: reason.trim() || undefined }, { auth: false }), { success: 'Your answer is recorded.', onDone: () => refetch() });
  const fe = accept.error?.fieldErrors ?? {};
  if (isPending) return <div className="mx-auto max-w-2xl px-4 py-10"><Skeleton className="h-96" /></div>;
  if (error) return <div className="mx-auto max-w-lg px-4 py-12"><Card><EmptyState icon={<FileSignature className="size-5" />} title="This link does not work" description="It may have been replaced by a newer link. Please use the latest email from the company, or contact them." /></Card></div>;
  const o = data.offer;
  const open = data.status === 'SENT' && !data.expired && !data.withdrawn;
  const rows = [['Position', o.designation], ['Employment type', label(o.employmentType)], ['Gross monthly salary', npr(o.salary)], ['Joining date', dt(o.joiningDate)], ...(o.probationMonths ? [['Probation', `${o.probationMonths} month${o.probationMonths === 1 ? '' : 's'}`]] : []), ...(o.location ? [['Location', o.location]] : []), ['Answer by', dt(o.expiresOn)]];
  return (
    <div className="mx-auto max-w-2xl px-4 py-8 sm:py-12">
      <p className="text-sm font-medium text-brand-700">{data.company}</p>
      <h1 className="mt-1 text-2xl font-semibold text-ink-900">Offer of employment</h1>
      <p className="mt-1 text-sm text-ink-500">For {data.candidate.name} · Ref {o.reference}</p>
      <Card className="mt-5">
        <CardHeader title={`Dear ${data.candidate.firstName},`} description={`${data.company} is pleased to offer you this position. Please read the full letter before you answer.`}
          actions={<Button size="sm" variant="secondary" onClick={() => download(`/offer-sign/${token}/pdf`, `offer-letter-${o.reference.replace(/[^\w-]+/g, '-')}.pdf`)}><Download className="size-4" />Offer letter (PDF)</Button>} />
        <CardBody>
          <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
            {rows.map(([k, v]) => <div key={k}><dt className="text-ink-500">{k}</dt><dd className="font-medium text-ink-900">{v}</dd></div>)}
          </dl>
          {o.terms && <p className="mt-4 whitespace-pre-wrap rounded-lg bg-canvas p-3 text-sm text-ink-700">{o.terms}</p>}
        </CardBody>
      </Card>

      {data.status === 'ACCEPTED' && (
        <Card className="mt-4"><CardBody className="flex gap-3">
          <CheckCircle2 className="size-6 shrink-0 text-success-600" />
          <div><p className="font-semibold text-ink-900">You accepted this offer</p><p className="mt-1 text-sm text-ink-500">Signed by {data.signedName} on {dt(data.signedAt, true)}. Download the letter above for your records. {data.company} will contact you about your first day.</p></div>
        </CardBody></Card>
      )}
      {data.status === 'DECLINED' && <Card className="mt-4"><CardBody className="text-sm text-ink-700">You declined this offer. Thank you for letting {data.company} know.</CardBody></Card>}
      {data.status === 'SENT' && !open && <Card className="mt-4"><CardBody className="text-sm text-ink-700">{data.expired ? `This offer expired on ${dt(o.expiresOn)}.` : 'This offer is no longer open.'} Please contact {data.company}.</CardBody></Card>}

      {open && !declining && (
        <Card className="mt-4">
          <CardHeader title="Accept and sign" description="Your name, the date and time, your IP address and browser are recorded with your acceptance and printed on the letter." />
          <CardBody className="space-y-4">
            <Field label="Type your full name" required hint={`Exactly as on the offer: ${data.candidate.name}`} error={fe.fullName}>
              <Input value={name} autoComplete="name" onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field label="Draw your signature (optional)" hint="Use your finger or mouse. If you skip this, your typed name is your signature.">
              <SignaturePad onChange={setSig} />
            </Field>
            <label className="flex items-start gap-2 text-sm text-ink-700">
              <input type="checkbox" className="mt-0.5 size-4 accent-brand-600" checked={agree} onChange={(e) => setAgree(e.target.checked)} />
              <span>I have read the offer letter and I accept this offer of employment with {data.company} on these terms.</span>
            </label>
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-between">
              <Button variant="ghost" onClick={() => setDeclining(true)}>Decline the offer</Button>
              <Button loading={accept.isPending} disabled={!agree || name.trim().length < 2} onClick={() => accept.mutate()}><FileSignature className="size-4" />Accept and sign</Button>
            </div>
          </CardBody>
        </Card>
      )}
      {open && declining && (
        <Card className="mt-4">
          <CardHeader title="Decline the offer" description={`${data.company} will be told. You can add a short reason if you like.`} />
          <CardBody className="space-y-4">
            <Field label="Reason (optional)"><Textarea rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-between">
              <Button variant="ghost" onClick={() => setDeclining(false)}>Back</Button>
              <Button variant="danger" loading={decline.isPending} onClick={() => decline.mutate()}>Decline the offer</Button>
            </div>
          </CardBody>
        </Card>
      )}
      <p className="mt-6 flex items-center justify-center gap-1.5 text-xs text-ink-400"><Badge tone="neutral">Private link</Badge>Do not forward this page. It is meant only for you.</p>
    </div>
  );
}
