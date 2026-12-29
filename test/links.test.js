import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { focusRange, timeRange } from '../src/time.js';
import { json, makeRoot, setCookies, startGrafana, startServer, text } from './helpers.js';

const sandbox = makeRoot();
const times = { from: '1760000000000', to: '1760003600000' };
const at = '1760001800000';
const query = 'sum(rate(requests[1m]))';
const formatted = 'sum(\n  rate(requests[1m])\n)';
const datasources = {
  p: { uid: 'p', name: 'Prom', type: 'prometheus' },
  l: { uid: 'l', name: 'Logs', type: 'loki' },
};
let grafana, client;

before(async () => {
  setCookies(sandbox.root, [{}]);
  grafana = await startGrafana((req, res, url) => {
    const path = url.pathname;
    if (path.endsWith('/frontend/settings')) return json(res, { datasources });
    if (path.endsWith('/format_query')) {
      const expr = url.searchParams.get('query');
      if (expr === 'oops') return json(res, { status: 'error', error: 'format unavailable' });
      if (expr === 'missing') return json(res, {}, 404);
      return json(res, { status: 'success', data: expr === query ? formatted : expr });
    }
    if (path.endsWith('/query_range') || path.endsWith('/query')) {
      return json(res, { data: { resultType: 'matrix', result: [] } });
    }
    json(res, {}, 404);
  });
  client = await startServer({ ...sandbox.env, PATH: process.env.PATH, GRAFANA_URL: grafana.url + '/nested' });
});

after(async () => {
  await client?.close();
  await grafana.close();
  sandbox.cleanup();
});

async function run(args, name = 'prom_query') {
  const first = grafana.requests.length;
  const result = await client.callTool({ name, arguments: { query, ...args } });
  assert.ok(!result.isError, text(result));
  const panes = (text(result).match(/https?:\/\/\S+/g) ?? []).map(raw => {
    const url = new URL(raw);
    assert.equal(url.origin + url.pathname, grafana.url + '/nested/explore');
    assert.equal(url.searchParams.get('schemaVersion'), '1');
    return JSON.parse(url.searchParams.get('panes')).a;
  });
  return { panes, out: text(result), calls: grafana.requests.slice(first) };
}

test('relative queries pin the actual API range once and only format the link', async () => {
  const { panes: [pane], out, calls } = await run({ from: 'now-5m', step: '15', link: true });
  const req = calls.find(c => c.path.endsWith('/query_range'));
  assert.equal(req.params.query, query);
  assert.equal(pane.queries[0].expr, formatted);
  assert.equal(pane.queries[0].interval, '15s');
  assert.equal(+pane.range.to - +pane.range.from, 300000);
  assert.equal(+pane.range.from / 1000, +req.params.start);
  assert.equal(+pane.range.to / 1000, +req.params.end);
  assert.match(out, /No series/);
});

test('focus preserves the main range, defaults to ten minutes and reviewOnly skips data', async () => {
  const { panes: [main, detail], calls, out } = await run({ ...times, reviewOnly: true, focus: { at } });
  assert.deepEqual(main.range, times);
  assert.deepEqual(detail.range, { from: '1760001500000', to: '1760002100000' });
  assert.deepEqual(main.queries, detail.queries);
  assert.ok(calls.every(c => !/\/query(_range)?$/.test(c.path)));
  assert.doesNotMatch(out, /MATRIX|No series/);
  assert.ok(out.includes(new Date(+at).toISOString()));
});

test('focus windows clip both edges, accept ISO times and use a shared now', () => {
  const range = timeRange(times.from, times.to);
  for (const m of [1, 5, 10, 30]) {
    const r = focusRange(range, { at: new Date(+at).toISOString(), window: m + 'm' });
    assert.equal(r.end - r.start, BigInt(m) * 60_000_000_000n);
    assert.equal(r.at - r.start, r.end - r.at);
  }
  assert.equal(focusRange(range, { at: times.from }).start, range.start);
  assert.equal(focusRange(range, { at: 'now' }, +times.to).end, range.end);
  assert.throws(() => focusRange(range, { at, window: '0m' }), /window/);
  assert.throws(() => focusRange(range, { at, window: 'abc' }), /window/);
});

test('invalid focus or empty review fails before any data request', async () => {
  const start = grafana.requests.length;
  for (const args of [{ focus: { at: '1760003700000' } }, { reviewOnly: true, link: false }, { instant: true, focus: { at } }]) {
    const r = await client.callTool({ name: 'prom_query', arguments: { ...times, query, ...args } });
    assert.ok(r.isError);
  }
  assert.equal(grafana.requests.length, start);
});

test('historical instant evaluation stays fixed in both Explore links', async () => {
  const { panes: [main, detail] } = await run({ to: at, instant: true, step: '1m', focus: { at } });
  for (const p of [main, detail]) {
    assert.equal(p.range.to, at);
    assert.equal(p.queries[0].instant, true);
    assert.equal(p.queries[0].interval, undefined);
  }
});

test('Loki field selection is presentation-only, including special characters and unknown fields', async () => {
  const expr = '{app="a & b",env=~"a|b"} |~ `err\\\\or` | json';
  const fields = ['level', 'message', 'unknown # + &'];
  const { panes: [p], calls } = await run({ query: expr, fields, ...times, direction: 'forward', limit: 3 }, 'loki_query');
  assert.deepEqual(p.panelsState.logs, {
    visualisationType: 'table', displayedFields: fields, sortOrder: 'Ascending',
    columns: { 0: 'Time', 1: 'level', 2: 'message', 3: 'unknown # + &' },
  });
  assert.equal(p.queries[0].maxLines, 3);
  assert.equal(p.queries[0].expr, expr);
  assert.equal(calls.find(c => c.path.endsWith('/query_range')).params.query, expr);
  const { calls: retry, panes } = await run({ query: expr, reviewOnly: true, ...times, focus: { at } }, 'loki_query');
  assert.ok(retry.every(c => c.path.endsWith('/format_query')));
  assert.equal(panes.length, 2);
  assert.equal(panes[0].panelsState.logs.visualisationType, 'logs');
});

test('no review option makes no formatting requests and formatter failures preserve the query', async () => {
  const { panes, calls } = await run({ ...times });
  assert.deepEqual(panes, []);
  assert.equal(calls.filter(c => c.path.endsWith('/format_query')).length, 0);
  for (const expr of ['oops', 'missing']) {
    const { panes: [p], out } = await run({ query: expr, link: true });
    assert.match(out, /No series/);
    assert.equal(p.queries[0].expr, expr);
  }
});
