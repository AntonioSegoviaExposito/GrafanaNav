import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { json, makeRoot, setCookies, startGrafana, startServer, text } from './helpers.js';

const sandbox = makeRoot();
let client, grafana;
const t = 1760000000000;
const rule = {
  uid: 'latency', name: 'Latency', state: 'firing', duration: 300, query: 'rate(requests[5m])',
  labels: { team: 'checkout' }, annotations: { __dashboardUid__: 'shop', __panelId__: '12' },
  alerts: ['Alerting', 'Pending', 'Normal', 'NoData'].map((state, i) => ({
    state, activeAt: new Date(t).toISOString(), labels: { instance: String(i) }, annotations: { summary: 'Slow API' },
  })),
};
const group = { file: 'Web/Payments', folderUid: 'web', name: 'HTTP', interval: 60, rules: [
  rule, { uid: 'idle', name: 'Errors', state: 'inactive', health: 'ok', alerts: [] },
  { uid: 'paused', name: 'Errors', state: 'inactive', isPaused: true },
  { uid: 'record', name: 'Recorded', type: 'recording' },
] };
const frame = fields => ({ schema: { fields: Object.keys(fields).map(name => ({ name })) }, data: { values: Object.values(fields) } });
const methods = [];
let groups = [group];

before(async () => {
  setCookies(sandbox.root, [{}]);
  grafana = await startGrafana((req, res, url) => {
    methods.push(req.method);
    if (url.pathname === '/g/api/prometheus/grafana/api/v1/rules') return json(res, { data: { groups } });
    if (url.pathname === '/g/api/v1/provisioning/alert-rules/latency') return json(res, {
      for: '5m', condition: 'B', noDataState: 'Alerting', execErrState: 'Error',
      data: [{ refId: 'A', model: { expr: rule.query } }, { refId: 'B', model: { conditions: [{ evaluator: { type: 'gt', params: [2] } }] } }],
    });
    if (url.pathname === '/g/api/v1/rules/history') {
      const uid = url.searchParams.get('ruleUID');
      if (uid === 'denied') return json(res, {}, 403);
      if (uid === 'missing') return json(res, {}, 501);
      if (uid === 'broken') {
        res.writeHead(500, { 'content-type': 'text/html' });
        return res.end('<html>proxy error</html>');
      }
      if (uid === 'empty') return json(res, frame({ time: [], line: [] }));
      if (uid === 'invalid') return json(res, frame({ time: [t], next: [] }));
      if (uid === 'notes') return json(res, frame({ time: [t], text: ['error'], prev: ['Normal'], next: ['Pending'], data: ['{}'] }));
      const event = { ruleUID: 'latency', ruleTitle: 'Latency', labels: { team: 'checkout' }, dashboardUID: 'shop', panelID: 12 };
      return json(res, frame({ time: [t + 1000, t, t - 1], line: [
        { ...event, previous: 'Pending', current: 'Alerting' },
        JSON.stringify({ ...event, previous: 'Normal', current: 'Pending' }),
        { ...event, current: 'Normal' },
      ] }));
    }
    json(res, {}, 404);
  });
  client = await startServer({ ...sandbox.env, PATH: process.env.PATH, GRAFANA_URL: grafana.url + '/g' });
});
after(async () => {
  await client?.close();
  await grafana.close();
  sandbox.cleanup();
  assert.ok(methods.every(m => m === 'GET'));
});

async function alerts(args = {}, error = false) {
  const r = await client.callTool({ name: 'grafana_alerts', arguments: args });
  assert.equal(Boolean(r.isError), error, text(r));
  return error ? text(r) : JSON.parse(text(r));
}

test('active defaults, folder, labels, search, state and paging use the visible instances only', async () => {
  const result = await alerts();
  assert.deepEqual(result.items.map(a => a.state), ['firing', 'pending']);
  assert.equal(result.items[0].activeAt, new Date(t).toISOString());
  assert.equal(result.items[0].dashboardUid, 'shop');
  const page = await alerts({ folder: 'Web/Payments', group: 'HTTP', query: 'slow api', labels: { team: 'checkout' }, limit: 1 });
  assert.equal(page.nextPage, 2);
  assert.equal(page.total, 2);
  assert.equal((await alerts({ mode: 'active', rule: 'latency', limit: 1, page: 2 })).items[0].labels.instance, '1');
  assert.equal((await alerts({ folder: 'web', state: 'nodata' })).total, 1);
  assert.equal((await alerts({ labels: { team: 'different' } })).total, 0);
});

test('rule summaries include idle and paused rules, with an extra GET only on demand', async () => {
  const before = grafana.requests.length;
  const list = await alerts({ mode: 'rules' });
  assert.equal(list.total, 3);
  assert.equal(list.items[0].active, 2);
  assert.ok(list.items[2].paused);
  assert.ok(!JSON.stringify(list).includes(rule.query));
  assert.equal(grafana.requests.length, before + 1);
  const detail = await alerts({ rule: 'Latency' });
  assert.equal(detail.intervalSeconds, 60);
  assert.equal(detail.forSeconds, 300);
  assert.equal(detail.queries[1].model.conditions[0].evaluator.params[0], 2);
  assert.equal(detail.panelId, '12');
  assert.equal(detail.noDataState, 'Alerting');
  assert.equal(detail.condition, 'B');
  assert.match(await alerts({ rule: 'Errors' }, true), /Ambiguous/);
  assert.match((await alerts({ rule: 'idle' })).warning, /unavailable.*404/);
});

test('history reads both Grafana frame formats, applies bounds and returns ordered state changes', async () => {
  const args = { mode: 'history', rule: 'latency', from: String(t), to: String(t + 2000), labels: { team: 'checkout' } };
  const result = await alerts(args);
  assert.deepEqual(result.items.map(r => r.state), ['Pending', 'Alerting']);
  assert.equal(result.items[1].previous, 'Pending');
  assert.deepEqual(grafana.requests.at(-1).params, { ruleUID: 'latency', from: String(t / 1000), to: String(t / 1000 + 2), limit: '1000', labels_team: 'checkout' });
  assert.equal((await alerts({ ...args, state: 'firing' })).total, 1);
  assert.equal((await alerts({ ...args, rule: 'notes', labels: {} })).items[0].summary, 'error');
});

test('empty history, permission denial, unavailable history and malformed responses are distinct', async () => {
  const mode = 'history';
  assert.equal((await alerts({ mode, rule: 'empty' })).total, 0);
  assert.match(await alerts({ mode, rule: 'denied' }, true), /access denied.*403/);
  assert.match(await alerts({ mode, rule: 'missing' }, true), /unavailable.*501/);
  assert.match(await alerts({ mode, rule: 'broken' }, true), /Alert history request failed \(HTTP 500\)\.$/);
  assert.match(await alerts({ mode, rule: 'invalid' }, true), /Invalid Grafana data frame/);
  const before = grafana.requests.length;
  for (const bad of [{ limit: 101 }, { page: 0 }, { from: 'now' }, { mode, group: 'a' }, { mode, from: 'now', to: 'now-1h' }]) await alerts(bad, true);
  assert.equal(grafana.requests.length, before);
});

test('a large installation returns one page per GET with the total after filtering', async t => {
  t.after(() => { groups = [group]; });
  groups = [{ ...group, rules: Array.from({ length: 1000 }, (_, i) => ({
    ...rule, uid: 'latency-' + i, labels: { region: i % 2 ? 'east' : 'west' },
  })) }];
  const before = grafana.requests.length;
  const active = await alerts();
  assert.equal(active.total, 2000);
  assert.equal(active.items.length, 25);
  assert.equal(active.nextPage, 2);
  const rules = await alerts({ mode: 'rules', labels: { region: 'east' }, page: 5, limit: 100 });
  assert.equal(rules.total, 500);
  assert.equal(rules.items[99].uid, 'latency-999');
  assert.equal(rules.nextPage, undefined);
  assert.equal(grafana.requests.length, before + 2);
});
