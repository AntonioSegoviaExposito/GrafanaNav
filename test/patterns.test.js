import { test } from 'node:test';
import assert from 'node:assert/strict';
import { streams, compileExtract } from '../src/loki.js';
import { queryText } from '../src/results.js';
import { stamp } from '../src/time.js';

const ms = 1760000000000;
const time = i => stamp(ms + i);
const entry = (i, text) => [String(BigInt(ms + i) * 1_000_000n), text];
const rows = [
  { stream: { app: 'api', pod: 'a' }, values: [entry(0, 'order 10 failed in 1ms'), entry(2, 'HTTP 500')] },
  { stream: { app: 'api', pod: 'b' }, values: [entry(1, 'order 21 failed in 25ms'), entry(3, 'HTTP 503')] },
];
const options = { limit: 100, direction: 'backward', maxLineLength: 1000 };
const display = (overrides = {}, input = rows) => streams(input, { ...options, ...overrides }).join('\n');

test('default grouping spans streams, preserves distinct failures and shows the newest example', () => {
  const out = display();
  assert.match(out, /3 local patterns.*this page only/);
  assert.ok(out.includes(`2×  ${time(0)} → ${time(1)}`));
  assert.match(out, /s2,s1  order <id> failed in <duration>/);
  assert.match(out, /Example: .*s2  order 21 failed in 25ms/);
  assert.match(out, /HTTP 503[^]*HTTP 500/);
  assert.match(display({ direction: 'forward' }), /Example: .*s1  order 10 failed in 1ms/);
});

test('opting out preserves the original legend, order and timestamps exactly', () => {
  const raw = { groupPatterns: false };
  assert.equal(display(raw), [
    '4 lines from 2 streams', 'labels: {app="api"}', 's1: {pod="a"}', 's2: {pod="b"}', '',
    `${time(3)}  s2  HTTP 503`, `${time(2)}  s1  HTTP 500`,
    `${time(1)}  s2  order 21 failed in 25ms`, `${time(0)}  s1  order 10 failed in 1ms`,
  ].join('\n'));
  assert.match(display({ ...raw, direction: 'forward' }), /order 10[^]*order 21[^]*HTTP 500[^]*HTTP 503/);
  const matcher = compileExtract('HTTP \\d+');
  assert.equal(display({ matcher }), display({ ...raw, matcher }));
});

test('paging boundaries come from original timestamps even when all lines collapse', () => {
  const data = [{ stream: {}, values: [['1000000001', 'retry'], ['1000000002', 'retry'], ['1000000003', 'retry']] }];
  for (const direction of ['forward', 'backward']) {
    const args = { limit: 2, direction };
    const out = display(args, data);
    assert.match(out, /limit reached[^]*2×/);
    assert.doesNotMatch(out, /Example:/);
    assert.equal(out.split('Next page:')[1], display({ ...args, groupPatterns: false }, data).split('Next page:')[1]);
  }
});

test('JSON messages ignore changing IDs while severity and status stay distinct', () => {
  const values = ['error', 'error', 'info', 'error'].map((level, i) => entry(i, JSON.stringify({
    message: 'database connection timed out', traceId: String(i), level, status: i === 3 ? 503 : 500,
  })));
  const data = [{ stream: { message: 'x'.repeat(5000) }, values }];
  const out = display({ truncate: 'middle', maxLineLength: 25 }, data);
  assert.match(out, /Large stream legend omitted/);
  assert.match(out, /3 local patterns/);
  assert.match(out, /2×[^]*Example: .*… \[\+\d+ chars\] …/);
  assert.ok(out.length < 1100);
  assert.ok(display({ groupPatterns: false }, data).includes('x'.repeat(5000)));
});

test('group before truncating, keep distinct suffixes and report partial coverage', () => {
  const line = '2026-03-22T08:11:22Z 10.0.0.1 9cd46922-af01-45ca-aea9-c361588b49f4';
  const data = [{ stream: {}, values: [
    entry(1, line + ' denied'),
    entry(2, line.replace('08:11', '08:12').replace('10.0.0.1', '10.0.0.2').replace('9cd46922', 'af013411') + ' denied'),
    entry(3, line + ' missing'),
  ] }];
  assert.match(display({}, data), /<time> <ip> <id> denied/);
  const range = { start: 1n, end: 1000000001n };
  const partial = { why: 'deadline', done: 1, total: 2, from: range.start, to: range.end };
  const out = queryText({ data: { resultType: 'streams', result: data }, partial }, { name: 'Logs' }, range, { ...options, maxLineLength: 10 });
  assert.match(out, /2 local patterns.*partial range[^]*PARTIAL RESULT/);
  assert.equal(display({}, []), 'No log lines match in this range.');
});

test('rare failures and lines beyond the regex budget stay visible individually', () => {
  const values = Array.from({ length: 500 }, (_, i) => entry(i, 'request ' + i + ' OK'));
  values.push(entry(500, 'HTTP 502'), entry(501, 'x'.repeat(100001) + ' denied'), entry(502, 'x'.repeat(100001) + ' missing'));
  const out = display({ limit: 1000, maxLineLength: 50, truncate: 'middle' }, [{ stream: {}, values }]);
  assert.match(out, /4 local patterns[^]*2 oversized lines[^]*500×[^]*missing[^]*denied[^]*HTTP 502/);
});

test('metric series are identical with grouping on or off', () => {
  const response = { data: { resultType: 'matrix', result: [{ metric: { app: 'api' }, values: [[1, '2'], [2, '8']] }] } };
  for (const output of ['compact', 'summary']) {
    const run = groupPatterns => queryText(response, { name: 'Logs' }, { start: 0n, end: 3000000000n, output }, { groupPatterns });
    assert.equal(run(true), run(false));
  }
});
