import { jsonResult } from './files.js';
import { grafana } from './grafana.js';
import { promQuery } from './prometheus.js';
import { notices } from './results.js';
import { nsToMs, stamp, stepMs, TZ } from './time.js';
import { resolveTarget, variableResolver } from './variables.js';

const MAX_EVENTS = 200;

function definition(item) {
  if (!item.spec) return item;
  const { query, legacyOptions, ...settings } = item.spec;
  return {
    ...legacyOptions, ...settings, target: query?.spec,
    datasource: { type: query?.group, uid: query?.datasource?.name },
  };
}

function applies(filter, id) {
  if (!filter?.ids?.length || id == null) return true;
  return filter.ids.map(String).includes(String(id)) !== Boolean(filter.exclude);
}

async function nativeEvents(ctx, ann, range, warnings) {
  const target = ann.target ?? {};
  const limit = Math.min(500, target.limit || ann.limit || 100);
  const params = new URLSearchParams({ from: nsToMs(range.start), to: nsToMs(range.end), limit });
  const type = target.type ?? ann.type;
  if (type !== 'tags') params.set('dashboardUID', ctx.link.uid);
  if (['alert', 'annotation'].includes(type)) params.set('type', type);
  if (ctx.panel) params.set('panelId', ctx.panel.id);
  const tags = target.tags ?? ann.tags ?? [];
  if (type === 'tags' && !tags.length) throw new Error('No tags configured for this annotation.');
  const { expand } = variableResolver(ctx, ctx.globals, range);
  for (const tag of tags) params.append('tags', await expand(tag));
  if (tags.length) params.set('matchAny', target.matchAny ?? ann.matchAny ?? false);
  const rows = await grafana('/api/annotations', params, ctx.deadline);
  if (!Array.isArray(rows)) throw new Error('Invalid Grafana annotations response.');
  if (rows.length >= limit) warnings.push(`Warning: ${ann.name} reached the API limit (${limit}). Narrow the range.`);
  return rows.filter(row => {
    if (type !== 'tags' && row.dashboardUID && row.dashboardUID !== ctx.link.uid) return false;
    if (row.panelId && ctx.panel && String(row.panelId) !== String(ctx.panel.id)) return false;
    return applies(ann.filter, row.panelId || undefined);
  });
}

function render(template, metric) {
  return template?.replace(/\{\{\s*([\w.:]+)\s*\}\}/g, (token, key) => metric[key] ?? token);
}

// Like Grafana's Prometheus plugin, join consecutive active samples within one step per series.
function regions(ann, series, step, range) {
  const from = nsToMs(range.start), to = nsToMs(range.end);
  const events = [];
  const keys = String(ann.tagKeys || '').split(',').map(k => k.trim()).filter(Boolean);
  for (const { metric, values } of series) {
    let current;
    for (const [timestamp, value] of values) {
      if (!ann.useValueForTime && !(Number(value) > 0)) continue;
      const time = ann.useValueForTime ? Math.floor(Number(value)) : Math.round(timestamp * 1000);
      if (!Number.isFinite(time) || time < from || time > to) continue;
      if (current && time >= current.timeEnd && time <= current.timeEnd + step) {
        current.timeEnd = time;
      } else {
        current = {
          time, timeEnd: time, title: render(ann.titleFormat, metric), text: render(ann.textFormat, metric),
          tags: keys.map(key => metric[key]).filter(Boolean),
        };
        events.push(current);
      }
    }
  }
  return events;
}

async function prometheusEvents(ctx, ann, range, warnings) {
  const target = {
    datasource: ann.datasource, expr: ann.target?.expr || ann.expr,
    interval: ann.target?.interval || ann.step || ann.interval,
  };
  const { ds, query, step } = await resolveTarget(ctx, { variables: ctx.globals }, target, range, target.interval);
  if (ds.type !== 'prometheus') throw new Error(`Unsupported annotation datasource ${ds.type}.`);
  const response = await promQuery(ds, { ...range, query, step }, ctx.deadline);
  warnings.push(...notices(response).map(message => `${ann.name} ${message}`));
  if (response.data.resultType !== 'matrix') throw new Error('Expected a Prometheus range response.');
  return { rows: regions(ann, response.data.result, stepMs(step), range), source: origin(ann, `${ds.name} · ${step}`) };
}

function origin(ann, type) {
  const filter = ann.filter;
  const panels = filter?.ids?.length ? ` ${filter.exclude ? 'except ' : ''}#${filter.ids.join(',#')}` : '';
  return `${ann.name} [${type}]${panels}`;
}

function eventLine({ time, timeEnd, source, panelId, title, text, tags }) {
  const until = timeEnd > time ? ' → ' + stamp(timeEnd) : '';
  return [
    stamp(time) + until, source, panelId && `#${panelId}`, title, text,
    tags?.length && tags.join(', '),
  ].filter(Boolean).join('  ·  ').replace(/[\r\n]+/g, ' ');
}

export async function dashboardAnnotations(ctx, range, format) {
  const definitions = ctx.annotations?.list ?? ctx.annotations ?? [];
  const events = [], warnings = [];
  let queried = 0, disabled = 0, failed = 0;
  for (const item of definitions) {
    const ann = definition(item);
    if (ann.enable === false) { disabled++; continue; }
    if (!applies(ann.filter, ctx.panel?.id)) continue;
    try {
      if (Date.now() >= ctx.deadline) throw new Error('Call deadline reached.');
      const ref = ann.datasource;
      let uid = typeof ref === 'string' ? ref : ref?.uid;
      if (!ref?.type && uid?.includes('$')) uid = await variableResolver(ctx, ctx.globals, range).expand(uid);
      const type = ref?.type ?? ctx.settings.sources.find(ds => ds.uid === uid || ds.name === uid)?.type;
      let result;
      if (ann.builtIn || uid === '-- Grafana --' || type === 'grafana') {
        result = { rows: await nativeEvents(ctx, ann, range, warnings), source: origin(ann, 'Grafana') };
      } else if (type === 'prometheus') {
        result = await prometheusEvents(ctx, ann, range, warnings);
      } else {
        throw new Error(`Unsupported annotation datasource ${type ?? uid ?? 'unknown'}.`);
      }
      queried++;
      for (const row of result.rows) events.push({ ...row, source: result.source });
    } catch (err) {
      failed++;
      warnings.push(`Warning: ${ann.name} — ${err.message.slice(0, 500)}`);
    }
  }
  events.sort((a, b) => a.time - b.time);
  const lines = [
    `${ctx.title}  ·  ${stamp(nsToMs(range.start))} → ${stamp(nsToMs(range.end))} ${TZ}`,
    `${events.length} events  ·  ${queried} sources read  ·  ${disabled} disabled  ·  ${failed} failed`,
  ];
  let bytes = 0, shown = 0;
  for (const event of events) {
    const line = eventLine(event);
    bytes += Buffer.byteLength(line) + 1;
    if (shown === MAX_EVENTS || bytes > 24000) break;
    lines.push(line);
    shown++;
  }
  if (shown < events.length) warnings.push(`Warning: showing ${shown} of ${events.length} events. Narrow the range.`);
  if (format) return jsonResult({
    dashboard: ctx.title, queried, disabled, failed, warnings, total: events.length,
    events: events.slice(0, shown).map(({ time, timeEnd, source, panelId, title, text, tags }) =>
      ({ time, timeEnd, source, panelId, title, text, tags })),
  }, format);
  return [...lines, ...warnings].join('\n');
}
