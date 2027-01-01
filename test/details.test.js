import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { json, makeRoot, setCookies, startGrafana, startServer, text } from './helpers.js';

const sandbox = makeRoot();
let grafana, client, env, url;
const start = 1760000000;
const range = { from: String(start), to: String(start + 600) };
const prom = { uid: 'prom', name: 'Metrics', type: 'prometheus', isDefault: true };
const loki = { uid: 'logs', name: 'Logs', type: 'loki' };
const query = (name, query, extra = {}) => ({ name, type: 'query', datasource: prom, query, ...extra });
const variables = [
  { name: 'env', label: 'Stage', type: 'custom', current: { value: 'test' }, query: 'Production : prod, test' },
  { name: 'step', type: 'interval', query: '15s,30s' },
  { name: 'constant', type: 'constant', query: 'fixed' },
  { name: 'ds', type: 'datasource', query: 'prometheus', regex: '/^Met.*/', current: { value: 'prom' } },
  query('namespace', 'label_values(up{env="$env"},namespace)', { includeAll: true, allValue: '.*', multi: true }),
  query('pod', 'label_values(up{env="${env}",ns=~"[[namespace]]",zone=~"${zone:regex}"},pod)', { datasource: { type: 'prometheus', uid: '$ds' } }),
  query('dynamic', 'label_values(up, $key)'),
  query('log', 'label_values({env="$env"},app)', { datasource: loki }),
  query('huge', 'label_values(up, app)'),
  query('missing', 'label_values(up{env="$gone"},app)'),
  query('unsupported', 'query_result(up)'),
  query('regex', 'label_values(up, app)', { regex: '/(a+)+/' }),
  query('unknown', 'label_values(up, app)', { datasource: { uid: 'missing' } }),
  query('loop', 'label_values(up{a="$loop"},app)'),
  query('child', 'label_values(up{a="$huge"},app)'),
  query('empty', 'label_values(up, nothing)'),
  ...Array.from({ length: 5 }, (_, i) => query('sibling' + i, 'label_values(up, app)', {
    options: Array.from({ length: 500 }, (_, j) => ({ value: 'saved-' + j })),
  })),
];
const native = { name: 'Notes', builtIn: 1, hide: true, enable: true, target: { tags: ['release', '$env'], matchAny: true, type: 'annotation' } };
const deploy = { name: 'Deploy', enable: true, datasource: prom, expr: 'changes{env="$env"}', titleFormat: 'Release {{version}}', textFormat: '{{ host }} changed', tagKeys: 'host, version', step: '30s', filter: { ids: [1] } };
const change = { name: 'Change', enable: true, hide: true, datasource: prom, target: { expr: 'time_metric', interval: '1m' }, useValueForTime: true, filter: { ids: [1], exclude: true } };
const annotations = {
  shop: [native, deploy, change, { ...native, enable: false }, { ...deploy, enable: false }],
  failure: [native, { ...deploy, expr: 'broken' }, { name: 'Unknown', datasource: loki }],
  empty: [{ ...native, target: { limit: 2 } }],
  dense: [{ ...deploy, expr: 'dense' }, { ...native, target: { limit: 1 } }],
  slow: [native, { ...deploy, expr: 'slow' }, change],
};
const v2 = {
  title: 'Typed', variables: [{ kind: 'ConstantVariable', spec: { name: 'env', value: 'prod' } }],
  annotations: [
    { spec: { name: 'Top', query: { group: 'prometheus', datasource: { name: 'prom' }, spec: {} }, legacyOptions: { expr: 'changes{env="$env"}', step: '30s' } } },
    { spec: { name: 'Nested', query: { group: 'prometheus', datasource: { name: 'prom' }, spec: change.target }, legacyOptions: { useValueForTime: true } } },
  ],
  elements: { one: { kind: 'Panel', spec: { id: 7, title: 'Rates' } } },
  layout: { spec: { tabs: ['Main', 'Other'].map(title => ({ spec: {
    title, variables: [{ kind: 'CustomVariable', spec: { name: 'choice', query: title } }],
    layout: { spec: { rows: [{ spec: {
      title: 'Row', variables: [{ kind: 'QueryVariable', spec: { name: 'job', query: {
        group: 'prometheus', datasource: { name: 'prom' }, spec: { query: 'label_values(up{env="$env"},pod)' },
      } } }],
      layout: { spec: { items: [{ spec: { element: { name: 'one' } } }] } },
    } }] } },
  } })) } },
};

const nativeCalls = [];
function handler(req, res, u) {
  const path = u.pathname, p = u.searchParams;
  if (path === '/api/frontend/settings') return json(res, { namespace: 'default', datasources: { prom, loki, other: { ...prom, uid: 'dev', name: 'Dev' } } });
  if (path.endsWith('/dashboards/typed')) return json(res, { spec: v2 });
  if (path.startsWith('/api/dashboards/uid/')) {
    const uid = path.split('/').at(-1);
    return json(res, { dashboard: {
      title: uid, templating: { list: variables }, annotations: { list: annotations[uid] },
      panels: [
        { type: 'row', title: 'Nodes', variables: [{ name: 'zone', type: 'constant', value: 'east' }] },
        { id: 1, title: 'Traffic', datasource: prom, targets: [{ refId: 'A', expr: 'up{pod="$pod"}' }] },
        { id: 2, title: 'Errors' },
      ],
    } });
  }
  if (path === '/api/annotations') {
    nativeCalls.push(p);
    return json(res, p.get('dashboardUID') === 'empty' ? [] : [
      { time: start * 1000 + 10000, panelId: 1, text: 'rolled out', tags: ['stable'] },
    ]);
  }
  if (path.endsWith('/values')) {
    const data = path.endsWith('/pod/values') ? ['node-a'] : path.endsWith('/nothing/values') ? [] : Array.from({ length: 510 }, (_, i) => String(i));
    return json(res, { data });
  }
  if (path.endsWith('/query_range')) {
    const expr = p.get('query');
    if (expr === 'slow') return;
    if (expr === 'broken') return json(res, { message: 'invalid expression' }, 400);
    const values = expr === 'time_metric' ? [[start, String(start * 1000 + 5000)]] :
      [1, 2, 0, -1, 5].map((v, i) => [start + i * 30, String(v)]);
    return json(res, { data: { resultType: 'matrix', result: Array.from({ length: expr === 'dense' ? 310 : 1 },
      (_, i) => ({ metric: { version: 'v2', host: 'host-' + i }, values })) } });
  }
  json(res, {}, 404);
}

before(async () => {
  setCookies(sandbox.root, [{}]);
  grafana = await startGrafana(handler);
  env = { ...sandbox.env, GRAFANA_URL: grafana.url, PATH: process.env.PATH };
  client = await startServer(env);
  url = grafana.url + '/d/shop/main?var-env=prod&from=' + range.from + '&to=' + range.to;
});
after(async () => {
  await client?.close();
  await grafana.close();
  sandbox.cleanup();
});

async function call(args, error = false, server = client) {
  const r = await server.callTool({ name: 'grafana_dashboards', arguments: args });
  assert.equal(!!r.isError, error, text(r));
  return text(r);
}
const dataCalls = () => grafana.requests.filter(r => /proxy|annotations/.test(r.path));
const lookup = async (variable, extra = {}) => JSON.parse(await call({ url, variable, ...extra }));

test('variable metadata stays local and compact, including dependencies and row scope', async () => {
  const n = dataCalls().length;
  const listing = await call({ url, variables: true, vars: { env: 'override' } });
  const rows = JSON.parse(listing).variables;
  assert.equal(rows.length, 22);
  assert.ok(Buffer.byteLength(listing) < 4000);
  assert.doesNotMatch(listing, /saved-499/);
  assert.equal(rows[0].current, 'override');
  assert.equal(rows.at(-1).scope, 'row');
  assert.deepEqual(rows.find(v => v.name === 'pod').dependsOn, ['env', 'namespace', 'zone', 'ds']);
  const ns = rows.find(v => v.name === 'namespace');
  assert.ok(ns.includeAll && ns.multi && ns.allValue === '.*');
  assert.deepEqual((await lookup('env')).values, ['prod', 'test']);
  assert.deepEqual((await lookup('constant')).values, ['fixed']);
  assert.deepEqual((await lookup('ds')).values, ['prom']);
  assert.deepEqual((await lookup('step')).values, ['15s', '30s']);
  assert.equal(dataCalls().length, n);
});

test('resolve a single dependent selector with URL times and reuse the chosen value in a panel', async () => {
  const n = dataCalls().length;
  assert.match(await call({ url, variable: 'pod', vars: { namespace: 'shop' } }, true), /Unresolved variable .*zone/);
  const { values } = await lookup('pod', { vars: { namespace: 'shop', zone: 'east' } });
  assert.equal(dataCalls().length, n + 1);
  assert.deepEqual(dataCalls().at(-1).params, {
    start: range.from, end: range.to, 'match[]': 'up{env="prod",ns=~"shop",zone=~"east"}',
  });
  await client.callTool({ name: 'grafana_panel', arguments: { url, panel: 1, vars: { pod: values[0] } } });
  assert.equal(dataCalls().at(-1).params.query, 'up{pod="node-a"}');
  await lookup('pod', { vars: { namespace: '$__all', zone: 'west' } });
  assert.equal(dataCalls().at(-1).params['match[]'], 'up{env="prod",ns=~".*",zone=~"west"}');
  assert.deepEqual((await lookup('dynamic', { vars: { key: 'pod' } })).values, values);
  await lookup('log');
  assert.equal(dataCalls().at(-1).params.query, '{env="prod"}');
  assert.equal(dataCalls().at(-1).params.start, range.from + '000000000');
  const many = await lookup('huge');
  assert.equal(many.values.length, 500);
  assert.ok(many.truncated && many.total === 510);
  assert.equal((await lookup('empty')).total, 0);
});

test('unsupported, cyclic and unresolved options fail explicitly without fetching siblings', async () => {
  const n = dataCalls().length;
  assert.match(await call({ url, variable: 'dynamic', vars: { key: '../other' } }, true), /Invalid label/);
  for (const variable of ['missing', 'unsupported', 'regex', 'unknown', 'loop', 'child']) {
    const err = await call({ url, variable, vars: { huge: '$__all' } }, true);
    assert.ok(err.includes(variable) && err.includes('Saved query'));
  }
  for (const args of [{ variables: true }, { url, variable: 'unknown-name' }, { url, annotations: true, variables: true }]) await call(args, true);
  assert.equal(dataCalls().length, n);
});

test('v2 variables can be scoped to one tab and row', async () => {
  const uid = 'typed';
  assert.match(await call({ uid, variable: 'choice' }, true), /Ambiguous.*Main.*Other/);
  const rows = JSON.parse(await call({ uid, tab: 'Main', variables: true })).variables;
  assert.deepEqual(rows.map(v => v.scope), ['dashboard', 'tab', 'row']);
  assert.deepEqual(JSON.parse(await call({ uid, tab: 'Main', variable: 'choice' })).values, ['Main']);
  assert.deepEqual(JSON.parse(await call({ uid, tab: 'Main', variable: 'job' })).values, ['node-a']);
});

test('annotations only execute enabled definitions, including hidden ones, in chronological order', async () => {
  const n = dataCalls().length;
  assert.match(await call({ url }), /#1  Traffic/);
  assert.equal(dataCalls().length, n);
  const out = await call({ url, annotations: true });
  assert.equal(dataCalls().length, n + 3);
  assert.match(out, /4 events.*3 sources read.*2 disabled.*0 failed/);
  assert.deepEqual(dataCalls().slice(-2).map(r => [r.params.query, r.params.step]), [
    ['changes{env="prod"}', '30s'], ['time_metric', '60s'],
  ]);
  assert.match(out, / → .*Deploy.*Release v2.*host-0 changed.*host-0, v2[^]*Change.*except #1[^]*Notes.*rolled out.*stable[^]*Deploy/);
  const params = nativeCalls.at(-1);
  assert.equal(params.get('dashboardUID'), 'shop');
  assert.equal(params.get('from'), range.from + '000');
  assert.equal(params.get('to'), range.to + '000');
  assert.equal(params.get('matchAny'), 'true');
  assert.equal(params.get('type'), 'annotation');
  assert.deepEqual(params.getAll('tags'), ['release', 'prod']);
});

test('panel filters include and exclude queries before dispatch and scope native results', async () => {
  const n = dataCalls().length;
  const one = await call({ url, panel: 1, annotations: true });
  assert.match(one, /Deploy/);
  assert.doesNotMatch(one, /Change/);
  assert.equal(nativeCalls.at(-1).get('panelId'), '1');
  const two = await call({ url, panel: 2, annotations: true });
  assert.match(two, /Change/);
  assert.doesNotMatch(two, /Deploy|rolled out/);
  assert.equal(dataCalls().length, n + 4);
});

test('v2 annotations read legacy expressions and nested query specs', async () => {
  const out = await call({ uid: 'typed', ...range, annotations: true });
  assert.match(out, /3 events.*0 failed/);
  assert.match(out, /Top[^]*Nested[^]*Top/);
  assert.equal(dataCalls().at(-2).params.query, 'changes{env="prod"}');
});

test('empty, failed, unsupported and dense annotation sources are distinct', async () => {
  const read = uid => call({ uid, ...range, annotations: true });
  assert.match(await read('empty'), /0 events.*0 failed/);
  const partial = await read('failure');
  assert.match(partial, /2 failed[^]*rolled out[^]*Warning: Deploy.*invalid expression[^]*Warning: Unknown.*loki/);
  const dense = await read('dense');
  assert.match(dense, /621 events[^]*API limit[^]*showing \d+ of 621/);
  assert.ok(Buffer.byteLength(dense) < 25000);
});

test('annotation deadline preserves previous results and skips further requests', async () => {
  const other = await startServer({ ...env, GRAFANA_CALL_TIMEOUT_MS: '300' });
  try {
    const n = dataCalls().length;
    const out = await call({ uid: 'slow', annotations: true, ...range }, false, other);
    assert.match(out, /rolled out[^]*Warning: Deploy.*deadline[^]*Warning: Change.*deadline/i);
    assert.equal(dataCalls().length, n + 2);
  } finally {
    await other.close();
  }
});

test('selection provenance follows variable overrides and omits All, blank and constant values', async () => {
  const before = dataCalls().length;
  const batch = JSON.parse(await call({ uids: ['shop', 'typed'], variables: true }));
  assert.equal(batch.items[0].variables[0].selectedBy, 'saved');
  assert.equal(batch.items[0].variables.find(v => v.name === 'constant').selectedBy, undefined);
  const args = { url, variables: true };
  assert.equal(JSON.parse(await call(args)).variables[0].selectedBy, 'url');
  for (const namespace of ['$__all', ['All'], '', ['prod']]) {
    const rows = JSON.parse(await call({ ...args, vars: { namespace, env: 'qa' } })).variables;
    assert.equal(rows[0].selectedBy, 'vars');
    assert.equal(rows.find(v => v.name === 'namespace').selectedBy, namespace[0] === 'prod' ? 'vars' : undefined);
  }
  assert.equal(dataCalls().length, before);
});

test('structured annotations return only the displayed event fields and failures', async () => {
  const out = JSON.parse(await call({ uid: 'failure', annotations: true, ...range, format: 'json' }));
  assert.ok(out.events.length > 0);
  assert.equal(out.failed, 2);
  assert.ok(out.warnings.length >= 2);
  assert.equal(typeof out.events[0].time, 'number');
});
