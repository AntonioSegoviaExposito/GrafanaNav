import { BASE } from './grafana.js';
import { loki } from './loki.js';
import { prom } from './prometheus.js';
import { nsToMs, TZ } from './time.js';

// Only presentation uses millisecond precision. Keep the original ns boundaries for the API.
function absolute({ start, end }) {
  return { from: String(nsToMs(start)), to: String(nsToMs(end)) };
}

export function wantsLink(args) {
  return args.link ?? Boolean(args.focus || args.fields || (args.reviewOnly && !args.screenshot));
}

export function focusText(focus) {
  const iso = ns => new Date(nsToMs(ns)).toISOString();
  return `Focus at ${iso(focus.at)} (${iso(focus.start)} → ${iso(focus.end)})`;
}

function links(title, url, range, focus, format) {
  if (format) return { url: url(range), focus: focus && url(focus) };
  const lines = [`${title}: ${url(range)}`];
  if (focus) lines.push(`${focusText(focus)}: ${url(focus)}`);
  return lines.join('\n');
}

function exploreUrl(pane, range, timezone, org) {
  const params = new URLSearchParams({ schemaVersion: '1', panes: JSON.stringify({ a: { ...pane, range: absolute(range) } }), timezone });
  if (org) params.set('orgId', org);
  return `${BASE}/explore?${params}`;
}

// A missing formatter is common behind datasource proxies. Do not re-probe on every link.
const unsupported = new Set();
async function formatQuery(ds, query, deadline) {
  if (unsupported.has(ds.uid)) return query;
  try {
    const request = ds.type === 'loki' ? loki : prom;
    const { data, status } = await request(ds, 'format_query', { query }, Math.min(deadline, Date.now() + 3000));
    if (status !== 'error' && typeof data === 'string' && data.trim()) return data;
  } catch (err) {
    if (/^HTTP (404|405)\b/.test(err.message)) unsupported.add(ds.uid);
  }
  return query;
}

export async function exploreLinks(ds, args, range, focus, deadline) {
  const { query, instant = false, step, fields, direction = 'backward', limit = 100 } = args;
  const expr = await formatQuery(ds, query, deadline);
  const mode = ds.type === 'prometheus'
    ? { instant, range: !instant, interval: step && /^\d+(\.\d+)?$/.test(step) ? `${step}s` : step }
    : { queryType: 'range', direction, maxLines: limit, step };
  const pane = {
    datasource: ds.uid,
    queries: [{ refId: 'A', expr, ...mode, datasource: { type: ds.type, uid: ds.uid }, editorMode: 'code' }],
  };
  if (ds.type === 'loki') {
    // The legacy Explore table reads indexed columns. The newer viewer uses displayedFields.
    const columns = fields && Object.fromEntries([...new Set(['Time', ...fields])].entries());
    pane.panelsState = { logs: {
      visualisationType: fields ? 'table' : 'logs',
      displayedFields: fields,
      columns,
      sortOrder: direction === 'forward' ? 'Ascending' : 'Descending',
    } };
  }
  return links('Explore', r => exploreUrl(pane, r, TZ), range, focus, args.format);
}

// Build both paths from validated route components. Never forward arbitrary URL parameters
// (e.g. a token, an edit flag or a refresh interval) to the renderer or to the review link.
export function panelTarget(ctx, panel, range, render = false) {
  const { uid, slug, org } = ctx.link;
  const path = `/${render ? 'render/d-solo' : 'd'}/${uid}/${slug}`;
  const params = new URLSearchParams(absolute(range));
  params.set(render ? 'panelId' : 'viewPanel', `panel-${panel.id}`);
  if (org) params.set('orgId', org);
  if (panel.tab) params.set('dtab', panel.tab);
  params.set('timezone', ctx.timezone);
  const vars = new Map([...ctx.variables, ...ctx.overrides]);
  for (const [name, values] of vars) {
    for (const value of [values].flat()) params.append(`var-${name}`, value);
  }
  return { path, params };
}

export function panelLinks(ctx, panel, range, focus, format) {
  if (ctx.link.explore) {
    const pane = { datasource: panel.datasource, queries: panel.targets, panelsState: panel.panelsState };
    return links('Explore', r => exploreUrl(pane, r, ctx.timezone, ctx.link.org), range, focus, format);
  }
  return links('Panel', r => {
    const { path, params } = panelTarget(ctx, panel, r);
    return `${BASE}${path}?${params}`;
  }, range, focus, format);
}
