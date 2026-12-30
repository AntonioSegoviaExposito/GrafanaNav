# 0001. Preserve metric samples when summarizing

**Decision in use.** [Implementation](https://github.com/AntonioSegoviaExposito/GrafanaNav/commit/27d351690359bd5750a991ff11d6ccd7c40892c6) · [User contract](../../README.md#metric-results) · [Integration tests](../../test/queries.test.js)

## Question

Can an investigator tell whether the value two seconds after the start was 1 or 2? Both sequences below peak at the same second, have the same endpoints and contain the same values in a different order.

```text
A  0 9 1 2 0
B  0 9 2 1 0
```

The requirement is to recover the exact returned sequence without querying the datasource again. Compare all options with one series at a one-second step. Repeat each pattern to test a longer range.

## Observations

| Option | Result for both lengths | Trade-off |
| --- | --- | --- |
| Default `compact` | The two reports differ and expose the value at second 2. | The report grows with the number of samples. |
| Statistics alone | The two reports are byte-for-byte identical. The value at second 2 is ambiguous. | The report stays short for longer series but loses order. |
| Requested `summary` with its archive | Both saved results match their full input exactly. The time sequence is recoverable. | Reading individual points requires access to a sensitive temporary file. |

Measured locally on Node.js 26.8.1 at revision `bb52199`. The statistics-only alternative uses the report before the archive notice is added. Sizes are UTF-8 bytes. The archive includes the report, query metadata and original data. The table excludes the variable file notice and MCP transport envelope.

| Samples per series | Compact report | Statistics report | Summary archive on disk |
| ---: | ---: | ---: | ---: |
| 5 | 189 | 283 | 580 |
| 301 | 783 | 292 | 3,449 |

## Decision and limits

Keep `compact` as the default. For five points it is also the shorter report. Offer `summary` on request for an overview and save the original samples from that same response. Both paths preserve the evidence needed to answer the question. Oversized reports follow the [file policy](../../README.md#metric-results).

This experiment tests formatting and recovery. It does not measure network cost or detect peaks between evaluations. Revisit the choice if a proposed default can preserve the sequence and reduce typical response sizes without increasing requests.

## Reproduce

Run from the repository root in a POSIX shell. The experiment uses synthetic data, reads back each temporary archive and deletes it. It prints the four table columns.

```sh
TZ=UTC node --input-type=module <<'NODE'
import assert from 'node:assert/strict';
import { readFile, unlink } from 'node:fs/promises';
import { queryResults } from './src/results.js';

const ds = { uid: 'demo', name: 'Demo' };
async function compare(values) {
  const result = [{ metric: { job: 'demo' }, values: values.map((v, i) => [i, String(v)]) }];
  const response = { data: { resultType: 'matrix', result } };
  const opts = { query: 'demo', start: 0n, end: BigInt(values.length - 1) * 1000000000n, step: '1s' };
  const full = queryResults();
  const compact = await full.finish(full.format(response, ds, opts));
  assert.ok(compact.endsWith(JSON.stringify(values)));
  const summary = queryResults('summary');
  const stats = summary.format(response, ds, opts);
  const reply = await summary.finish(stats);
  const path = reply.split('\nFile: ')[1];
  try {
    const file = await readFile(path);
    const saved = JSON.parse(file).queries[0].data.result;
    assert.deepEqual(saved, result);
    return { compact, stats, saved, fileBytes: file.length };
  } finally {
    await unlink(path);
  }
}

for (const n of [5, 301]) {
  const a = await compare(Array.from({ length: n }, (_, i) => [0, 9, 1, 2, 0][i % 5]));
  const b = await compare(Array.from({ length: n }, (_, i) => [0, 9, 2, 1, 0][i % 5]));
  assert.notEqual(a.compact, b.compact);
  assert.equal(a.stats, b.stats);
  assert.notDeepEqual(a.saved, b.saved);
  console.log(n, Buffer.byteLength(a.compact), Buffer.byteLength(a.stats), a.fileBytes);
}
NODE
```
