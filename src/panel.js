import { dashboardIndex, expandPanel, openDashboard, panelTitle, selectPanel, dashboardInfo } from './dashboard.js';
import { jsonResult } from './files.js';
import { focusText, panelLinks, wantsLink } from './links.js';
import { loki, lokiRange } from './loki.js';
import { promQuery } from './prometheus.js';
import { screenshot } from './render.js';
import { queryResults, queryWindows } from './results.js';
import { comparisonOffsets, focusRange, timeRange, toNs, stepMs, nsToMs } from './time.js';
import { resolveTarget } from './variables.js';

function panelRange(ctx, panel, args) {
  const from = args.from ?? panel.time?.from ?? ctx.from;
  const to = args.to ?? panel.time?.to ?? ctx.to;
  let { start, end } = timeRange(from, to, ctx.now);
  if (panel.timeFrom && !args.from && String(from).startsWith('now')) {
    const relative = panel.timeFrom.startsWith('now') ? panel.timeFrom : `now-${panel.timeFrom}`;
    start = toNs(relative, { now: nsToMs(end) });
  }
  // A pinned review URL already contains the shifted absolute interval.
  const pinned = !String(from).startsWith('now') && !String(to).startsWith('now');
  if (panel.timeShift && !pinned && !(args.from && args.to)) {
    const ms = stepMs(panel.timeShift);
    if (!ms) throw new Error(`Unsupported time shift: ${panel.timeShift}`);
    const shift = BigInt(ms) * 1_000_000n;
    start -= shift;
    end -= shift;
  }
  if (start >= end) throw new Error('Invalid panel time range.');
  return { start, end };
}

function metadata(panel) {
  const fields = panel.fieldConfig?.defaults;
  const thresholds = fields?.thresholds;
  const steps = thresholds?.steps?.filter(s => s.value != null).map(s => `${s.value} (${s.color})`);
  const transforms = panel.transformations?.filter(t => !t.disabled).map(t => t.id);
  const reducers = panel.options?.reduceOptions?.calcs;
  return [
    panelTitle(panel),
    panel.description,
    fields?.unit && `Unit: ${fields.unit}`,
    steps?.length && `Thresholds (${thresholds.mode}): ${steps.join(', ')}`,
    reducers?.length && `Display calculation: ${reducers.join(', ')}`,
    transforms?.length && `Grafana transformations not applied: ${transforms.join(', ')}`,
    panel.conditional && 'Conditional visibility not evaluated.',
  ].filter(Boolean);
}

async function runTarget(ctx, panel, target, args, range) {
  const { ds, query, instant, step, legend } = await resolveTarget(ctx, panel, target, range, args.step);
  const opts = { ...range, step: instant ? undefined : step, instant, query, panelId: panel.id, refId: target.refId };
  const logOptions = { limit: 100, direction: 'backward' };
  // Reused dashboard panels must see the same samples even while logs are arriving.
  const key = JSON.stringify([ds.uid, query, instant, step, String(range.start), String(range.end)]);
  let response = ctx.results.get(key);
  if (!response) {
    if (ds.type === 'prometheus') {
      response = await promQuery(ds, opts, ctx.deadline);
    } else if (instant) {
      response = await loki(ds, 'query', { query, time: range.end }, ctx.deadline);
    } else {
      response = await lokiRange(ds, { ...opts, ...logOptions }, ctx.deadline);
    }
    ctx.results.set(key, response);
  }
  const text = [
    `${ds.type} query: ${query}`,
    legend && legend !== '__auto' && `Legend: ${legend}`,
    args.report.format(response, ds, opts, logOptions),
  ].filter(Boolean).join('\n');
  return { response, instant, text };
}

// The Dashboard datasource reuses another panel's queries, including its variable scope.
async function readPanel(ctx, panel, args, range, path = []) {
  if (path.includes(panel.id)) throw new Error('Circular dashboard panel reference.');
  const lines = metadata(panel);
  const targets = (panel.targets ?? []).filter(t => !t.hide && (!args.refId || t.refId === args.refId));
  if (!targets.length && args.refId) throw new Error(`No visible query with refId "${args.refId}".`);
  if (!targets.length) lines.push('No visible queries.');
  for (const target of targets) {
    const ref = target.refId || '?';
    try {
      if (Date.now() >= ctx.deadline) throw new Error('Call deadline reached.');
      const ds = target.datasource ?? panel.datasource;
      if (ds?.uid === '-- Dashboard --' || ds === '-- Dashboard --') {
        const source = ctx.panels.find(p => String(p.id) === String(target.panelId));
        if (!source) throw new Error(`Referenced panel #${target.panelId} not found.`);
        const expanded = await expandPanel(ctx, source);
        const sourceRange = panelRange(ctx, expanded, args);
        lines.push(`${ref} uses data from ${await readPanel(ctx, expanded, { ...args, refId: undefined }, sourceRange, [...path, panel.id])}`);
      } else {
        lines.push(`${ref}  ${await queryWindows(range, args.offsets, window => runTarget(ctx, panel, target, args, window), true)}`);
      }
    } catch (err) {
      lines.push(`${ref}  ERR ${err.message}`);
    }
  }
  return lines.join('\n');
}

function inspectPanel(panel, refId) {
  const targets = (panel.targets ?? []).filter(t => !refId || t.refId === refId);
  if (refId && !targets.length) throw new Error(`No query with refId "${refId}".`);
  return { id: panel.id, title: panel.title, datasource: panel.datasource, targets };
}

async function panelBatch(ctx, args) {
  const items = [];
  for (const id of new Set(args.panels)) {
    try {
      if (Date.now() >= ctx.deadline) throw new Error('Call deadline reached.');
      const selected = selectPanel(ctx.panels, ctx.inTab, String(id));
      const panel = await expandPanel(ctx, selected);
      if (args.inspect) items.push(inspectPanel(panel, args.refId));
      else items.push(await readPanel(ctx, panel, args, panelRange(ctx, panel, args)));
    } catch (err) {
      items.push(args.inspect ? { id, error: err.message } : `#${id}  ERR ${err.message}`);
    }
  }
  if (args.inspect) return jsonResult({ items }, args.format);
  return args.report.finish(items.join('\n\n'), { dashboard: ctx.title, batch: true });
}

export async function queryPanel(args) {
  const offsets = comparisonOffsets(args.compare);
  const link = wantsLink(args);
  if (args.panels && (args.panel != null || link || args.focus || args.screenshot || args.reviewOnly)) {
    throw new Error('Pass panels with a dashboard URL only. Use a single panel for links or screenshots.');
  }
  const ctx = await openDashboard(args);
  const report = queryResults(args.output, args.format);
  if (args.panels) return panelBatch(ctx, { ...args, offsets, report });
  if (!ctx.panel) return args.format ? jsonResult(dashboardInfo(ctx, args), args.format) : dashboardIndex(ctx);
  const panel = await expandPanel(ctx, ctx.panel);
  if (args.inspect) return jsonResult(inspectPanel(panel, args.refId), args.format);
  const range = panelRange(ctx, panel, args);
  const focus = focusRange(range, args.focus, ctx.now);
  const lines = [];
  if (args.reviewOnly) {
    if (!link && !args.screenshot) throw new Error('Request a link or screenshot for reviewOnly.');
    lines.push(panelTitle(panel));
  } else {
    const data = await readPanel(ctx, panel, { ...args, offsets, report }, range);
    lines.push(`${ctx.title}  ·  raw query results before display calculations\n\n${data}`);
  }
  const links = link ? panelLinks(ctx, panel, range, focus, args.format) : undefined;
  if (!link && focus && args.screenshot) lines.push(focusText(focus));
  let image;
  if (args.screenshot) {
    try {
      image = await screenshot(ctx, panel, focus ?? range);
    } catch (err) {
      if (args.reviewOnly && !link) throw err;
      lines.push(`Warning: Screenshot unavailable. ${err.message}`);
    }
  }
  const text = await report.finish(lines.join('\n\n'), { panelId: panel.id, links });
  return image ? [{ type: 'text', text }, image] : text;
}
