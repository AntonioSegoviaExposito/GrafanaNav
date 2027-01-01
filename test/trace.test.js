import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { json, makeRoot, setCookies, startGrafana, startServer, text } from './helpers.js';
import { summarizeTrace } from '../src/trace.js';

const sandbox = makeRoot();
let client, grafana;
const traceId = '0123456789abcdef'.repeat(2);
const root = 'a'.repeat(16), child = 'b'.repeat(16), other = 'c'.repeat(16);
const time = 1760000000000;
const span = (spanID, parentSpanID, start, duration, statusCode) => ({
  traceID: traceId, spanID, parentSpanID, operationName: parentSpanID ? 'read' : 'GET', serviceName: parentSpanID ? 'db' : 'api',
  startTime: time + start, duration, statusCode, tags: [{ key: 'detail', value: 'attribute' }], logs: [{ event: 'received' }],
});
const rows = [span(root, '', 0, 12, 1), span(child, root, 0.5, 10, 0), span(other, root, 3, 8, 2)];
const frame = data => ({
  schema: { fields: Object.keys(rows[0]).map(name => ({ name })) },
  data: { values: Object.keys(rows[0]).map(name => data.map(row => row[name])) },
});
const posts = [];
before(async () => {
  setCookies(sandbox.root, [{}]);
  grafana = await startGrafana(async (req, res, url) => {
    if (url.pathname === '/api/frontend/settings') return json(res, { datasources: {
      a: { name: 'Tempo', type: 'tempo', uid: 'tempo-main' }, b: { name: 'SQL', uid: 'sql', type: 'mysql', isDefault: true },
    } });
    if (url.pathname !== '/api/ds/query' || req.method !== 'POST') return json(res, {}, 404);
    let body = '';
    for await (const chunk of req) body += chunk;
    const post = JSON.parse(body);
    posts.push(post);
    const id = post.queries[0].query;
    if (post.queries[0].queryType === 'traceql') return traceQL(res, id);
    if (id === '0'.repeat(15) + 'a'.repeat(17)) return json(res, { results: { A: { frames: [] } } });
    if (id === root) return json(res, { results: { A: { error: 'failed to get trace with id: abc Status: Not Found', status: 500 } } }, 400);
    if (id === child) return json(res, {}, 403);
    if (id === 'd'.repeat(16)) return json(res, { message: 'Trace not found' }, 404);
    if (id === 'e'.repeat(16)) return json(res, { message: 'Datasource not found' }, 404);
    if (id === 'f'.repeat(16)) return json(res, { results: { A: { frames: [frame([{ ...rows[0], traceID: id }])], status: 206 } } });
    if (id === other) return json(res, { results: { A: { status: 500, error: 'downstream timeout' } } });
    return json(res, { results: { A: { frames: [frame(rows.slice(0, 1)), frame(rows.slice(1))], status: 200 } } });
  });
  client = await startServer({ ...sandbox.env, PATH: process.env.PATH, GRAFANA_URL: grafana.url });
});
after(async () => {
  await client?.close();
  await grafana.close();
  sandbox.cleanup();
});

async function read(args = {}, error = false) {
  const result = await client.callTool({ name: 'grafana_trace', arguments: { traceId, ...args } });
  assert.equal(Boolean(result.isError), error, text(result));
  return error ? text(result) : JSON.parse(text(result));
}

test('only a fixed Tempo query is sent, with a precise interval and no arbitrary model fields', async () => {
  const trace = await read({ traceId: traceId.toUpperCase(), from: String(time), to: String(time + 60000), limit: 1, query: 'unexpected' });
  assert.deepEqual(posts[0], { from: String(time), to: String(time + 60000), queries: [
    { queryType: 'traceId', query: traceId, refId: 'A', datasource: { uid: 'tempo-main', type: 'tempo' } },
  ] });
  assert.equal(trace.services, 2);
  assert.deepEqual(trace.serviceNames, ['api', 'db']);
  assert.equal(trace.errors, 1);
  assert.equal(trace.durationMs, 12);
  assert.equal(trace.partial, false);
  assert.equal(trace.operations.nextPage, 2);
  const db = trace.operations.items[0];
  assert.equal(db.errorSpanId, other);
  assert.equal(db.slowest.spanId, child);
  assert.equal(db.slowest.offsetMs, 0.5);
  assert.equal(db.slowest.statusCode, 0);
  assert.equal(db.sumMs, 18);
  assert.ok(!JSON.stringify(trace).includes('attribute'));
});

test('span details include attributes, parent and children only on request', async () => {
  const result = await read({ datasource: 'tempo', spanId: root });
  assert.deepEqual(result.children, [child, other]);
  assert.deepEqual(result.matches, [rows[0]]);
  assert.equal((await read({ spanId: child })).matches[0].parentSpanID, root);
  assert.match(await read({ spanId: '1'.repeat(16) }, true), /Span not found/);
});

test('span references ignore hex case without rewriting the original IDs', () => {
  const parent = { ...rows[0], spanID: root.toUpperCase(), parentSpanID: '0'.repeat(16) };
  const first = { ...rows[1], spanID: child.toUpperCase() };
  const second = { ...rows[2], parentSpanID: parent.spanID };
  const mixed = [second, first, parent];
  const summary = summarizeTrace(mixed, { traceId });
  assert.equal(summary.partial, false);
  assert.equal(summary.missingParents, 0);
  assert.equal(summary.operations.items[0].slowest.spanId, first.spanID);
  const detail = summarizeTrace(mixed, { traceId, spanId: root });
  assert.deepEqual(detail.matches, [parent]);
  assert.deepEqual(detail.children, [first.spanID, second.spanID]);
  const partial = summarizeTrace([first, second], { traceId });
  assert.equal(partial.missingParents, 1);
  assert.equal(partial.partial, true);
  for (const key of ['traceID', 'spanID', 'parentSpanID']) {
    assert.throws(() => summarizeTrace([{ ...first, [key]: 123 }], { traceId }), /Unexpected Tempo span format/);
  }
});

test('page and limit on a span select direct children and keep the span details', async () => {
  const args = { spanId: root.toUpperCase(), limit: 1 };
  const first = await read(args);
  assert.deepEqual(first.children, [child]);
  assert.equal(first.childrenTotal, 2);
  assert.equal(first.page, 1);
  assert.equal(first.nextPage, 2);
  const last = await read({ ...args, page: first.nextPage });
  assert.deepEqual(last.children, [other]);
  assert.deepEqual(last.matches, first.matches);
  assert.equal(last.nextPage, undefined);
  assert.deepEqual((await read({ ...args, page: 3 })).children, []);
  assert.equal((await read({ spanId: child })).childrenTotal, 0);
});

test('missing trace, permission denial and query errors are distinct and never retried', async () => {
  const n = posts.length;
  assert.equal((await read({ traceId: root })).found, false);
  assert.match(await read({ traceId: child }, true), /403/);
  assert.match(await read({ traceId: other }, true), /downstream timeout/);
  assert.equal((await read({ traceId: 'd'.repeat(16) })).found, false);
  assert.match(await read({ traceId: 'e'.repeat(16) }, true), /Datasource not found/);
  assert.equal(posts.length, n + 5);
  for (const args of [{ traceId: 'bad' }, { spanId: 'bad' }, { datasource: 'sql' }, { to: 'now-2d' }]) await read(args, true);
  assert.equal(posts.length, n + 5);
});

test('a partial response remains partial even when its root is present', async () => {
  const result = await read({ traceId: 'f'.repeat(16) });
  assert.equal(result.roots, 1);
  assert.equal(result.missingParents, 0);
  assert.equal(result.partial, true);
});

test('partial traces report missing parents and large traces keep bounded summaries', () => {
  const partial = summarizeTrace(rows.slice(1), { traceId });
  assert.ok(partial.partial);
  assert.equal(partial.missingParents, 1);
  const large = Array.from({ length: 1000 }, (_, i) => ({
    ...rows[1], spanID: String(i + 1).padStart(16, '0'), serviceName: 'service-' + (i % 50), operationName: 'op-' + i,
  }));
  const result = summarizeTrace([rows[0], ...large], { traceId });
  assert.equal(result.services, 51);
  assert.equal(result.serviceNames.length, 25);
  assert.equal(result.operations.total, 1001);
  assert.equal(result.operations.items.length, 25);
  assert.ok(JSON.stringify(result).length < 8000);
  const detail = summarizeTrace([rows[0], ...large.toReversed()], { traceId, spanId: root });
  assert.equal(detail.childrenTotal, 1000);
  assert.deepEqual(detail.children, large.slice(0, 25).map(s => s.spanID));
  assert.equal(detail.nextPage, 2);
  assert.throws(() => summarizeTrace(rows, { traceId: other }), /mismatched/);
});

test('padded 128-bit IDs use the same value for the lookup and reply, while invalid IDs never reach Tempo', async () => {
  const id = traceId.slice(1).toUpperCase();
  assert.equal((await read({ traceId: id })).traceId, traceId);
  assert.equal(posts.at(-1).queries[0].query, traceId);
  const short = 'a'.repeat(17);
  assert.equal((await read({ traceId: short })).traceId, short.padStart(32, '0'));
  assert.equal(posts.at(-1).queries[0].query, short.padStart(32, '0'));
  await read({ traceId: root });
  assert.equal(posts.at(-1).queries[0].query, root);
  const n = posts.length;
  for (const bad of ['a'.repeat(15), 'a'.repeat(33), 'g'.repeat(31), '../' + root]) await read({ traceId: bad }, true);
  assert.equal(posts.length, n);
});

function traceQL(res, query) {
  if (query === 'bad') return json(res, { results: { A: { status: 500, error: 'trace not found' } } }, 404);
  if (query === 'empty') return json(res, { results: { A: { frames: [] } } });
  const table = {
    schema: { fields: ['traceID', 'startTime', 'traceService', 'traceName', 'traceDuration', 'nested'].map(name => ({ name })) },
    data: { values: [[traceId.slice(1)], [time], ['api'], ['GET'], [12], [{ secret: 'nested data' }]] },
  };
  const metric = {
    schema: {
      fields: [{ name: 'time', type: 'time' }, { name: 'api', type: 'number', labels: { service: 'api' } }],
      meta: { notices: [{ text: 'backend warning' }] },
    },
    data: { values: [[time, time + 1000, time + 2000, time + 3000], [0, null, null, 9]], entities: [null, { NaN: [2] }] },
  };
  const exemplar = {
    schema: { name: 'exemplar', fields: ['Time', 'Value', 'traceId'].map(name => ({ name })) },
    data: { values: [[time], [0], [traceId]] },
  };
  if (query === 'broken') metric.data.values[0].pop();
  const frames = query.includes('|') || query === 'broken' ? [metric, exemplar] : [table];
  return json(res, { results: { A: { status: 206, frames } } });
}

test('Tempo search uses a bounded TraceQL model and returns IDs suitable for grafana_trace', async () => {
  const query = '{ status = error }';
  const response = await client.callTool({ name: 'tempo_query', arguments: { query, limit: 1 } });
  const post = posts.at(-1);
  assert.equal(+post.to - +post.from, 900000);
  assert.deepEqual(post.queries, [{
    queryType: 'traceql', query, limit: 1, refId: 'A', datasource: { uid: 'tempo-main', type: 'tempo' },
  }]);
  const result = JSON.parse(text(response));
  assert.deepEqual(result.items, [{ traceId, startTime: time, service: 'api', name: 'GET', durationMs: 12 }]);
  assert.equal(result.limitReached, true);
  assert.equal(result.partial, true);
  assert.equal((await read({ traceId: result.items[0].traceId })).found, true);
  const empty = await client.callTool({ name: 'tempo_query', arguments: { query: 'empty' } });
  assert.deepEqual(JSON.parse(text(empty)).items, []);
});

test('TraceQL metrics preserve gaps, non-finite values, exemplars, warnings and original time order', async () => {
  const args = { query: '{} | rate()', step: '1s', from: String(time), to: String(time + 3000) };
  const compact = text(await client.callTool({ name: 'tempo_query', arguments: args }));
  assert.match(compact, /service="api".*\[1760000000,0\],\[1760000001,null\],\[1760000002,NaN\],\[1760000003,9\]/);
  assert.ok(compact.includes(traceId));
  assert.match(compact, /PARTIAL RESULT/);
  assert.match(compact, /backend warning/);
  assert.equal(posts.at(-1).queries[0].step, '1s');
  const n = posts.length;
  const out = await client.callTool({ name: 'tempo_query', arguments: { ...args, format: 'json', output: 'summary' } });
  assert.equal(posts.length, n + 1);
  const summary = JSON.parse(text(out));
  const stats = summary.queries[0].summary[0];
  assert.equal(stats.avg, 4.5);
  assert.equal(stats.missing, 1);
  assert.equal(stats.nonFinite, 1);
  assert.ok(summary.queries[0].warnings.some(w => w.includes('206')));
  const { data } = JSON.parse(await readFile(summary.file, 'utf8')).queries[0];
  assert.equal(data.exemplars[0].traceId, traceId);
  assert.deepEqual(data.result[0].values.map(p => p[1]), ['0', null, 'NaN', '9']);
});

test('Tempo errors stay distinct from empty search and cannot trigger fallback POSTs', async () => {
  const n = posts.length;
  for (const args of [{ query: '' }, { query: '{}', datasource: 'sql' }, { query: '{}', limit: 101 }]) {
    assert.ok((await client.callTool({ name: 'tempo_query', arguments: args })).isError);
  }
  assert.equal(posts.length, n);
  for (const query of ['bad', 'broken']) {
    const response = await client.callTool({ name: 'tempo_query', arguments: { query } });
    assert.ok(response.isError);
    assert.match(text(response), /404|Invalid Grafana data frame/);
  }
  assert.equal(posts.length, n + 2);
});
