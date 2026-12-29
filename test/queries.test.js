import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { json, makeRoot, setCookies, startGrafana, startServer, text } from './helpers.js';

const sandbox = makeRoot();
const sources = {
  a: { name: 'Logs', uid: 'logs', type: 'loki' },
  b: { name: 'Metrics', uid: 'metrics', type: 'prometheus', isDefault: true },
  c: { name: 'Secondary', uid: 'secondary', type: 'prometheus' },
  d: { name: 'Ignored', uid: 'ignored', type: 'other' },
};
const range = { from: '1760000000123', to: '1760000120123', step: '1m' };
const api = '/grafana/api/datasources/proxy/uid/';
let grafana, client, env;

before(async () => {
  setCookies(sandbox.root, [{ path: '/grafana' }]);
  grafana = await startGrafana((req, res, url) => {
    const { pathname, searchParams } = url;
    if (pathname === '/grafana/api/frontend/settings') return json(res, { datasources: sources });
    if (pathname.endsWith('/labels')) return json(res, { data: ['job', 'status'] });
    if (pathname.endsWith('/values')) return json(res, { data: ['up', 'http_requests_total'] });
    if (searchParams.get('query') === 'bad(') return json(res, { status: 'error', error: 'parse error at 1:4' }, 400);
    if (searchParams.get('query') === 'error') return json(res, { status: 'error', error: 'too many samples' });
    if (pathname.endsWith('/query')) {
      return json(res, { data: { resultType: 'vector', result: [{ metric: { job: 'shop' }, value: [1760000120.123, '1'] }] } });
    }
    if (pathname.endsWith('/query_range')) {
      if (pathname.includes('/loki/') && searchParams.get('step') === '1h') {
        const start = BigInt(searchParams.get('start'));
        const end = BigInt(searchParams.get('end'));
        if (end - start > 12n * 3600_000_000_000n) return json(res, { error: 'max_query_length exceeded' }, 400);
        const values = [[Number(start / 1_000_000_000n), '7']];
        return json(res, { data: { resultType: 'matrix', result: [{ metric: {}, values }] } });
      }
      const values = [[1760000000.123, '0'], [1760000060.123, '9'], [1760000120.123, '3']];
      return json(res, {
        data: { resultType: 'matrix', result: [{ metric: { job: 'shop' }, values }] },
        warnings: ['partial data from backend'], infos: ['info from backend'],
      });
    }
    json(res, {}, 404);
  });
  env = { ...sandbox.env, PATH: process.env.PATH, GRAFANA_URL: grafana.url + '/grafana' };
  client = await startServer(env);
});

after(async () => {
  await client?.close();
  await grafana?.close();
  sandbox.cleanup();
});

const last = () => grafana.requests.at(-1);
async function call(name, args = {}, server = client) {
  const result = await server.callTool({ name, arguments: args });
  assert.ok(!result.isError, text(result));
  return text(result);
}

function pane(out) {
  const url = new URL(out.split('Explore: ')[1]);
  assert.equal(url.pathname, '/grafana/explore');
  return JSON.parse(url.searchParams.get('panes')).a;
}

test('discovery and default selection are independent even with a global Prometheus default', async () => {
  const loki = await call('loki_datasources');
  assert.match(loki, /logs  Logs  ← used/);
  assert.doesNotMatch(loki, /Metrics|Ignored/);
  const prom = await call('prom_datasources');
  assert.match(prom, /metrics  Metrics  \[Grafana default\]  ← used/);
  assert.doesNotMatch(prom, /Logs|Ignored/);
  const other = await startServer({ ...env, PROM_DATASOURCE: 'SECONDARY', LOKI_DATASOURCE: 'logs' });
  try {
    await call('prom_query', { query: 'up' }, other);
    assert.equal(last().path, api + 'secondary/api/v1/query_range');
    await call('prom_query', { query: 'up', datasource: 'metrics' }, other);
    assert.equal(last().path, api + 'metrics/api/v1/query_range');
  } finally {
    await other.close();
  }
});

test('prom_labels discovers metric names and sends the selector as match[]', async () => {
  const { from, to } = range;
  const selector = '{job="api"}';
  const out = await call('prom_labels', { from, to, selector, label: '__name__', contains: 'HTTP' });
  assert.match(out, /http_requests_total/);
  assert.doesNotMatch(out, /\nup/);
  assert.equal(last().path, api + 'metrics/api/v1/label/__name__/values');
  assert.deepEqual(last().params, { start: '1760000000.123', end: '1760000120.123', 'match[]': selector });
  await call('prom_labels', { selector: 'up' });
  assert.equal(last().path, api + 'metrics/api/v1/labels');
  assert.equal(last().params['match[]'], 'up');
  await call('loki_labels', { selector });
  assert.equal(last().params.query, selector);
});

test('PromQL range preserves boundaries, query, session, annotations from Prometheus and Explore type', async () => {
  const query = 'sum(rate(requests_total{job=~"a|b"}[1m])) + 1';
  const out = await call('prom_query', { query, ...range, link: true });
  assert.equal(last().path, api + 'metrics/api/v1/format_query');
  assert.deepEqual(grafana.requests.at(-2), {
    path: api + 'metrics/api/v1/query_range',
    params: { query, start: '1760000000.123', end: '1760000120.123', step: '1m' },
    cookie: 'grafana_session=good',
  });
  assert.match(out, /step=60s  points=3\n\{job="shop"\}  \[0,9,3\]/);
  assert.match(out, /Warning: partial data from backend\nInfo: info from backend/);
  const p = pane(out);
  assert.deepEqual(p.range, { from: range.from, to: range.to });
  assert.deepEqual(p.queries[0].datasource, { uid: 'metrics', type: 'prometheus' });
  assert.equal(p.queries[0].expr, query);
  assert.equal(p.queries[0].range, true);
});

test('both backends use the same statistics and preserve the chosen time range', async () => {
  const prom = await call('prom_query', { query: 'up', ...range, output: 'summary' });
  const loki = await call('loki_query', { query: 'sum(count_over_time({job="shop"}[1m]))', ...range, output: 'summary' });
  assert.equal(last().path, api + 'logs/loki/api/v1/query_range');
  assert.equal(last().params.start, range.from + '000000');
  assert.match(prom, /min=0  avg=4  max=9 at .*  last=3  sum=12  points=3/);
  assert.doesNotMatch(prom, /\[0,9,3\]/);
  assert.equal(prom.split('\n\n')[1], loki.split('\n\n')[1]);
  const raw = await call('loki_query', { query: 'sum(count_over_time({job="shop"}[1m]))', ...range, link: true });
  assert.match(raw, /\[0,9,3\]/);
  assert.equal(pane(raw).queries[0].datasource.type, 'loki');
});

test('instant queries evaluate at to, including historical instants outside the default range', async () => {
  const out = await call('prom_query', { query: 'up', instant: true, to: range.to, link: true });
  assert.equal(last().path, api + 'metrics/api/v1/query');
  assert.deepEqual(last().params, { query: 'up', time: '1760000120.123' });
  assert.match(out, /VECTOR.*at .*\n\n.*compact\nat=.*Z\n\{job="shop"\}  \[1\]/);
  assert.equal(pane(out).queries[0].instant, true);
  assert.equal(pane(out).queries[0].range, false);
});

test('Loki keeps the partial coverage notice for both compact series and summary statistics', async () => {
  const limited = await startServer({ ...env, GRAFANA_MAX_WINDOWS: '1' });
  try {
    for (const output of ['compact', 'summary']) {
      const out = await call('loki_query', { query: 'sum(count_over_time({job="shop"}[1h]))', from: 'now-2d', step: '1h', output }, limited);
      assert.match(out, output === 'compact' ? /\[7\]/ : /avg=7 .*points=1/);
      assert.match(out, /PARTIAL RESULT: stopped after 1 of 4 windows .*Covers/);
    }
  } finally {
    await limited.close();
  }
});

test('PromQL picks a range-dependent step and accepts explicit resolution and different ranges for summaries', async () => {
  await call('prom_query', { query: 'up' });
  assert.equal(last().params.step, '15s');
  await call('prom_query', { query: 'up', from: 'now-1d', output: 'summary' });
  assert.equal(last().params.step, '300s');
  const { start, end } = last().params;
  assert.equal(Number(end) - Number(start), 86400);
  await call('prom_query', { query: 'up', from: 'now-2h', step: '5s', output: 'summary' });
  assert.equal(last().params.step, '5s');
  assert.equal(Number(last().params.end) - Number(last().params.start), 7200);
});

test('wrong sources, bad ranges and Prometheus failures return actionable MCP errors', async () => {
  for (const [args, why] of [
    [{ datasource: 'logs' }, /no Prometheus datasource.*Metrics/],
    [{ from: 'now', to: 'now-1h' }, /earlier/],
    [{ query: 'bad(' }, /HTTP 400: parse error at 1:4/],
    [{ query: 'error' }, /too many samples/],
  ]) {
    const result = await client.callTool({ name: 'prom_query', arguments: { query: 'up', ...args } });
    assert.equal(result.isError, true);
    assert.match(text(result), why);
  }
});
