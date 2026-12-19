// Test helpers: a fake Firefox profile, a fake Grafana over http, and an isolated HOME/temp dir.
// Nothing here touches the real browser profile or a real Grafana.
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Environment that redirects the home, AppData and temp dirs of a process to `root`.
export function isolatedEnv(root) {
  const home = join(root, 'home');
  const appData = join(root, 'appdata');
  const temp = join(root, 'tmp');
  for (const dir of [home, appData, temp]) mkdirSync(dir, { recursive: true });
  return { HOME: home, USERPROFILE: home, APPDATA: appData, TMPDIR: temp, TEMP: temp, TMP: temp };
}

export function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'grafana-nav-test-'));
  return { root, env: isolatedEnv(root), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function profileDir(root) {
  if (process.platform === 'win32') return join(root, 'appdata', 'Mozilla', 'Firefox', 'Profiles', 'test.default');
  if (process.platform === 'darwin') return join(root, 'home', 'Library', 'Application Support', 'Firefox', 'Profiles', 'test.default');
  return join(root, 'home', '.mozilla', 'firefox', 'test.default');
}

// Replaces the cookies of the fake Firefox profile under `root`.
export function setCookies(root, rows) {
  const dir = profileDir(root);
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'cookies.sqlite'));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS moz_cookies (id INTEGER PRIMARY KEY, name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER, lastAccessed INTEGER, isSecure INTEGER)');
    db.exec('DELETE FROM moz_cookies');
    const insert = db.prepare('INSERT INTO moz_cookies (name, value, host, path, expiry, lastAccessed, isSecure) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const c of rows) {
      insert.run(c.name ?? 'grafana_session', c.value ?? 'good', c.host ?? '127.0.0.1', c.path ?? '/', c.expiry ?? Math.floor(Date.now() / 1000) + 3600, c.lastAccessed ?? Date.now() * 1000, c.isSecure ? 1 : 0);
    }
  } finally {
    db.close();
  }
}

// A fake Grafana on a random local port. `handler(req, res, url)` answers; every request is recorded.
export async function startGrafana(handler) {
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    requests.push({ path: url.pathname, params: Object.fromEntries(url.searchParams), cookie: req.headers.cookie });
    handler(req, res, url);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }),
  };
}

export function json(res, body, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export const settings = { datasources: { loki: { name: 'Loki', uid: 'loki1', type: 'loki', isDefault: true } } };

// Spawns src/server.js on stdio with an MCP client attached.
export async function startServer(env) {
  const client = new Client({ name: 'test', version: '0.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/server.js', import.meta.url))],
    env,
    stderr: 'ignore',
  });
  await client.connect(transport);
  return client;
}

export const text = (result) => result.content.map(c => c.text).join('\n');
