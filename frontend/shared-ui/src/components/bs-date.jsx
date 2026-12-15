import { forwardRef, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '../cn.js';
import { BS_MONTHS, toBS, fromBS, bsMonthRange, ymdOf } from '../format.js';

/**
 * Bikram Sambat date picker. The value stays an AD 'YYYY-MM-DD' string (what the API stores); people see and
 * pick Nepali dates, with the AD date shown alongside. Drop-in for <input type="date">: same value/onChange
 * (onChange receives { target: { value } }), min, max, disabled, required, id and aria props.
 */
const MIN_BS = 2000; const MAX_BS = 2090; // range the converter supports
const WEEK = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const AD = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const AD_LONG = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const adDay = (ymd) => Number(ymd.slice(8, 10));
const addDaysYmd = (ymd, n) => { const d = new Date(`${ymd}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const safeBS = (ymd) => { try { return toBS(ymd); } catch { return null; } };
const todayYmd = () => ymdOf(new Date());

function monthGrid(year, month) {
  const { start, end } = bsMonthRange(year, month);
  const lead = new Date(`${start}T00:00:00Z`).getUTCDay();
  const days = Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000) + 1;
  return { start, lead, days: [...Array(days)].map((_, i) => addDaysYmd(start, i)) };
}

export const BsDateInput = forwardRef(function BsDateInput({ value, onChange, min, max, disabled, required, invalid, className, id, placeholder = 'Pick a date', ...rest }, ref) {
  const valid = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : '';
  const bs = valid ? safeBS(valid) : null;
  const [open, setOpen] = useState(false);
  const triggerRef = useRef(null);
  const label = bs ? `${bs.day} ${BS_MONTHS[bs.month]} ${bs.year}` : valid ? AD.format(new Date(`${valid}T00:00:00Z`)) : '';
  const set = (v) => onChange?.({ target: { value: v } });
  return (
    <>
      <button
        type="button" ref={(el) => { triggerRef.current = el; if (typeof ref === 'function') ref(el); else if (ref) ref.current = el; }}
        id={id} disabled={disabled} aria-haspopup="dialog" aria-expanded={open} aria-required={required || undefined}
        aria-invalid={rest['aria-invalid']} aria-describedby={rest['aria-describedby']} aria-label={rest['aria-label']}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => { if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); } }}
        className={cn('flex h-10 w-full min-w-0 items-center gap-2 rounded-md border bg-surface px-3 text-left text-sm transition-colors',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/30 disabled:cursor-not-allowed disabled:bg-subtle disabled:text-ink-500',
          invalid ? 'border-danger-600' : 'border-line-strong focus-visible:border-brand-500', className)}
      >
        <svg aria-hidden="true" viewBox="0 0 20 20" className="size-4 shrink-0 text-ink-400" fill="none" stroke="currentColor" strokeWidth="1.6"><rect x="3" y="4.5" width="14" height="12.5" rx="2" /><path d="M3 8.5h14M7 2.5v3.5M13 2.5v3.5" /></svg>
        {valid
          ? <span className="min-w-0 truncate"><span className="text-ink-900">{label}</span>{bs && <span className="ml-1.5 text-ink-500">({AD.format(new Date(`${valid}T00:00:00Z`))})</span>}</span>
          : <span className="truncate text-ink-400">{placeholder}</span>}
      </button>
      {open && <Calendar anchor={triggerRef} value={valid} min={min} max={max} required={required}
        onPick={(v) => { set(v); setOpen(false); triggerRef.current?.focus(); }}
        onClose={() => { setOpen(false); triggerRef.current?.focus(); }} />}
    </>
  );
});

function Calendar({ anchor, value, min, max, required, onPick, onClose }) {
  const today = todayYmd();
  const startYmd = value || (max && max < today ? max : min && min > today ? min : today);
  const startBs = safeBS(startYmd) ?? safeBS(today);
  const [view, setView] = useState({ year: startBs.year, month: startBs.month });
  const [focus, setFocus] = useState(startYmd);
  const [pos, setPos] = useState(null);
  const panel = useRef(null);
  const titleId = useId();
  const grid = useMemo(() => monthGrid(view.year, view.month), [view.year, view.month]);
  const allowed = (d) => (!min || d >= min) && (!max || d <= max);

  // Position under (or above) the trigger, in the viewport, so dialogs with scrolling bodies cannot clip it.
  useLayoutEffect(() => {
    const place = () => {
      const r = anchor.current?.getBoundingClientRect(); if (!r) return;
      const w = Math.min(320, window.innerWidth - 16); const h = panel.current?.offsetHeight ?? 360;
      const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
      const below = r.bottom + 6 + h <= window.innerHeight || r.top < h + 6;
      setPos({ left, top: below ? r.bottom + 6 : r.top - h - 6, width: w });
    };
    place();
    window.addEventListener('resize', place); window.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); };
  }, [anchor]);

  useEffect(() => {
    const down = (e) => { if (!panel.current?.contains(e.target) && !anchor.current?.contains(e.target)) onClose(); };
    document.addEventListener('mousedown', down);
    return () => document.removeEventListener('mousedown', down);
  }, [anchor, onClose]);

  // Keep keyboard focus on the focused day, and the view on its month.
  useEffect(() => {
    const b = safeBS(focus); if (!b) return;
    if (b.year !== view.year || b.month !== view.month) setView({ year: b.year, month: b.month });
  }, [focus]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { panel.current?.querySelector(`[data-day="${focus}"]`)?.focus({ preventScroll: true }); }, [focus, grid, pos]);

  const shiftMonth = (n) => {
    let m = view.month + n; let y = view.year;
    while (m < 0) { m += 12; y -= 1; } while (m > 11) { m -= 12; y += 1; }
    if (y < MIN_BS || y > MAX_BS) return;
    setView({ year: y, month: m });
    const b = safeBS(focus); const last = monthGrid(y, m).days.length;
    setFocus(fromBS(y, m, Math.min(b?.day ?? 1, last)));
  };
  const onKey = (e) => {
    const moves = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); return; }
    if (e.key in moves && e.target.dataset.day) { e.preventDefault(); setFocus(addDaysYmd(focus, moves[e.key])); return; }
    if (e.key === 'PageUp') { e.preventDefault(); shiftMonth(e.shiftKey ? -12 : -1); }
    if (e.key === 'PageDown') { e.preventDefault(); shiftMonth(e.shiftKey ? 12 : 1); }
    if (e.key === 'Home' && e.target.dataset.day) { e.preventDefault(); setFocus(grid.days[0]); }
    if (e.key === 'End' && e.target.dataset.day) { e.preventDefault(); setFocus(grid.days.at(-1)); }
  };
  const years = []; for (let y = MAX_BS; y >= MIN_BS; y -= 1) years.push(y);
  const select = 'h-8 rounded-md border border-line-strong bg-surface px-1.5 text-sm text-ink-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/30';
  const navBtn = 'grid size-8 place-items-center rounded-md text-ink-700 hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/30';

  return createPortal(
    <div ref={panel} role="dialog" aria-modal="false" aria-labelledby={titleId} onKeyDown={onKey}
      style={pos ? { position: 'fixed', left: pos.left, top: pos.top, width: pos.width } : { position: 'fixed', visibility: 'hidden' }}
      className="z-[60] rounded-lg border border-line-strong bg-surface p-3 shadow-lg">
      <p id={titleId} className="sr-only">Choose a date (Bikram Sambat)</p>
      <div className="mb-2 flex items-center gap-1">
        <button type="button" className={navBtn} aria-label="Previous month" onClick={() => shiftMonth(-1)}>
          <svg aria-hidden="true" viewBox="0 0 20 20" className="size-4" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12.5 15l-5-5 5-5" /></svg>
        </button>
        <select aria-label="Month" className={cn(select, 'min-w-0 flex-1')} value={view.month} onChange={(e) => { const m = Number(e.target.value); setView({ ...view, month: m }); setFocus(fromBS(view.year, m, 1)); }}>
          {BS_MONTHS.map((m, i) => <option key={m} value={i}>{m}</option>)}
        </select>
        <select aria-label="Year" className={select} value={view.year} onChange={(e) => { const y = Number(e.target.value); setView({ ...view, year: y }); setFocus(fromBS(y, view.month, 1)); }}>
          {years.map((y) => <option key={y} value={y}>{y}</option>)}
        </select>
        <button type="button" className={navBtn} aria-label="Next month" onClick={() => shiftMonth(1)}>
          <svg aria-hidden="true" viewBox="0 0 20 20" className="size-4" fill="none" stroke="currentColor" strokeWidth="2"><path d="M7.5 5l5 5-5 5" /></svg>
        </button>
      </div>
      <p className="mb-1.5 text-center text-xs text-ink-500">{AD.format(new Date(`${grid.days[0]}T00:00:00Z`)).replace(/^\d+ /, '')}{grid.days[0].slice(5, 7) !== grid.days.at(-1).slice(5, 7) ? ` – ${AD.format(new Date(`${grid.days.at(-1)}T00:00:00Z`)).replace(/^\d+ /, '')}` : ''}</p>
      <div role="grid" aria-labelledby={titleId} className="grid grid-cols-7 gap-0.5">
        {WEEK.map((w) => <div key={w} role="columnheader" className={cn('pb-1 text-center text-[11px] font-medium', w === 'Sat' ? 'text-danger-600' : 'text-ink-500')}>{w}</div>)}
        {[...Array(grid.lead)].map((_, i) => <div key={`x${i}`} />)}
        {grid.days.map((d, i) => {
          const ok = allowed(d); const sel = d === value; const isToday = d === today; const sat = new Date(`${d}T00:00:00Z`).getUTCDay() === 6;
          return (
            <button key={d} type="button" role="gridcell" data-day={d} tabIndex={d === focus ? 0 : -1} disabled={!ok}
              aria-selected={sel} aria-current={isToday ? 'date' : undefined}
              aria-label={`${i + 1} ${BS_MONTHS[view.month]} ${view.year}, ${AD_LONG.format(new Date(`${d}T00:00:00Z`))}`}
              onClick={() => onPick(d)}
              className={cn('flex h-10 flex-col items-center justify-center rounded-md text-sm leading-none transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500',
                sel ? 'bg-brand-600 font-semibold text-white' : isToday ? 'bg-brand-50 font-semibold text-brand-700' : ok ? (sat ? 'text-danger-600 hover:bg-subtle' : 'text-ink-900 hover:bg-subtle') : 'cursor-not-allowed text-ink-400 opacity-40')}>
              <span>{i + 1}</span>
              <span className={cn('mt-0.5 text-[10px]', sel ? 'text-white/80' : 'text-ink-400')}>{adDay(d)}</span>
            </button>
          );
        })}
      </div>
      <div className="mt-2 flex items-center justify-between border-t border-line pt-2">
        <button type="button" className="rounded-md px-2 py-1 text-sm font-medium text-brand-700 hover:bg-brand-50 disabled:text-ink-400" disabled={!allowed(today)} onClick={() => onPick(today)}>Today</button>
        <span className="text-xs text-ink-500">Small numbers: AD date</span>
        {!required && value ? <button type="button" className="rounded-md px-2 py-1 text-sm text-ink-700 hover:bg-subtle" onClick={() => onPick('')}>Clear</button> : <span />}
      </div>
    </div>,
    document.body,
  );
}
