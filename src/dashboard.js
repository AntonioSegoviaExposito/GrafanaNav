import { BASE, callTimeoutMs, frontendSettings, grafana } from './grafana.js';
import { auditPanel } from './audit.js';
import { jsonResult } from './files.js';
import { searchDashboards } from './search.js';
import { dashboardAnnotations } from './annotations.js';
import { dashboardVariables } from './discovery.js';
import { timeRange } from './time.js';

// Parse links locally. Only fixed API routes under GRAFANA_URL may use the browser session.
export function parseLink(raw, base = BASE) {
  if (!base) throw new Error('Set GRAFANA_URL to the Grafana address you open in the browser.');
  const root = new URL(base);
  const url = new URL(raw.trim().replace(/\\([&_~])/g, '$1'));
  const path = root.pathname.replace(/\/+$/, '') + '/';
  if (url.origin !== root.origin || url.username || url.password || !url.pathname.startsWith(path)) {
    throw new Error('This link is outside the configured GRAFANA_URL (including its sub-path).');
  }
  const route = url.pathname.slice(path.length);
  const params = url.searchParams;
  const vars = new Map();
  for (const [key, value] of params) {
    if (!key.startsWith('var-')) continue;
    const name = key.slice(4);
    if (!vars.has(name)) vars.set(name, []);
    vars.get(name).push(value);
  }
  const link = {
    vars, from: params.get('from'), to: params.get('to'), org: params.get('orgId'), timezone: params.get('timezone'),
    tab: params.get('dtab'), panel: params.get('viewPanel') || params.get('editPanel') || params.get('panelId'),
  };
  if (/^explore\/?$/.test(route)) {
    const panes = params.get('panes');
    const data = panes ? JSON.parse(panes) : { left: JSON.parse(params.get('left')) };
    const panels = Object.entries(data).map(([id, pane]) => ({
      id, title: `Explore ${id}`, type: 'explore', datasource: pane?.datasource, targets: pane?.queries, time: pane?.range, panelsState: pane?.panelsState,
    }));
    if (!panels.some(p => p.targets?.length)) throw new Error('Use a full Explore URL containing queries.');
    return { ...link, explore: panels };
  }
  const match = /^d(?:-solo)?\/([\w-]+)(?:\/|$)/.exec(route);
  if (!match) throw new Error('Pass a Grafana /d/, /d-solo/ or /explore link.');
  if (route.startsWith('d-solo/') && !link.panel) throw new Error('Missing panelId in the solo panel URL.');
  const slug = route.split('/')[2];
  return { ...link, uid: match[1], slug: /^[\w-]+$/.test(slug ?? '') ? slug : match[1] };
}

// Convert the typed v2 representation to the same panel shape as classic dashboards and library elements.
function panelV2(element) {
  const p = element.spec;
  const group = p.data?.spec;
  const viz = p.vizConfig;
  return {
    ...p, ...group?.queryOptions, ...viz?.spec, type: viz?.group ?? element.kind,
    transformations: group?.transformations?.map(t => ({ id: t.group ?? t.kind })),
    targets: group?.queries?.map(({ spec: { refId, hidden, query } }) => ({
      ...query.spec, refId, hide: hidden, datasource: { type: query.group, uid: query.datasource?.name },
    })),
  };
}

// Keep inherited values for expansion, but list each definition only once.
function scope(scopes, raw, parent = [], tab, row) {
  const own = (raw ?? []).map(v => v.spec
    ? { type: v.kind?.replace(/Variable$/, '').toLowerCase(), ...v.spec }
    : v);
  const variables = [...parent, ...own];
  scopes.push({ tab, row, own, variables });
  return variables;
}

function layoutPanels(dash, scopes, globals) {
  const result = [];
  function walk(node, context) {
    const s = node?.spec;
    if (!s) return;
    for (const child of [...(s.tabs ?? []), ...(s.rows ?? [])]) {
      const { title, layout, variables = [], conditionalRendering } = child.spec;
      const childContext = { ...context, [s.tabs ? 'tab' : 'row']: title };
      walk(layout, {
        ...childContext, conditional: context.conditional || Boolean(conditionalRendering),
        variables: scope(scopes, variables, context.variables, childContext.tab, childContext.row),
      });
    }
    for (const item of s.items ?? []) {
      const name = item.spec.element?.name;
      const el = dash.elements[name];
      if (!el) throw new Error(`Dashboard layout references a missing element: ${name}.`);
      result.push({ ...panelV2(el), ...context });
    }
  }
  walk(dash.layout, { variables: globals });
  return result;
}

function classicPanels(dash, scopes, globals) {
  const result = [];
  function walk(items, row, variables = globals) {
    for (const p of items ?? []) {
      if (p.type === 'row') {
        const local = scope(scopes, p.variables, globals, undefined, p.title);
        if (p.panels?.length) walk(p.panels, p.title, local);
        row = p.collapsed ? undefined : p.title;
        variables = p.collapsed ? globals : local;
      } else {
        result.push({ ...p, row, variables });
      }
    }
  }
  walk(dash.panels);
  return result;
}

async function loadDashboard(uid, namespace, deadline) {
  if (namespace && /^[\w-]+$/.test(namespace)) {
    try {
      const { spec, metadata } = await grafana(`/apis/dashboard.grafana.app/v2/namespaces/${namespace}/dashboards/${uid}`, undefined, deadline);
      if (spec?.layout && spec.elements) return { dash: spec, updated: metadata?.annotations?.['grafana.app/updatedTimestamp'] };
    } catch (err) {
      if (!/^HTTP (404|405)\b/.test(err.message)) throw err;
    }
  }
  const { dashboard, meta } = await grafana(`/api/dashboards/uid/${uid}`, undefined, deadline);
  if (!dashboard) throw new Error('Unsupported dashboard response.');
  return { dash: dashboard, updated: meta?.updated };
}

function titleOf(panel) {
  return panel.title || panel.libraryPanel?.name || `(untitled ${panel.type})`;
}

export function selectPanel(panels, inTab, selector) {
  const id = selector.replace(/^(?:#|panel-)(?=\d+$)/, '');
  const exact = panels.filter(p => String(p.id) === id);
  if (exact.length === 1) return exact[0];
  if (/^\d+$/.test(id)) throw new Error(`Panel ID ${id} not found. Use grafana_dashboards to list panel IDs.`);
  const title = id.toLowerCase();
  const exactTitle = inTab.filter(p => titleOf(p).toLowerCase() === title);
  const matches = exactTitle.length ? exactTitle : inTab.filter(p => titleOf(p).toLowerCase().includes(title));
  if (matches.length === 1) return matches[0];
  if (!matches.length) throw new Error(`Panel "${id}" not found. Use grafana_dashboards to list panel IDs.`);
  throw new Error(`Several panels match "${id}". Pass an ID: ${matches.map(p => p.id).join(', ')}.`);
}

export async function openDashboard(args, shared) {
  const link = parseLink(args.url);
  if (args.panels && (link.panel || link.explore)) throw new Error('Use a dashboard URL without a selected panel for panels.');
  const now = shared?.now ?? Date.now();
  const deadline = shared?.deadline ?? now + callTimeoutMs();
  const details = args.variables || args.variable || args.annotations || args.audit;
  if (details && link.explore) throw new Error('Variables, annotations and audit require a dashboard.');
  if (link.org) {
    const user = await grafana('/api/user', undefined, deadline);
    if (String(user.orgId) !== link.org) throw new Error(`Switch to Grafana organization ${link.org} in the browser before querying this link.`);
  }
  const settings = shared?.settings ?? await frontendSettings(deadline);
  const { dash, updated } = link.explore ? { dash: { title: 'Explore' } } : await loadDashboard(link.uid, settings.namespace, deadline);
  const scopes = [];
  const globals = scope(scopes, dash.variables ?? dash.templating?.list);
  const panels = link.explore ?? (dash.layout ? layoutPanels(dash, scopes, globals) : classicPanels(dash, scopes, globals));
  const tab = args.tab ?? link.tab;
  const tabs = [...new Set(panels.map(p => p.tab).filter(Boolean))];
  const inTab = tab ? panels.filter(p => p.tab === tab) : panels;
  // A dashboard with just one panel is still an index. A single Explore pane is a query link.
  const selector = String(args.panel ?? link.panel ?? '').trim();
  let panel;
  if (selector) panel = selectPanel(panels, inTab, selector);
  else if (link.explore?.length === 1) panel = panels[0];
  const hasScope = details && (!tab || scopes.some(s => s.tab === tab));
  if (!panel && !inTab.length && !hasScope) throw new Error(`No panels for this selection. Available tabs: ${tabs.join(', ') || 'none'}.`);
  const time = dash.timeSettings ?? dash.time;
  return {
    title: dash.title, updated, tags: dash.tags, link, settings, panels, tabs, inTab, panel, deadline, now,
    tab, scopes, globals, annotations: dash.annotations,
    timezone: link.timezone || time?.timezone || dash.timezone || 'browser',
    from: args.from ?? link.from ?? time?.from ?? 'now-1h', to: args.to ?? link.to ?? time?.to ?? 'now',
    variables: link.vars, overrides: new Map(Object.entries(args.vars ?? {})),
    libraries: new Map(), options: new Map(), results: new Map(),
  };
}

export function panelTitle(p) {
  return `#${p.id}  [${p.type}]  ${[p.tab, p.row, titleOf(p)].filter(Boolean).join(' / ')}`;
}

export function dashboardIndex(ctx) {
  const items = ctx.panel ? [ctx.panel] : ctx.inTab;
  const lines = [`${ctx.title}  ·  ${items.length} of ${ctx.panels.length} panels`];
  if (ctx.tabs.length) lines.push(`Tabs: ${ctx.tabs.join(' | ')}`);
  let group = '';
  for (const p of items) {
    const heading = [p.tab, p.row].filter(Boolean).join(' / ');
    if (heading !== group) {
      lines.push('', heading || ctx.title);
      group = heading;
    }
    lines.push(`#${p.id}  ${titleOf(p)}`);
  }
  lines.push('', 'Use grafana_panel with the same URL and panel=<ID> to read one visualization.');
  return lines.join('\n');
}

export function dashboardInfo(ctx, args, audit) {
  const items = ctx.panel ? [ctx.panel] : ctx.inTab;
  const panels = [], libraries = [];
  for (const p of items) {
    if (audit && p.libraryPanel?.uid && !p.targets?.length) {
      libraries.push({ id: p.id, uid: p.libraryPanel.uid, title: titleOf(p) });
      continue;
    }
    const detail = audit ? auditPanel(p, ctx.settings, args) : undefined;
    if (audit && !detail) continue;
    panels.push({ id: p.id, title: titleOf(p), type: p.type, tab: p.tab, row: p.row, ...detail });
  }
  return {
    title: ctx.title, updated: ctx.updated, tags: ctx.tags, panelCount: ctx.panels.length, panels,
    uninspectedLibraries: libraries.length ? libraries : undefined,
  };
}

async function describeOne(args, uid, audit, shared) {
  if (uid && !/^[\w-]+$/.test(uid)) throw new Error('Invalid dashboard UID.');
  const url = args.url ?? `${BASE}/d/${uid}${args.tab ? '?' + new URLSearchParams({ dtab: args.tab }) : ''}`;
  const ctx = await openDashboard({ ...args, url, audit }, shared);
  if (args.variables || args.variable || args.annotations) {
    const range = timeRange(args.from ?? ctx.link.from ?? 'now-1h', args.to ?? ctx.link.to ?? 'now', ctx.now);
    if (args.annotations) return dashboardAnnotations(ctx, range, args.format);
    const info = await dashboardVariables(ctx, args.variable, range);
    return shared ? { uid, ...info } : jsonResult(info, args.format);
  }
  if (audit || args.format || shared) {
    const info = { uid: ctx.link.uid, url: uid ? url : undefined, ...dashboardInfo(ctx, args, audit) };
    return shared ? info : jsonResult(info, args.format);
  }
  const index = dashboardIndex(ctx);
  return uid ? `${url}\n${index}` : index;
}

async function batch(args, uids, audit, deadline, paging) {
  const items = [];
  if (!uids.length) return jsonResult({ ...paging, items }, args.format);
  const shared = { now: Date.now(), deadline, settings: await frontendSettings(deadline) };
  for (const uid of new Set(uids)) {
    try {
      if (Date.now() >= deadline) throw new Error('Call deadline reached.');
      const item = await describeOne(args, uid, audit, shared);
      if ((args.datasource || args.contains) && !item.panels.length && !item.uninspectedLibraries) continue;
      items.push(item);
    } catch (err) {
      items.push({ uid, error: err.message });
    }
  }
  return jsonResult({ ...paging, items }, args.format);
}

export async function describeDashboard(args) {
  const { url, uid, uids, folder, query, tag, page, tab, panel } = args;
  const audit = Boolean(args.inspect || args.datasource || args.contains);
  const modes = [args.variable, args.variables, args.annotations, audit].filter(Boolean);
  if (modes.length > 1) throw new Error('Choose one of variables, variable, annotations or inspection.');
  if ((!modes.length || audit) && (args.vars || args.from || args.to)) throw new Error('Use vars, from and to with variables, variable or annotations.');
  if (!url && !uid && !uids) {
    if (modes.length && !audit) throw new Error('Pass uid or url to inspect a dashboard.');
    if (tab !== undefined || panel !== undefined) throw new Error('Select a dashboard with uid or url before choosing a tab or panel.');
    if (!audit) return searchDashboards(args);
    if (!folder && !query && !tag && !args.datasource && !args.contains) throw new Error('Scope inspection with a UID, folder or search filter.');
    return searchDashboards(args, ({ hits, page, more }, deadline) =>
      batch(args, hits.map(h => h.uid), true, deadline, { page, scanned: hits.length, nextPage: more ? page + 1 : undefined }));
  }
  if ([uid, url, uids].filter(Boolean).length > 1) throw new Error('Pass only one of url, uid or uids.');
  if (folder || query || tag || page !== undefined) throw new Error('Use folder, query, tag and page only when searching without a dashboard selection.');
  if (uids) {
    if (args.variable || args.annotations || panel !== undefined) throw new Error('uids supports indexes, inspection and variables=true only.');
    return batch(args, uids, audit, Date.now() + callTimeoutMs());
  }
  return describeOne(args, uid, audit);
}

export async function expandPanel(ctx, panel) {
  const uid = panel.libraryPanel?.uid;
  if (!uid || panel.targets?.length) return panel;
  if (!/^[\w-]+$/.test(uid)) throw new Error('Invalid library panel uid.');
  if (!ctx.libraries.has(uid)) {
    const { result } = await grafana(`/api/library-elements/${uid}`, undefined, ctx.deadline);
    if (!result?.model) throw new Error('Missing library panel definition.');
    ctx.libraries.set(uid, result.model);
  }
  const model = ctx.libraries.get(uid);
  return { ...panel, ...model, id: panel.id, title: panel.title || model.title };
}
