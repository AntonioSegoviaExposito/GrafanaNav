import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { json, makeRoot, setCookies, settings, startGrafana, startServer, text } from './helpers.js';

const sandbox = makeRoot();
let grafana, client, base;

const folder = (uid, title, folderUid) => ({ type: 'dash-folder', uid, title, folderUid });
const dashboard = (uid, title, folderUid, tags = []) => ({
  type: 'dash-db', uid, title, folderUid, tags, description: 'omit description', url: '/d/' + uid + '/slug',
});
const catalog = [
  folder('web', 'Tech/Experiences'), folder('mobile', 'Mobile'), folder('large', 'Large'),
  folder('web-team', 'Team', 'web'), folder('mobile-team', 'Team', 'mobile'),
  dashboard('root', 'Home'), dashboard('shop', 'Accounts Overview', 'web', ['service']),
  dashboard('other', 'Accounts Errors', 'mobile', ['alerts']), dashboard('inner', 'Nested', 'web-team'),
  ...Array.from({ length: 101 }, (_, i) => dashboard('id-' + i, 'Graph ' + i, 'large', i < 100 ? ['first'] : [])),
  ...Array.from({ length: 101 }, (_, i) => folder('q-' + i, 'Queue ' + i, 'mobile-team')),
];

function handler(req, res, u) {
  if (u.pathname === '/g/api/search') {
    const { type, dashboardUIDs, folderUIDs, query, tag, page, limit } = Object.fromEntries(u.searchParams);
    if (query === 'invalid') return json(res, {});
    if (query === 'unscoped') return json(res, [dashboard('outside', 'Another folder', 'other')]);
    const rows = catalog.filter(h =>
      (!type || h.type === type) &&
      (!dashboardUIDs || h.uid === dashboardUIDs) &&
      (!folderUIDs || (h.folderUid || 'general') === folderUIDs) &&
      (!query || h.title.toLowerCase().includes(query.toLowerCase())) &&
      (!tag || h.tags?.includes(tag)));
    return json(res, rows.slice((page - 1) * limit, page * limit).map(h => ({
      ...h, folderTitle: catalog.find(f => f.uid === h.folderUid)?.title,
    })));
  }
  if (u.pathname === '/g/api/frontend/settings') return json(res, settings);
  if (u.pathname.startsWith('/g/api/dashboards/uid/id-')) return json(res, { dashboard: {
    title: 'Graph', panels: [{ id: 1, title: 'Test', targets: [{ expr: 'up' }] }],
  } });
  if (u.pathname === '/g/api/dashboards/uid/measurements') return json(res, { dashboard: {
    title: 'Measurements', panels: [{ id: 2, datasource: { type: 'influxdb', uid: 'old' },
      targets: ['orders_value', '"db"."rp"."orders.value"', 'db..orders_value', 'db.$rp.$metric'].map(name =>
        ({ query: 'SELECT mean("value") FROM ' + name + ' WHERE $timeFilter' })),
    }],
  } });
  if (u.pathname === '/g/api/dashboards/uid/legacy') return json(res, {
    meta: { updated: '2026-02-01T00:00:00Z' },
    dashboard: { title: 'Legacy', tags: ['legacy'], panels: [
      { id: 1, title: 'Mixed', datasource: { type: 'influxdb', uid: 'missing' }, targets: [
        { refId: 'A', query: 'SELECT * FROM "api_value"' },
        { refId: 'B', measurement: 'total_value', datasource: { type: 'influxdb', uid: '$source' } },
        { refId: 'C', expr: 'sum by (job) (rate(io_value{host="web"}[5m]))', datasource: { type: 'prometheus', uid: 'p' } },
      ] },
    ] },
  });
  if (u.pathname === '/g/api/dashboards/uid/shop') return json(res, { dashboard: {
    title: 'Accounts Overview', panels: [
      { id: 7, title: 'HTTP Errors', targets: [{ refId: 'A', expr: 'hidden until inspection' }] },
      { id: 9, title: 'Traffic', libraryPanel: { uid: 'shared' } },
    ],
  } });
  json(res, {}, 404);
}

before(async () => {
  setCookies(sandbox.root, [{ path: '/g' }]);
  grafana = await startGrafana(handler);
  base = grafana.url + '/g';
  client = await startServer({ ...sandbox.env, PATH: process.env.PATH, GRAFANA_URL: base });
});

after(async () => {
  await client?.close();
  await grafana.close();
  sandbox.cleanup();
});

async function run(args = {}, error = false) {
  const response = await client.callTool({ name: 'grafana_dashboards', arguments: args });
  assert.equal(Boolean(response.isError), error, text(response));
  return text(response);
}

test('root and folder browsing lists only direct children and treats slashes literally', async () => {
  const start = grafana.requests.length;
  const root = await run();
  assert.match(root, /3 folders.*1 dashboard/);
  assert.match(root, /web \| Tech\/Experiences/);
  assert.match(root, /root \| Home/);
  assert.doesNotMatch(root, /Accounts|Team|Nested|https?:|omit description/);
  const web = await run({ folder: 'web' });
  assert.equal(web, await run({ folder: 'experiences' }));
  assert.equal(web, await run({ folder: 'Tech/Experiences' }));
  assert.match(web, /web-team \| Team/);
  assert.match(web, /shop \| Accounts Overview/);
  assert.doesNotMatch(web, /Nested|Mobile|Home|omit description/);
  assert.match(await run({ folder: 'web-team' }), /inner \| Nested/);
  assert.ok(grafana.requests.slice(start).every(r => r.path === '/g/api/search'));
});

test('global search groups matches by parent and combines tags, titles and folder scope', async () => {
  const global = await run({ query: 'Accounts' });
  assert.match(global, /Tech\/Experiences \(folder=web\)\nshop \| Accounts Overview/);
  assert.match(global, /Mobile \(folder=mobile\)\nother \| Accounts Errors/);
  assert.doesNotMatch(global, /omit description|\/d\/|service|alerts/);
  assert.match(await run({ tag: 'service' }), /shop \| Accounts/);
  const scoped = await run({ query: 'accounts', folder: 'web', tag: 'service' });
  assert.match(scoped, /shop \| Accounts/);
  assert.doesNotMatch(scoped, /Team|Errors/);
  assert.match(await run({ query: 'accounts', folder: 'web', tag: 'alerts' }), /0 dashboards/);
  assert.match(await run({ query: 'Tech/Experiences' }), /web \| Tech\/Experiences/);
});

test('ambiguous folder names return candidates, missing folders never fall back to global search', async () => {
  const start = grafana.requests.length;
  const candidates = await run({ folder: 'Team' });
  assert.match(candidates, /Several folders/);
  assert.match(candidates, /Tech\/Experiences \(folder=web\)\nweb-team \| Team/);
  assert.match(candidates, /Mobile \(folder=mobile\)\nmobile-team \| Team/);
  assert.doesNotMatch(candidates, /Nested/);
  assert.match(await run({ folder: 'missing' }, true), /No accessible folder/);
  assert.ok(grafana.requests.slice(start).every(r => r.params.type === 'dash-folder'));
});

test('100 entries per page with an accurate continuation even for an exact multiple', async () => {
  const first = await run({ folder: 'large' });
  assert.match(first, /100 dashboards/);
  assert.match(first, /page=2/);
  const second = await run({ folder: 'large', page: 2 });
  assert.doesNotMatch(second, /More results/);
  assert.deepEqual(Array.from((first + '\n' + second).matchAll(/^id-(\d+) \|/gm), m => Number(m[1])),
    Array.from({ length: 101 }, (_, i) => i));
  const exact = await run({ tag: 'first' });
  assert.match(exact, /100 dashboards/);
  assert.doesNotMatch(exact, /More results/);
});

test('a single candidate on the last page stays a choice, while a unique exact title opens the folder', async () => {
  const last = await run({ folder: 'Queue', page: 2 });
  assert.match(last, /Several folders/);
  assert.match(last, /q-100 \| Queue 100/);
  assert.doesNotMatch(last, /More results/);
  const exact = await run({ folder: 'queue 1' });
  assert.match(exact, /Queue 1 \(folder=q-1\).*0 folders.*0 dashboards/);
});

test('opening a UID returns one reusable URL and the same panel index as opening a link', async () => {
  const start = grafana.requests.length;
  const [url, ...index] = (await run({ uid: 'shop' })).split('\n');
  assert.equal(url, base + '/d/shop');
  assert.equal(index.join('\n'), await run({ url: base + '/d/shop/traffic' }));
  assert.match(index.join('\n'), /#7  HTTP Errors\n#9  Traffic/);
  assert.doesNotMatch(index.join('\n'), /hidden until inspection|https?:/);
  assert.doesNotMatch(await run({ uid: 'shop', panel: 7 }), /Traffic/);
  const panel = await client.callTool({ name: 'grafana_panel', arguments: { url, panel: 7, inspect: true } });
  assert.equal(JSON.parse(text(panel)).targets[0].expr, 'hidden until inspection');
  assert.ok(grafana.requests.slice(start).every(r => ['/g/api/frontend/settings', '/g/api/dashboards/uid/shop'].includes(r.path)));
});

test('invalid selectors fail before HTTP and malformed or unscoped search results are rejected', async () => {
  const start = grafana.requests.length;
  for (const args of [
    { panel: 0 }, { tab: 'Logs' }, { uid: 'shop', folder: 'web' }, { uid: 'shop', page: 1 },
    { uid: 'shop', url: base + '/d/shop' }, { url: base + '/d/shop', query: 'x' },
    { uid: '../other' }, { uid: 'shop?viewPanel=7' }, { folder: '  ' }, { query: '' }, { page: 0 }, { page: 2.5 },
  ]) await run(args, true);
  assert.equal(grafana.requests.length, start);
  assert.match(await run({ query: 'invalid' }, true), /Unsupported Grafana/);
  assert.match(await run({ folder: 'web', query: 'unscoped' }, true), /outside the requested folder/);
});

test('JSON search returns catalog metadata without opening the results or exposing unrelated fields', async () => {
  const n = grafana.requests.length;
  const result = JSON.parse(await run({ query: 'Accounts', format: 'json' }));
  assert.deepEqual(result.items.map(r => [r.uid, r.folderUid, r.folderTitle, r.tags]), [
    ['shop', 'web', 'Tech/Experiences', ['service']], ['other', 'mobile', 'Mobile', ['alerts']],
  ]);
  assert.equal(result.items[0].updated, undefined);
  assert.equal(result.items[0].description, undefined);
  assert.equal(grafana.requests.length, n + 1);
  const ambiguous = JSON.parse(await run({ folder: 'Team', format: 'json' }));
  assert.equal(ambiguous.items.length, 2);
  assert.match(ambiguous.heading, /Several folders/);
  const index = JSON.parse(await run({ uid: 'shop', format: 'json' }));
  assert.deepEqual(index.panels.map(p => p.id), [7, 9]);
  assert.equal(index.panelCount, 2);
  assert.equal(index.url, base + '/d/shop');
  assert.doesNotMatch(JSON.stringify(index), /hidden until/);
});

test('batch reads share settings, preserve order, deduplicate and isolate inaccessible dashboards', async () => {
  const n = grafana.requests.length;
  const result = JSON.parse(await run({ uids: ['shop', 'missing', 'shop'] }));
  assert.deepEqual(result.items.map(d => d.uid), ['shop', 'missing']);
  assert.equal(result.items[0].panels.length, 2);
  assert.match(result.items[1].error, /404/);
  assert.deepEqual(grafana.requests.slice(n).map(r => r.path), [
    '/g/api/frontend/settings', '/g/api/dashboards/uid/shop', '/g/api/dashboards/uid/missing',
  ]);
});

test('audit scopes discovery before reading definitions and reports uninspected library references separately', async () => {
  const n = grafana.requests.length;
  const result = JSON.parse(await run({ folder: 'web', query: 'Accounts', contains: 'HIDDEN' }));
  assert.equal(result.scanned, 1);
  assert.deepEqual(result.items[0].panels.map(p => p.id), [7]);
  assert.equal(result.items[0].uninspectedLibraries[0].uid, 'shared');
  assert.equal(grafana.requests.at(-1).path, '/g/api/dashboards/uid/shop');
  assert.ok(!grafana.requests.slice(n).some(r => /library|proxy|query/.test(r.path)));
  const none = JSON.parse(await run({ contains: 'other', uid: 'shop' }));
  assert.deepEqual(none.panels, []);
  assert.deepEqual(none.uninspectedLibraries.map(p => p.id), [9]);
});

test('content search pages through ten candidates even with no matching panels', async () => {
  const n = grafana.requests.length;
  const result = JSON.parse(await run({ folder: 'large', datasource: 'logs', page: 2 }));
  assert.equal(result.scanned, 10);
  assert.equal(result.nextPage, 3);
  assert.equal(result.items.length, 0);
  const opened = grafana.requests.slice(n).filter(r => r.path.includes('/dashboards/uid/'));
  assert.equal(opened.length, 10);
  assert.equal(opened[0].path, '/g/api/dashboards/uid/id-10');
  const last = JSON.parse(await run({ folder: 'large', contains: 'nothing', page: 11 }));
  assert.equal(last.scanned, 1);
  assert.equal(last.nextPage, undefined);
});

test('typos and incompatible batch modes never broaden the search or issue requests', async () => {
  const start = grafana.requests.length;
  assert.match(await run({ search: 'web' }, true), /search.*query/);
  for (const args of [
    { uids: [] }, { uids: Array(11).fill('shop') }, { uids: ['../'] }, { uids: ['shop'], uid: 'shop' },
    { uids: ['shop'], annotations: true }, { uids: ['shop'], panel: 7 }, { uids: ['shop'], folder: 'web' },
    { inspect: true }, { inspect: true, variables: true, uid: 'shop' }, { contains: ' ' }, { datasource: '', folder: 'web' },
  ]) await run(args, true);
  assert.equal(grafana.requests.length, start);
});

test('source and query filters apply to the same target and retain metadata without exposing models', async () => {
  const args = { uid: 'legacy', datasource: 'INFLUXDB', contains: '_value' };
  const out = JSON.parse(await run(args));
  assert.deepEqual(out.tags, ['legacy']);
  assert.equal(out.updated, '2026-02-01T00:00:00Z');
  const targets = out.panels[0].targets;
  assert.deepEqual(targets.map(t => t.metricNames), [['api_value'], ['total_value']]);
  assert.deepEqual(targets.map(t => t.datasource.status), ['notVisible', 'variable']);
  assert.doesNotMatch(JSON.stringify(out), /SELECT/);
  assert.deepEqual(JSON.parse(await run({ ...args, contains: 'io_value' })).panels, []);
  const prom = JSON.parse(await run({ ...args, datasource: 'p' }));
  assert.deepEqual(prom.panels[0].targets[0].metricNames, ['io_value']);
});

test('InfluxQL hints distinguish the measurement from the database and retention policy', async () => {
  const { panels } = JSON.parse(await run({ uid: 'measurements', inspect: true }));
  assert.deepEqual(panels[0].targets.map(t => t.metricNames), [
    ['orders_value'], ['orders.value'], ['orders_value'], undefined,
  ]);
});
