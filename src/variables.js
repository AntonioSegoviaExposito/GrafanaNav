import { lokiLabels } from './loki.js';
import { promLabels } from './prometheus.js';
import { nsToMs, stepMs } from './time.js';

// Grafana promotes multi-select values to regex alternatives inside PromQL / LogQL strings.
function format(values, variable, format) {
  if (format === 'raw' || format === 'csv') return values.join(',');
  if (format === 'pipe') return values.join('|');
  if (format && format !== 'regex') throw new Error(`Unsupported variable format :${format}.`);
  const regex = format === 'regex' || variable.multi || variable.includeAll || values.length > 1;
  const strings = values.map(value => {
    const text = regex ? String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : String(value);
    return JSON.stringify(text).slice(1, -1);
  });
  return strings.length > 1 ? `(${strings.join('|')})` : strings[0];
}

function source(settings, type, uid) {
  const { list, defaultDatasource } = settings;
  const available = list.filter(d => !type || d.type === type);
  const ds = uid && uid !== 'default'
    ? available.find(d => d.uid === uid) ?? available.find(d => d.name === uid)
    : available.find(d => d.isDefault || d.name === defaultDatasource) ?? (type && available.length === 1 ? available[0] : undefined);
  if (!ds) throw new Error(`Unavailable or unsupported datasource ${type ?? ''} ${uid ?? 'default'}. Only Prometheus and Loki are supported.`);
  return ds;
}

// A query variable's All selection may have no saved options. Resolve simple label_values
// variables against the same source and range. Never silently broaden a missing filter.
async function allOptions(v, expand, ctx, range) {
  const options = (v.options ?? []).map(o => o.value).filter(x => x != null && x !== '$__all');
  const q = v.query?.spec?.query ?? v.query?.query ?? v.query;
  const match = typeof q === 'string' && /^label_values\((.*),\s*(\w+)\s*\)$/s.exec(q);
  if (!match || v.regex) {
    if (options.length) return options;
    throw new Error(`No options for ${v.name}=All. Pass specific values in vars.`);
  }
  const selector = await expand(match[1]);
  const ref = v.query?.datasource ?? v.datasource;
  const ds = source(ctx.settings, v.query?.group ?? ref?.type, ref?.name ?? ref?.uid ?? (typeof ref === 'string' ? ref : undefined));
  const key = JSON.stringify([ds.uid, selector, match[2], String(range.start), String(range.end)]);
  if (!ctx.options.has(key)) {
    const labels = ds.type === 'loki' ? lokiLabels : promLabels;
    const response = await labels(ds, `label/${match[2]}/values`, { ...range, query: selector }, ctx.deadline);
    if (response.partial || !response.data?.length) throw new Error(`Cannot resolve all options for ${v.name}. Pass vars explicitly.`);
    ctx.options.set(key, response.data);
  }
  return ctx.options.get(key);
}

const duration = ms => ms % 1000 ? `${ms}ms` : `${ms / 1000}s`;
const tokens = /\$\{([\w.-]+)(?::([^}]+))?\}|\$([a-zA-Z_]\w*)|\[\[([\w.-]+)(?::([^\]]+))?\]\]/g;

export async function resolveTarget(ctx, panel, target, range, step) {
  const definitions = new Map((panel.variables ?? []).map(v => [v.name, v]));
  const length = nsToMs(range.end - range.start);
  const builtins = new Map(Object.entries({
    __from: nsToMs(range.start), __to: nsToMs(range.end),
    __range: duration(length), __range_ms: length, __range_s: length / 1000,
  }));

  async function expand(text, parents = []) {
    let out = '', cursor = 0;
    for (const match of text.matchAll(tokens)) {
      const name = match[1] ?? match[3] ?? match[4];
      const fmt = match[2] ?? match[5];
      out += text.slice(cursor, match.index);
      cursor = match.index + match[0].length;
      if (builtins.has(name)) {
        out += builtins.get(name);
        continue;
      }
      if (parents.includes(name)) throw new Error(`Circular variable reference ${name}.`);
      const def = definitions.get(name) ?? { name };
      const param = def.skipUrlSync ? undefined : ctx.variables.get(name);
      const value = ctx.overrides.get(name) ?? param ?? def.current?.value ?? def.value;
      if (value == null) throw new Error(`Unresolved variable $${name}. Supply it in vars.`);
      const selected = Array.isArray(value) ? value : [value];
      const nested = s => expand(s, [...parents, name]);
      if (selected.includes('$__all') || (def.includeAll && selected.includes('All'))) {
        if (def.allValue) out += await nested(def.allValue);
        else out += format(await allOptions(def, nested, ctx, range), def, fmt);
      } else {
        if (!selected.length) throw new Error(`Empty selection for $${name}.`);
        out += format(selected, def, fmt);
      }
    }
    return out + text.slice(cursor);
  }

  const ref = target.datasource ?? panel.datasource;
  const uid = typeof ref === 'string' ? ref : ref?.uid;
  const ds = source(ctx.settings, ref?.type, uid && await expand(uid));
  const interval = async raw => {
    if (!raw) return 0;
    const ms = stepMs((await expand(raw)).replace(/^>/, ''));
    if (!ms) throw new Error(`Invalid panel interval ${raw}.`);
    return ms;
  };
  const minStep = await interval(target.interval);
  const scrape = minStep || stepMs(ds.timeInterval) || 15000;
  const minInterval = await interval(panel.interval) || (ds.type === 'prometheus' ? scrape : 1000);
  const resolution = Math.ceil(length / (panel.maxDataPoints || 600) / 1000) * 1000;
  const intervalMs = await interval(step) || Math.max(resolution, minInterval, minStep);
  const rateMs = Math.max(intervalMs + scrape, 4 * scrape);
  builtins.set('__interval', duration(intervalMs));
  builtins.set('__interval_ms', intervalMs);
  builtins.set('__rate_interval', duration(rateMs));
  builtins.set('__rate_interval_ms', rateMs);
  if (!target.expr) throw new Error('Missing a PromQL or LogQL expression.');
  return {
    ds, query: await expand(target.expr), step: duration(intervalMs),
    instant: target.instant === true || target.queryType === 'instant',
    legend: target.legendFormat ? await expand(target.legendFormat) : undefined,
  };
}
