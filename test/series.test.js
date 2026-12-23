import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatSeries } from '../src/series.js';

const matrix = (...sets) => ({
  resultType: 'matrix',
  result: sets.map((values, i) => ({ metric: { id: String(i) }, values })),
});
const format = (...args) => formatSeries(...args).join('\n');

test('compact is the default and aligns series by timestamp, including gaps, offsets, and literal zero', () => {
  const data = matrix([[1.001, '0'], [1.501, '1.00000000000000001']], [[1.251, '-0'], [1.501, '-2.1e-30']]);
  assert.deepEqual(formatSeries(data, undefined, '250ms'), [
    '2 series  ·  compact',
    'start=1970-01-01T00:00:01.001Z  step=0.25s  points=3',
    '{id="0"}  [0,null,1.00000000000000001]',
    '{id="1"}  [null,-0,-2.1e-30]',
  ]);
});

test('compact infers spacing from actual samples when Loki chooses step', () => {
  const data = matrix([[90, '5'], [150, '7'], [270, '8']]);
  assert.match(format(data), /step=60s  points=4\n.*\[5,7,null,8\]/);
});

test('irregular, sparse, duplicate or sub-ms samples retain explicit times and values', () => {
  for (const points of [
    [[0, '1'], [3, '2'], [5, '3']],
    [[0, '4'], [1700000000, '5']],
    [[1, '1'], [1, '2']],
    [[1.0001, '1'], [1.0002, '2']],
  ]) {
    const out = format(matrix(points), 'compact', '1ms');
    assert.match(out, /Unix seconds/);
    assert.ok(out.endsWith(JSON.stringify(points.map(([t, v]) => [t, +v]))), out);
  }
  assert.match(format(matrix([[10, '0'], [12, '2'], [15, '4']])), /Unix seconds/);
});

test('summary counts finite points only, reports the first maximum and last finite sample, and omits arrays', () => {
  const data = matrix([[0, '-4'], [1, 'NaN'], [2, '-1'], [3, '-1'], [4, '+Inf']], [[5, '-Inf']]);
  assert.match(format(data), /\[-4,NaN,-1,-1,\+Inf/);
  const out = format(data, 'summary');
  assert.match(out, /min=-4  avg=-2  max=-1 at 1970-01-01T00:00:02.000Z  last=-1  sum=-6  points=3  non-finite=2/);
  assert.match(out, /no finite samples  points=0  non-finite=1/);
  assert.doesNotMatch(out, /\[/);
});

test('summary interpolates percentiles, keeps chronological endpoints and uses population stddev', () => {
  const data = matrix([[0, '10'], [1, '0'], [2, '20'], [3, '30']]);
  const out = format(data, 'summary', '1s');
  const stat = field => Number(new RegExp(field + '=([^ ]+)').exec(out)[1]);
  for (const [key, value] of Object.entries({ first: 10, last: 30, stddev: Math.sqrt(125), median: 15, p90: 27, p95: 28.5, p99: 29.7 })) {
    assert.ok(Math.abs(stat(key) - value) < 1e-10, key);
  }
  assert.match(format(data), /\[10,0,20,30\]/);
});

test('summary distinguishes missing slots from non-finite samples and handles a single finite point', () => {
  const data = matrix([[0, 'NaN'], [4, '7']], [[0, '3'], [2, '2'], [4, '1']]);
  const out = formatSeries(data, 'summary', '2s');
  assert.match(out[1], /points=1  non-finite=1  missing=1  first=7  stddev=0  median=7  p90=7  p95=7  p99=7/);
  assert.match(out[2], /missing=0.*median=2/);
  assert.doesNotMatch(format(matrix([[0, '1'], [1.25, '2']]), 'summary', '1s'), /missing=/);
});

test('an instant vector can contain native histograms, and a matrix can mix floats and histograms', () => {
  const h = { count: '2', sum: '4', buckets: [[1, '1', '2', '2']] };
  const instant = { resultType: 'vector', result: [{ metric: {}, histogram: [1, h] }] };
  assert.ok(format(instant).endsWith(`{}  [${JSON.stringify(h)}]`));
  const mixed = matrix([[0, '1'], [2, '3']]);
  mixed.result[0].histograms = [[1, h]];
  assert.ok(format(mixed).endsWith(`[1,${JSON.stringify(h)},3]`));
  assert.match(format(mixed, 'summary'), /avg=2.*points=2  histograms=1 \(excluded\)/);
});

test('scalar, string and empty results keep their meaning', () => {
  assert.match(format({ resultType: 'scalar', result: [0, '1.100'] }), /00:00:00\.000Z  1\.100$/);
  assert.ok(format({ resultType: 'string', result: [60, 'a\nb'] }).endsWith('"a\\nb"'));
  assert.equal(format(matrix()), 'No series in this range.');
});

test('all points and all series survive a compact round trip, even for a large result', () => {
  const sets = Array.from({ length: 40 }, (_, i) => Array.from({ length: 301 }, (_, j) =>
    [1760000000.123 + j * 60, String(i + j / 100)]).filter((_, j) => (j + i) % 7));
  const [head, axis, ...rows] = formatSeries(matrix(...sets));
  assert.match(head, /40 series/);
  const [, start, step] = axis.match(/start=(\S+)  step=(\d+)s/);
  const decoded = rows.map(row => row.split('  [')[1].slice(0, -1).split(',')
    .map((v, i) => [(Date.parse(start) + i * Number(step) * 1000) / 1000, v])
    .filter(([, v]) => v !== 'null'));
  assert.deepEqual(decoded, sets);
});
