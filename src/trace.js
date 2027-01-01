import { jsonResult } from './files.js';
import { frameRows, pageOf } from './frames.js';
import { requestTempo, normalizeTraceId } from './tempo.js';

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
  const traceId = normalizeTraceId(args.traceId);
  const { frames, partial, ds } = await requestTempo(args, { queryType: 'traceId', query: traceId });
  const summary = summarizeTrace(frames.flatMap(frameRows), { ...args, traceId });
  if (partial) summary.partial = true;
  return jsonResult({ datasource: ds.uid, ...summary }, args.format);
}
