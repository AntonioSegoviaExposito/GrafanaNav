import { jsonResult, responseText } from './files.js';
import { callTimeoutMs, frontendSettings, grafana } from './grafana.js';
import { nsToMs, timeRange } from './time.js';

export function resolveSource(sources, name) {
  const exact = sources.find(d => d.uid === name);
  if (exact) return exact;
  const matches = sources.filter(d => d.name.toLowerCase() === name.toLowerCase());
  if (matches.length === 1) return matches[0];
  if (matches.length) throw new Error(`Ambiguous datasource "${name}". Select a UID from grafana_datasources.`);
  throw new Error(`Unknown datasource "${name}". Use grafana_datasources to list available UIDs.`);
}

export async function discoverSources({ datasource, type, format }) {
  const { sources } = await frontendSettings();
  const selected = datasource ? [resolveSource(sources, datasource)] : sources;
  const filter = type?.toLowerCase();
  const datasources = selected.filter(d => !filter || d.type.toLowerCase().includes(filter) || d.plugin?.toLowerCase().includes(filter));
  return jsonResult({ count: datasources.length, datasources }, format);
}

async function readRaw(res, format) {
  const text = await responseText(res.body ?? [], res.ok && format);
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text}`);
  return text;
}

export async function rawQuery({ datasource, query, format, from = 'now-1h', to = 'now' }) {
  const deadline = Date.now() + callTimeoutMs();
  const { start, end } = timeRange(from, to);
  // Resolve against the current session, never a cached UID from a previous organization.
  const { sources } = await frontendSettings(deadline);
  return submitQuery(resolveSource(sources, datasource), query, { start, end }, deadline, res => readRaw(res, format));
}

// Only the generic tool accepts arbitrary models. Specialized readers build their own target.
export function submitQuery({ uid, type }, query, { start, end }, deadline, readResponse) {
  const target = { ...query, refId: query.refId ?? 'A', datasource: { uid, type } };
  const post = JSON.stringify({
    from: String(nsToMs(start)), to: String(nsToMs(end)), queries: [target],
  });
  return grafana('/api/ds/query', undefined, deadline, { post, readRaw: readResponse });
}
