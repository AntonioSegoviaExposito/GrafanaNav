// Inspect only the saved definition. No dropdown, library, proxy or query requests.
function sourceRef(ref, settings) {
  const uid = typeof ref === 'string' ? ref : ref?.uid;
  const source = !uid || uid === 'default'
    ? settings.sources.find(s => s.isDefault && (!ref?.type || s.type === ref.type))
    : settings.sources.find(s => s.uid === uid) ?? settings.sources.find(s => s.name === uid);
  if (source) return { uid: source.uid, type: source.type, name: source.name };
  if (uid?.includes('$') || uid?.includes('[[')) return { uid, type: ref?.type, status: 'variable' };
  if (uid?.startsWith('-- ') || uid === '__expr__') return { uid, type: ref?.type };
  return { uid, type: ref?.type, status: uid && uid !== 'default' ? 'notVisible' : 'unresolved' };
}

// Literal hints only. Full query parsing and variable expansion belong to the caller.
function metricNames(target, type) {
  const names = new Set([target.measurement, target.metric, target.metricName].filter(v => typeof v === 'string' && v));
  if (type === 'influxdb' && typeof target.query === 'string') {
    // The last identifier is the measurement in db.rp.name and db..name.
    const from = /\bfrom\s+(?:(?:"[^"]+"|\w+)?\.){0,2}(?:"([^"]+)"|(\w+))(?=\s|[,;)]|$)/i.exec(target.query);
    if (from) names.add(from[1] ?? from[2]);
  }
  if (type === 'prometheus' && typeof target.expr === 'string') {
    const expr = target.expr.replace(/"(?:\\.|[^"\\])*"|`[^`]*`|'[^']*'|#[^\n]*/g, ' ')
      .replace(/\{[^}]*\}|\[[^\]]*\]/g, ' ')
      .replace(/\b(?:by|without|on|ignoring|group_left|group_right)\s*\([^)]*\)/gi, ' ');
    for (const m of expr.matchAll(/(?<![\w$:])[a-zA-Z_:][\w:]*/g)) {
      if (/^\s*\(/.test(expr.slice(m.index + m[0].length)) || /^(and|or|unless|offset|bool|Inf|NaN)$/i.test(m[0])) continue;
      names.add(m[0]);
    }
  }
  return names.size ? [...names] : undefined;
}

// Match saved values directly so quotes in expressions survive the search.
function containsText(value, needle) {
  if (typeof value === 'string') return value.toLowerCase().includes(needle);
  return value && typeof value === 'object' && Object.values(value).some(v => containsText(v, needle));
}

export function auditPanel(panel, settings, { datasource, contains }) {
  const targets = [];
  for (const target of panel.targets ?? []) {
    const ref = sourceRef(target.datasource ?? panel.datasource, settings);
    if (datasource && ![ref.uid, ref.name, ref.type].some(v => v?.toLowerCase() === datasource.toLowerCase())) continue;
    const { datasource: ignored, refId, hide, legendFormat, ...model } = target;
    if (contains && !containsText(model, contains.toLowerCase())) continue;
    targets.push({ refId, hidden: hide || undefined, datasource: ref, metricNames: metricNames(target, ref.type), panelId: target.panelId });
  }
  if (!targets.length && (datasource || contains)) return;
  return { targets };
}
