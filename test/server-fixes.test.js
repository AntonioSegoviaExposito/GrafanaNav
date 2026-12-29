import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { json, makeRoot, setCookies, settings, startGrafana, startServer, text } from './helpers.js';

const sandbox = makeRoot();
let grafana;
let client;

const T0 = 1_760_000_000_000_000_000n; // ns
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8'));
const HUGE = `${'x'.repeat(150_000)}needle`; // a match past the first 100000 characters

before(async () => {
  setCookies(sandbox.root, [{ name: 'grafana_session', value: 'good' }]);
  grafana = await startGrafana((req, res, url) => {
    if (url.pathname === '/api/frontend/settings') return json(res, settings);
    if (url.pathname.endsWith('/query_range')) {
      const lines = url.searchParams.get('query').includes('huge')
        ? [[String(T0), `needle ${HUGE}`]]
        : [[String(T0 + 2_000_000n), 'c'], [String(T0 + 1_000_000n), 'b'], [String(T0), 'a']];
      return json(res, { status: 'success', data: { resultType: 'streams', result: [{ stream: { app: 'api' }, values: lines }] } });
    }
    json(res, {}, 404);
  });
  client = await startServer({ ...sandbox.env, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? '', GRAFANA_URL: grafana.url });
});

after(async () => {
  await client?.close();
  await grafana.close();
  sandbox.cleanup();
});

test('only the generic datasource query may mutate data and is non-idempotent', async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t => t.name).sort(), ['grafana_alerts', 'grafana_dashboards', 'grafana_datasources', 'grafana_panel', 'grafana_query', 'grafana_trace', 'loki_datasources', 'loki_labels', 'loki_query', 'prom_datasources', 'prom_labels', 'prom_query']);
  for (const t of tools) {
    assert.equal(t.annotations.openWorldHint, true);
    assert.equal(t.annotations.readOnlyHint, t.name !== 'grafana_query', t.name);
  }
  const raw = tools.find(t => t.name === 'grafana_query');
  assert.equal(raw.annotations.destructiveHint, true);
  assert.equal(raw.annotations.idempotentHint, false);
});

test('the server version comes from package.json', () => {
  assert.equal(client.getServerVersion().version, pkg.version);
});

test('a Loki-only installation keeps its default and does not send PromQL to Loki', async () => {
  const before = grafana.requests.length;
  const result = await client.callTool({ name: 'prom_query', arguments: { query: 'up' } });
  assert.equal(result.isError, true);
  assert.match(text(result), /no Prometheus datasource/);
  assert.ok(grafana.requests.slice(before).every(r => r.path === '/api/frontend/settings'));
  const args = { query: '{app="api"}', from: '1760000000', to: '1760000600' };
  const run = async options => text(await client.callTool({ name: 'loki_query', arguments: { ...args, ...options } }));
  const logs = await run({});
  assert.match(logs, /STREAMS.*Loki/);
  assert.match(logs, /3 local patterns/);
  assert.doesNotMatch(await run({ groupPatterns: false }), /local patterns/);
  assert.equal(await run({ output: 'summary' }), logs);
});

test('paging backward uses edge + 1 ns because Loki\'s end is exclusive', async () => {
  const out = text(await client.callTool({ name: 'loki_query', arguments: { query: '{app="api"}', limit: 3 } }));
  assert.ok(out.includes(`to="${T0 + 1n}"`), out);
});

test('paging forward starts at the edge itself', async () => {
  const out = text(await client.callTool({ name: 'loki_query', arguments: { query: '{app="api"}', limit: 3, direction: 'forward' } }));
  assert.ok(out.includes(`from="${T0 + 2_000_000n}"`), out);
});

test('extract only looks at the first 100000 characters of a line and says when a cap hid matches', async () => {
  const out = text(await client.callTool({ name: 'loki_query', arguments: { query: '{huge="1"}', extract: 'needle' } }));
  const line = out.split('\n').find(l => l.includes('needle'));
  assert.equal((line.match(/needle/g) ?? []).length, 1); // the match at the start, not the one past the cap

  const miss = text(await client.callTool({ name: 'loki_query', arguments: { query: '{huge="1"}', extract: 'xneedle' } }));
  assert.ok(miss.includes('(no `extract` match in first 100000 chars)'), miss);
});
