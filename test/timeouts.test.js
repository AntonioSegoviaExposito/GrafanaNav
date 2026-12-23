import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { json, makeRoot, setCookies, settings, startGrafana, startServer, text } from './helpers.js';

const HOUR_NS = 3600n * 1_000_000_000n;
const DAY_NS = 24n * HOUR_NS;
const QUERY_RANGE = '/api/datasources/proxy/uid/loki1/loki/api/v1/query_range';
const ds = { uid: 'loki1', name: 'Loki' };

const sandbox = makeRoot();
let grafana; // the fake Grafana
let grafanaCall;
let lokiRange;
let lokiLabels;
let slowMs = 0; // delay of every window request

// Behaves like a Loki with a 12h max_query_length: longer ranges get the usual 400, shorter ones one line.
function handler(req, res, url) {
  if (url.pathname === '/hang') return; // never answers
  if (url.pathname === '/ok') return json(res, { ok: true });
  if (url.pathname === '/api/frontend/settings') return json(res, settings);
  if (!url.pathname.endsWith('/query_range') && !url.pathname.endsWith('/labels')) return json(res, {}, 404);
  const start = BigInt(url.searchParams.get('start'));
  const end = BigInt(url.searchParams.get('end'));
  if (end - start > 12n * HOUR_NS) {
    res.writeHead(400, { 'content-type': 'text/plain' });
    return res.end('the query time range exceeds the limit (query length: 144h0m0s, limit: 721h0m0s)');
  }
  const answer = url.pathname.endsWith('/labels')
    ? { status: 'success', data: [`l${start / HOUR_NS}`] }
    : { status: 'success', data: { resultType: 'streams', result: [{ stream: { app: 'a' }, values: [[String(end - 1n), `line ${end}`]] }] } };
  setTimeout(() => json(res, answer), slowMs);
}

before(async () => {
  Object.assign(process.env, sandbox.env);
  setCookies(sandbox.root, [{}]);
  grafana = await startGrafana(handler);
  process.env.GRAFANA_URL = grafana.url;
  ({ grafana: grafanaCall } = await import('../src/grafana.js'));
  ({ lokiRange, lokiLabels } = await import('../src/loki.js'));
});

after(async () => {
  await grafana.close();
  sandbox.cleanup();
});

function range(days) {
  const end = BigInt(Date.now()) * 1_000_000n;
  return { start: end - BigInt(days) * DAY_NS, end };
}

test('a hung request is aborted by the request timeout and does not block the next call', async () => {
  process.env.GRAFANA_TIMEOUT_MS = '300';
  const t0 = Date.now();
  await assert.rejects(grafanaCall('/hang'), /did not answer within 0\.3s/);
  assert.ok(Date.now() - t0 < 3000);
  assert.deepEqual(await grafanaCall('/ok'), { ok: true });
});

test('a call that never gets an answer fails at the per-call deadline', async () => {
  process.env.GRAFANA_TIMEOUT_MS = '5000';
  process.env.GRAFANA_CALL_TIMEOUT_MS = '300';
  const t0 = Date.now();
  await assert.rejects(grafanaCall('/hang'), /exceeded the 0\.3s deadline/);
  assert.ok(Date.now() - t0 < 3000);
});

test('a split range stops at the window cap and reports the covered part', async () => {
  process.env.GRAFANA_TIMEOUT_MS = '5000';
  process.env.GRAFANA_CALL_TIMEOUT_MS = '60000';
  process.env.GRAFANA_MAX_WINDOWS = '3';
  const { start, end } = range(6);
  const out = await lokiRange(ds, { query: '{app="a"}', start, end, limit: 100, direction: 'backward' });
  assert.equal(out.data.result[0].values.length, 3);
  assert.equal(out.partial.done, 3);
  assert.equal(out.partial.total, 12);
  assert.equal(out.partial.why, '3-window limit');
  assert.equal(out.partial.to, end);
  assert.equal(out.partial.from, end - 3n * 12n * HOUR_NS); // the newest windows going backward
});

test('fractional maxWindows below 1 clamps to 1 window instead of 0', async () => {
  process.env.GRAFANA_MAX_WINDOWS = '0.5';
  const { start, end } = range(3);
  const out = await lokiRange(ds, { query: '{app="a"}', start, end, limit: 100, direction: 'backward' });
  assert.equal(out.partial.done, 1);
  assert.equal(out.partial.why, '1-window limit');
});

test('forward walks cover the oldest windows', async () => {
  process.env.GRAFANA_MAX_WINDOWS = '2';
  const { start, end } = range(6);
  const out = await lokiRange(ds, { query: '{app="a"}', start, end, limit: 100, direction: 'forward' });
  assert.equal(out.partial.from, start);
  assert.equal(out.partial.to, start + 2n * 12n * HOUR_NS);
});

test('no partial notice when every window fits under the cap', async () => {
  process.env.GRAFANA_MAX_WINDOWS = '100';
  const { start, end } = range(3);
  const out = await lokiRange(ds, { query: '{app="a"}', start, end, limit: 100, direction: 'backward' });
  assert.equal(out.partial, undefined);
  assert.equal(out.data.result[0].values.length, 6);
});

test('the per-call deadline cuts a long walk and returns what was collected', async () => {
  process.env.GRAFANA_MAX_WINDOWS = '100';
  process.env.GRAFANA_CALL_TIMEOUT_MS = '900';
  slowMs = 300;
  try {
    const { start, end } = range(6);
    const out = await lokiRange(ds, { query: '{app="a"}', start, end, limit: 100, direction: 'backward' });
    assert.ok(out.partial.done >= 1 && out.partial.done < 12);
    assert.match(out.partial.why, /exceeded the 0\.9s deadline/);
    assert.equal(out.data.result[0].values.length, out.partial.done);
  } finally {
    slowMs = 0;
  }
});

test('label values walk newest windows first and union across windows with the same cap', async () => {
  process.env.GRAFANA_CALL_TIMEOUT_MS = '60000';
  process.env.GRAFANA_MAX_WINDOWS = '2';
  const { start, end } = range(3);
  const out = await lokiLabels(ds, 'labels', { start, end });
  assert.equal(out.data.length, 2);
  assert.equal(out.partial.done, 2);
  assert.equal(out.partial.to, end);
  assert.equal(out.partial.from, end - 2n * 12n * HOUR_NS);
});

test('loki_query prints the partial notice through the MCP server', async () => {
  const client = await startServer({ ...sandbox.env, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? '', GRAFANA_URL: grafana.url, GRAFANA_MAX_WINDOWS: '2' });
  try {
    const result = await client.callTool({ name: 'loki_query', arguments: { query: '{app="a"}', from: 'now-4d', to: 'now' } });
    assert.ok(!result.isError, text(result));
    assert.match(text(result), /PARTIAL RESULT: stopped after 2 of \d+ windows \(2-window limit\)/);
  } finally {
    await client.close();
  }
});
