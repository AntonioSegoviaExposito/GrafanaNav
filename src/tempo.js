import { resolveSource, submitQuery } from './datasource.js';
import { jsonResult } from './files.js';
import { frameColumns, frameRows } from './frames.js';
import { callTimeoutMs, frontendSettings } from './grafana.js';
import { queryResults } from './results.js';
import { nsToMs, timeRange } from './time.js';

function tempoSource(sources, name) {
  const available = sources.filter(ds => ds.type === 'tempo');
  if (name) return resolveSource(available, name);
  if (!available.length) throw new Error('No visible Tempo datasource.');
  if (available.length === 1) return available[0];
  const selected = available.find(ds => ds.isDefault);
  if (!selected) throw new Error('Several Tempo datasources. Choose a UID from grafana_datasources.');
  return selected;
}

async function readTempo(res, lookup) {
  if (res.status === 403) {
    await res.body?.cancel();
    throw new Error('Tempo access denied (HTTP 403). Check datasource permissions.');
  }
  let body;
  try {
    body = await res.json();
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    throw new Error(`Tempo returned invalid JSON (HTTP ${res.status}).`);
  }
  const result = body?.results?.A;
  // Grafana can wrap Tempo's missing trace as HTTP 400 with a downstream 500.
  if (lookup && (/failed to get trace with id:.*Status: Not Found/i.test(result?.error ?? '') ||
      ((res.status === 404 || result?.status === 404) && /trace.*not found/i.test(result?.error ?? body?.message)))) return { frames: [] };
  if (!res.ok || !result || result.error || result.status >= 400) {
    throw new Error(`Tempo query failed (HTTP ${res.status}): ${result?.error ?? body?.message ?? 'invalid result'}`);
  }
  if (!Array.isArray(result.frames)) throw new Error('Missing Tempo data frames.');
  return { frames: result.frames, partial: res.status === 206 || result.status === 206 };
}

export function normalizeTraceId(id) {
  const hex = id.toLowerCase();
  return hex.length > 16 && hex.length < 32 ? hex.padStart(32, '0') : hex;
}

// Keep both read-only models fixed. Never replay the POST to guess a plugin version.
export async function requestTempo(args, model) {
  const now = Date.now(), deadline = now + callTimeoutMs();
  const lookup = model.queryType === 'traceId';
  const range = timeRange(args.from ?? (lookup ? 'now-1h' : 'now-15m'), args.to ?? 'now', now);
  const { sources } = await frontendSettings(deadline);
  const ds = tempoSource(sources, args.datasource);
  const result = await submitQuery(ds, model, range, deadline, res => readTempo(res, lookup));
  return { ...result, range, ds };
}

function traceHit(row) {
  const id = row.traceID ?? row.traceId;
  if (typeof id !== 'string' || !/^[a-f0-9]{16,32}$/i.test(id)) throw new Error('Unexpected Tempo search result. Inspect with grafana_query.');
  return {
    traceId: normalizeTraceId(id), startTime: row.startTime, durationMs: row.traceDuration ?? row.duration,
    service: row.traceService ?? row.rootServiceName, name: row.traceName ?? row.rootTraceName,
  };
}

// TraceQL metrics use milliseconds and one numeric field per series.
// Grafana can encode non-finite values separately from ordinary nulls.
function metricSeries(frame) {
  const { fields, columns } = frameColumns(frame);
  if (fields.length !== 2 || fields[0].type !== 'time' || fields[1].type !== 'number' || frame.data.nanos?.some(a => a?.some(Boolean))) {
    throw new Error('Unsupported Tempo metric frame. Inspect with grafana_query.');
  }
  const [times, samples] = columns;
  const field = fields[1];
  const special = frame.data.entities?.[1];
  const values = samples.map((v, i) => {
    if (!Number.isSafeInteger(times[i]) || (v !== null && !Number.isFinite(v))) throw new Error('Invalid Tempo metric sample.');
    return [times[i] / 1000, v === null ? null : String(v)];
  });
  for (const [key, text] of [['NaN', 'NaN'], ['Inf', '+Inf'], ['NegInf', '-Inf']]) {
    for (const i of special?.[key] ?? []) {
      if (!Number.isInteger(i) || values[i]?.[1] !== null) throw new Error('Invalid Tempo metric entity.');
      values[i][1] = text;
    }
  }
  const metric = Object.keys(field.labels ?? {}).length ? field.labels : (field.name ? { __name__: field.name } : {});
  return { metric, values };
}

export async function tempoQuery(args) {
  const { query, limit = 20, step, output, format } = args;
  const { frames, partial, ds, range } = await requestTempo(args, { queryType: 'traceql', query, limit, step });
  const warnings = frames.flatMap(f => (f.schema?.meta?.notices ?? []).map(n => n.text));
  if (partial) warnings.push('PARTIAL RESULT: Tempo returned HTTP 206.');
  const search = frames[0]?.schema?.fields?.some(f => /^traceid$/i.test(f.name) && f.type !== 'number');
  if (!frames.length || search) {
    const hits = frames.flatMap(frameRows);
    const items = hits.slice(0, limit).map(traceHit);
    return jsonResult({
      datasource: ds.uid, from: String(nsToMs(range.start)), to: String(nsToMs(range.end)),
      items, limit, limitReached: items.length >= limit,
      partial, warnings: warnings.length ? warnings : undefined,
    }, format);
  }
  const result = [];
  const exemplars = [];
  for (const frame of frames) {
    if (frame.schema?.meta?.dataTopic === 'annotations' || (frame.schema?.name === 'exemplar' && frame.schema.fields?.length > 2)) {
      exemplars.push(...frameRows(frame));
    } else result.push(metricSeries(frame));
  }
  const report = queryResults(output, format);
  const data = { resultType: 'matrix', result, exemplars: exemplars.length ? exemplars : undefined };
  const text = report.format({ data, warnings }, ds, { ...range, query, step });
  return report.finish(text);
}
