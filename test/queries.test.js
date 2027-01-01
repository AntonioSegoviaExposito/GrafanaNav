import { readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { formatSeries } from '../src/series.js';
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
    if (searchParams.get('query') === 'pairs') return json(res, { data: { resultType: 'vector', result: [
      { metric: { slot: 'east', topic: 'orders' }, value: [1760000000, '1'] },
      { metric: { slot: 'east', topic: '' }, value: [1760000000, '2'] },
      { metric: { slot: 'west' }, value: [1760000000, '3'] },
    ] } });
    if (pathname.endsWith('/query')) {
      return json(res, { data: { resultType: 'vector', result: [{ metric: { job: 'shop' }, value: [1760000120.123, '1'] }] } });
    }
    if (pathname.endsWith('/query_range')) {
      const q = searchParams.get('query');
      if (q === 'empty') return json(res, { data: { resultType: 'matrix', result: [] } });
      if (q === 'medium') return json(res, { data: { resultType: 'matrix', result: [
        { metric: { id: 'á'.repeat(6000) }, values: [[Number(searchParams.get('start')), '3']] },
      ] } });
      if (q === 'many') return json(res, { data: { resultType: 'matrix', result: Array.from({ length: 200 }, (_, i) => ({
        metric: { i: String(i), note: 'á'.repeat(100) }, values: [[1760000000, '0'], [1760000001, '1.000000000000000001']],
      })) } });
      if (q === 'mixed') return json(res, { data: { resultType: 'matrix', result: [{
        metric: { app: 'api' }, values: [[1, '-0'], [2, '1.000000000000000001'], [4, 'NaN'], [5, '+Inf']],
        histograms: [[3, { count: '10', sum: '20', buckets: [[1, '1', '2', '2']] }]],
      }] } });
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

async function archive(out) {
  const files = Array.from(out.matchAll(/^File: (.+)$/gm), m => m[1]);
  assert.equal(files.length, 1);
  const [file] = files;
  assert.equal(dirname(file), resolve(sandbox.env.TMPDIR));
  const info = await stat(file);
  if (process.platform !== 'win32') assert.equal(info.mode & 0o777, 0o600);
  assert.ok(out.includes(`(${info.size} bytes)`));
  const saved = await readFile(file, 'utf8');
  assert.doesNotMatch(saved, /grafana_session/);
  const result = JSON.parse(saved);
  for (const item of result.queries) {
    assert.ok(result.text.includes(formatSeries(item.data, result.output, item.step).join('\n')));
  }
  return result;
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
  const a = await archive(prom), b = await archive(loki);
  assert.notEqual(a.queries[0].datasource, b.queries[0].datasource);
  assert.deepEqual(a.queries[0].data, b.queries[0].data);
  assert.deepEqual(a.queries[0].warnings, ['partial data from backend']);
  assert.deepEqual(a.queries[0].infos, ['info from backend']);
  assert.equal(a.queries[0].step, '1m');
  assert.ok(prom.startsWith(a.text));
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
      if (output === 'summary') {
        const [q] = (await archive(out)).queries;
        assert.equal(q.partial.done, 1);
        assert.equal(q.partial.to, q.to);
        assert.ok(Date.parse(q.partial.from) > Date.parse(q.from));
      }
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
      const saved = output === 'summary' ? await archive(out) : null;
      if (saved) assert.equal(saved.queries.length, 3);
      else assert.doesNotMatch(out, /File: /);
      for (const [i, days] of [0, 1, 7].entries()) {
        const from = String(Number(range.from) - days * 86400000);
        const to = String(Number(range.to) - days * 86400000);
        const single = await call(name, { ...args, from, to });
        const independent = saved && await archive(single);
        if (saved) assert.deepEqual(saved.queries[i], independent.queries[0]);
        const standalone = independent?.text ?? single;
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

test('summary archives the original strings, histogram buckets and timestamps with one query', async () => {
  const count = grafana.requests.length;
  const out = await call('prom_query', { query: 'mixed', ...range, output: 'summary' });
  assert.equal(grafana.requests.length, count + 1);
  const { output, queries } = await archive(out);
  assert.equal(output, 'summary');
  assert.equal(queries.length, 1);
  const [series] = queries[0].data.result;
  assert.deepEqual(series.values, [[1, '-0'], [2, '1.000000000000000001'], [4, 'NaN'], [5, '+Inf']]);
  assert.deepEqual(series.histograms, [[3, { count: '10', sum: '20', buckets: [[1, '1', '2', '2']] }]]);
  assert.match(out, /non-finite=2  histograms=1/);
});

test('summary retains empty responses, precise instants and failed comparison context', async () => {
  const empty = await archive(await call('prom_query', { query: 'empty', output: 'summary' }));
  assert.deepEqual(empty.queries[0].data.result, []);
  const instant = await archive(await call('prom_query', { query: 'up', to: '1760000120123456789', instant: true, output: 'summary' }));
  assert.ok(instant.queries[0].instant);
  assert.match(instant.queries[0].to, /\.123456789Z$/);
  assert.equal(instant.queries[0].from, undefined);
  assert.equal(instant.queries[0].step, undefined);
  const partial = await archive(await call('prom_query', { ...range, query: 'changes', compare: ['1d', '7d'], output: 'summary' }));
  assert.equal(partial.queries.length, 2);
  assert.match(partial.text, /\[-1d\].*\nERR HTTP 500: outside retention/);
});

test('large compact and summary reports preserve the full result and a working review link', async () => {
  const files = new Set();
  for (const output of [undefined, 'summary']) {
    const out = await call('prom_query', { query: 'many', ...range, output, link: true });
    assert.match(out, /^Response too large/);
    assert.ok(Buffer.byteLength(out) < 32768);
    assert.equal(pane(out).queries[0].expr, 'many');
    const result = await archive(out);
    assert.equal(result.output, output ?? 'compact');
    assert.equal(result.queries[0].data.result.length, 200);
    assert.ok(Buffer.byteLength(result.text) > 32768);
    files.add(out.match(/^File: (.+)$/m)[1]);
  }
  assert.equal(files.size, 2);
});

test('review-only calls never create metric files or request samples', async () => {
  const n = grafana.requests.length;
  const out = await call('prom_query', { query: 'many', output: 'summary', reviewOnly: true, ...range });
  assert.doesNotMatch(out, /File: /);
  assert.ok(!grafana.requests.slice(n).some(r => r.path.endsWith('/query_range')));
});

test('the UTF-8 limit covers all comparison windows together', async () => {
  const args = { query: 'medium', ...range };
  const single = await call('prom_query', args);
  assert.ok(Buffer.byteLength(single) < 32768 && !single.includes('File: '));
  const out = await call('prom_query', { ...args, compare: ['1h', '2h'] });
  const saved = await archive(out);
  assert.equal(saved.queries.length, 3);
  assert.ok(saved.text.length < 32768 && Buffer.byteLength(saved.text) > 32768);
  assert.ok(saved.text.includes(single));
  assert.match(saved.text, /\[-2h\]/);
});

test('label tables preserve combinations, absent and empty values and save exact samples from one instant query', async () => {
  const args = { query: 'pairs', instant: true, output: 'labels' };
  const out = await call('prom_query', args);
  assert.equal(last().path, api + 'metrics/api/v1/query');
  const n = grafana.requests.length;
  const data = JSON.parse(await call('prom_query', { ...args, format: 'json' }));
  assert.equal(grafana.requests.length, n + 1);
  assert.deepEqual(data.queries[0].columns, ['slot', 'topic']);
  assert.deepEqual(data.queries[0].rows, [['east', 'orders'], ['east', ''], ['west', null]]);
  assert.deepEqual(JSON.parse(out.split('\n')[0]).rows, data.queries[0].rows);
  const saved = JSON.parse(await readFile(data.file, 'utf8'));
  assert.deepEqual(saved.queries[0].data.result.map(s => s.value[1]), ['1', '2', '3']);
  assert.equal(data.queries[0].data, undefined);
  assert.equal(saved.output, 'labels');
});

test('JSON covers discovery, summaries, large responses, partial comparisons and pinned review links', async () => {
  const format = 'json';
  const labels = JSON.parse(await call('prom_labels', { format, label: '__name__', contains: 'HTTP' }));
  assert.deepEqual(labels.items, ['http_requests_total']);
  const sources = JSON.parse(await call('prom_datasources', { format }));
  assert.equal(sources.datasources.find(ds => ds.used).uid, 'metrics');
  const args = { format, query: 'up', ...range };
  const summary = JSON.parse(await call('prom_query', { ...args, output: 'summary' }));
  assert.equal(summary.queries[0].summary[0].avg, 4);
  assert.equal(summary.queries[0].summary[0].points, 3);
  assert.equal(summary.queries[0].warnings.length, 1);
  assert.ok(summary.file);
  const large = JSON.parse(await call('prom_query', { ...args, query: 'many' }));
  assert.ok(large.bytes > 32768);
  assert.equal(JSON.parse(await readFile(large.file, 'utf8')).queries[0].data.result.length, 200);
  const compared = JSON.parse(await call('prom_query', { ...args, query: 'changes', compare: ['1d', '7d'] }));
  assert.match(compared.text, /outside retention/);
  assert.equal(compared.queries.length, 2);
  const link = JSON.parse(await call('prom_query', { ...args, reviewOnly: true, focus: { at: range.from } }));
  assert.equal(new URL(link.links.url).pathname, '/grafana/explore');
  assert.ok(link.links.focus);
  assert.deepEqual(link.queries, []);
});
