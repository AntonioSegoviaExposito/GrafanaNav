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
      const q = searchParams.get('query');
      if (q === 'logs') return json(res, { data: { resultType: 'streams', result: [] } });
      if (q === 'changes' || q === 'slow') {
        const t = Number(searchParams.get('start'));
        if (t === 1759913600.123) {
          if (q === 'slow') return;
          return json(res, { error: 'outside retention' }, 500);
        }
        return json(res, { data: { resultType: 'matrix', result: [
          { metric: { job: t === 1760000000.123 ? 'new' : 'old' }, values: [[t, '4']] },
        ] } });
      }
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

test('comparison blocks retain standalone output, explicit step and precise boundaries', async () => {
  for (const name of ['prom_query', 'loki_query']) {
    for (const output of ['summary', 'compact']) {
      const args = { ...range, query: 'metric', output };
      const before = grafana.requests.length;
      const out = await call(name, { ...args, compare: ['1d', '7d'] });
      const requests = grafana.requests.slice(before).filter(r => r.path.endsWith('/query_range'));
      assert.equal(requests.length, 3);
      for (const [i, days] of [0, 1, 7].entries()) {
        const from = String(Number(range.from) - days * 86400000);
        const to = String(Number(range.to) - days * 86400000);
        const standalone = await call(name, { ...args, from, to });
        const label = days ? '-' + days + 'd' : 'base';
        assert.ok(out.includes(`[${label}] ${new Date(+from).toISOString()} → ${new Date(+to).toISOString()}\n${standalone}`));
        assert.deepEqual(requests[i].params, last().params);
      }
    }
  }
});

test('relative ranges share one clock and step, instant comparisons keep ns and pin links to base', async () => {
  const args = { query: 'up', compare: ['1h', '1d', '7d'] };
  await call('prom_query', args);
  const windows = grafana.requests.slice(-4).map(r => r.params);
  for (const [i, delta] of [0, 3600, 86400, 604800].entries()) {
    assert.equal(+windows[0].start - +windows[i].start, delta);
    assert.equal(+windows[i].end - +windows[i].start, 3600);
    assert.equal(windows[i].step, windows[0].step);
  }
  const out = await call('prom_query', { ...args, instant: true, link: true, to: '1760000120123456789' });
  const times = grafana.requests.filter(r => r.path.endsWith('/query')).slice(-4).map(r => r.params.time);
  assert.deepEqual(times, ['1760000120.123456789', '1759996520.123456789', '1759913720.123456789', '1759395320.123456789']);
  assert.match(out, /\[-7d\] at .*\.123456789Z/);
  assert.equal(pane(out).range.to, '1760000120123');
});

test('failed comparisons preserve both successful windows and report absent label sets', async () => {
  const out = await call('prom_query', { ...range, query: 'changes', compare: ['1d', '7d'] });
  assert.match(out, /\[base\][^]*\{job="new"\}  \[4\]\nAbsent: \{job="old"\}/);
  assert.match(out, /\[-1d\].*\nERR HTTP 500: outside retention\n\n\[-7d\]/);
  assert.match(out, /\{job="old"\}  \[4\]\nAbsent: \{job="new"\}/);
});

test('all comparisons share a deadline and never send the remaining queries after timeout', async () => {
  const other = await startServer({ ...env, GRAFANA_CALL_TIMEOUT_MS: '300' });
  try {
    const before = grafana.requests.length;
    const out = await call('prom_query', { ...range, query: 'slow', compare: ['1d', '7d'] }, other);
    assert.match(out, /\[base\][^]*\[4\][^]*\[-1d\][^]*deadline[^]*\[-7d\][^]*deadline/);
    assert.equal(grafana.requests.slice(before).filter(r => r.path.endsWith('query_range')).length, 2);
  } finally {
    await other.close();
  }
});

test('invalid offsets are rejected before any HTTP call, log streams stop after base', async () => {
  const before = grafana.requests.length;
  for (const compare of [[], ['0d'], ['-1d'], ['abc'], ['1w', '7d'], [''], ['1s', '2h', '3m', '4s']]) {
    const result = await client.callTool({ name: 'prom_query', arguments: { query: 'up', compare } });
    assert.equal(result.isError, true);
    assert.match(text(result), /^ERR .*compare/);
  }
  assert.equal(grafana.requests.length, before);
  const result = await client.callTool({ name: 'loki_query', arguments: { query: 'logs', compare: ['1h'] } });
  assert.equal(result.isError, true);
  assert.match(text(result), /metric query/);
  assert.equal(grafana.requests.slice(before).filter(r => r.path.endsWith('/query_range')).length, 1);
});

test('offsets across the epoch preserve the sign of fractional Prometheus seconds', async () => {
  const out = await call('prom_query', { query: 'up', to: '1970-01-01T00:00:00.500Z', instant: true, compare: ['1s'] });
  assert.equal(last().params.time, '-0.5');
  assert.match(out, /\[-1s\] at 1969-12-31T23:59:59.500Z/);
});
