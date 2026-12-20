import PDFDocument from 'pdfkit';
import { drawLetterhead } from './letters.js';
import { formatBsAd, formatBsAdTime } from './hr/calendar.js';

/**
 * One employee's performance for a period, on the company letterhead. Shows exactly the indicators the
 * Performance page shows (no extra judgement): score, tasks, daily reports, attendance, 8-week trend
 * and recent reviewer feedback.
 */
const INK = '#0f1729'; const GREY = '#64748b'; const LINE = '#e5e9f0';
const pct = (v) => (v == null ? '—' : `${v}%`);
const n1 = (v) => (v == null ? '—' : Number(v).toFixed(1));

export function renderPerformancePdf(out, { company, data: d, color, images = {}, generatedBy }) {
  const brand = /^#[0-9a-f]{6}$/i.test(color ?? '') ? color : '#1D4ED8';
  const e = d.employee ?? {};
  const doc = new PDFDocument({ size: 'A4', bufferPages: true, margins: { top: 50, bottom: 60, left: 56, right: 56 }, info: { Title: `Performance summary · ${e.name ?? ''}`, Author: company.legalName || company.name } });
  doc.pipe(out);
  const L = 56; const W = doc.page.width - 112;
  const y0 = drawLetterhead(doc, { company, color: brand, logo: images.logo, L, W });

  // Title and person
  doc.font('Helvetica-Bold').fontSize(15).fillColor(INK).text('Performance summary', L, y0 + 16);
  doc.font('Helvetica').fontSize(10).fillColor(GREY).text(`${formatBsAd(d.from)} to ${formatBsAd(d.to)}`, L, doc.y + 2);
  const py = doc.y + 12;
  doc.font('Helvetica-Bold').fontSize(12).fillColor(INK).text(e.name ?? 'Employee', L, py, { width: W - 150 });
  doc.font('Helvetica').fontSize(9.5).fillColor(GREY).text([e.employeeCode, e.designation, e.department].filter(Boolean).join('  ·  '), L, doc.y + 1, { width: W - 150 });

  // Score
  const sx = L + W - 130;
  doc.roundedRect(sx, py - 4, 130, 58, 6).fillColor('#f1f5fb').fill();
  if (d.score != null) {
    doc.font('Helvetica-Bold').fontSize(26).fillColor(brand).text(String(d.score), sx, py + 2, { width: 130, align: 'center' });
    doc.font('Helvetica').fontSize(8.5).fillColor(GREY).text('Score out of 100', sx, py + 34, { width: 130, align: 'center' });
  } else {
    doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text('No score yet', sx, py + 12, { width: 130, align: 'center' });
    doc.font('Helvetica').fontSize(8).fillColor(GREY).text('Needs 2 indicators with data', sx, py + 28, { width: 130, align: 'center' });
  }
  doc.y = Math.max(doc.y, py + 64);
  doc.font('Helvetica').fontSize(8).fillColor(GREY).text('The score weighs on-time task completion 35%, daily reports on days present 25%, average report rating 25% and punctuality 15%, using only the indicators that have data.', L, doc.y + 4, { width: W });

  // Indicators
  const t = d.tasks ?? {}; const r = d.reports ?? {}; const a = d.attendance ?? {};
  section(doc, 'Indicators', L, W, brand);
  const rows = [
    ['Tasks completed', `${t.completed ?? 0}${t.completed ? `, ${t.onTime ?? 0} on time` : ''}`], ['On-time completion', pct(t.onTimeRate)],
    ['Open tasks now', `${t.open ?? 0}${t.overdue ? `, ${t.overdue} overdue` : ''}${t.blocked ? `, ${t.blocked} blocked` : ''}`],
    ['Daily reports submitted', `${r.submitted ?? 0} of ${r.expected ?? 0} days present`], ['Report rate', pct(r.rate)],
    ['Average report rating', r.avgRating != null ? `${n1(r.avgRating)} / 5 from ${r.rated} review${r.rated === 1 ? '' : 's'}` : '—'], ['Hours reported', n1(r.hours)],
    ['Days present', `${a.present ?? 0}${a.late ? `, ${a.late} late` : ''}`], ['Punctuality', pct(a.punctuality)], ['Hours worked (attendance)', n1(a.workedHours)],
  ];
  twoColumnTable(doc, rows, L, W);

  // Trend
  if (d.trend?.length) {
    section(doc, 'Last 8 weeks', L, W, brand);
    const max = Math.max(1, ...d.trend.map((w) => w.completed));
    const cols = [[L, 180, 'Week starting'], [L + 190, 150, 'Tasks completed'], [L + 350, 60, 'Avg rating'], [L + 420, W - 420, 'Hours reported']];
    let y = doc.y;
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor(GREY);
    cols.forEach(([x, w, h]) => doc.text(h, x, y, { width: w }));
    y += 14;
    for (const w of d.trend) {
      doc.font('Helvetica').fontSize(9).fillColor(INK).text(formatBsAd(w.week), cols[0][0], y, { width: cols[0][1], lineBreak: false });
      const bw = Math.round((w.completed / max) * 100);
      if (bw) doc.rect(cols[1][0], y + 1, bw, 8).fillColor(brand).fill();
      doc.fillColor(INK).text(String(w.completed), cols[1][0] + bw + 6, y, { width: 30 });
      doc.text(w.rating != null ? n1(w.rating) : '—', cols[2][0], y, { width: cols[2][1] });
      doc.text(n1(w.hours), cols[3][0], y, { width: cols[3][1] });
      y += 15;
    }
    doc.y = y;
  }

  // Feedback
  section(doc, 'Recent feedback on daily reports', L, W, brand);
  if (!d.feedback?.length) doc.font('Helvetica').fontSize(9.5).fillColor(GREY).text('No reviewed reports yet.', L, doc.y, { width: W });
  for (const f of d.feedback ?? []) {
    if (doc.y > doc.page.height - 120) doc.addPage();
    const head = [formatBsAd(f.date), f.rating ? `${f.rating}/5` : null, f.reviewer ? `by ${f.reviewer}` : null, f.status === 'CHANGES_REQUESTED' ? 'changes requested' : null].filter(Boolean).join('  ·  ');
    doc.font('Helvetica-Bold').fontSize(9).fillColor(INK).text(head, L, doc.y, { width: W });
    if (f.feedback) doc.font('Helvetica').fontSize(9.5).fillColor(INK).text(f.feedback, L, doc.y + 1, { width: W, lineGap: 1.5 });
    doc.moveDown(0.6);
  }

  // Footer on every page
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    doc.page.margins.bottom = 0;
    const fy = doc.page.height - 44;
    doc.moveTo(L, fy - 6).lineTo(L + W, fy - 6).lineWidth(0.5).strokeColor(LINE).stroke();
    doc.font('Helvetica').fontSize(7.5).fillColor(GREY)
      .text(`Generated ${formatBsAdTime(new Date())}${generatedBy ? ` by ${generatedBy}` : ''} from Lishnu HRMS  ·  Page ${i - range.start + 1} of ${range.count}`, L, fy, { width: W, align: 'center', lineBreak: false });
  }
  doc.end();
}

function section(doc, title, L, W, brand) {
  if (doc.y > doc.page.height - 170) doc.addPage();
  doc.moveDown(1.1);
  doc.font('Helvetica-Bold').fontSize(11).fillColor(brand).text(title, L, doc.y, { width: W });
  const y = doc.y + 3;
  doc.moveTo(L, y).lineTo(L + W, y).lineWidth(0.5).strokeColor(LINE).stroke();
  doc.y = y + 7;
}

function twoColumnTable(doc, rows, L, W) {
  const half = Math.ceil(rows.length / 2);
  const colW = (W - 20) / 2;
  const top = doc.y;
  let bottom = top;
  [rows.slice(0, half), rows.slice(half)].forEach((col, ci) => {
    let y = top;
    const x = L + ci * (colW + 20);
    for (const [k, v] of col) {
      doc.font('Helvetica').fontSize(9).fillColor(GREY).text(k, x, y, { width: colW * 0.52 });
      doc.font('Helvetica-Bold').fontSize(9).fillColor(INK).text(v, x + colW * 0.52, y, { width: colW * 0.48 });
      y = Math.max(doc.y, y + 12) + 5;
    }
    bottom = Math.max(bottom, y);
  });
  doc.y = bottom;
}
