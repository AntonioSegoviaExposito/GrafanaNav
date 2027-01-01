# 0002. Make the MCP catalog usable on its own

## Decision

Put short, copyable examples in the relevant tool descriptions, keep field help close to the schema and share only cross-tool guidance in the initialization instructions. Use actionable validation errors when a client sends `search` in place of `query` or `contains`. A CLI can hide optional arguments or omit server instructions, so the schema itself must remain usable.

## Catalog experiment

We compared serialized `JSON.stringify({ tools })` from the stdio client using Node.js 26.8.1 and the locked SDK. Token counts use `o200k_base` with `js-tiktoken` 1.0.21 in an isolated directory. No tokenizer is needed at runtime.

| Catalog | UTF-8 bytes | Tokens | Tasks with a copyable argument object |
| --- | ---: | ---: | ---: |
| Original at `54f4196`, 12 tools | 29,318 | 7,644 | 0/7 |
| New schemas with prose alone for dashboard search, Prometheus labels and queries | 23,064 | 5,416 | 0/7 |
| New schemas with short examples, 13 tools | 23,741 | 5,605 | 7/7 |
| Short examples plus previous long query and field help | 33,617 | 8,581 | 7/7 |

The seven checks cover dashboard title, tag, folder and variable discovery, metric name filtering, label values and an instant PromQL query. A match requires a JSON argument object in the tool description with the relevant keys in its schema. This measures availability of examples. The original server already supported all seven tasks. No model success rate was measured.

The selected version spends 189 tokens on examples compared with the short prose variant. Restoring long help added 2,976 tokens without covering an extra task. Separate initialization instructions fell from 393 to 113 tokens. Revisit the choice if client trials show that specific missing guidance causes repeated errors.

## Request and output checks

The local Grafana fixture delayed each HTTP response by 15 ms. Each row reports requests and median elapsed milliseconds over five runs with a connected MCP client. The dashboards had four panels, each with one identical PromQL target. Serial HTTP protects the session from request bursts. Concurrent client calls still enter this queue.

| Task | Separate calls | Concurrent client calls | Single batch |
| --- | ---: | ---: | ---: |
| Six variable lists | 12 / 320 ms | 12 / 308 ms | 7 / 229 ms |
| Four dashboard indexes | 8 / 224 ms | 8 / 194 ms | 5 / 129 ms |
| Inspect four panels | 8 / 263 ms | Unmeasured | 2 / 48 ms |
| Read four panels | 12 / 306 ms | Unmeasured | 3 / 95 ms |

The batch reads settings once. A panel batch also loads the dashboard once and reuses identical resolved queries. Distinct targets still need separate requests. The structured batch index used 1,035 bytes against 708 bytes for four separate text listings. Single calls remain useful when only one dashboard matters.

For the same 50 synthetic `slot`/`topic` combinations, a 301-point compact range report used 31,968 inline bytes. The instant vector used 1,904 bytes and its label table used 1,229 bytes including a temporary file notice. The range and instant queries answer different time questions. Check the interval before choosing the cheaper call.

A synthetic TraceQL response with 70 series of 301 samples occupied 347,340 bytes. Its compact report still exceeded the 32 KiB limit. The summary fit inline at about 13 KiB. We checked all 21,070 timestamps and values in both archives against the same fixture. Both paths used one POST. Archive size can exceed the original frame size because samples and the report are stored together.

## Recheck the contract

Run from the repository root. The [catalog test](../../test/server-fixes.test.js) checks the examples and byte budget. [Dashboard](../../test/search.test.js), [panel](../../test/panels.test.js), [query](../../test/queries.test.js) and [Tempo](../../test/trace.test.js) tests check request counts, preservation and error cases.

```sh
node --test test/server-fixes.test.js test/search.test.js test/panels.test.js test/queries.test.js test/trace.test.js
node --input-type=module <<'NODE'
import { startServer } from './test/helpers.js';
const client = await startServer({ PATH: process.env.PATH, GRAFANA_URL: '' });
try {
  const { tools } = await client.listTools();
  console.log(tools.length, Buffer.byteLength(JSON.stringify({ tools })));
  console.log(Buffer.byteLength(client.getInstructions()));
} finally {
  await client.close();
}
NODE
```

Live validation remains separate. Repeat the calls with the installed client and an authorized Grafana, compare fixed time ranges against the same frames and verify plugin support, rate limits and access errors. Local latency and supported frame shapes cannot establish production behavior.
