import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { json, makeRoot, setCookies, startGrafana } from './helpers.js';

const HOUR_NS = 3600n * 1_000_000_000n;
const QUERY_RANGE = '/loki/api/v1/query_range';
const ds = { uid: 'loki1', name: 'Loki' };

const sandbox = makeRoot();
let grafana;
let grafanaCall;
let lokiRange;
let rangeLimit = 12n * HOUR_NS; // longest span the fake Loki accepts
let queryLength = '6h0m0s'; // what its error message claims the rejected query was
let alwaysHtml = false; // the sign-in page is served whatever the cookie

function handler(req, res, url) {
  const { pathname } = url;
  if (pathname === '/ok') return json(res, { ok: true });
  if (pathname === '/html') {
    // Stale cookie: a sign-in page with status 200, as an SSO proxy does.
    if (alwaysHtml || req.headers.cookie === 'grafana_session=good') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<html><title>Sign in</title></html>');
    }
    return json(res, { ok: 'after refresh' });
  }
  if (pathname === '/text') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('hello');
  }
  if (pathname === '/redirect-login') {
    res.writeHead(302, { location: '/login?redirectTo=%2Fsecret' });
    return res.end();
  }
  if (pathname === '/redirect-oauth') {
    res.writeHead(302, { location: '/login/generic_oauth?state=secret' });
    return res.end();
  }
  if (pathname === '/redirect-https') {
    res.writeHead(301, { location: `https://127.0.0.1:${grafana.url.split(':').at(-1)}/redirect-https` });
    return res.end();
  }
  if (pathname === '/redirect-sso') {
    res.writeHead(302, { location: 'https://sso.example.com/auth?token=secret' });
    return res.end();
  }
  if (pathname === '/forbidden' || pathname === '/api/datasources/proxy/uid/loki1/forbidden') return json(res, { message: 'Forbidden' }, 403);
  if (pathname.endsWith(QUERY_RANGE)) {
    const start = BigInt(url.searchParams.get('start'));
    const end = BigInt(url.searchParams.get('end'));
    if (end - start > rangeLimit) {
      res.writeHead(400, { 'content-type': 'text/plain' });
      return res.end(`the query time range exceeds the limit (query length: ${queryLength}, limit: ${rangeLimit / HOUR_NS}h0m0s)`);
    }
    const entry = [String(end - 1n), 'x'];
    const values = url.searchParams.get('query') === '{a="b"} |= "x"' ? [entry, entry] : [entry];
    return json(res, { status: 'success', data: { resultType: 'streams', result: [{ stream: { a: 'b' }, values }] } });
  }
  json(res, {}, 404);
}

before(async () => {
  Object.assign(process.env, sandbox.env);
  setCookies(sandbox.root, [{ value: 'good' }]);
  grafana = await startGrafana(handler);
  process.env.GRAFANA_URL = grafana.url;
  ({ grafana: grafanaCall } = await import('../src/grafana.js'));
  ({ lokiRange } = await import('../src/loki.js'));
  await grafanaCall('/ok'); // the session is now cached, as after any earlier call
});

after(async () => {
  await grafana.close();
  sandbox.cleanup();
});

const spans = () => grafana.requests.filter(r => r.path.endsWith(QUERY_RANGE)).map(r => BigInt(r.params.end) - BigInt(r.params.start));

test('splitting a range uses the limit: duration of Loki\'s error, not the query length', async () => {
  rangeLimit = HOUR_NS; // error says "query length: 6h0m0s, limit: 1h0m0s"
  const before = spans().length;
  const end = BigInt(Date.now()) * 1_000_000n;
  const { data } = await lokiRange(ds, { query: '{a="b"}', start: end - 6n * HOUR_NS, end, limit: 100, direction: 'backward' });
  const windows = spans().slice(before + 1); // the first request is the rejected whole range
  assert.ok(windows.length >= 6, `windows: ${windows.length}`);
  assert.ok(windows.every(w => w <= HOUR_NS));
  assert.equal(data.result[0].values.length, windows.length);
});

test('split log windows keep identical entries and count them toward the limit', async () => {
  rangeLimit = HOUR_NS;
  const before = grafana.requests.length;
  const { data } = await lokiRange(ds, { query: '{a="b"} |= "x"', start: 0n, end: 6n * HOUR_NS, limit: 4, direction: 'forward' });
  const values = data.result[0].values;
  assert.equal(values.length, 4);
  assert.deepEqual(values[0], values[1]);
  assert.deepEqual(values[2], values[3]);
  assert.notDeepEqual(values[0], values[2]);
  assert.deepEqual(grafana.requests.slice(before).map(r => r.params.limit), ['4', '4', '2']);
});

test('the real Loki wording (query length 721h, limit 720h) walks 12h windows', async () => {
  rangeLimit = 720n * HOUR_NS;
  queryLength = '721h0m0s';
  const before = spans().length;
  const end = BigInt(Date.now()) * 1_000_000n;
  await lokiRange(ds, { query: '{a="b"}', start: end - 721n * HOUR_NS, end, limit: 1000, direction: 'backward' });
  const windows = spans().slice(before + 1);
  assert.ok(windows.length >= 24, `windows: ${windows.length}`);
  assert.ok(windows.every(w => w <= 12n * HOUR_NS)); // not the 721h of the rejected query
  assert.equal(windows[0], 12n * HOUR_NS);
});

test('a stale cookie answered with an HTML page is refreshed from the browser once', async () => {
  setCookies(sandbox.root, [{ value: 'fresh' }]);
  assert.deepEqual(await grafanaCall('/html'), { ok: 'after refresh' });
  assert.deepEqual(grafana.requests.filter(r => r.path === '/html').map(r => r.cookie), ['grafana_session=good', 'grafana_session=fresh']);
});

test('an HTML page that stays HTML after a refresh gets a sign-in / GRAFANA_URL message', async () => {
  alwaysHtml = true;
  await assert.rejects(grafanaCall('/html'), (err) => {
    assert.match(err.message, /HTTP 200 with text\/html instead of JSON: that looks like a sign-in page/);
    assert.match(err.message, /GRAFANA_URL/);
    assert.doesNotMatch(err.message, /Unexpected token/);
    return true;
  });
});

test('a non-JSON 200 that is not HTML is reported with its content type', async () => {
  await assert.rejects(grafanaCall('/text'), /with text\/plain instead of JSON\. Open/);
});

test('a redirect to Grafana\'s login page is a rejected session, without query strings in the message', async () => {
  const count = () => grafana.requests.filter(r => r.path === '/redirect-login').length;
  const before = count();
  await assert.rejects(grafanaCall('/redirect-login'), (err) => {
    assert.match(err.message, /rejected the browser session \(HTTP 302, redirected to http:\/\/127\.0\.0\.1:\d+\/login\)/);
    assert.doesNotMatch(err.message, /redirectTo|secret/);
    return true;
  });
  assert.equal(count() - before, 2); // one retry with a fresh cookie
});

test('a redirect to an OAuth login sub-path (/login/generic_oauth) is treated as login, not wrong address', async () => {
  const count = () => grafana.requests.filter(r => r.path === '/redirect-oauth').length;
  const before = count();
  await assert.rejects(grafanaCall('/redirect-oauth'), (err) => {
    assert.match(err.message, /rejected the browser session \(HTTP 302, redirected to http:\/\/127\.0\.0\.1:\d+\/login\/generic_oauth\)/);
    assert.doesNotMatch(err.message, /state|secret|wrong address/);
    return true;
  });
  assert.equal(count() - before, 2);
});

test('a redirect to https on the same host points at GRAFANA_URL and does not retry', async () => {
  await assert.rejects(grafanaCall('/redirect-https'), /redirected \/redirect-https to https:\/\/127\.0\.0\.1:\d+\/redirect-https \(HTTP 301\): GRAFANA_URL probably points to the wrong address/);
  assert.equal(grafana.requests.filter(r => r.path === '/redirect-https').length, 1);
});

test('a redirect to another host is a sign-in provider: session error naming the host, no query string', async () => {
  await assert.rejects(grafanaCall('/redirect-sso'), (err) => {
    assert.match(err.message, /rejected the browser session \(HTTP 302, redirected to https:\/\/sso\.example\.com\/auth\)/);
    assert.doesNotMatch(err.message, /secret/);
    return true;
  });
});

test('a 403 that survives the retries scopes the permission hint to datasource vs Grafana', async () => {
  await assert.rejects(grafanaCall('/api/datasources/proxy/uid/loki1/forbidden'), /^Error: HTTP 403: Forbidden\. The signed-in user may lack permission on this datasource/);
  await assert.rejects(grafanaCall('/forbidden'), /^Error: HTTP 403: Forbidden\. The signed-in user may lack permission in Grafana/);
});
