import { INLINE_BYTES, saveJson } from './files.js';
import { streams } from './loki.js';
import { formatSeries, labels } from './series.js';
import { nsToMs, shiftRange, stamp, TZ } from './time.js';

// Appended when a split multi-day range stopped early at the window cap or call deadline.
function partialNotice({ why, done, total, from, to }) {
  return `PARTIAL RESULT: stopped after ${done} of ${total} windows (${why}). Covers ${stamp(nsToMs(from))} → ${stamp(nsToMs(to))} ${TZ}. Narrow the time range to see the rest.`;
}

export function notices({ partial, warnings = [], infos = [] }) {
  return [
    ...warnings.map(w => `Warning: ${w}`),
    ...infos.map(i => `Info: ${i}`),
    ...(partial ? ['', partialNotice(partial)] : []),
  ];
}

export function queryText(response, ds, { start, end, step, output, instant }, logOptions) {
  const { data } = response;
  const range = instant ? `at ${stamp(nsToMs(end))}` : `${stamp(nsToMs(start))} → ${stamp(nsToMs(end))}`;
  const resolution = data.resultType === 'matrix' && !instant ? `  ·  step=${step ?? 'auto'}` : '';
  const head = `${data.resultType.toUpperCase()}  ·  ${ds.name}  ·  ${range} ${TZ}${resolution}`;
  const body = data.resultType === 'streams' ? streams(data.result, logOptions) : formatSeries(data, output, step);
  return [head, '', ...body, ...notices(response)].join('\n');
}

function utc(ns) {
  const fraction = (ns % 1_000_000_000n + 1_000_000_000n) % 1_000_000_000n;
  const date = new Date(nsToMs(ns - fraction));
  if (!Number.isFinite(date.getTime())) return `${ns}ns`;
  return date.toISOString().replace('000Z', String(fraction).padStart(9, '0').replace(/0{1,6}$/, '') + 'Z');
}

// One archive per tool call, even for multiple panel targets and comparison windows.
// Keep the exact response used for formatting. Repeating a live query can change its samples.
export function queryResults(output = 'compact') {
  const queries = [];

  function format(response, ds, opts, logOptions) {
    const text = queryText(response, ds, { ...opts, output }, logOptions);
    if (response.data.resultType !== 'streams') {
      const { start, end, step, instant, query, panelId, refId } = opts;
      const { data, partial, warnings, infos } = response;
      queries.push({
        panelId, refId, datasource: ds.uid, query,
        from: instant ? undefined : utc(start), to: utc(end), instant: Boolean(instant), step,
        data, warnings, infos,
        partial: partial && { ...partial, from: utc(partial.from), to: utc(partial.to) },
      });
    }
    return text;
  }

  async function finish(text) {
    if (!queries.length) return text;
    const summary = output === 'summary';
    const bytes = Buffer.byteLength(text);
    if (!summary && bytes <= INLINE_BYTES) return text;
    const { path, size } = await saveJson({ output, queries, text });
    const note = summary
      ? 'Statistics describe returned samples. Overlapping windows can inflate sum. Inspect the saved samples for timing.'
      : 'All returned metric samples saved.';
    const file = `${note}\nFull result on the MCP host (${size} bytes). Read queries[].data.result and text.\nFile: ${path}`;
    if (bytes + 2 + Buffer.byteLength(file) <= INLINE_BYTES) return text + '\n\n' + file;
    const partial = queries.some(q => q.partial) ? ' PARTIAL RESULT.' : '';
    const issues = /\bERR |Warning:/.test(text) ? ' Check the file for warnings or errors.' : '';
    return `Response too large to display (limit ${INLINE_BYTES} bytes).${partial}${issues}\n${file}`;
  }

  return { format, finish };
}

// Only label sets are needed to identify missing series across windows.
export async function queryWindows(range, offsets, execute, panel = false) {
  if (!offsets) return (await execute(range)).text;
  const blocks = [];
  const series = new Set();
  let instant = false;
  for (const { label, ns } of [{ label: 'base', ns: 0n }, ...offsets]) {
    const window = shiftRange(range, ns);
    const block = {};
    try {
      const { text, response, instant: at } = await execute(window);
      instant = at;
      const { resultType, result } = response.data;
      if (resultType === 'streams') {
        if (panel && !ns) return text + '\nWarning: compare skipped for log lines.';
        throw new Error('compare requires a metric query. Use count_over_time or rate for logs.');
      }
      block.text = text;
      if (resultType === 'matrix' || resultType === 'vector') {
        const names = new Set(result.map(({ metric }) => labels(metric, true)));
        for (const name of names) series.add(name);
        if (!response.partial) block.names = names;
      }
    } catch (e) {
      if (!ns) throw e;
      block.text = `ERR ${e.message}`;
    }
    const when = instant ? `at ${utc(window.end)}` : `${utc(window.start)} → ${utc(window.end)}`;
    blocks.push({ header: `[${label}] ${when}`, ...block });
  }
  return blocks.map(({ header, text, names }) => {
    const missing = names && [...series].filter(name => !names.has(name));
    return [header, text, ...(missing?.length ? [`Absent: ${missing.join(' ')}`] : [])].join('\n');
  }).join('\n\n');
}
