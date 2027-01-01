import { stepMs } from './time.js';

// Loki and Prometheus return [epoch seconds, value] samples. Keep the original value
// strings, including NaN, ±Inf and significant trailing digits, until computing statistics.
function samples(s) {
  const values = s.values ?? (s.value ? [s.value] : []);
  const histograms = s.histograms ?? (s.histogram ? [s.histogram] : []);
  return histograms.length ? [...values, ...histograms].sort(([a], [b]) => a - b) : values;
}

export function labels(metric, sorted = false) {
  const entries = Object.entries(metric);
  if (sorted) entries.sort(([a], [b]) => a.localeCompare(b));
  return '{' + entries.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ') + '}';
}

const valueText = v => typeof v === 'string' ? v : JSON.stringify(v);
const toMs = seconds => Math.round(seconds * 1000);
const timestamp = t => toMs(t) / 1000 === t ? new Date(toMs(t)).toISOString() : `${t}s (Unix)`;

// A step is a hint. Only use a grid if every returned timestamp fits it exactly.
function grid(rows, step) {
  let start = Infinity, end = -Infinity, smallest = Infinity, count = 0, hasNull = false;
  for (const { points } of rows) {
    let previous;
    for (const [t, value] of points) {
      if (value === null) hasNull = true;
      const ms = toMs(t);
      if (ms / 1000 !== t) return null;
      if (previous !== undefined) {
        if (ms <= previous) return null;
        smallest = Math.min(smallest, ms - previous);
      }
      previous = ms;
      start = Math.min(start, ms);
      end = Math.max(end, ms);
      count++;
    }
  }
  if (!count) return null;
  if (start === end) return { start, stride: 1, width: 1, hasNull };
  const stride = stepMs(step) ?? smallest;
  const width = (end - start) / stride + 1;
  if (!Number.isSafeInteger(stride) || stride < 1 || !Number.isSafeInteger(width)) return null;
  if (rows.some(row => row.points.some(([t]) => (toMs(t) - start) % stride !== 0))) return null;
  return { start, stride, width, hasNull, sparse: width * rows.length > 2 * count };
}

function compact(rows, step) {
  // An explicit null in Tempo is an observed slot. Keep its timestamp distinct from grid padding.
  const axis = grid(rows, step);
  // Sparse series can be many days apart. Bound padding before allocating arrays.
  if (!axis || axis.sparse || axis.hasNull) {
    return ['[Unix seconds, value] per sample', ...rows.map(({ name, points }) =>
      `${name}  [${points.map(([t, v]) => `[${t},${valueText(v)}]`).join(',')}]`)];
  }
  const { start, stride, width } = axis;
  const origin = new Date(start).toISOString();
  const header = width === 1 ? `at=${origin}` : `start=${origin}  step=${stride / 1000}s  points=${width}`;
  const lines = [header];
  for (const { name, points } of rows) {
    const values = Array(width).fill('null');
    for (const [t, v] of points) values[(toMs(t) - start) / stride] = valueText(v);
    lines.push(`${name}  [${values.join(',')}]`);
  }
  return lines;
}

// Limit display noise only for derived statistics. Compact samples retain their exact strings.
const display = n => Number(n.toPrecision(12));

// Linear interpolation between adjacent ranks, including both endpoints.
function percentile(sorted, p) {
  const rank = (sorted.length - 1) * p;
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (sorted[lo] === sorted[hi]) return sorted[lo];
  const fraction = rank - lo;
  return display(sorted[lo] * (1 - fraction) + sorted[hi] * fraction);
}

function statistics(points, width) {
  const values = [];
  let max = -Infinity, peakAt, sum = 0, histograms = 0, gaps = 0;
  for (const [t, raw] of points) {
    if (raw === null) { gaps++; continue; }
    if (typeof raw === 'object') {
      histograms++;
      continue;
    }
    const v = Number(raw);
    if (!Number.isFinite(v)) continue;
    if (v > max) {
      max = v;
      peakAt = t;
    }
    values.push(v);
    sum += v;
  }
  const count = values.length;
  const skipped = points.length - count - histograms - gaps;
  const coverage = {
    points: count, nonFinite: skipped || undefined, histograms: histograms || undefined,
    missing: width !== undefined ? width - points.length + gaps : gaps || undefined,
  };
  if (!count) return coverage;

  const first = values[0], last = values.at(-1);
  const avg = sum / count;
  values.sort((a, b) => a - b);
  const variance = values[0] === max ? 0 : values.reduce((acc, v) => acc + (v - avg) ** 2, 0) / count;
  return {
    ...coverage, min: values[0], avg, max, peakAt, last, sum, first,
    stddev: display(Math.sqrt(variance)), median: percentile(values, 0.5),
    p90: percentile(values, 0.9), p95: percentile(values, 0.95), p99: percentile(values, 0.99),
  };
}

export function seriesStats(data, step) {
  if (data.resultType === 'scalar' || data.resultType === 'string') return data;
  const rows = data.result.map(s => ({ metric: s.metric, points: samples(s) }));
  const width = grid(rows, step)?.width;
  return rows.map(({ metric, points }) => ({ metric, ...statistics(points, width) }));
}

function summary(s) {
  const name = labels(s.metric);
  const coverage = [`points=${s.points}`];
  if (s.nonFinite) coverage.push(`non-finite=${s.nonFinite}`);
  if (s.histograms) coverage.push(`histograms=${s.histograms} (excluded)`);
  if (s.missing !== undefined) coverage.push(`missing=${s.missing}`);
  if (!s.points) return [name, 'no finite samples', ...coverage].join('  ');
  return [
    name, `min=${s.min}`, `avg=${s.avg}`, `max=${s.max} at ${timestamp(s.peakAt)}`, `last=${s.last}`, `sum=${s.sum}`,
    ...coverage, ...['first', 'stddev', 'median', 'p90', 'p95', 'p99'].map(k => `${k}=${s[k]}`),
  ].join('  ');
}

export function formatSeries({ resultType, result }, output = 'compact', step) {
  if (resultType === 'string') return [`${timestamp(result[0])}  ${JSON.stringify(result[1])}`];
  if (resultType === 'scalar') return [`${timestamp(result[0])}  ${result[1]}`];
  if (resultType !== 'vector' && resultType !== 'matrix') throw new Error(`Unsupported metric result type: ${resultType}`);
  if (!result.length) return ['No series in this range.'];
  const body = output === 'summary'
    ? seriesStats({ resultType, result }, step).map(summary)
    : compact(result.map(s => ({ name: labels(s.metric), points: samples(s) })), step);
  return [`${result.length} series  ·  ${output}`, ...body];
}
