import { callTimeoutMs, envNumber, grafana, GrafanaTimeout } from './grafana.js';
import { groupLogs } from './patterns.js';
import { nsToMs, stamp } from './time.js';

const maxWindows = () => Math.max(1, Math.floor(envNumber('GRAFANA_MAX_WINDOWS', 24)));

// Loki HTTP API through Grafana's datasource proxy.
export function loki(ds, endpoint, params, deadline) {
  return grafana(`/api/datasources/proxy/uid/${encodeURIComponent(ds.uid)}/loki/api/v1/${endpoint}`, params, deadline);
}

const CHUNK_NS = 12n * 3600n * 1_000_000_000n;
const RANGE_TOO_LONG_RE = /max_query_length|query_range.*exceed|time range exceeds|exceeds the maximum|too long.*range/i;

function parseDurationNs(raw) {
  let total = 0;
  for (const [, n, u] of raw.matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h|d|w)/g)) {
    const mult = { ns: 1e-6, us: 1e-3, µs: 1e-3, ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[u];
    total += Number(n) * mult;
  }
  return total > 0 ? BigInt(Math.floor(total * 0.9)) * 1_000_000n : CHUNK_NS;
}

// Loki says "... exceeds the limit (query length: 721h0m0s, limit: 720h0m0s)": the window to use is the `limit:`
// duration, not the length of the rejected query. Other wordings fall back to the first duration after a keyword.
function chunkSizeNs(err) {
  const duration = '((?:\\d+(?:\\.\\d+)?(?:ns|us|µs|ms|s|m|h|d|w))+)';
  const hint = new RegExp(`\\blimit:\\s*${duration}`, 'i').exec(err.message)
    ?? new RegExp(`(?:limit|max(?:imum)?|exceeds)[^0-9]*${duration}`, 'i').exec(err.message);
  const hinted = hint ? parseDurationNs(hint[1]) : CHUNK_NS;
  return hinted > 0n && hinted < CHUNK_NS ? hinted : CHUNK_NS;
}

function mergeStreams(target, incoming) {
  for (const s of incoming) {
    const key = JSON.stringify(Object.entries(s.stream).sort(([a], [b]) => a.localeCompare(b)));
    let bucket = target.get(key);
    if (!bucket) target.set(key, (bucket = { stream: s.stream, values: [], seen: new Set() }));
    for (const entry of s.values) {
      const id = `${entry[0]}\0${entry[1]}`;
      if (!bucket.seen.has(id)) {
        bucket.seen.add(id);
        bucket.values.push(entry);
      }
    }
  }
}

function mergeMatrix(target, incoming) {
  for (const s of incoming) {
    const key = JSON.stringify(Object.entries(s.metric).sort(([a], [b]) => a.localeCompare(b)));
    let bucket = target.get(key);
    if (!bucket) target.set(key, (bucket = { metric: s.metric, values: [], seen: new Set() }));
    for (const pt of s.values ?? []) {
      if (!bucket.seen.has(pt[0])) {
        bucket.seen.add(pt[0]);
        bucket.values.push(pt);
      }
    }
  }
}

function partialInfo(why, done, total, forward, start, end, cursor) {
  return { why, done, total, from: forward ? start : cursor, to: forward ? cursor : end };
}

function windowsLeft(done, deadline) {
  if (done >= maxWindows()) return `${maxWindows()}-window limit`;
  if (Date.now() >= deadline) return `the call exceeded the ${callTimeoutMs() / 1000}s deadline`;
  return null;
}

// Runs query_range; if Loki rejects a multi-day span (max_query_length), transparently walks sub-windows.
export async function lokiRange(ds, { query, start, end, limit, direction, step }, deadline = Date.now() + callTimeoutMs()) {
  try {
    return await loki(ds, 'query_range', { query, start, end, limit, direction, ...(step && { step }) }, deadline);
  } catch (err) {
    if (end - start <= 3600_000_000_000n || !RANGE_TOO_LONG_RE.test(err.message)) throw err;
    const win = chunkSizeNs(err);
    const total = Number((end - start + win - 1n) / win);
    const forward = direction === 'forward';
    const buckets = new Map();
    let resultType = 'streams';
    let collected = 0;
    let done = 0;
    let partial;
    let cursor = forward ? start : end;

    while (forward ? cursor < end : cursor > start) {
      const why = windowsLeft(done, deadline);
      if (why) {
        partial = partialInfo(why, done, total, forward, start, end, cursor);
        break;
      }
      const wStart = forward ? cursor : (cursor - win > start ? cursor - win : start);
      const wEnd = forward ? (cursor + win < end ? cursor + win : end) : cursor;
      const rem = resultType === 'streams' ? limit - collected : limit;
      let data;
      try {
        ({ data } = await loki(ds, 'query_range', { query, start: wStart, end: wEnd, limit: rem, direction, ...(step && { step }) }, deadline));
      } catch (e) {
        if (!(e instanceof GrafanaTimeout) || !done) throw e;
        partial = partialInfo(e.why, done, total, forward, start, end, cursor);
        break;
      }
      done++;
      resultType = data.resultType;
      if (resultType === 'streams') {
        mergeStreams(buckets, data.result);
        collected = Array.from(buckets.values()).reduce((sum, b) => sum + b.values.length, 0);
        if (collected >= limit) break;
      } else if (resultType === 'matrix') {
        mergeMatrix(buckets, data.result);
      } else {
        return { data };
      }
      cursor = forward ? wEnd : wStart;
    }
    const result = Array.from(buckets.values(), ({ seen, ...rest }) => {
      if (resultType === 'matrix') rest.values.sort((a, b) => a[0] - b[0]);
      return rest;
    });
    return { data: { resultType, result }, ...(partial && { partial }) };
  }
}

// Runs labels / label-values; if Loki rejects a multi-day span, unions values across sub-windows.
export async function lokiLabels(ds, endpoint, { start, end, query }, deadline = Date.now() + callTimeoutMs()) {
  try {
    return await loki(ds, endpoint, { start, end, ...(query && { query }) }, deadline);
  } catch (err) {
    if (end - start <= 3600_000_000_000n || !RANGE_TOO_LONG_RE.test(err.message)) throw err;
    const win = chunkSizeNs(err);
    const total = Number((end - start + win - 1n) / win);
    const seen = new Set();
    let done = 0;
    let partial;
    for (let cursor = end; cursor > start;) {
      const why = windowsLeft(done, deadline);
      if (why) {
        partial = partialInfo(why, done, total, false, start, end, cursor);
        break;
      }
      const wStart = cursor - win > start ? cursor - win : start;
      let data;
      try {
        ({ data = [] } = await loki(ds, endpoint, { start: wStart, end: cursor, ...(query && { query }) }, deadline));
      } catch (e) {
        if (!(e instanceof GrafanaTimeout) || !done) throw e;
        partial = partialInfo(e.why, done, total, false, start, end, cursor);
        break;
      }
      done++;
      for (const v of data) seen.add(v);
      cursor = wStart;
    }
    return { data: Array.from(seen).sort(), ...(partial && { partial }) };
  }
}

// Bound regex work on large payloads. Pattern matching must never merge lines on a common prefix alone.
const MAX_LINE_INPUT = 100_000;
const pairsOf = (labels) => Object.entries(labels).map(([k, v]) => `${k}=${JSON.stringify(v)}`);
function cut(line, max, mode = 'tail') {
  if (!max || line.length <= max) return line;
  const omitted = line.length - max;
  if (mode === 'middle') {
    const head = Math.ceil(max / 2);
    return `${line.slice(0, head)}… [+${omitted} chars] …${line.slice(line.length - (max - head))}`;
  }
  return `${line.slice(0, max)}… [+${omitted} chars]`;
}

export function compileExtract(pattern) {
  if (!pattern) return null;
  try {
    return new RegExp(pattern, 'g');
  } catch (e) {
    throw new Error(`Invalid \`extract\` regex: ${e.message}`);
  }
}

function formatLine(line, max, truncate, matcher) {
  if (!matcher) return cut(line, max, truncate);
  const capped = line.length > MAX_LINE_INPUT;
  const hits = Array.from((capped ? line.slice(0, MAX_LINE_INPUT) : line).matchAll(matcher), m => m[0]).filter(Boolean);
  if (hits.length) return cut(hits.join('  ⋯  '), max, truncate);
  return capped ? `(no \`extract\` match in first ${MAX_LINE_INPUT} chars)` : '(no `extract` match in line)';
}

// Log entries of every stream merged in query order. Labels shared by all streams print once; the rest go to a legend.
export function streams(result, { limit, direction, maxLineLength, truncate, matcher, groupPatterns = true }, partial) {
  const entries = result.flatMap((s, i) => s.values.map(([ns, line]) => ({ ns: BigInt(ns), line, i })));
  if (!entries.length) return ['No log lines match in this range.'];
  const order = direction === 'forward' ? 1 : -1;
  entries.sort((a, b) => order * (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : 0));
  const capped = entries.length >= limit;
  if (entries.length > limit) entries.length = limit;

  const grouped = groupPatterns && !matcher;
  const pairs = result.map(s => pairsOf(s.stream));
  const common = pairs[0].filter(p => pairs.every(list => list.includes(p)));
  const multi = result.length > 1;
  const out = [`${entries.length} lines from ${result.length} stream${multi ? 's' : ''}`];
  // A LogQL parser can copy the entire message into a stream label.
  const legend = [];
  if (common.length) legend.push(`labels: {${common.join(', ')}}`);
  if (multi) pairs.forEach((list, i) => legend.push(`s${i + 1}: {${list.filter(p => !common.includes(p)).join(', ')}}`));
  const omitLegend = grouped && legend.reduce((n, line) => n + line.length, 0) > 4096;
  if (omitLegend) {
    if (common.length) out.push(cut(legend[0], 500));
    out.push('Large stream legend omitted. Use groupPatterns=false for all labels.');
  } else {
    out.push(...legend);
  }
  const format = line => formatLine(line, maxLineLength, truncate, matcher).replace(/\n/g, '\n    ');
  const lineFor = e => `${stamp(nsToMs(e.ns))}  ${multi ? `s${e.i + 1}  ` : ''}${format(e.line)}`;
  if (grouped) {
    const { groups, skipped } = groupLogs(entries, result, MAX_LINE_INPUT);
    const coverage = partial ? 'partial range' : capped ? 'limit reached' : 'returned lines';
    out.push('', `${groups.length} local patterns · counts for this page only (${coverage}). Use groupPatterns=false for individual lines.`);
    if (skipped) out.push(`${skipped} oversized lines kept separate (over ${MAX_LINE_INPUT} characters).`);
    for (const g of groups) {
      if (g.count === 1) {
        out.push(lineFor(g.sample));
        continue;
      }
      const refs = omitLegend ? `  streams=${g.streams.size}` : multi ? '  ' + [...g.streams].map(i => `s${i + 1}`).join(',') : '';
      out.push(`${g.count}×  ${stamp(nsToMs(g.first))} → ${stamp(nsToMs(g.last))}${refs}  ${format(g.pattern)}`);
      if (g.pattern !== g.sample.line) out.push(`    Example: ${lineFor(g.sample)}`);
    }
  } else {
    out.push('');
    for (const entry of entries) out.push(lineFor(entry));
  }
  if (capped) {
    const edge = entries.at(-1).ns;
    // Loki's `end` is exclusive but `start` is inclusive: going backward the next `to` must be edge + 1 ns or other
    // lines with the very same timestamp as the last one shown would be skipped. The shown boundary line repeats instead.
    const next = direction === 'forward' ? `from="${edge}"` : `to="${edge + 1n}"`;
    out.push('', `Limit of ${limit} lines reached. Next page: same query with ${next} (lines with the boundary timestamp may repeat), or narrow the query.`);
  }
  return out;
}
