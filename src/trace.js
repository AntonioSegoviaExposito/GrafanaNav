import { resolveSource, submitQuery } from './datasource.js';
import { jsonResult } from './files.js';
import { frameRows, pageOf } from './frames.js';
import { callTimeoutMs, frontendSettings } from './grafana.js';
import { timeRange } from './time.js';

function tempoSource(sources, name) {
  const available = sources.filter(ds => ds.type === 'tempo');
  if (name) return resolveSource(available, name);
  if (!available.length) throw new Error('No visible Tempo datasource.');
  if (available.length === 1) return available[0];
  const selected = available.find(ds => ds.isDefault);
  if (!selected) throw new Error('Several Tempo datasources. Choose a UID from grafana_datasources.');
  return selected;
}

async function readTrace(res) {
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
  if (/failed to get trace with id:.*Status: Not Found/i.test(result?.error ?? '') ||
      ((res.status === 404 || result?.status === 404) && /trace.*not found/i.test(result?.error ?? body?.message))) return { rows: [] };
  if (!res.ok || !result || result.error || result.status >= 400) {
    throw new Error(`Tempo query failed (HTTP ${res.status}): ${result?.error ?? body?.message ?? 'invalid result'}`);
  }
  if (!Array.isArray(result.frames)) throw new Error('Missing Tempo data frames.');
  return { rows: result.frames.flatMap(frameRows), partial: res.status === 206 || result.status === 206 };
}

const isError = span => span.statusCode === 2 || span.statusCode === 'ERROR';
const isRoot = span => !span.parentSpanID || /^0+$/.test(span.parentSpanID);
const ms = value => Number(value.toFixed(6));
const MAX_SERVICE_NAMES = 25;

export function summarizeTrace(rows, args) {
  const traceId = args.traceId.toLowerCase();
  if (!rows.length) return { traceId, found: false, message: 'No trace returned. Check the time range and sampling.' };
  const target = args.spanId?.toLowerCase();
  const matches = [], children = [];
  const ids = new Set(), parents = new Set(), services = new Set();
  let start = Infinity, end = -Infinity, errors = 0, roots = 0;
  for (const span of rows) {
    if (typeof span.traceID !== 'string' || span.traceID.toLowerCase().padStart(32, '0') !== traceId.padStart(32, '0') ||
        typeof span.spanID !== 'string' || !span.spanID || (span.parentSpanID != null && typeof span.parentSpanID !== 'string') ||
        !Number.isFinite(span.startTime) || !Number.isFinite(span.duration) || span.duration < 0) {
      throw new Error('Unexpected Tempo span format or mismatched trace ID.');
    }
    const id = span.spanID.toLowerCase();
    const parent = isRoot(span) ? undefined : span.parentSpanID.toLowerCase();
    ids.add(id);
    if (parent) parents.add(parent);
    else roots++;
    if (target) {
      if (id === target) matches.push(span);
      if (parent === target) children.push(span);
    } else if (span.serviceName) services.add(span.serviceName);
    if (isError(span)) errors++;
    start = Math.min(start, span.startTime);
    end = Math.max(end, span.startTime + span.duration);
  }
  const missing = parents.difference(ids);
  const header = {
    traceId, found: true, start: new Date(start).toISOString(), durationMs: ms(end - start),
    spans: rows.length, errors, roots, missingParents: missing.size,
    partial: !roots || missing.size > 0,
  };
  if (target) {
    if (!matches.length) throw new Error('Span not found in this trace.');
    children.sort((a, b) => a.startTime - b.startTime || a.spanID.localeCompare(b.spanID));
    const { items, total, page, nextPage } = pageOf(children, args);
    return { ...header, matches, children: items.map(s => s.spanID), childrenTotal: total, page, nextPage };
  }

  const groups = new Map();
  for (const span of rows) {
    const { serviceName: service, operationName: operation, duration, spanID, parentSpanID } = span;
    const key = JSON.stringify([service, operation]);
    let group = groups.get(key);
    if (!group) {
      group = { service, operation, count: 0, errors: 0, sumMs: 0 };
      groups.set(key, group);
    }
    group.count++;
    group.sumMs += duration;
    if (isError(span)) {
      group.errors++;
      group.errorSpanId ??= spanID;
    }
    if (!group.slowest || duration > group.slowest.durationMs) {
      group.slowest = { spanId: spanID, parentSpanId: parentSpanID, offsetMs: ms(span.startTime - start), durationMs: duration, statusCode: span.statusCode };
    }
  }
  const operations = [...groups.values()];
  for (const item of operations) item.sumMs = ms(item.sumMs);
  operations.sort((a, b) => b.errors - a.errors || b.slowest.durationMs - a.slowest.durationMs);
  return {
    ...header, services: services.size, serviceNames: [...services].slice(0, MAX_SERVICE_NAMES),
    operations: pageOf(operations, args),
  };
}

export async function grafanaTrace(args) {
  const now = Date.now(), deadline = now + callTimeoutMs();
  const range = timeRange(args.from ?? 'now-1h', args.to ?? 'now', now);
  const { sources } = await frontendSettings(deadline);
  const ds = tempoSource(sources, args.datasource);
  // The only model accepted here is a single Tempo lookup by hex ID.
  const { rows, partial } = await submitQuery(ds, { queryType: 'traceId', query: args.traceId.toLowerCase() }, range, deadline, readTrace);
  const summary = summarizeTrace(rows, args);
  if (partial) summary.partial = true;
  return jsonResult({ datasource: ds.uid, ...summary });
}
