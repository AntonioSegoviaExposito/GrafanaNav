import { currentValue, labelOptions, tokens, variableQuery, variableResolver } from './variables.js';

export const MAX_VALUES = 500;

function metadata(ctx, v, { tab, row }) {
  const dependencies = new Set();
  for (const match of JSON.stringify([v.query ?? v.definition, v.datasource, v.regex]).matchAll(tokens)) {
    const name = match[1] ?? match[3] ?? match[4];
    if (!name.startsWith('__')) dependencies.add(name);
  }
  const current = currentValue(ctx, v) ?? null;
  const selected = [current].flat();
  const all = selected.includes('$__all') ||
    (v.includeAll && (selected.includes('All') || (v.allValue && selected.includes(v.allValue))));
  const source = ctx.overrides.has(v.name) ? 'vars' : !v.skipUrlSync && ctx.variables.has(v.name) ? 'url' : 'saved';
  return {
    name: v.name, label: v.label && v.label !== v.name ? v.label : undefined,
    scope: row != null ? 'row' : tab != null ? 'tab' : 'dashboard', tab, row,
    type: v.type ?? (v.query ? 'query' : 'unknown'), current,
    selectedBy: !all && selected.some(x => x != null && x !== '') &&
      !['constant', 'interval', 'datasource'].includes(v.type) ? source : undefined,
    multi: v.multi || undefined, includeAll: v.includeAll || undefined,
    allValue: v.allValue, hide: v.hide && v.hide !== 'dontHide' ? v.hide : undefined,
    dependsOn: dependencies.size ? [...dependencies] : undefined,
  };
}

function staticValues(v) {
  const saved = (v.options ?? []).map(o => o.value ?? o).filter(value => value !== '$__all');
  if (saved.length) return saved;
  const query = variableQuery(v);
  if (v.type === 'constant') return [v.value ?? query ?? v.current?.value];
  if (Array.isArray(v.intervals)) return v.intervals;
  if (typeof query !== 'string') throw new Error('No static options.');
  return query.split(/(?<!\\),/).map(item => item.trim().replace(/\\,/g, ',').replace(/^.*?\s+:\s+/, ''));
}

// Only literal names, anchors and a terminal wildcard. Never run arbitrary dashboard regexes.
function sourceFilter(raw) {
  if (!raw) return () => true;
  const pattern = raw.startsWith('/') && raw.endsWith('/') ? raw.slice(1, -1) : raw;
  const match = /^(\^)?([\w -]+)(\.\*)?(\$)?$/.exec(pattern);
  if (!match) throw new Error(`Unsupported datasource regex ${raw}.`);
  const [, start, literal, wildcard, end] = match;
  if (start && end && !wildcard) return name => name === literal;
  if (start) return name => name.startsWith(literal);
  if (end && !wildcard) return name => name.endsWith(literal);
  return name => name.includes(literal);
}

async function options(ctx, scope, v, type, range) {
  if (['custom', 'constant', 'interval'].includes(type)) return staticValues(v);
  const { expand } = variableResolver(ctx, scope.variables, range, false);
  if (type === 'query') return labelOptions(v, text => expand(text, [v.name]), ctx, range, true);
  if (type === 'datasource') {
    const plugin = v.pluginId || variableQuery(v);
    if (!plugin || typeof plugin !== 'string') throw new Error('Missing datasource plugin type.');
    const matches = sourceFilter(v.regex && await expand(v.regex));
    return ctx.settings.sources.filter(ds => ds.type === plugin && matches(ds.name)).map(ds => ds.uid);
  }
  throw new Error('No supported option lookup. Inspect the saved definition before using grafana_query.');
}

export async function dashboardVariables(ctx, name, range) {
  const entries = [];
  for (const scope of ctx.scopes) {
    if (!ctx.panel && ctx.tab && scope.tab && scope.tab !== ctx.tab) continue;
    for (const v of scope.own) {
      if (ctx.panel && !ctx.panel.variables.includes(v)) continue;
      if (!name || v.name === name) entries.push({ scope, v, info: metadata(ctx, v, scope) });
    }
  }
  if (!name) return { dashboard: ctx.title, variables: entries.map(e => e.info) };
  if (!entries.length) throw new Error(`Variable "${name}" not found in this selection. Use variables=true.`);
  if (entries.length > 1) {
    const scopes = entries.map(({ info }) => [info.scope, info.tab, info.row].filter(Boolean).join(' / '));
    throw new Error(`Ambiguous variable "${name}" (${scopes.join(', ')}). Specify a tab or panel.`);
  }
  const [{ scope, v, info }] = entries;
  try {
    const values = await options(ctx, scope, v, info.type, range);
    if (values.some(x => x == null || typeof x === 'object')) throw new Error('Unsupported option format.');
    return { ...info, total: values.length, truncated: values.length > MAX_VALUES, values: values.slice(0, MAX_VALUES).map(String) };
  } catch (err) {
    throw new Error(`Variable ${name} (${info.type}): ${err.message} Saved query: ${JSON.stringify(variableQuery(v) ?? null)}`);
  }
}
