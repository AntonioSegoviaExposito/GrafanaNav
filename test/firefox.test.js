import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRoot, setCookies } from './helpers.js';

const sandbox = makeRoot();
let firefoxCookie;
let pathMatches;

before(async () => {
  Object.assign(process.env, sandbox.env);
  ({ firefoxCookie, pathMatches } = await import('../src/firefox.js'));
});

after(() => sandbox.cleanup());

test('pathMatches follows segment boundaries', () => {
  assert.ok(pathMatches('/', '/grafana/'));
  assert.ok(pathMatches('/grafana', '/grafana/'));
  assert.ok(pathMatches('/grafana/', '/grafana/'));
  assert.ok(!pathMatches('/graf', '/grafana/'));
  assert.ok(!pathMatches('/grafana-old', '/grafana/'));
  assert.ok(!pathMatches('/grafana/api', '/grafana/'));
});

test('only cookies whose path covers the Grafana sub-path are sent', async () => {
  setCookies(sandbox.root, [
    { name: 'root', path: '/' },
    { name: 'exact', path: '/grafana' },
    { name: 'prefix', path: '/graf' },
    { name: 'sibling', path: '/grafana-old' },
    { name: 'deeper', path: '/grafana/api' },
  ]);
  const { cookie } = await firefoxCookie('http://127.0.0.1:3000/grafana');
  assert.deepEqual(cookie.split('; ').map(c => c.split('=')[0]).sort(), ['exact', 'root']);
});

test('Secure cookies are sent over https only', async () => {
  setCookies(sandbox.root, [{ name: 'plain' }, { name: 'secure', isSecure: true }]);
  assert.equal((await firefoxCookie('http://127.0.0.1:3000')).cookie, 'plain=good');
  assert.deepEqual((await firefoxCookie('https://127.0.0.1')).cookie.split('; ').sort(), ['plain=good', 'secure=good']);
});

test('only Secure cookies over http means no usable session', async () => {
  setCookies(sandbox.root, [{ name: 'secure', isSecure: true }]);
  await assert.rejects(firefoxCookie('http://127.0.0.1:3000'), /no browser session for 127\.0\.0\.1/);
});
