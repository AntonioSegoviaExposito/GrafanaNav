import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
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
      if (url.searchParams.get('query') === '{app="payments"}') {
        const values = Array.from({ length: 100 }, (_, i) => [String(T0 + BigInt(i)), JSON.stringify({
          message: 'Payment failed', reason: i === 0 ? 'Database timeout' : 'Insufficient funds',
        })]);
        return json(res, { data: { resultType: 'streams', result: [{ stream: { app: 'payments' }, values }] } });
      }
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
  assert.deepEqual(tools.map(t => t.name).sort(), ['grafana_alerts', 'grafana_dashboards', 'grafana_datasources', 'grafana_panel', 'grafana_query', 'grafana_trace', 'loki_datasources', 'loki_labels', 'loki_query', 'prom_datasources', 'prom_labels', 'prom_query', 'tempo_query']);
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
  assert.deepEqual(logs.split('\n').slice(-3).map(line => line.split('  ').at(-1)), ['c', 'b', 'a']);
  assert.equal(await run({ output: 'summary' }), logs);
});

test('all occurrences and a rare cause stay visible for the same JSON message', async () => {
  const out = text(await client.callTool({ name: 'loki_query', arguments: { query: '{app="payments"}' } }));
  assert.equal(out.match(/Insufficient funds/g).length, 99);
  assert.equal(out.match(/Database timeout/g).length, 1);
  assert.match(out, /Next page:/);
});

test('long log lines stay complete unless the caller requests a character limit', async () => {
  const args = { query: '{huge="1"}', from: '1760000000', to: '1760000600' };
  const run = async options => text(await client.callTool({ name: 'loki_query', arguments: { ...args, ...options } }));
  const full = await run({});
  assert.ok(full.endsWith(`needle ${HUGE}`));
  assert.equal(await run({ maxLineLength: 0 }), full);
  assert.match(await run({ maxLineLength: 12 }), /needle xxxxx… \[\+\d+ chars\]$/);
  assert.match(await run({ maxLineLength: 12, truncate: 'middle' }), /needle… \[\+\d+ chars\] …needle$/);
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

test('tools/list alone exposes discovery, concrete examples and optional filters within the old catalog size', async () => {
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map(t => [t.name, t]));
  const dashboards = byName.grafana_dashboards;
  const validator = new AjvJsonSchemaValidator();
  assert.deepEqual(dashboards.inputSchema.required ?? [], []);
  assert.deepEqual(byName.grafana_panel.inputSchema.required, ['url']);
  for (const tool of tools) assert.ok(tool.inputSchema.properties.format.enum.includes('json'), tool.name);
  for (const [name, sample] of [
    ['grafana_dashboards', { query: 'checkout' }], ['grafana_dashboards', { tag: 'payments' }],
    ['grafana_dashboards', { uid: 'shop', variables: true }], ['grafana_dashboards', { folder: 'web' }],
    ['prom_labels', { label: '__name__', contains: 'http' }], ['prom_labels', { selector: 'up', label: 'job' }],
    ['prom_query', { query: 'up', instant: true }],
    ['prom_query', { query: 'group by (slot,topic) (queue_depth)', instant: true, output: 'labels' }],
    ['tempo_query', { query: '{ status = error }' }],
    ['tempo_query', { query: '{} | rate() by (resource.service.name)', step: '30s' }],
    ['grafana_dashboards', { uids: ['shop', 'api'], inspect: true }],
  ]) {
    const tool = byName[name];
    assert.ok(tool.description.includes(JSON.stringify(sample)), name);
    const result = validator.getValidator(tool.inputSchema)(sample);
    assert.ok(result.valid, name + ' ' + result.errorMessage);
  }
  assert.ok(Buffer.byteLength(JSON.stringify({ tools })) < 29318);
});

test('a misspelled label search points to contains before any HTTP request', async () => {
  const start = grafana.requests.length;
  for (const name of ['prom_labels', 'loki_labels']) {
    const r = await client.callTool({ name, arguments: { search: 'http' } });
    assert.ok(r.isError);
    assert.match(text(r), /search.*contains/);
  }
  assert.equal(grafana.requests.length, start);
});

test('JSON log output keeps duplicate entries, nanoseconds and original lines and refuses text-only filters', async () => {
  const args = { query: '{app="payments"}', format: 'json' };
  const result = await client.callTool({ name: 'loki_query', arguments: args });
  const [stream] = JSON.parse(text(result)).queries[0].data.result;
  assert.equal(stream.values.length, 100);
  assert.equal(stream.values[1][0], String(T0 + 1n));
  assert.equal(stream.values[1][1], stream.values[2][1]);
  const n = grafana.requests.length;
  const bad = await client.callTool({ name: 'loki_query', arguments: { ...args, extract: 'error' } });
  assert.equal(bad.isError, true);
  assert.equal(grafana.requests.length, n);
});
