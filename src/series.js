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
  let start = Infinity, end = -Infinity, smallest = Infinity, count = 0;
  for (const { points } of rows) {
    let previous;
    for (const [t] of points) {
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
  if (start === end) return { start, stride: 1, width: 1 };
  const stride = stepMs(step) ?? smallest;
  const width = (end - start) / stride + 1;
  if (!Number.isSafeInteger(stride) || stride < 1 || !Number.isSafeInteger(width)) return null;
  if (rows.some(row => row.points.some(([t]) => (toMs(t) - start) % stride !== 0))) return null;
  return { start, stride, width, sparse: width * rows.length > 2 * count };
}

function compact(rows, step) {
  const axis = grid(rows, step);
  // Sparse series can be many days apart. Bound padding before allocating arrays.
  if (!axis || axis.sparse) {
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

function summary({ name, points }, width) {
  const values = [];
  let max = -Infinity, peakAt, sum = 0, histograms = 0;
  for (const [t, raw] of points) {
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
  const skipped = points.length - count - histograms;
  const coverage = [`points=${count}`];
  if (skipped) coverage.push(`non-finite=${skipped}`);
  if (histograms) coverage.push(`histograms=${histograms} (excluded)`);
  if (width !== undefined) coverage.push(`missing=${width - points.length}`);
  if (!count) return [name, 'no finite samples', ...coverage].join('  ');

  const first = values[0], last = values.at(-1);
  const avg = sum / count;
  values.sort((a, b) => a - b);
  const variance = values[0] === max ? 0 : values.reduce((acc, v) => acc + (v - avg) ** 2, 0) / count;
  return [
    name, `min=${values[0]}`, `avg=${avg}`, `max=${max} at ${timestamp(peakAt)}`, `last=${last}`, `sum=${sum}`,
    ...coverage, `first=${first}`, `stddev=${display(Math.sqrt(variance))}`, `median=${percentile(values, 0.5)}`,
    ...[90, 95, 99].map(p => `p${p}=${percentile(values, p / 100)}`),
  ].join('  ');
}

export function formatSeries({ resultType, result }, output = 'compact', step) {
  if (resultType === 'string') return [`${timestamp(result[0])}  ${JSON.stringify(result[1])}`];
  if (resultType === 'scalar') return [`${timestamp(result[0])}  ${result[1]}`];
  if (resultType !== 'vector' && resultType !== 'matrix') throw new Error(`Unsupported metric result type: ${resultType}`);
  if (!result.length) return ['No series in this range.'];
  const rows = result.map(s => ({ name: labels(s.metric), points: samples(s) }));
  const width = output === 'summary' ? grid(rows, step)?.width : undefined;
  const body = output === 'summary' ? rows.map(row => summary(row, width)) : compact(rows, step);
  return [`${rows.length} series  ·  ${output}`, ...body];
}
