import { grafana } from './grafana.js';

// Prometheus expects epoch seconds. Keep sub-second boundaries without converting ns to a float.
function seconds(ns) {
  if (ns < 0n) return '-' + seconds(-ns);
  const digits = (ns < 0n ? -ns : ns).toString().padStart(10, '0');
  const fraction = digits.slice(-9).replace(/0+$/, '');
  return (ns < 0n ? '-' : '') + digits.slice(0, -9) + (fraction ? '.' + fraction : '');
}

export async function prom(ds, endpoint, params, deadline) {
  const response = await grafana(`/api/datasources/proxy/uid/${encodeURIComponent(ds.uid)}/api/v1/${endpoint}`, params, deadline);
  if (response.status === 'error') throw new Error(response.error ?? 'Prometheus query failed.');
  return response;
}

export function promLabels(ds, endpoint, { start, end, query }, deadline) {
  return prom(ds, endpoint, { start: seconds(start), end: seconds(end), ...(query && { 'match[]': query }) }, deadline);
}

// Choose the evaluation interval before the query. Never thin the returned samples.
export function defaultStep(start, end) {
  const target = Number(end - start) / 1e9 / 300;
  const step = [15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200]
    .find(s => s >= target) ?? Math.ceil(target / 86400) * 86400;
  return `${step}s`;
}

export function promQuery(ds, { query, start, end, step, instant }, deadline) {
  if (instant) return prom(ds, 'query', { query, time: seconds(end) }, deadline);
  return prom(ds, 'query_range', { query, start: seconds(start), end: seconds(end), step }, deadline);
}
