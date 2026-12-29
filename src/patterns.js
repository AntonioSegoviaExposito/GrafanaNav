// Conservative templates for returned log lines. Keep severity, HTTP codes and short numbers.
function template(message) {
  return message
    .replace(/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?/g, '<time>')
    .replace(/\b(?:[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|[a-f\d]{16,32})\b/gi, '<id>')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '<ip>')
    .replace(/\b\d+(?:\.\d+)?\s?(?:ns|µs|us|ms|s|seconds?)\b/g, '<duration>')
    .replace(/\b((?:order|request|user|payment|trace|span)(?:[_-]?id)?[=:# ]+)\d+\b/gi, '$1<id>')
    .replace(/\b\d{5,}\b/g, '<number>');
}

function identify(line, labels) {
  let fields;
  if (line.trimStart().startsWith('{')) {
    try { fields = JSON.parse(line); } catch { /* Plain text with a leading brace. */ }
  }
  const message = fields?.message ?? fields?.short_message ?? fields?.msg;
  const structured = typeof message === 'string' && message.trim();
  const pattern = template(structured ? message : line);
  const key = JSON.stringify([
    labels.service_name, labels.job, labels.app, labels.environment, labels.level, labels.detected_level,
    labels.severity, labels.status, labels.status_code, labels.statusCode, labels.http_status_code,
    fields?.level, fields?.severity, fields?.logger_name, fields?.operation, fields?.route,
    fields?.status, fields?.status_code, fields?.statusCode, fields?.http_status_code, fields?.errorCode,
    fields?.error, fields?.exception, pattern,
  ]);
  return { key, pattern };
}

export function groupLogs(entries, streams, maxInput) {
  const groups = new Map();
  let skipped = 0;
  for (const entry of entries) {
    if (entry.line.length > maxInput) {
      skipped++;
      groups.set(entry, { count: 1, sample: entry });
      continue;
    }
    const { key, pattern } = identify(entry.line, streams[entry.i].stream);
    let group = groups.get(key);
    if (!group) {
      group = { pattern, sample: entry, count: 0, first: entry.ns, last: entry.ns, streams: new Set() };
      groups.set(key, group);
    }
    group.count++;
    group.streams.add(entry.i);
    if (entry.ns < group.first) group.first = entry.ns;
    if (entry.ns > group.last) group.last = entry.ns;
  }
  return { groups: [...groups.values()].sort((a, b) => b.count - a.count), skipped };
}
