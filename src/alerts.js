import { jsonResult } from './files.js';
import { frameRows, pageOf } from './frames.js';
import { callTimeoutMs, grafana } from './grafana.js';
import { nsToMs, timeRange } from './time.js';

const HISTORY_LIMIT = 1000;
const ACTIVE = new Set(['firing', 'pending', 'recovering']);

async function read(path, params, deadline, subject) {
  try {
    return await grafana(path, params, deadline);
  } catch (err) {
    const status = /^HTTP (\d+)/.exec(err.message)?.[1];
    if (status === '403') throw new Error(`${subject}: access denied (HTTP 403). Check Grafana permissions.`);
    if (['404', '405', '501'].includes(status)) throw new Error(`${subject} unavailable (HTTP ${status}).`);
    if (status && /<html|<!DOCTYPE/i.test(err.message)) throw new Error(`${subject} request failed (HTTP ${status}).`);
    throw err;
  }
}

function stateName(value) {
  const state = value?.toLowerCase().split(/[\s(]/)[0];
  if (state === 'alerting') return 'firing';
  if (state === 'inactive') return 'normal';
  return state;
}

function reference(annotations) {
  return { dashboardUid: annotations?.__dashboardUid__, panelId: annotations?.__panelId__ };
}

function matches(row, args) {
  if (args.state && stateName(row.state) !== stateName(args.state) && stateName(row.health) !== stateName(args.state)) return false;
  if (args.folder && args.folder !== row.folder && args.folder !== row.folderUid) return false;
  if (args.group && args.group !== row.group) return false;
  if (args.labels && Object.entries(args.labels).some(([key, value]) => row.labels?.[key] !== value)) return false;
  if (!args.query) return true;
  const needle = args.query.toLowerCase();
  return [row.name, row.uid, row.summary, JSON.stringify(row.labels)].some(s => s?.toLowerCase().includes(needle));
}

async function current(args, deadline) {
  const result = await read('/api/prometheus/grafana/api/v1/rules', { rule_type: 'alerting' }, deadline, 'Alert rules');
  if (!Array.isArray(result?.data?.groups)) throw new Error('Invalid Grafana alert rules response.');
  const records = [];
  for (const group of result.data.groups) {
    if (!Array.isArray(group?.rules)) throw new Error('Invalid Grafana alert group.');
    for (const rule of group.rules) {
      if (rule.type === 'recording') continue;
      const base = {
        uid: rule.uid, name: rule.name, folder: group.file, folderUid: group.folderUid ?? rule.folderUid,
        group: group.name, ...reference(rule.annotations),
      };
      const alerts = rule.alerts ?? [];
      if (args.mode === 'active') {
        for (const alert of alerts) {
          const state = stateName(alert.state);
          if (!args.state && !ACTIVE.has(state)) continue;
          const row = {
            ...base, ...reference({ ...rule.annotations, ...alert.annotations }),
            state, activeAt: alert.activeAt, labels: { ...rule.labels, ...alert.labels },
            summary: alert.annotations?.summary ?? rule.annotations?.summary,
          };
          if (matches(row, args)) records.push({ row });
        }
      } else {
        const row = {
          ...base, state: stateName(rule.state), health: rule.health, paused: rule.isPaused,
          labels: rule.labels, summary: rule.annotations?.summary,
          active: alerts.filter(a => ACTIVE.has(stateName(a.state))).length,
        };
        if (matches(row, args)) records.push({ row, rule, interval: group.interval });
      }
    }
  }
  const list = results => ({
    mode: args.mode, ...pageOf(results.map(r => r.row), args),
    warning: result.data.groupNextToken ? 'Grafana returned a partial rule list. Totals cover the returned groups.' : undefined,
  });
  if (!args.rule) return list(records);
  const exact = records.filter(r => r.row.uid === args.rule);
  const found = exact.length ? exact : records.filter(r => r.row.name === args.rule);
  if (args.mode === 'active') return list(found);
  if (!found.length) throw new Error('No visible rule matches this UID or name and filters.');
  if (found.length > 1) throw new Error('Ambiguous rule name. List rules and select a UID.');
  const [{ row, rule, interval }] = found;
  const detail = { ...row, intervalSeconds: interval, forSeconds: rule.duration, query: rule.query, annotations: rule.annotations };
  if (!/^[\w-]+$/.test(row.uid ?? '')) return { ...detail, warning: 'No usable rule UID for detailed settings.' };
  try {
    const saved = await read(`/api/v1/provisioning/alert-rules/${row.uid}`, undefined, deadline, 'Rule configuration');
    return {
      ...detail, ...reference({ ...rule.annotations, ...saved.annotations }),
      condition: saved.condition, for: saved.for, noDataState: saved.noDataState,
      execErrState: saved.execErrState, queries: saved.data,
    };
  } catch (err) {
    return { ...detail, warning: err.message };
  }
}

function decode(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return undefined; }
}

async function history(args, now, deadline) {
  if (args.folder || args.group) throw new Error('Choose a rule UID instead of folder or group for history.');
  const { start, end } = timeRange(args.from ?? 'now-1h', args.to ?? 'now', now);
  const from = nsToMs(start), to = nsToMs(end);
  const params = { from: Math.floor(from / 1000), to: Math.ceil(to / 1000), limit: HISTORY_LIMIT };
  if (args.rule) params.ruleUID = args.rule;
  for (const [key, value] of Object.entries(args.labels ?? {})) params['labels_' + key] = value;
  const frame = await read('/api/v1/rules/history', params, deadline, 'Alert history');
  const rows = frameRows(frame);
  // Grafana's Loki history has a JSON line. Its annotations store has separate prev/next columns.
  const events = [];
  for (const row of rows) {
    const record = decode(row.line) ?? decode(row.data) ?? {};
    const ms = row.time == null ? NaN : new Date(row.time).getTime();
    const state = record.current ?? row.next;
    if (!state || !Number.isFinite(ms)) throw new Error('Unsupported Grafana state history format.');
    if (ms < from || ms > to) continue;
    const event = {
      time: new Date(ms).toISOString(), uid: record.ruleUID ?? args.rule, name: record.ruleTitle,
      previous: record.previous ?? row.prev, state, labels: record.labels ?? decode(row.labels),
      summary: row.text ?? record.error, dashboardUid: record.dashboardUID, panelId: record.panelID,
    };
    if (args.rule && event.uid !== args.rule) continue;
    if (matches(event, args)) events.push(event);
  }
  events.sort((a, b) => a.time.localeCompare(b.time));
  return {
    mode: 'history', ...pageOf(events, args),
    warning: rows.length >= HISTORY_LIMIT ? 'History limit reached. Totals cover the returned batch. Narrow the range.' : undefined,
  };
}

export async function grafanaAlerts(args) {
  const now = Date.now(), deadline = now + callTimeoutMs();
  const mode = args.mode ?? (args.rule ? 'rules' : 'active');
  if (mode === 'history') return jsonResult(await history(args, now, deadline), args.format);
  if (args.from || args.to) throw new Error('from and to require mode="history".');
  return jsonResult(await current({ ...args, mode }, deadline), args.format);
}
