import NepaliDateModule from 'nepali-date-converter';

/**
 * Consistent formatting helpers. NPR uses the South Asian digit grouping
 * (1,23,456.00) that Nepali users expect. Dates are stored and passed as ISO (AD);
 * they are shown in Bikram Sambat first, with the AD date in brackets:
 * "28 Mangsir 2083 (14 Dec 2026)".
 */
const NepaliDate = NepaliDateModule.default ?? NepaliDateModule;
const TZ = 'Asia/Kathmandu';
export const BS_MONTHS = ['Baisakh', 'Jestha', 'Asar', 'Shrawan', 'Bhadra', 'Asoj', 'Kartik', 'Mangsir', 'Poush', 'Magh', 'Falgun', 'Chaitra'];

/** Kathmandu business date 'YYYY-MM-DD' of a value (ISO instant, Date, or 'YYYY-MM-DD'). */
export function ymdOf(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value));
}
/** AD 'YYYY-MM-DD' -> { year, month (0-11), day } in Bikram Sambat. */
export function toBS(ymd) {
  const nd = new NepaliDate(new Date(`${ymdOf(ymd)}T06:00:00Z`));
  return { year: nd.getYear(), month: nd.getMonth(), day: nd.getDate() };
}
/** BS date (month 0-11) -> AD 'YYYY-MM-DD'. */
export function fromBS(year, month, day) {
  const d = new NepaliDate(year, month, day).toJsDate();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
/** AD date range covered by a BS month (month 0-11). */
export function bsMonthRange(year, month) {
  const start = fromBS(year, month, 1);
  const next = month === 11 ? fromBS(year + 1, 0, 1) : fromBS(year, month + 1, 1);
  const d = new Date(`${next}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - 1);
  return { start, end: d.toISOString().slice(0, 10) };
}
/** "28 Mangsir 2083" */
export function formatBS(value) {
  if (!value) return '—';
  try {
    const b = toBS(value);
    return `${b.day} ${BS_MONTHS[b.month]} ${b.year}`;
  } catch { // outside the BS range the converter supports (2000-2090 BS): show AD only
    return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${ymdOf(value)}T00:00:00Z`));
  }
}
/** "28 Mangsir 2083 (14 Dec 2026)", optionally with ", 11:00". */
export function formatBsAd(value, { withTime = false } = {}) {
  if (!value) return '—';
  const ad = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${ymdOf(value)}T00:00:00Z`));
  const time = withTime && !(typeof value === 'string' && value.length === 10)
    ? `, ${new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: TZ }).format(new Date(value))}` : '';
  const bs = formatBS(value);
  return `${bs === ad ? ad : `${bs} (${ad})`}${time}`;
}
export function formatNPR(amount, { decimals = 0, symbol = 'NPR' } = {}) {
  if (amount == null || Number.isNaN(Number(amount))) return '—';
  const n = new Intl.NumberFormat('en-IN', { minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(Number(amount));
  return symbol ? `${symbol} ${n}` : n;
}

export function formatDate(value) {
  return formatBsAd(value);
}
