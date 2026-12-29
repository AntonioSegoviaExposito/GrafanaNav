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
