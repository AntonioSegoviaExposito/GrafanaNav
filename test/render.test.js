import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { json, makeRoot, setCookies, startGrafana, startServer } from './helpers.js';

const sandbox = makeRoot();
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const range = { from: '1760000000000', to: '1760003600000' };
const focus = { at: '1760001800000', window: '2m' };
const prom = { uid: 'p', type: 'prometheus', name: 'Metrics' };
let grafana, client, url, mode;

function handler(req, res, u) {
  const path = u.pathname.slice('/nested'.length);
  if (path === '/api/user') return json(res, { orgId: 2 });
  if (path === '/api/frontend/settings') return json(res, { rendererAvailable: mode !== 'disabled', datasources: { prom } });
  if (path === '/api/dashboards/uid/shop') return json(res, { dashboard: {
    title: 'Traffic', panels: [
      { id: 1, title: 'Errors', type: 'timeseries', datasource: prom, targets: [{ refId: 'A', expr: 'up' }] },
      { id: 2, title: 'Latency', libraryPanel: { uid: 'timings' } },
    ],
  } });
  if (path === '/api/library-elements/timings') {
    return json(res, { result: { model: {
      type: 'stat', timeFrom: '12m', timeShift: '1h', targets: [{ refId: 'A', expr: 'up', datasource: prom }],
    } } });
  }
  if (path.endsWith('/query_range')) {
    return json(res, { data: { resultType: 'matrix', result: [{ metric: {}, values: [[1760001800, '8']] }] } });
  }
  if (path !== '/render/d-solo/shop/traffic') return json(res, {}, 404);
  if (req.headers.accept !== 'image/png') return json(res, {}, 406);
  if (mode === 'hang') return;
  if (mode === 'expired' && !req.headers.cookie.includes('renewed')) return json(res, {}, 401);
  if (mode === 'http') return json(res, { message: 'internal details' }, 500);
  if (mode === 'html') {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end('<html>Login</html>');
  }
  res.setHeader('Content-Type', 'image/png');
  if (mode === 'oversize') res.setHeader('Content-Length', 6 * 1024 * 1024);
  if (mode === 'stream') res.write(Buffer.alloc(5 * 1024 * 1024));
  if (mode === 'truncated') return res.end(png.subarray(0, -6));
  if (mode === 'corrupt') {
    const broken = Buffer.from(png);
    broken[46] ^= 1;
    return res.end(broken);
  }
  res.end(png);
}

before(async () => {
  setCookies(sandbox.root, [{}]);
  grafana = await startGrafana(handler);
  const base = grafana.url + '/nested';
  url = base + '/d/shop/traffic?orgId=2&timezone=Europe%2FMadrid&editPanel=2&var-source=one&var-source=two&var-q=&var-env=dev&refresh=1s&token=omit';
  client = await startServer({ ...sandbox.env, PATH: process.env.PATH, GRAFANA_URL: base, GRAFANA_TIMEOUT_MS: '400' });
});

after(async () => {
  await client?.close();
  await grafana.close();
  sandbox.cleanup();
});

async function run(args, behavior = 'png') {
  mode = behavior;
  const first = grafana.requests.length;
  const result = await client.callTool({ name: 'grafana_panel', arguments: { url, panel: 1, ...args } });
  const [message, image] = result.content;
  const calls = grafana.requests.slice(first);
  const data = calls.filter(r => r.path.includes('/proxy/'));
  const renders = calls.filter(r => r.path.includes('/render/'));
  const urls = (message.text.match(/https?:\/\/\S+/g) ?? []).map(raw => new URL(raw));
  return { out: message.text, error: result.isError, image, urls, renders, data, calls };
}

test('reviewOnly returns the selected panel, original and focus links and exactly one in-memory PNG', async () => {
  const { data, renders, urls: [main, zoom], image, out } = await run({
    ...range, focus, link: true, reviewOnly: true, screenshot: true,
    vars: { env: ['prod', 'qa'], project: 'a & b' },
  });
  assert.equal(data.length, 0);
  assert.equal(renders.length, 1);
  assert.equal(image?.type, 'image', out);
  assert.equal(image.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(image.data, 'base64'), png);
  assert.doesNotMatch(out, /MATRIX|prometheus query|omit|refresh|editPanel/);
  assert.equal(main.pathname, '/nested/d/shop/traffic');
  assert.equal(main.searchParams.get('from'), range.from);
  assert.equal(main.searchParams.get('to'), range.to);
  assert.equal(zoom.searchParams.get('from'), '1760001740000');
  assert.equal(zoom.searchParams.get('to'), '1760001860000');
  for (const u of [main, zoom]) {
    assert.equal(u.searchParams.get('viewPanel'), 'panel-1');
    assert.equal(u.searchParams.get('orgId'), '2');
    assert.deepEqual(u.searchParams.getAll('var-source'), ['one', 'two']);
    assert.deepEqual(u.searchParams.getAll('var-env'), ['prod', 'qa']);
    assert.equal(u.searchParams.get('var-q'), '');
    assert.equal(u.searchParams.get('var-project'), 'a & b');
  }
  const { params } = renders[0];
  assert.equal(params.from, zoom.searchParams.get('from'));
  assert.equal(params.to, zoom.searchParams.get('to'));
  assert.equal(params.panelId, 'panel-1');
  assert.equal(params.tz, 'Europe/Madrid');
  assert.equal(params.timezone, 'Europe/Madrid');
  assert.equal(params.theme, 'light');
  assert.equal(params.width, '1200');
  assert.equal(params.height, '600');
  assert.equal(params.token, undefined);
  assert.equal(params.viewPanel, undefined);
  assert.equal(params['var-project'], 'a & b');
});

test('ordinary calls keep their request count, and a link pins effective library panel times', async () => {
  const before = Date.now();
  const ordinary = await run({ panel: 2 });
  const linked = await run({ panel: 2, link: true });
  assert.deepEqual(ordinary.calls.map(c => c.path), linked.calls.map(c => c.path));
  assert.equal(ordinary.urls.length, 0);
  assert.equal(linked.renders.length, 0);
  const { start, end } = linked.data[0].params;
  assert.equal(+end - +start, 720);
  assert.ok(Math.abs(+end * 1000 + 3600000 - before) < 5000);
  assert.equal(+linked.urls[0].searchParams.get('from') / 1000, +start);
  assert.equal(+linked.urls[0].searchParams.get('to') / 1000, +end);
  const replay = await run({ url: linked.urls[0].href, panel: undefined });
  assert.deepEqual(replay.data[0].params, linked.data[0].params);
});

test('a screenshot-only review has no link and no proxy queries', async () => {
  const r = await run({ reviewOnly: true, screenshot: true });
  assert.equal(r.urls.length, 0);
  assert.equal(r.data.length, 0);
  assert.equal(r.image.type, 'image');
});

test('a rejected browser session is renewed for image requests', async () => {
  setCookies(sandbox.root, [{ value: 'renewed' }]);
  const r = await run({ screenshot: true }, 'expired');
  assert.deepEqual(r.renders.map(c => c.cookie), ['grafana_session=good', 'grafana_session=renewed']);
  assert.equal(r.image.type, 'image');
});

for (const failure of ['disabled', 'http', 'html', 'oversize', 'stream', 'truncated', 'corrupt', 'hang']) {
  test(`renderer failure (${failure}) preserves panel data and URLs`, async () => {
    const r = await run({ ...range, link: true, screenshot: true }, failure);
    assert.ok(!r.error);
    assert.match(r.out, /MATRIX/);
    assert.match(r.out, /Warning: Screenshot unavailable/);
    assert.doesNotMatch(r.out, /internal details|<html>/);
    assert.equal(r.urls.length, 1);
    assert.equal(r.image, undefined);
    if (failure === 'disabled') assert.equal(r.renders.length, 0);
  });
}

test('the index, foreign URLs, invalid focus and Explore cannot trigger panel rendering', async () => {
  const index = await run({ url: url.replace('&editPanel=2', ''), panel: undefined, screenshot: true });
  assert.equal(index.data.length + index.renders.length, 0);
  const foreign = await run({ url: 'https://foreign.invalid/d/shop/view', screenshot: true });
  assert.ok(foreign.error);
  assert.equal(foreign.calls.length, 0);
  const bad = await run({ ...range, screenshot: true, focus: { at: '1760003700000' } });
  assert.ok(bad.error);
  assert.equal(bad.data.length + bad.renders.length, 0);
  const pane = { datasource: 'p', queries: [{ refId: 'A', expr: 'up' }], range };
  const explore = await run({ url: grafana.url + '/nested/explore?left=' + encodeURIComponent(JSON.stringify(pane)),
    panel: 'left', screenshot: true, reviewOnly: true, link: true });
  assert.equal(explore.renders.length + explore.data.length, 0);
  assert.equal(explore.urls[0].pathname, '/nested/explore');
  assert.match(explore.out, /Screenshots require a dashboard panel/);
});
