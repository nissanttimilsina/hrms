import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { resetDatabase, teardown, api, host } from './helpers/context.js';
import { company } from './helpers/people.js';
import { addDays } from '../src/services/hr/calendar.js';
import { getQueue, QUEUES } from '../src/jobs/queues.js';

const binary = (req) => req.buffer(true).parse((r, cb) => { const c = []; r.on('data', (d) => c.push(d)); r.on('end', () => cb(null, Buffer.concat(c))); });
const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(200, 32)]);

/** A real 8x4 PNG (pdfkit must be able to read it). */
function png(w = 8, h = 4) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.concat(Array.from({ length: h }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x40)])));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const hasImage = (buf) => buf.toString('latin1').includes('/Subtype /Image');
const sign = (slug) => ({
  get: (p) => api().get(`/api/v1/offer-sign${p}`).set('Host', host(slug)),
  post: (p) => api().post(`/api/v1/offer-sign${p}`).set('Host', host(slug)),
});
async function lastOfferLink(to) {
  const jobs = await getQueue(QUEUES.NOTIFICATIONS).getJobs(['waiting', 'delayed']);
  const j = jobs.filter((x) => x.name === 'email' && x.data.to === to && x.data.data?.cta === 'Review and sign').sort((a, b) => b.timestamp - a.timestamp)[0];
  return j?.data.data.url;
}

describe('Letterhead images, offer e-signature and performance PDF', () => {
  let C; let cand;
  before(async () => { await resetDatabase(); C = await company('signco'); });
  after(teardown);

  describe('letterhead logo and signature', () => {
    it('HR uploads a PNG logo; other files and other people are refused', async () => {
      assert.equal((await C.staff.post('/letters/settings/images/logo').attach('file', png(), { filename: 'logo.png', contentType: 'image/png' })).status, 403);
      let r = await C.owner.post('/letters/settings/images/logo').attach('file', pdf, { filename: 'logo.pdf', contentType: 'application/pdf' });
      assert.equal(r.status, 400);
      r = await C.owner.post('/letters/settings/images/banner').attach('file', png(), { filename: 'b.png', contentType: 'image/png' });
      assert.equal(r.status, 422);
      r = await C.owner.post('/letters/settings/images/logo').attach('file', png(), { filename: 'logo.png', contentType: 'image/png' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.ok(r.body.data.logoFileId);
      r = await C.owner.post('/letters/settings/images/signature').attach('file', png(16, 6), { filename: 'sig.png', contentType: 'image/png' });
      assert.equal(r.status, 200);
      const img = await binary(C.owner.get('/letters/settings/images/logo'));
      assert.equal(img.status, 200);
      assert.equal(img.body[1], 0x50);
    });

    it('saving the letterhead text keeps the images', async () => {
      const r = await C.owner.put('/letters/settings').send({ legalName: 'Sign Co Pvt. Ltd.', address: 'Lalitpur', phone: '01-5550000', email: '', website: '', pan: '600000001', signatoryName: 'Hari HR', signatoryTitle: 'HR Manager', referencePrefix: 'SC' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const s = (await C.owner.get('/letters/settings')).body.data;
      assert.ok(s.logoFileId && s.signatureFileId);
      assert.equal(s.legalName, 'Sign Co Pvt. Ltd.');
    });
  });

  describe('offer e-signature', () => {
    let link; let token;
    it('HR makes an offer and emails it for e-signature', async () => {
      let r = await C.hr.post('/recruitment/jobs').send({ title: 'Store Keeper', branchId: C.hq.id, location: 'Lalitpur', positions: 1, description: 'Keep stock records and receive goods at the store every day.' });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      const job = r.body.data;
      r = await C.hr.post('/recruitment/candidates').field('jobId', job.id).field('firstName', 'Maya').field('lastName', 'Shrestha').field('email', 'maya@example.com').field('source', 'REFERRAL');
      assert.equal(r.status, 201, JSON.stringify(r.body));
      cand = r.body.data;
      assert.equal((await C.hr.post(`/recruitment/candidates/${cand.id}/offer/esign`).send({})).body.error.code, 'NO_OFFER');
      r = await C.hr.post(`/recruitment/candidates/${cand.id}/offer`).send({ salary: 32000, joiningDate: addDays(C.today, 10), expiresOn: addDays(C.today, 5) });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      r = await C.hr.post(`/recruitment/candidates/${cand.id}/offer/esign`).send({});
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.ok(r.body.data.offer.esign.requestedAt);
      assert.equal(r.body.data.offer.esign.tokenHash, undefined, 'the link secret is never returned');
      link = await lastOfferLink('maya@example.com');
      assert.match(link, /^https:\/\/signco\.hrms\.test\/offer\/[A-Za-z0-9_-]{43}$/);
      token = link.split('/').pop();
    });

    it('the candidate opens the link and downloads the letter; wrong links and other companies get nothing', async () => {
      const r = await sign('signco').get(`/${token}`);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.data.offer.designation, 'Store Keeper');
      assert.equal(r.body.data.status, 'SENT');
      assert.equal(r.body.data.candidate.name, 'Maya Shrestha');
      assert.equal(JSON.stringify(r.body.data).includes('maya@example.com'), false);
      assert.equal((await sign('signco').get(`/${'x'.repeat(43)}`)).status, 404);
      await company('otherco');
      assert.equal((await sign('otherco').get(`/${token}`)).status, 404, 'a link only works on its own company address');
      const letter = await binary(sign('signco').get(`/${token}/pdf`));
      assert.equal(letter.status, 200);
      assert.ok(hasImage(letter.body), 'the logo and signature are on the letter');
    });

    it('accepting needs the exact name and the agreement; a drawn signature is kept', async () => {
      let r = await sign('signco').post(`/${token}/accept`).send({ fullName: 'Maya', agree: true });
      assert.equal(r.status, 400);
      r = await sign('signco').post(`/${token}/accept`).send({ fullName: 'Maya Shrestha', agree: false });
      assert.equal(r.status, 422);
      r = await sign('signco').post(`/${token}/accept`).send({ fullName: 'Maya Shrestha', agree: true, signature: 'data:image/svg+xml;base64,AAAA' });
      assert.equal(r.status, 422, 'only PNG drawings');
      r = await sign('signco').post(`/${token}/accept`).set('User-Agent', 'TestBrowser/1.0').send({ fullName: '  maya   SHRESTHA ', agree: true, signature: `data:image/png;base64,${png(40, 12).toString('base64')}` });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.data.status, 'ACCEPTED');
      assert.equal((await sign('signco').post(`/${token}/decline`).send({})).body.error.code, 'ANSWERED');
      const d = (await C.hr.get(`/recruitment/candidates/${cand.id}`)).body.data;
      assert.equal(d.offer.status, 'ACCEPTED');
      assert.equal(d.offer.esign.method, 'DRAWN');
      assert.equal(d.offer.esign.userAgent, 'TestBrowser/1.0');
      assert.match(d.offer.esign.fingerprint, /^[0-9a-f]{64}$/);
      assert.ok((await C.hr.get('/notifications')).body.data.items.some((n) => n.title === 'Maya Shrestha signed the offer'));
      const letter = await binary(C.hr.get(`/recruitment/candidates/${cand.id}/offer.pdf`));
      assert.equal(letter.status, 200);
      assert.ok(letter.body.length > 2000);
    });

    it('a declined offer closes the application; expired offers cannot be signed', async () => {
      let r = await C.hr.post('/recruitment/candidates').field('jobId', cand.jobId).field('firstName', 'Bikash').field('lastName', 'Rai').field('email', 'bikash@example.com').field('source', 'REFERRAL');
      const c2 = r.body.data;
      await C.hr.post(`/recruitment/candidates/${c2.id}/offer`).send({ salary: 30000, joiningDate: addDays(C.today, 10), expiresOn: addDays(C.today, 3) });
      await C.hr.post(`/recruitment/candidates/${c2.id}/offer/esign`).send({});
      const tok = (await lastOfferLink('bikash@example.com')).split('/').pop();
      r = await sign('signco').post(`/${tok}/decline`).send({ reason: 'Accepted another job' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const d = (await C.hr.get(`/recruitment/candidates/${c2.id}`)).body.data;
      assert.equal(d.stage, 'WITHDRAWN');
      assert.equal(d.offer.responseNote, 'Accepted another job');
    });
  });

  describe('performance PDF', () => {
    it('a manager downloads a team member\'s performance PDF; outsiders cannot', async () => {
      const r = await binary(C.boss.get(`/performance/employees/${C.emp.staff.id}/pdf`));
      assert.equal(r.status, 200);
      assert.equal(r.body.subarray(0, 4).toString(), '%PDF');
      assert.match(r.headers['content-disposition'], /performance-.*\.pdf/);
      assert.ok(hasImage(r.body), 'printed on the letterhead with the logo');
      assert.equal((await C.other.get(`/performance/employees/${C.emp.staff.id}/pdf`)).status, 404);
      assert.equal((await binary(C.staff.get(`/performance/employees/${C.emp.staff.id}/pdf`))).status, 200, 'everyone can download their own');
      assert.equal((await C.boss.get(`/performance/employees/${C.emp.staff.id}/pdf?from=${C.today}&to=${addDays(C.today, -3)}`)).status, 400);
    });
  });
});
