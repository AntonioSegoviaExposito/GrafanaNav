export const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const pad = (n, width = 2) => String(n).padStart(width, '0');
export const nsToMs = (ns) => Number(BigInt(ns) / 1_000_000n);

export function stamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

// ---- Time: now, now-<n><unit>, short dates (YYYY-MM-DD or DD/MM/YYYY), ISO dates and epoch s/ms/ns, as Loki nanoseconds.

const UNIT_S = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };

function localDateMs(y, m, d, endOfDay, h = 0, min = 0, s = 0, hasTime = false) {
  const dt = endOfDay && !hasTime
    ? new Date(y, m - 1, d, 23, 59, 59, 999)
    : new Date(y, m - 1, d, h, min, s, 0);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d ? dt.getTime() : NaN;
}

const BAD_TIME = (value) => new Error(`bad time "${value}": use now, now-15m (units s m h d w), a date such as 2026-02-11 or 11/02/2026, an ISO timestamp such as 2026-01-31T10:00:00Z (without zone = local time), or epoch seconds, milliseconds or nanoseconds.`);

export function toNs(value, { endOfDay = false, now = Date.now() } = {}) {
  const v = String(value).trim();
  const rel = /^now(?:-(\d+)([smhdw]))?$/.exec(v);
  if (rel) return BigInt(now - (rel[1] ? Number(rel[1]) * UNIT_S[rel[2]] * 1000 : 0)) * 1_000_000n;
  if (/^\d+$/.test(v)) {
    if (v.length > 16) return BigInt(v);
    return BigInt(v) * (v.length > 11 ? 1_000_000n : 1_000_000_000n);
  }
  const isoDay = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(v);
  if (isoDay) {
    const ms = localDateMs(Number(isoDay[1]), Number(isoDay[2]), Number(isoDay[3]), endOfDay);
    if (Number.isNaN(ms)) throw BAD_TIME(value);
    return BigInt(ms) * 1_000_000n;
  }
  const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(v);
  if (dmy) {
    const ms = localDateMs(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]), endOfDay, Number(dmy[4] ?? 0), Number(dmy[5] ?? 0), Number(dmy[6] ?? 0), Boolean(dmy[4]));
    if (Number.isNaN(ms)) throw BAD_TIME(value);
    return BigInt(ms) * 1_000_000n;
  }
  const ms = Date.parse(v);
  if (Number.isNaN(ms)) throw BAD_TIME(value);
  return BigInt(ms) * 1_000_000n;
}

export function timeRange(from, to, now = Date.now()) {
  const start = toNs(from, { now });
  const end = toNs(to, { now, endOfDay: true });
  if (start >= end) throw new Error('`from` must be earlier than `to`.');
  return { start, end };
}

export function stepMs(step) {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d|w)?$/.exec(step);
  if (!match) return undefined;
  return Number(match[1]) * { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 }[match[2] ?? 's'];
}

// Focus is a second, clipped viewing window. It never changes the query range.
export function focusRange({ start, end }, focus, now) {
  if (!focus) return;
  const at = toNs(focus.at, { now });
  if (at < start || at > end) throw new Error('focus.at must be within the original time range.');
  const width = stepMs(focus.window ?? '10m');
  if (!Number.isSafeInteger(width) || width < 2) throw new Error('Invalid focus.window. Use a duration such as 10m.');
  const half = BigInt(width) * 500_000n;
  return { at, start: at - half < start ? start : at - half, end: at + half > end ? end : at + half };
}

// Offsets are elapsed durations, even across daylight saving changes.
export function comparisonOffsets(compare) {
  if (!compare) return;
  if (!compare.length || compare.length > 3) throw new Error('compare needs 1 to 3 distinct positive offsets.');
  const seen = new Set();
  return compare.map(value => {
    const m = /^(\d{1,13})([smhdw])$/.exec(value);
    const seconds = m && Number(m[1]) * UNIT_S[m[2]];
    if (!seconds || seconds > 8640000000000) throw new Error(`Invalid compare offset "${value}". Use a positive duration like 1d or 7d.`);
    if (seen.has(seconds)) throw new Error(`Duplicate compare offset "${value}".`);
    seen.add(seconds);
    return { label: '-' + value, ns: BigInt(seconds) * 1_000_000_000n };
  });
}

export function shiftRange({ start, end }, ns) {
  return { start: start - ns, end: end - ns };
}
