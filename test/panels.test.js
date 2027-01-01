import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseLink } from '../src/dashboard.js';
import { json, makeRoot, setCookies, startGrafana, startServer, text } from './helpers.js';

const sandbox = makeRoot();
let grafana, client, base, url;
const prom = { type: 'prometheus', uid: 'p', name: 'Metrics', isDefault: true, jsonData: { timeInterval: '15s' } };
const loki = { type: 'loki', uid: 'l', name: 'Logs' };
const variable = (name, value, spec = {}) => ({ spec: { name, current: { value }, ...spec } });
const item = name => ({ spec: { element: { name } } });
const query = (refId, expr, hidden = false) => ({
  spec: { refId, hidden, query: { group: 'prometheus', datasource: { name: 'p' }, spec: { expr } } },
});
const panel = (id, title, queries) => ({
  kind: 'Panel',
  spec: {
    id, title, data: { spec: { queries, queryOptions: { interval: '$minstep' }, transformations: [{ group: 'joinByField' }] } },
    vizConfig: { group: 'stat', spec: {
      options: { reduceOptions: { calcs: ['sum'] } },
      fieldConfig: { defaults: { unit: 'reqps', thresholds: { mode: 'absolute', steps: [{ value: 7, color: 'red' }] } } },
    } },
  },
});
const library = (id, uid) => ({ kind: 'LibraryPanel', spec: { id, title: uid, libraryPanel: { uid } } });
const spec = {
  title: 'Shop', timeSettings: { from: 'now-6h', to: 'now' },
  variables: [
    variable('env', 'staging'), variable('minstep', '30s'),
    variable('host', '$__all', { includeAll: true, allValue: '(?i:$env).*' }),
    variable('job', '$__all', { includeAll: true, query: { group: 'prometheus', datasource: { name: 'p' }, spec: { query: 'label_values(up{env="$env"},job)' } } }),
  ],
  elements: {
    errors: panel(1, 'HTTP Errors', [
      query('A', 'sum(rate(http_total{env="$env",host=~"$host",status=~"${status:regex}"}[$__rate_interval]))'),
      query('B', 'invisible', true),
    ]),
    totals: panel(2, 'HTTP Total', [query('A', 'sum_over_time(up{job=~"$job"}[$__range])'), query('B', 'bad')]),
    logs: library(3, 'logs-view'), derived: library(4, 'derived'), big: panel(5, 'Pods', [query('C', 'large')]),
    codes: panel(6, 'HTTP 4xx and 5xx', [
      query('A', 'requests{status=~"4..",env="$env"}'),
      query('B', 'requests{status=~"5..",env="$env"}'),
      query('C', 'hidden', true),
    ]),
  },
  layout: { kind: 'TabsLayout', spec: { tabs: [
    { spec: { title: 'Overview', variables: [variable('status', ['200'], { multi: true })], layout: { spec: { rows: [
      { spec: { title: 'General', layout: { spec: { items: ['errors', 'totals', 'big'].map(item) } } } },
      { spec: { title: 'Status', layout: { spec: { items: [item('codes')] } } } },
    ] } } } },
    { spec: { title: 'Logs', variables: [variable('ds', 'l')], layout: { spec: { items: ['logs', 'derived'].map(item) } } } },
  ] } },
};

function handler(req, res, u) {
  const path = u.pathname.slice('/grafana'.length);
  if (path === '/api/user') return json(res, { orgId: 1 });
  if (path === '/api/frontend/settings') return json(res, { namespace: 'default', datasources: { prom, loki } });
  if (path === '/apis/dashboard.grafana.app/v2/namespaces/default/dashboards/shop') return json(res, { spec });
  if (path === '/api/dashboards/uid/classic') return json(res, { dashboard: {
    title: 'Classic', panels: [{ type: 'row', title: 'Hidden row', collapsed: true, panels: [
      { id: 11, type: 'table', title: 'Workers', datasource: 'Metrics', targets: [
        { refId: 'A', expr: 'up', instant: true },
        { refId: 'B', expr: '$unknown' },
        { refId: 'C', expr: 'ignored', datasource: { type: 'mysql', uid: 'sql' } },
      ] },
    ] }],
  } });
  if (path === '/api/library-elements/logs-view') return json(res, { result: { model: {
    type: 'logs', datasource: { type: 'loki', uid: '${ds}' }, targets: [{ refId: 'A', expr: '{env="$env"} |= "$search"' }],
  } } });
  if (path === '/api/library-elements/derived') return json(res, { result: { model: {
    type: 'piechart', datasource: { uid: '-- Dashboard --' }, targets: [{ refId: 'A', panelId: 3 }],
  } } });
  if (path.endsWith('/label/job/values')) return json(res, { data: ['a.b', 'shop'] });
  if (path.endsWith('/loki/api/v1/query_range')) {
    const length = u.searchParams.get('query').includes('large') ? 10000 : 1500;
    const line = 'test line ' + 'x'.repeat(length) + ' timeout';
    const values = [['1760000000000000000', line], ['1760000000000000001', line]];
    return json(res, { data: { resultType: 'streams', result: [{ stream: { app: 'test' }, values }] } });
  }
  if (path.endsWith('/api/v1/query')) return json(res, { data: { resultType: 'vector', result: [{ metric: {}, value: [1760000000, '2'] }] } });
  if (path.endsWith('/api/v1/query_range')) {
    const expr = u.searchParams.get('query');
    if (expr === 'bad') return json(res, { error: 'invalid query' }, 400);
    const code = expr.match(/status=~"([45])\.\."/);
    const result = Array.from({ length: expr === 'large' ? 56 : 1 }, (_, id) => ({
      metric: code ? { status: code[1] + '00' } : { id: String(id) },
      values: [[1760000000, '1'], [1760000030, '3']],
    }));
    return json(res, { data: { resultType: 'matrix', result } });
  }
  json(res, {}, 404);
}

before(async () => {
  setCookies(sandbox.root, [{ path: '/grafana' }]);
  grafana = await startGrafana(handler);
  base = grafana.url + '/grafana';
  url = base + '/d/shop/title?orgId=1&from=now-5m&to=now&dtab=Overview&var-env=prod&var-host=$__all&var-status=500&var-status=503&var-search=';
  client = await startServer({ ...sandbox.env, PATH: process.env.PATH, GRAFANA_URL: base });
});

after(async () => {
  await client?.close();
  await grafana.close();
  sandbox.cleanup();
});

async function run(args = {}, name = 'grafana_panel') {
  const result = await client.callTool({ name, arguments: { url, ...args } });
  assert.ok(!result.isError, text(result));
  return text(result);
}
const queries = () => grafana.requests.filter(r => r.path.endsWith('/query_range') || r.path.endsWith('/query'));

test('both tools return the same title index for a dashboard without querying data', async () => {
  const start = grafana.requests.length;
  const out = await run({}, 'grafana_dashboards');
  assert.equal(await run(), out);
  assert.match(out, /4 of 6 panels/);
  assert.match(out, /Overview \/ General\n#1  HTTP Errors\n#2  HTTP Total\n#5  Pods/);
  assert.match(out, /Overview \/ Status\n#6  HTTP 4xx and 5xx/);
  assert.match(out, /grafana_panel.*panel=<ID>/);
  assert.doesNotMatch(out, /#3 |Variables|queries|query|reqps|http_total|joinByField/);
  const logs = await run({ tab: 'Logs', output: 'summary' });
  assert.match(logs, /#3  logs-view\n#4  derived/);
  assert.doesNotMatch(logs, /#1 |test line/);
  const single = await run({ url: base + '/d/classic/view', refId: 'A' });
  assert.match(single, /Hidden row\n#11  Workers/);
  assert.ok(!grafana.requests.slice(start).some(r => /proxy|library/.test(r.path)));
});

test('opening a dashboard UID keeps the selected tab in the URL for grafana_panel', async () => {
  const response = await client.callTool({ name: 'grafana_dashboards', arguments: { uid: 'shop', tab: 'Logs' } });
  assert.ok(!response.isError, text(response));
  const [link, ...index] = text(response).split('\n');
  assert.equal(new URL(link).searchParams.get('dtab'), 'Logs');
  assert.equal(await run({ url: link }), index.join('\n'));
  assert.match(index.join('\n'), /2 of 6 panels/);
});

test('inspection stays read-only for a direct panel link and a copied ID can override it', async () => {
  const direct = url + '&viewPanel=panel-3';
  const start = grafana.requests.length;
  const out = await run({ url: direct }, 'grafana_dashboards');
  assert.match(out, /#3  logs-view/);
  assert.doesNotMatch(out, /#1 |#4 |test line/);
  assert.ok(!grafana.requests.slice(start).some(r => /proxy|library/.test(r.path)));
  const data = await run({ url: direct, panel: '#1' });
  assert.match(data, /#1 .*HTTP Errors/);
  assert.doesNotMatch(data, /#3 |test line/);
  assert.equal(grafana.requests.slice(start).filter(r => /proxy|library/.test(r.path)).length, 1);
});

test('inspect returns saved targets, including hidden ones, without evaluating variables, queries or screenshots', async () => {
  const start = grafana.requests.length;
  const info = JSON.parse(await run({ panel: 1, inspect: true, link: true, screenshot: true }));
  assert.equal(info.id, 1);
  assert.equal(info.targets[0].expr, spec.elements.errors.spec.data.spec.queries[0].spec.query.spec.expr);
  assert.deepEqual(info.targets[0].datasource, { type: 'prometheus', uid: 'p' });
  assert.equal(info.targets[1].hide, true);
  const target = JSON.parse(await run({ panel: 2, refId: 'A', inspect: true }));
  assert.equal(target.targets.length, 1);
  assert.match(target.targets[0].expr, /\$job/);
  const library = JSON.parse(await run({ panel: 3, inspect: true }));
  assert.equal(library.datasource.uid, '${ds}');
  assert.equal(library.targets[0].expr, '{env="$env"} |= "$search"');
  const source = JSON.parse(await run({ panel: 4, inspect: true }));
  assert.equal(source.targets[0].panelId, 3);
  const bad = await client.callTool({ name: 'grafana_panel', arguments: { url, panel: 1, inspect: true, refId: 'unknown' } });
  assert.ok(bad.isError);
  assert.ok(!grafana.requests.slice(start).some(r => /proxy|render|\/ds\/query/.test(r.path)));
});

test('choosing one title returns both HTTP error classes together and skips every unrelated or hidden query', async () => {
  const start = grafana.requests.length;
  const out = await run({ panel: '4xx and 5xx' });
  const calls = grafana.requests.slice(start).filter(r => /proxy|library/.test(r.path));
  assert.deepEqual(calls.map(r => r.params.query), [
    'requests{status=~"4..",env="prod"}',
    'requests{status=~"5..",env="prod"}',
  ]);
  assert.equal(calls[0].params.start, calls[1].params.start);
  assert.equal(calls[0].params.end, calls[1].params.end);
  assert.match(out, /A  prometheus query:/);
  assert.equal(out.match(/^MATRIX/gm).length, 2);
  assert.match(out, /\{status="400"\}  \[1,3\]/);
  assert.match(out, /B  prometheus query:/);
  assert.match(out, /\{status="500"\}  \[1,3\]/);
  assert.doesNotMatch(out, /HTTP Total|Pods|hidden|ERR/);
});

test('a selected panel can summarize every query or retry a single refId', async () => {
  const summary = await run({ panel: 6, output: 'summary' });
  assert.equal(summary.match(/median=2/g).length, 2);
  const before = queries().length;
  const retry = await run({ panel: 6, refId: 'B' });
  assert.equal(queries().length, before + 1);
  assert.match(retry, /\{status="500"\}/);
  assert.doesNotMatch(retry, /\{status="400"\}/);
});

test('panel link resolves nested All, repeated and scoped variables, query macros, metadata and overrides', async () => {
  const before = queries().length;
  const out = await run({ url: url + '&viewPanel=panel-1', output: 'summary' });
  assert.equal(queries().length, before + 1);
  const { params } = queries().at(-1);
  assert.equal(params.query, 'sum(rate(http_total{env="prod",host=~"(?i:prod).*",status=~"(500|503)"}[60s]))');
  assert.equal(params.step, '30s');
  assert.equal(Number(params.end) - Number(params.start), 300);
  assert.match(out, /Unit: reqps.*\nThresholds.*7 \(red\)\nDisplay calculation: sum/);
  assert.match(out, /transformations not applied: joinByField/);
  assert.match(out, /median=2/);
  await run({ panel: 'HTTP Errors', vars: { env: 'qa' }, step: '1m', from: '1760000000', to: '1760000060' });
  assert.match(queries().at(-1).params.query, /env="qa".*\[75s\]/);
});

test('a selected panel resolves dynamic All and reports failures individually', async () => {
  const before = queries().length;
  const out = await run({ panel: 2 });
  const calls = queries().slice(before);
  assert.equal(calls.length, 2);
  assert.equal(new Set(calls.map(r => r.params.start)).size, 1);
  assert.equal(calls[0].params.query, 'sum_over_time(up{job=~"(a\\\\.b|shop)"}[300s])');
  assert.match(out, /B  ERR HTTP 400: invalid query/);
  assert.match(out, /\[1,3\]/);
});

test('one selection returns every series and sample even beyond 50 series', async () => {
  const out = await run({ panel: 5 });
  assert.equal(out.match(/\[1,3\]/g).length, 56);
  assert.match(out, /\{id="55"\}  \[1,3\]/);
  assert.doesNotMatch(out, /PARTIAL RESULT/);
});

test('a library panel can use another panel as a datasource and resolve an empty URL filter', async () => {
  const out = await run({ tab: 'Logs', panel: 4 });
  assert.match(out, /uses data from #3/);
  assert.match(out, /test line/);
  assert.equal(queries().at(-1).params.query, '{env="prod"} |= ""');
});

test('review links pin the selected tab and do not resolve unrelated data or dynamic labels', async () => {
  const first = grafana.requests.length;
  const out = await run({ panel: 3, reviewOnly: true, link: true, vars: { env: 'qa' } });
  const address = new URL(out.split('Panel: ')[1]);
  assert.equal(address.searchParams.get('dtab'), 'Logs');
  assert.equal(address.searchParams.get('viewPanel'), 'panel-3');
  assert.equal(address.searchParams.get('var-env'), 'qa');
  assert.equal(address.searchParams.get('var-search'), '');
  assert.deepEqual(address.searchParams.getAll('var-status'), ['500', '503']);
  await run({ panel: 2, reviewOnly: true, link: true });
  assert.ok(!grafana.requests.slice(first).some(r => r.path.includes('/proxy/')));
  assert.match(await run({ url: address.href }), /env="qa"/);
});

test('classic d-solo links support collapsed rows, instant queries, and explicit errors for unsupported targets', async () => {
  const out = await run({ url: base + '/d-solo/classic/view?panelId=11' });
  assert.match(out, /Hidden row \/ Workers/);
  assert.match(out, /VECTOR/);
  assert.match(out, /B  ERR Unresolved variable \$unknown/);
  assert.match(out, /C  ERR Unavailable or unsupported datasource/);
  assert.ok(queries().at(-1).path.endsWith('/p/api/v1/query'));
});

test('Explore indexes multiple panes and runs only the selected pane with its range', async () => {
  const panes = Object.fromEntries(['a', 'b'].map((id, i) => [id, {
    datasource: 'p', queries: [{ expr: 'up', refId: 'A' }], range: { from: `now-${i + 1}h`, to: 'now' },
  }]));
  const url = base + '/explore?panes=' + encodeURIComponent(JSON.stringify(panes));
  const before = queries().length;
  assert.match(await run({ url }), /#a  Explore a\n#b  Explore b/);
  assert.equal(queries().length, before);
  assert.match(await run({ url: base + '/explore?left=' + encodeURIComponent(JSON.stringify(panes.a)) }), /#left .*MATRIX/s);
  assert.match(await run({ url, panel: 'b' }), /#b .*MATRIX/s);
  assert.equal(queries().length, before + 2);
  assert.deepEqual(queries().slice(-2).map(({ params }) => +params.end - +params.start), [3600, 7200]);
});

test('foreign links, path lookalikes, wrong org and ambiguous panel selections fail safely', async () => {
  const count = grafana.requests.length;
  for (const bad of ['https://other.invalid/d/shop/name', base + '-copy/d/shop/name', base + '/d/../other', base + '/d-solo/shop/view']) {
    assert.throws(() => parseLink(bad, base));
    assert.equal((await client.callTool({ name: 'grafana_panel', arguments: { url: bad } })).isError, true);
  }
  assert.equal(grafana.requests.length, count);
  for (const args of [{ url: url.replace('orgId=1', 'orgId=2') }, { url, panel: 'HTTP' }, { url, panel: 999 }, { url, tab: 'Missing' }]) {
    const r = await client.callTool({ name: 'grafana_panel', arguments: args });
    assert.equal(r.isError, true);
  }
  assert.ok(!grafana.requests.slice(count).some(r => r.path.includes('/proxy/')));
});

test('compare shifts every visible metric target and only reads base logs', async () => {
  const before = queries().length;
  const args = { panel: 6, from: '1760000000', to: '1760000120', output: 'summary' };
  const out = await run({ ...args, compare: ['1d', '1w'] });
  assert.equal(queries().length, before + 6);
  const files = [...out.matchAll(/^File: (.+)$/gm)];
  assert.equal(files.length, 1);
  const saved = JSON.parse(await readFile(files[0][1], 'utf8'));
  assert.deepEqual(saved.queries.map(q => q.refId), ['A', 'A', 'A', 'B', 'B', 'B']);
  assert.ok(saved.queries.every(q => q.panelId === 6 && q.datasource === 'p' && q.step === '30s'));
  assert.ok(out.startsWith(saved.text));
  for (const [i, delta] of [0, 86400, 604800].entries()) {
    const single = await run({ ...args, from: String(1760000000 - delta), to: String(1760000120 - delta) });
    for (const row of single.split('\n').filter(line => line.startsWith('{status='))) assert.ok(out.includes(row));
    assert.equal(queries()[before + i].params.start, String(1760000000 - delta));
  }
  const n = queries().length;
  assert.match(await run({ panel: 3, compare: ['1d'] }), /test line[^]*Warning: compare skipped/);
  assert.equal(queries().length, n + 1);
});

test('a log panel returns repeated entries in full with one query', async () => {
  const before = queries().length;
  const lines = await run({ panel: 3, output: 'summary' });
  assert.doesNotMatch(lines, /File: /);
  assert.equal(lines.match(/test line x{1500} timeout/g).length, 2);
  assert.equal(queries().length, before + 1);
});

test('dashboard audit uses literal PromQL hints and flags invisible sources without running targets', async () => {
  const n = grafana.requests.length;
  const audit = args => run({ inspect: true, ...args }, 'grafana_dashboards').then(JSON.parse);
  const index = await audit({});
  assert.equal(index.panels.length, 4);
  const first = index.panels[0];
  assert.deepEqual(first.targets[0].metricNames, ['http_total']);
  assert.equal(first.targets[0].datasource.name, 'Metrics');
  assert.equal(first.targets[1].hidden, true);
  const filtered = await audit({ datasource: 'PROMETHEUS', contains: 'status=~"4.."' });
  assert.deepEqual(filtered.panels.map(p => p.id), [6]);
  assert.deepEqual(filtered.panels[0].targets.map(t => t.refId), ['A']);
  const classic = await audit({ url: base + '/d/classic' });
  assert.equal(classic.panels[0].targets[0].datasource.uid, 'p');
  assert.equal(classic.panels[0].targets[2].datasource.status, 'notVisible');
  assert.ok(!grafana.requests.slice(n).some(r => /proxy|library|render|ds\/query/.test(r.path)));
});

test('selected panel batches share the dashboard and reuse equivalent queries across references', async () => {
  const root = base + '/d/shop?var-search=timeout';
  const n = grafana.requests.length;
  const out = await run({ url: root, panels: [3, 4, 3, 777] });
  // Both panels show the two original occurrences from a single Loki response.
  assert.equal(out.match(/test line/g).length, 4);
  assert.match(out, /#777  ERR/);
  const calls = grafana.requests.slice(n);
  assert.equal(calls.filter(r => r.path.includes('/dashboards/shop')).length, 1);
  assert.equal(calls.filter(r => r.path.endsWith('/query_range')).length, 1);
  assert.equal(calls.filter(r => r.path.endsWith('/logs-view')).length, 1);
  const count = queries().length;
  const inspected = JSON.parse(await run({ panels: [6, 1, 777], inspect: true }));
  assert.equal(inspected.items[0].targets.length, 3);
  assert.equal(inspected.items[1].id, 1);
  assert.match(inspected.items[2].error, /not found/);
  assert.equal(queries().length, count);
  const data = JSON.parse(await run({ panels: [6, 2], format: 'json' }));
  assert.deepEqual(data.queries.map(q => [q.panelId, q.refId]), [[6, 'A'], [6, 'B'], [2, 'A']]);
  assert.match(data.text, /invalid query/);
  const start = grafana.requests.length;
  for (const args of [{ panel: 1 }, { url: root + '&viewPanel=1' }, { link: true }, { panels: [] }, { panels: Array(11).fill(6) }]) {
    const response = await client.callTool({ name: 'grafana_panel', arguments: { url, panels: [6], ...args } });
    assert.ok(response.isError);
  }
  assert.equal(grafana.requests.length, start);
});

test('oversized log batches retain every occurrence and do not claim to have saved metric samples', async () => {
  const out = await run({ panels: [3, 4], vars: { search: 'large' }, output: 'summary' });
  assert.match(out, /too large/);
  assert.doesNotMatch(out, /Statistics|metric samples/);
  const stored = JSON.parse(await readFile(out.split('\nFile: ')[1], 'utf8'));
  assert.equal(stored.text.match(/test line x{10000} timeout/g).length, 4);
});
