import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { json, makeRoot, setCookies, startGrafana, startServer, text } from './helpers.js';

const sandbox = makeRoot();
const temp = sandbox.env.TMPDIR;
const datasources = {
  custom: {
    name: 'Warehouse', uid: 'warehouse-1', type: 'example-sql',
    meta: { name: 'Example SQL', backend: true, info: { version: '2.0' } },
    jsonData: { customHeader: 'private' }, url: 'https://private.invalid', user: 'private', secureJsonData: { password: 'private' },
  },
  frontend: { name: 'Local', uid: 'local', type: 'browser-only', meta: { backend: false } },
  logs: { name: 'Logs', uid: 'l', type: 'loki' },
  metrics: { name: 'Metrics', uid: 'p', type: 'prometheus', isDefault: true },
};
const query = { refId: 'B', rawSql: 'SELECT 1', options: { fields: [1, 2, null], flag: false } };
const raw = '{ "results": { "B": { "frames": [{"data":{"values":[[9223372036854775807]]}}] } } }\n';
const big = JSON.stringify({ results: { A: { frames: ['🌐'.repeat(50_000)] } } });
const posts = [];
let grafana, client;

async function handler(req, res, url) {
  if (url.pathname === '/g/api/frontend/settings') return json(res, { datasources });
  if (url.pathname === '/g/api/dashboards/uid/sample') {
    return json(res, { dashboard: { title: 'Example', panels: [
      { id: 7, title: 'Totals', datasource: { type: 'example-sql', uid: 'warehouse-1' }, targets: [query] },
    ] } });
  }
  if (url.pathname !== '/g/api/ds/query') return json(res, {}, 404);
  let body = '';
  for await (const chunk of req.setEncoding('utf8')) body += chunk;
  const payload = JSON.parse(body);
  posts.push({ method: req.method, headers: req.headers, payload });
  const { scenario } = payload.queries[0];
  if (scenario === 'redirect') return res.writeHead(302, { location: '/g/elsewhere' }).end();
  if (scenario === 'login') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>sign in</html>');
  if (typeof scenario === 'number') return json(res, { results: { A: { error: 'plugin error' } } }, scenario);
  res.writeHead(scenario === 'largeError' ? 400 : 200, { 'Content-Type': 'application/json' });
  if (scenario === 'interrupted') {
    res.write(big);
    return setTimeout(() => res.destroy(), 50);
  }
  if (scenario === 'large' || scenario === 'largeError') {
    const bytes = Buffer.from(big);
    res.write(bytes.subarray(0, 1000));
    res.write(bytes.subarray(1000, 33001));
    return res.end(bytes.subarray(33001));
  }
  if (scenario === 'exact') return res.end(JSON.stringify('x'.repeat(32766)));
  if (scenario === 'unicode') return res.end(JSON.stringify('é'.repeat(16384)));
  res.end(raw);
}

before(async () => {
  setCookies(sandbox.root, [{}]);
  grafana = await startGrafana(handler);
  client = await startServer({ ...sandbox.env, PATH: process.env.PATH, GRAFANA_URL: grafana.url + '/g' });
});

after(async () => {
  await client?.close();
  await grafana.close();
  sandbox.cleanup();
});

async function call(name, args = {}, error = false) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(Boolean(result.isError), error, text(result).slice(0, 160));
  return text(result);
}

const submit = (model, error = false) => call('grafana_query', { datasource: 'warehouse-1', query: model }, error);

test('discovery includes arbitrary plugins but excludes connection details and keeps specialized lists separate', async () => {
  const all = await call('grafana_datasources');
  assert.doesNotMatch(all, /private|secureJsonData|customHeader|cookie/);
  assert.equal(JSON.parse(all).count, 4);
  assert.equal(JSON.parse(await call('grafana_datasources', { datasource: 'Local' })).datasources[0].backend, false);
  const filtered = JSON.parse(await call('grafana_datasources', { type: 'SQL' }));
  assert.deepEqual(filtered.datasources, [{
    uid: 'warehouse-1', type: 'example-sql', name: 'Warehouse', isDefault: false,
    plugin: 'Example SQL', version: '2.0', backend: true,
  }]);
  assert.equal(JSON.parse(await call('grafana_datasources', { type: 'missing' })).count, 0);
  assert.doesNotMatch(await call('loki_datasources'), /Warehouse|Metrics/);
  assert.doesNotMatch(await call('prom_datasources'), /Warehouse|Logs/);
});

test('inspection of a foreign plugin gives a reusable query without any data or image requests', async () => {
  const url = grafana.url + '/g/d/sample/title';
  const start = grafana.requests.length;
  const model = JSON.parse(await call('grafana_panel', { url, panel: 7, inspect: true, screenshot: true }));
  assert.deepEqual(grafana.requests.slice(start).map(r => r.path), ['/g/api/frontend/settings', '/g/api/dashboards/uid/sample']);
  assert.deepEqual(model.targets, [query]);
  assert.equal(model.datasource.uid, 'warehouse-1');
  const result = await call('grafana_query', { datasource: model.datasource.uid, query: model.targets[0], from: '1760000000', to: '1760000300' });
  assert.equal(result, raw, 'preserves whitespace and integers beyond Number.MAX_SAFE_INTEGER');
  const { method, headers, payload } = posts.at(-1);
  assert.equal(method, 'POST');
  assert.equal(headers.cookie, 'grafana_session=good');
  assert.equal(headers['content-type'], 'application/json');
  assert.deepEqual(payload, { from: '1760000000000', to: '1760000300000', queries: [{ ...query, datasource: model.datasource }] });
});

test('the explicit source wins, no plugin configuration is injected and a default hour is resolved once', async () => {
  const model = { datasource: { uid: 'other', type: 'wrong' }, nested: { query: '$raw', arguments: [0, 'á', true] } };
  await call('grafana_query', { datasource: 'wArEhOuSe', query: model });
  const { from, to, queries } = posts.at(-1).payload;
  assert.equal(+to - +from, 3600000);
  assert.deepEqual(queries, [{ ...model, datasource: { uid: 'warehouse-1', type: 'example-sql' }, refId: 'A' }]);
  for (const uid of ['l', 'p', 'local']) {
    await call('grafana_query', { datasource: uid, query: { expr: 'arbitrary' } });
    assert.equal(posts.at(-1).payload.queries[0].datasource.uid, uid);
  }
});

test('unknown and ambiguous names, missing query objects and invalid times never submit requests', async () => {
  const before = posts.length;
  datasources.other = { uid: 'other', name: 'warehouse', type: 'other' };
  try {
    for (const args of [{ datasource: 'unknown', query }, { datasource: 'Warehouse', query }, { query },
      { datasource: 'p', query: 'bad' }, { datasource: 'p', query, from: 'now', to: 'now-1h' }]) {
      await call('grafana_query', args, true);
    }
    assert.equal(posts.length, before);
  } finally {
    delete datasources.other;
  }
});

test('the 32 KiB limit counts bytes and spills the complete stream to unique private files', async () => {
  assert.equal(await submit({ scenario: 'exact' }), JSON.stringify('x'.repeat(32766)));
  const paths = new Set();
  for (const scenario of ['large', 'large', 'unicode', 'largeError']) {
    const expected = scenario === 'unicode' ? JSON.stringify('é'.repeat(16384)) : big;
    const notice = await submit({ scenario }, scenario === 'largeError');
    if (scenario === 'largeError') assert.match(notice, /^ERR HTTP 400/);
    assert.match(notice, /Response too large/);
    assert.ok(notice.includes(String(Buffer.byteLength(expected))));
    assert.doesNotMatch(notice, /🌐|éé/);
    const file = notice.split('\nFile: ')[1];
    assert.ok(isAbsolute(file));
    assert.equal(dirname(file), resolve(temp));
    assert.equal(await readFile(file, 'utf8'), expected);
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
    paths.add(file);
  }
  assert.equal(paths.size, 4);
});

test('an interrupted stream removes the partial file and never repeats the POST', async () => {
  const files = await readdir(temp);
  const count = posts.length;
  assert.doesNotMatch(await submit({ scenario: 'interrupted' }, true), /File: /);
  assert.equal(posts.length, count + 1);
  assert.deepEqual(await readdir(temp), files);
});

test('HTTP errors, login pages, redirects and rate limits never replay a raw query', async () => {
  for (const scenario of [400, 401, 403, 429, 500, 'redirect', 'login']) {
    const count = posts.length;
    const message = await submit({ scenario }, true);
    assert.equal(posts.length, count + 1);
    if (scenario === 400) assert.match(message, /HTTP 400.*plugin error/);
  }
  assert.ok(!grafana.requests.some(r => r.path.endsWith('/elsewhere')));
});

test('format=json only changes a raw oversized response notice, never its contents or number of POSTs', async () => {
  const n = posts.length;
  const args = { datasource: 'warehouse-1', format: 'json', query };
  assert.equal(await call('grafana_query', args), raw);
  const file = JSON.parse(await call('grafana_query', { ...args, query: { scenario: 'large' } }));
  assert.equal(file.bytes, Buffer.byteLength(big));
  assert.equal(await readFile(file.file, 'utf8'), big);
  assert.equal(posts.length, n + 2);
});
