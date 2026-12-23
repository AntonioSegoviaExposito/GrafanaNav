import { exploreUrl } from './grafana.js';
import { streams } from './loki.js';
import { formatSeries } from './series.js';
import { nsToMs, stamp, TZ } from './time.js';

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

export function queryText(response, ds, { start, end, step, output, from, to, query, link, instant }, logOptions) {
  const { data } = response;
  const range = instant ? `at ${stamp(nsToMs(end))}` : `${stamp(nsToMs(start))} → ${stamp(nsToMs(end))}`;
  const resolution = data.resultType === 'matrix' && output === 'summary' && step ? `  ·  step=${step}` : '';
  const head = `${data.resultType.toUpperCase()}  ·  ${ds.name}  ·  ${range} ${TZ}${resolution}`;
  const body = data.resultType === 'streams' ? streams(data.result, logOptions) : formatSeries(data, output, step);
  const footer = link ? ['', `Explore: ${exploreUrl(ds, query, from, to, instant)}`] : [];
  return [head, '', ...body, ...notices(response), ...footer].join('\n');
}
