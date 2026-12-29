import { createHash } from 'crypto';
import { setTimeout as delay } from 'timers/promises';
import { mkdir, readFile, rename, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { BROWSERS, firefoxCookie, pathMatches } from './firefox.js';

export const BASE = (process.env.GRAFANA_URL ?? '').trim().replace(/\/+$/, '');
const DATASOURCES_TTL = 60 * 60_000;

// One cache folder per Grafana URL: browser session and datasources.
export const CACHE = join(tmpdir(), 'grafana-nav', createHash('sha256').update(BASE).digest('hex').slice(0, 12));

async function load(name, fallback) {
  try {
    return JSON.parse(await readFile(join(CACHE, name), 'utf-8'));
  } catch {
    return fallback;
  }
}

// Atomic write: several MCP clients may share the cache folder.
async function save(name, data) {
  const file = join(CACHE, name);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
  await rename(tmp, file);
}

// ---- HTTP with the browser session: the cached cookie first, a fresh one from the browser when Grafana rejects it.

let session; // { cookie, profile, savedAt }

async function refreshSession() {
  session = { ...(await firefoxCookie(BASE)), savedAt: Date.now() };
  await save('session.json', session);
}

export const envNumber = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const requestTimeoutMs = () => envNumber('GRAFANA_TIMEOUT_MS', 60_000);
export const callTimeoutMs = () => envNumber('GRAFANA_CALL_TIMEOUT_MS', 120_000);

export class GrafanaTimeout extends Error {
  name = 'GrafanaTimeout';

  constructor(why) {
    super(`${why}. Narrow the query or the time range.`);
    this.why = why;
  }
}

function requestSignal(deadline) {
  const left = deadline - Date.now();
  if (left <= 0) throw timeoutError({ name: 'TimeoutError' }, deadline);
  return AbortSignal.any([AbortSignal.timeout(requestTimeoutMs()), AbortSignal.timeout(left)]);
}

function timeoutError(err, deadline) {
  if (err?.name !== 'TimeoutError' && err?.name !== 'AbortError') return err;
  return deadline - Date.now() < 50
    ? new GrafanaTimeout(`the call exceeded the ${callTimeoutMs() / 1000}s deadline`)
    : new GrafanaTimeout(`Grafana did not answer within ${requestTimeoutMs() / 1000}s`);
}

function errorText(body) {
  try {
    const json = JSON.parse(body);
    return json.message ?? json.error ?? body;
  } catch {
    return body.trim().slice(0, 1000) || '(empty response)';
  }
}

// Where a redirect leads, without query or fragment (they may carry tokens), and what it says about the problem:
// - 'address': same host but another scheme, port or path (http instead of https, a missing sub-path): GRAFANA_URL is wrong.
// - 'login': Grafana's own sign-in page, or a sign-in provider on another host: the session is missing or expired.
function redirectInfo(res, url) {
  const location = res.headers.get('location');
  if (!location) return { kind: 'login', target: '(no Location header)' };
  let target;
  try {
    target = new URL(location, url);
  } catch {
    return { kind: 'login', target: '(invalid Location header)' };
  }
  const shown = `${target.origin}${target.pathname}`;
  const base = new URL(BASE);
  if (target.hostname !== base.hostname) return { kind: 'login', target: shown };
  const loginPath = `${base.pathname.replace(/\/+$/, '')}/login`;
  if (target.origin !== base.origin || !pathMatches(loginPath, target.pathname)) return { kind: 'address', target: shown };
  return { kind: 'login', target: shown };
}

function forbiddenHint(path) {
  return path.startsWith('/api/datasources/')
    ? ' The signed-in user may lack permission on this datasource, or the browser session may belong to another user or organization.'
    : ' The signed-in user may lack permission in Grafana, or a proxy/WAF blocked the request.';
}

const RETRY_DELAYS_MS = [500, 1200];
let queue = Promise.resolve();

// Serialize HTTP calls through Grafana so parallel MCP tool invocations do not trip WAF/rate-limit bursts.
function enqueue(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

// `deadline` (epoch ms) bounds a whole tool call; calls that do not pass one get a fresh deadline.
export function grafana(path, params, deadline = Date.now() + callTimeoutMs(), options = {}) {
  // fetch (and reading the body) aborts with a TimeoutError / AbortError: say which limit was hit.
  return enqueue(() => grafanaRequest(path, params, deadline, options).catch((err) => { throw timeoutError(err, deadline); }));
}

async function grafanaRequest(path, params, deadline, { readImage, post, readRaw }) {
  if (!BASE) throw new Error('GRAFANA_URL is not set: start the server with GRAFANA_URL set to the Grafana address you open in the browser, e.g. https://grafana.example.com');
  const url = `${BASE}${path}${params ? `?${new URLSearchParams(params)}` : ''}`;
  session ??= await load('session.json', null);
  let fresh = false;
  if (!session) {
    await refreshSession();
    fresh = true;
  }
  for (let attempt = 0; ;) {
    const headers = { Cookie: session.cookie, Accept: readImage ? 'image/png' : 'application/json' };
    if (post) headers['Content-Type'] = 'application/json';
    const res = await fetch(url, {
      method: post ? 'POST' : 'GET', body: post, headers, redirect: 'manual', signal: requestSignal(deadline),
    });
    // A plugin query may have side effects. Never replay it, even after a login redirect or rate limit.
    if (post) {
      const html = res.headers.get('content-type')?.includes('text/html');
      if (res.status === 401 || (res.status >= 300 && res.status < 400) || (html && res.ok)) {
        await res.body?.cancel();
        session = null;
        throw new Error(`Grafana rejected the browser session (HTTP ${res.status}). Check the session and query outcome before retrying.`);
      }
      return readRaw(res);
    }
    if (res.status === 401 || (res.status >= 300 && res.status < 400)) {
      const redirect = res.status === 401 ? null : redirectInfo(res, url);
      if (redirect?.kind === 'address') {
        throw new Error(`Grafana redirected ${new URL(url).pathname} to ${redirect.target} (HTTP ${res.status}): GRAFANA_URL probably points to the wrong address (http instead of https, a missing sub-path, or another host name). Set GRAFANA_URL to the address you open in the browser.`);
      }
      if (fresh) throw new Error(`Grafana rejected the browser session (HTTP ${res.status}${redirect ? `, redirected to ${redirect.target}` : ''}). Open ${BASE} in ${BROWSERS}, sign in, and call the tool again.`);
      await refreshSession();
      fresh = true;
      continue;
    }
    if ((res.status === 403 || res.status === 429) && attempt < RETRY_DELAYS_MS.length) {
      await res.body?.cancel();
      await delay(Math.min(RETRY_DELAYS_MS[attempt++], Math.max(0, deadline - Date.now())));
      continue;
    }
    if (readImage) {
      const type = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (res.ok && type === 'image/png') return readImage(res);
      await res.body?.cancel();
      if (res.ok && type === 'text/html' && !fresh) {
        await refreshSession();
        fresh = true;
        continue;
      }
      throw new Error(`Grafana renderer returned HTTP ${res.status} (${type || 'no content type'}), expected image/png.`);
    }
    const body = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${errorText(body)}${res.status === 403 ? `.${forbiddenHint(path)}` : ''}`);
    try {
      return JSON.parse(body);
    } catch {
      // A 200 that is not JSON: usually a sign-in page, or GRAFANA_URL pointing at something that is not Grafana.
      const type = res.headers.get('content-type') ?? 'no content type';
      const html = /html/i.test(type) || /^\s*</.test(body);
      if (html && !fresh) {
        await refreshSession();
        fresh = true;
        continue;
      }
      throw new Error(`Grafana answered HTTP ${res.status} with ${type} instead of JSON${html ? ': that looks like a sign-in page or a web page that is not Grafana' : ''}. Open ${BASE} in ${BROWSERS}, sign in, check that GRAFANA_URL is the address of Grafana itself (sub-path included), and call the tool again.`);
    }
  }
}

// The frontend catalog is shared. Defaults are resolved only among sources of the requested type.
export const LOKI = { type: 'loki', name: 'Loki', prefix: 'loki', env: 'LOKI_DATASOURCE' };
export const PROM = { type: 'prometheus', name: 'Prometheus', prefix: 'prom', env: 'PROM_DATASOURCE' };

// Older clients read datasources.json as Loki-only, so keep their cache separate.
const CATALOG = 'datasources-v2.json';

export async function frontendSettings(deadline) {
  const { datasources, defaultDatasource, namespace, rendererAvailable } = await grafana('/api/frontend/settings', undefined, deadline);
  // Expose only public identifiers and plugin metadata. Keep connection settings out of discovery.
  const sources = Object.values(datasources ?? {})
    .filter(d => d.uid && d.type)
    .map(({ type, name, uid, isDefault, meta, jsonData }) => ({
      type, name: name || uid, uid, isDefault: Boolean(isDefault || (name && name === defaultDatasource)),
      plugin: meta?.name, version: meta?.info?.version, backend: meta?.backend, timeInterval: jsonData?.timeInterval,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  // Only the specialized tools use the one-hour cache and automatic panel execution.
  const list = sources.filter(d => d.type === LOKI.type || d.type === PROM.type);
  return { sources, list, defaultDatasource, namespace, rendererAvailable };
}

async function fetchCatalog(deadline) {
  const { list } = await frontendSettings(deadline);
  await save(CATALOG, { savedAt: Date.now(), list });
  return list;
}

let loading;
async function catalog(refresh = false, deadline) {
  if (!refresh) {
    const cached = await load(CATALOG, null);
    if (cached && Date.now() - cached.savedAt < DATASOURCES_TTL) return cached.list;
  }
  loading ??= fetchCatalog(deadline).finally(() => { loading = undefined; });
  return loading;
}

function pick(list, wanted) {
  if (!wanted) return list.length === 1 ? list[0] : list.find(d => d.isDefault);
  return list.find(d => d.uid === wanted) ?? list.find(d => d.name.toLowerCase() === wanted.toLowerCase());
}

export async function listDatasources(source) {
  const list = (await catalog(true)).filter(d => d.type === source.type);
  const used = pick(list, process.env[source.env]?.trim());
  return list.map(d => ({ ...d, used: d === used }));
}

export async function datasource(source, name, deadline) {
  const wanted = name?.trim() || process.env[source.env]?.trim();
  const matches = d => d.type === source.type;
  let list = (await catalog(false, deadline)).filter(matches);
  if (wanted && !pick(list, wanted)) list = (await catalog(true, deadline)).filter(matches);
  const hit = pick(list, wanted);
  if (hit) return hit;
  if (!list.length) throw new Error(`this Grafana has no ${source.name} datasource the signed-in user can read.`);
  const names = list.map(d => `${d.name} (uid ${d.uid})`).join(', ');
  if (wanted) throw new Error(`no ${source.name} datasource "${wanted}". Available: ${names}`);
  throw new Error(`several ${source.name} datasources and none is the default: pass \`datasource\` (name or uid) or start the server with ${source.env}. Available: ${names}`);
}
