# GrafanaNav

MCP server for Grafana panels and alerts, Loki logs, Prometheus metrics, Tempo traces and raw datasource queries. It uses your Firefox session to find dashboards, inspect panels, discover datasources and run queries.

**Access and side effects.** The discovery, inspection, panel, alert, trace, Loki and Prometheus tools are read-only. The general-purpose `grafana_query` tool is enabled by default and can change data or incur charges, depending on the plugin and its configured credentials. GrafanaNav does not validate plugin query semantics.

[Contributing](CONTRIBUTING.md) · [Agent instructions](AGENTS.md) · [Changelog](CHANGELOG.md) · [Support](SUPPORT.md) · [Security](SECURITY.md)

## Configuration

| Variable | Required | Meaning |
|----------|----------|---------|
| `GRAFANA_URL` | yes | Grafana address as opened in the browser, including any sub-path, e.g. `https://grafana.example.com` |
| `LOKI_DATASOURCE` | no | Name or uid of the Loki datasource used when a tool call does not pass `datasource`. Without it, the only Loki datasource, or the one marked default in Grafana. |
| `PROM_DATASOURCE` | no | Name or uid of the preferred Prometheus datasource. The same selection rules apply within Prometheus. |

With one datasource of each type, `GRAFANA_URL` is sufficient. Each datasource type can be used independently. When several sources of one type are available and none is the default, pass `datasource` to the tool or set the corresponding preference.

Requires Node.js 22.13 or later (built-in `node:sqlite`).

opencode (`~/.config/opencode/opencode.json`):

```json
{
  "mcp": {
    "grafana-nav": {
      "type": "local",
      "command": ["pnpm", "dlx", "github:AntonioSegoviaExposito/GrafanaNav"],
      "environment": { "GRAFANA_URL": "https://grafana.example.com" },
      "enabled": true
    }
  }
}
```

Clients using the `mcpServers` format (Claude Desktop, Cursor, …):

```json
{
  "mcpServers": {
    "grafana-nav": {
      "command": "pnpm",
      "args": ["dlx", "github:AntonioSegoviaExposito/GrafanaNav"],
      "env": { "GRAFANA_URL": "https://grafana.example.com" }
    }
  }
}
```

### Sign-in

There is no token to configure. Sign in to Grafana once in Firefox or a Firefox-based browser (Zen, LibreWolf, Waterfox, Floorp), as usual. The server reads the cookies of the Grafana host from the profile that used them most recently, copying `cookies.sqlite` and its `-wal` file so the browser can stay open. Cookies of parent domains are left out.

The cookie is cached and reused until Grafana rejects it; then it is read again from the browser. If Grafana still rejects it, the tool asks the user to sign in again in the browser. Cookies marked Secure are only used when `GRAFANA_URL` is `https://`, and only cookies whose path covers the sub-path of `GRAFANA_URL` are sent.

Misconfigurations get a specific message instead of a generic failure: a redirect to the sign-in page or to a sign-in provider (session missing or expired), a redirect to the same host with another scheme or path (wrong `GRAFANA_URL`, e.g. `http` instead of `https` or a missing sub-path), a 200 response that is not JSON (a sign-in page), and a 403 (the signed-in user may lack permission on the datasource).

## Tools

| Tool | Does |
|------|------|
| `loki_datasources` | Loki datasources (uid, name) and which one is used by default |
| `loki_labels` | Label names, or the values of one label, in a time range; optionally only for the streams of a selector and filtered by text |
| `loki_query` | LogQL metrics or individual log lines with optional regex extraction, paging and Explore links. |
| `prom_datasources` | Prometheus datasources and the one selected by default |
| `prom_labels` | Discover metrics with `label: "__name__"` and `contains`. Pass a metric or series selector to discover its labels and their values. |
| `prom_query` | PromQL range or instant query, with an optional Explore link |
| `grafana_alerts` | Find active instances, inspect a Grafana-managed rule or read its state history |
| `grafana_trace` | Summarize a Tempo trace by service and operation or inspect a single span |
| `grafana_datasources` | Discover all visible sources by name, UID and plugin type |
| `grafana_query` | Send a raw plugin query through Grafana and receive its original response |
| `grafana_dashboards` | Browse folders, search by title or tag and open a dashboard by UID or URL to list visualizations, inspect variables or read annotations |
| `grafana_panel` | Inspect saved queries or read one visualization or Explore pane, with optional links and a native dashboard panel PNG |

Times accept `now`, `now-30m` (units `s m h d w`), short dates (`2026-02-11` or `11/02/2026`, spanning 00:00:00.000 in `from` to 23:59:59.999 in `to` local time), ISO timestamps (without zone = local time), and epoch seconds, milliseconds or nanoseconds. Multi-day ranges exceeding Loki's `max_query_length` are transparently split into sub-windows. The default range is the last hour.

### Querying any datasource

1. Call `grafana_datasources` with `{}`. Optionally filter by `type` (a fragment of the plugin ID or display name) or `datasource` (exact UID or name). The catalog includes frontend-only plugins. A plugin advertising backend support may still need specific permissions or frontend preparation.
2. To see an existing query, call `grafana_panel` with a dashboard URL, a panel ID and `inspect: true`. This returns the saved `targets` including hidden ones. Pass `refId` to select a single target. Inspection takes precedence over execution, links and screenshots. It retains placeholders and skips variable lookups. A shared dashboard query may refer to another panel by `panelId`.
3. Consult the plugin's official query model documentation. Use the target's datasource or the panel's inherited datasource. Resolve template variables, frontend macros and plugin options as needed. Pass one JSON query object to `grafana_query`.

For example, this call uses the raw endpoint with a Prometheus constant. Substitute the UID from your catalog.

```json
{
  "datasource": "metrics-uid",
  "from": "now-5m",
  "to": "now",
  "query": {
    "refId": "A",
    "expr": "vector(1)",
    "instant": true,
    "range": false
  }
}
```

GrafanaNav resolves the selected datasource against the current session, sets `query.datasource` to its UID and type, defaults `refId` to `A` and wraps the model in `queries`. It converts the range to epoch milliseconds and sends one `POST /api/ds/query`. The raw tool preserves the original response text, including frames and per-query errors. HTTP failures are marked as MCP errors. A timeout or connection loss may leave the outcome uncertain. The MCP never retries this POST automatically.

**Large responses.** For `grafana_query`, `grafana_datasources`, `grafana_alerts`, `grafana_trace` and panel inspection, the inline limit is 32 KiB of UTF-8. Larger responses are saved in full to a unique `grafana-nav-<uuid>.json` file in the MCP host's system temporary directory. The tool returns the absolute path and byte count. Read only the parts you need. Raw responses stream to disk as they arrive. Files are created with owner-only permissions on POSIX systems. They may contain sensitive data. Remove them when finished. The MCP removes incomplete files if a transfer fails.

### Investigating Grafana alerts

Use `grafana_alerts` to read Grafana-managed alerts visible to the current session. Each list returns `total`, `items`, `page` and, when available, `nextPage`. Pages start at 1 with 25 items by default. Set `limit` up to 100.

| Arguments | Result |
|-----------|--------|
| `{}` | Firing, pending and recovering instances with labels, start times and dashboard or panel references where available |
| `{"mode":"active","state":"pending","labels":{"team":"checkout"}}` | Instances matching the specified state and labels |
| `{"mode":"rules","query":"latency"}` | Matching rule summaries, including inactive and paused rules |
| `{"rule":"latency-uid"}` | One rule by UID or exact title. Includes interval, queries, conditions and threshold settings when accessible |
| `{"mode":"history","rule":"latency-uid","from":"now-6h","to":"now"}` | State transitions in chronological order for one rule UID |

Use `query` for text search and `labels` for exact matches. `folder` and `group` apply to instances and rules. Only history accepts time bounds. Some history backends require a rule UID. A history request fetches up to 1,000 events before local filtering and paging. Narrow the range if the result warns about this limit.

An empty list means no visible matches. Access errors and unavailable history are reported separately. When the saved rule configuration is inaccessible, the tool returns the live rule information with a warning. To follow `dashboardUid` and `panelId`, open the dashboard with `grafana_dashboards` and use its URL and the panel ID with `grafana_panel`.

### Following a request into Tempo

1. Find a trace ID in the Loki logs or use `extract` to isolate matching fragments. Prefer a sampled request when logs include a sampling flag.
2. Call `grafana_trace` with `{"traceId":"0123456789abcdef0123456789abcdef","from":"now-15m","to":"now"}`. IDs have 16 or 32 hex digits. Pass a Tempo name or UID as `datasource` if there is no single or default Tempo source.
3. Check `services` for the total number of named services and `serviceNames` for the first 25 distinct names across the trace. Browse `operations.items` for all services, ordered by error count and then longest span. Use `page` and `limit` as for alerts.
4. Repeat with a 16-digit hexadecimal `spanId` for attributes, events and parent details. IDs match regardless of case and retain their original spelling. The same `page` and `limit` now apply to direct child IDs in `children`, ordered by start time then ID. Check `childrenTotal` and follow `nextPage` when present.

The summary groups spans by service and operation. Each group includes a count, summed duration, the slowest span and a sample `errorSpanId` when available. Overlapping spans can make `sumMs` exceed the elapsed `durationMs`. The `errors` count includes spans with status `2` or `ERROR`. A zero count alone cannot establish success because a status can be unset (`0`). `slowest.statusCode` applies only to that span.

A missing trace returns `found: false`. Check the range and sampling. A missing root, missing parent or HTTP 206 sets `partial: true`. Each call reads Tempo again. The set of returned spans can vary even with fixed times. To check the summary, use the same absolute times and compare the span count and parent references with `grafana_query` on the same datasource using `{"queryType":"traceId","query":"0123456789abcdef0123456789abcdef"}` as its query model.

### Finding a dashboard without a URL

Use `grafana_dashboards` for each step. Browsing and searching return only names and UIDs. Opening a dashboard lists panel IDs and titles. Neither step runs datasource queries.

| Arguments | Result |
|-----------|--------|
| `{}` | Root folders and dashboards outside any folder |
| `{"query":"accounts"}` | Matching folder and dashboard titles across the current organization, grouped by parent |
| `{"tag":"accounts"}` | Dashboards with that Grafana tag |
| `{"folder":"web"}` | Direct subfolders and dashboards in folder `web` |
| `{"folder":"web","query":"accounts","tag":"service"}` | Dashboard titles matching both filters in that folder |
| `{"uid":"shop"}` | A single dashboard URL and the index of its visualizations |
| `{"uid":"shop","tab":"Overview"}` | The index for one tab and a URL that preserves it |

Use a folder UID or a unique name fragment. A slash can be part of a folder name. Ambiguous names return candidates and their parent folders. To descend another level, pass a child's UID as `folder`. Search covers titles and tags only. A name match alone does not establish which team owns a dashboard.

Browse and search return up to 100 entries per page. Counts apply to the current page. When more results are available, repeat the same filters with the indicated `page`. To open a dashboard, start a new call with its `uid` or `url`, optionally adding `tab` or `panel`. Use the original URL when you have time or variable selections to preserve.

### Dashboard filters and annotations

Pass a dashboard `uid` or `url` to `grafana_dashboards` with **one** of these options. An ordinary index request still returns only visualization titles and IDs.

| Example | Result |
|---------|--------|
| `{"uid":"shop","variables":true}` | Variable names, types, scopes, current selections, dependencies and selection flags. No datasource calls. |
| `{"uid":"shop","variable":"namespace","vars":{"env":"prod"}}` | Options for one dropdown, given the selected environment |
| `{"uid":"shop","variable":"pod","vars":{"env":"prod","namespace":"web"}}` | Pod values to pass directly in `grafana_panel.vars` |
| `{"uid":"shop","annotations":true,"panel":13,"from":"now-6h","vars":{"env":"prod"}}` | Saved event markers applicable to this visualization during the last six hours |

- Supply `tab` or `panel` to narrow the scope. Explicit `vars` override URL values, which take precedence over saved selections. For option and annotation queries, explicit `from` and `to` override URL times and otherwise default to the last hour. Pass the same time range and selections to the panel when comparing results.
- Variable metadata omits saved option lists. A lookup returns up to 500 values with `total` and `truncated`. Large variable responses use the same 32 KiB temporary-file handling as inspection. Custom, constant, interval and datasource variables use local metadata. Datasource names support literal filters with optional anchors or a trailing `.*`.
- A query variable can use Prometheus or Loki `label_values(selector, label)`. Select dependencies explicitly if All would require loading another dropdown. Unsupported queries and complex regex filters produce a diagnostic with the variable name and saved query.
- Annotations come from enabled native Grafana and Prometheus definitions. A hidden control can still be enabled. Positive samples within one evaluation step of each other form a region per series. `useValueForTime` reads timestamps in milliseconds. The source line includes the evaluation step because automatic resolution can differ from the browser. The response lists up to 200 events within a 24,000-byte event budget and reports limits, unsupported sources and individual failures. No markers are written.

### Reviewing a dashboard

If you already have a link, pass the complete URL to `grafana_dashboards`. A dashboard URL without a panel selection also returns this index in `grafana_panel`, even when the tab contains a single visualization. Neither path runs datasource queries or loads library panels.

```json
{
  "url": "https://grafana.example.com/d/shop/traffic?from=now-30m&to=now&dtab=Overview&var-env=prod"
}
```

```text
Shop  ·  2 of 7 panels
Tabs: Overview | Logs

Overview / HTTP
#12  Traffic
#13  HTTP errors by status
```

Next, call `grafana_panel` with the same URL and the relevant ID or a unique title fragment. If panel 13 has separate queries for 4xx and 5xx errors, this one call returns both sets of series. Panel 12 stays untouched.

```json
{
  "url": "https://grafana.example.com/d/shop/traffic?from=now-30m&to=now&dtab=Overview&var-env=prod",
  "panel": 13
}
```

- Keep `var-*` parameters, including repeated selections and blank filters. Use `vars` to override them. The tools resolve dashboard, tab and row variables, custom All values, saved options and simple `label_values(selector, label)` lookups. Unresolved filters produce a query error.
- `viewPanel`, `editPanel` and `/d-solo/…?panelId=` select individual panels directly. Use `panel` to override them or `tab` to override `dtab`. Titles are matched within the selected tab. IDs work across tabs. Explore links with one pane run directly in `grafana_panel`. With multiple panes, select a pane ID from the index.
- All visible queries include their resolved expressions. Use `output: "summary"` for per-series statistics or `refId` to retry just one query. Use `from`, `to` or `step` to override the time settings. GrafanaNav estimates the evaluation interval from panel settings and the time range, so resolution can differ from a browser viewport.
- Results show the underlying queries, including library panels and panels that reuse another panel. GrafanaNav reports units, thresholds, display calculations and transformations where available. It does not apply frontend transformations, evaluate conditional visibility or issue anomaly verdicts. An empty result and a failed query are reported separately.
- The instance and sub-path must match `GRAFANA_URL`. If the link specifies `orgId`, the signed-in organization must match.

### Sharing an investigation

Set `link: true` on `loki_query`, `prom_query` or `grafana_panel` to get a URL pinned to the actual query interval. Dashboard links open the selected visualization with its tab and filter values. Direct queries open Explore. Grafana URLs use epoch milliseconds, so sub-millisecond boundaries are truncated. Opening a link runs a live query and late samples may change the results. Links can contain query text and filters. Share them only with authorized viewers.

To revisit a point after analysis, reuse the original **absolute** `from` and `to`. Relative times such as `now` are evaluated anew on every call. For example, pass the following to `grafana_panel`.

```json
{
  "url": "https://grafana.example.com/d/shop/traffic?dtab=Overview&var-env=prod",
  "panel": 13,
  "from": "2026-10-08T10:00:00Z",
  "to": "2026-10-08T11:00:00Z",
  "focus": { "at": "2026-10-08T10:34:00Z", "window": "10m" },
  "reviewOnly": true,
  "link": true,
  "screenshot": true
}
```

- `focus` adds a second URL covering 10:29–10:39 UTC in this example. The window defaults to ten minutes and is clipped at the original boundaries. The agent chooses the point. Focus never changes the samples or statistics returned. For instant PromQL, the point must equal `to`.
- `reviewOnly` skips the MCP's metric and log queries on all three tools. Metadata, query formatting and image rendering may still require requests. The renderer itself reads panel data. A dashboard with no selected panel still returns only the index.
- `screenshot` requests one 1200 × 600 light-theme PNG from Grafana's renderer. It uses the focused window if present, otherwise the original interval. The timestamp is in the accompanying text. The image is unmodified and no annotations are saved. An MCP client with image support is required to display it.
- Only saved dashboard panels support screenshots. The image and panel link show the full Grafana visualization, including display transformations and all visible queries even when `refId` isolates a single result in the MCP. Grafana controls panel resolution. Rendering failures leave available data and links intact with a warning. The server limits PNGs to 5 MiB and keeps them in memory.
- `focus` and `fields` imply links unless `link: false` is explicit. A review-only call defaults to a link when no screenshot is requested. Set both `link` and `screenshot` to receive both.

For Loki, `fields` opens the Explore table with a timestamp and selected columns. Use field names present in the logs or extracted by the query. For example, use `loki_query` with these arguments.

```json
{
  "query": "{app=\"shop\"} |= \"error\" | json",
  "fields": ["level", "message", "traceId"],
  "from": "now-15m",
  "link": true
}
```

Field selection only changes the viewer. Switch back to Logs for full lines. In that view, use **Set line wrap → Enable line wrapping and prettify JSON** for readable JSON. This is a browser preference. Client-side `extract` and line truncation apply only to MCP text.

Explore links use the datasource's `format_query` endpoint when available and fall back to the original expression. GrafanaNav skips further formatting attempts for that datasource after a 404 or 405 until restart. The original expression always runs at the datasource. Prometheus range links include the requested step, which Grafana may adjust to the viewport.

### Comparing metric windows

Add `compare` to `prom_query`, metric `loki_query` or `grafana_panel`. For example, to compare the last hour with the corresponding windows one and seven days earlier, call `prom_query` with

```json
{
  "query": "sum by (status) (rate(http_requests_total[5m]))",
  "from": "now-1h",
  "to": "now",
  "compare": ["1d", "7d"],
  "output": "summary"
}
```

Each offset is subtracted from the original interval using one clock. Pass one to three distinct positive integer durations in `s`, `m`, `h`, `d` or `w`. A day is exactly 24 hours, including across daylight saving changes. Instant queries shift only the evaluation time. Explicit steps are shared across windows. Panel time macros and range-dependent options are evaluated for each window with the same selections.

Each section identifies its UTC window, series labels, warnings and any missing series. A failed historical request has its own error and leaves successful results intact. The calls run serially under one shared deadline. Links and screenshots refer to the base window. Inspection and review-only modes skip comparisons. Direct log streams reject `compare`. Logs in a mixed panel appear only once with a warning.

### Metric results

`prom_query`, metric `loki_query` and `grafana_panel` share the same `output` options. Both formats use the same datasource response. Log lines keep their usual format.

- `compact` returns the complete series inline up to 32 KiB of UTF-8. Larger reports go to a private JSON file.
- `summary` returns per-series statistics and always saves the original metric samples in a private JSON file. If the report and file notice together exceed 32 KiB, the reply gives the file location. Inspect the samples to check timing, gaps and repeated peaks.

Each call that saves metrics returns one absolute `File` path on the MCP host. The JSON contains `output`, the full report in `text` and a `queries` array covering all successful metric targets and time windows. Each entry includes the resolved expression, datasource UID, absolute times, step when supplied, panel and query IDs when applicable, and the original `data.result` with timestamps, labels, values and histograms. Warnings and partial coverage stay with their query. Failed targets and missing series appear in `text`. Links and screenshots remain in the tool reply.

The file uses the same system temporary directory and permissions as raw queries. It can contain sensitive query data, including log lines for mixed panels. Delete it when finished. Log-only calls, inspection and review links alone do not create metric files.

For example, call `prom_query` with these arguments.

```json
{
  "query": "sum by (job) (rate(http_requests_total[5m]))",
  "from": "2026-10-08T10:00:00Z",
  "to": "2026-10-08T10:15:00Z",
  "step": "5m"
}
```

**`compact` (default)** preserves every returned timestamp, label set and value. A regular series uses a shared UTC origin and interval. Position `i`, starting at zero, represents `start + i × step`. A missing sample is `null`, distinct from zero and `NaN`. Sparse or irregular results can use explicit `[Unix seconds, value]` pairs. A single shared timestamp appears as `at`.

```
2 series  ·  compact
start=2026-10-08T10:00:00.000Z  step=300s  points=4
{job="payments"}  [0,7,8,9]
{job="orders"}  [0,null,2,4]
```

**`output: "summary"`** returns statistics for each series over the selected time range. Use `compare` to request several periods together.

- `first` and `last` follow time order. `max` includes the time of its first occurrence. `points` counts finite numbers. Non-finite values and native histograms are counted separately. When a regular grid can be established, `missing` counts absent slots between the earliest and latest observed timestamps on the page.
- `stddev` is the population standard deviation. The median and p90, p95 and p99 use linear interpolation at rank `(n - 1) × p` in the sorted samples, with zero-based ranks. These are percentiles of sampled values. For request latency percentiles, query the appropriate histogram in PromQL.
- Every finite sample has equal weight. The sample sum can double-count events in overlapping windows.

```
2 series  ·  summary
{job="payments"}  min=0  avg=6  max=9 at 2026-10-08T10:15:00.000Z  last=9  sum=24  points=4  missing=0  first=0  stddev=3.53553390593  median=7.5  p90=8.7  p95=8.85  p99=8.97
{job="orders"}  min=0  avg=2  max=4 at 2026-10-08T10:15:00.000Z  last=4  sum=6  points=3  missing=1  first=0  stddev=1.63299316186  median=2  p90=3.6  p95=3.8  p99=3.96
```

`step` sets the evaluation interval. Peaks between evaluations can be missed in both formats. The file captures what the datasource returned for this query. Direct Prometheus queries target roughly 300 intervals with a minimum of 15 seconds by default. Loki chooses its own step when omitted. Overriding a panel step can also change `$__interval` and `$__rate_interval` in its expression.

Use `instant: true` with `prom_query` to evaluate once at `to` (default `now`). Instant queries ignore `from` and `step`. Scalar and string results keep their single timestamp and value. Set `link: true` to open a query in Explore.

- To inspect stored samples for one metric, try `memory_usage_bytes{job="api"}[1h]` with `instant: true`.
- To estimate an hourly counter increase, use `sum(increase(http_requests_total[1h]))` with `instant: true`. Adding the values of a moving window can count the same events several times.
- To examine five-minute maxima of a rate evaluated every 15 seconds, use `max_over_time((sum(rate(http_requests_total[1m])))[5m:15s])` with `step: "5m"`. The maximum describes those evaluations.

### Log results

`loki_query` and log panels in `grafana_panel` show each returned entry in query order, including repeated messages. Lines are complete by default. Shared stream labels appear once and the legend identifies each stream.

Use a narrower time range or a more selective LogQL query to reduce the response. With `loki_query`, you can also set `limit` to request fewer entries, `extract` to select matching fragments, or a positive `maxLineLength` to shorten each line. Set `truncate` to `middle` to keep both ends of a shortened line.

```
STREAMS  ·  Loki  ·  2026-10-08 11:51:22.363 → 2026-10-08 12:06:22.363 Europe/Madrid

4 lines from 2 streams
labels: {app="api", env="prod", namespace="shop"}
s1: {level="error", pod="api-7b9c-x2"}
s2: {level="info", pod="api-7b9c-k8"}

2026-10-08 12:06:21.640  s1  {"level":"error","msg":"upstream timeout","route":"/orders","duration_ms":3001}
2026-10-08 12:06:21.637  s2  {"level":"info","msg":"request done","route":"/orders","duration_ms":12}
2026-10-08 12:06:21.058  s2  {"level":"info","msg":"request done","route":"/cart","duration_ms":8}
2026-10-08 12:06:21.052  s1  {"level":"error","msg":"upstream timeout","route":"/cart","duration_ms":3002}

Limit of 4 lines reached. Next page: same query with to="1791453981052000001" (lines with the boundary timestamp may repeat), or narrow the query.
```

Errors start with `ERR` and include the backend message, available datasources or accepted time formats.

## Cache

The session and specialized datasource cache live under `<os temp dir>/grafana-nav/<hash of GRAFANA_URL>/`, readable only by the user:

- `session.json`: Grafana cookies and the browser profile they came from.
- `datasources-v2.json`: Loki and Prometheus datasources, refreshed after an hour or when a requested one is missing.

Deleting the folder is harmless: the cookies are read again from the browser.

## Limits

- Requests that Grafana does not answer within 60s (or tool calls exceeding 120s) are aborted with an error, so a hung request cannot block later calls. Multi-day ranges split into sub-windows stop at 24 windows or at the call deadline and return what was collected, ending with a `PARTIAL RESULT` notice stating the covered range.
- Specialized Loki and Prometheus queries go through Grafana's datasource proxy (`/api/datasources/proxy/uid/<uid>/` followed by `loki/api/v1/` or `api/v1/`). Raw queries and fixed Tempo trace lookups use Grafana's datasource query endpoint. Both are subject to Grafana permissions and server limits.
- Up to 5000 log lines per call; page with the `to` (or `from`) given in the footer. Loki's `end` is exclusive, so going backward the footer gives the last timestamp plus 1 ns: lines that share the boundary timestamp are then repeated instead of skipped.
- `extract` is applied to the first 100000 characters of each line.
- `loki_labels` and `prom_labels` list up to 500 names or values per call.
- Metric queries keep every returned series and sample. The 32 KiB inline limit applies to the combined metric report across targets and windows. Narrow the selector or time range for large queries. Panel log queries return up to 100 lines each.

## Project principles

GrafanaNav helps an investigator discover what is available, select one relevant source or visualization and examine the evidence. The caller decides what to query next and whether a result indicates an anomaly. The server keeps defaults predictable, preserves returned samples and individual log lines, and makes incomplete coverage visible.

When changing behavior, compare the existing workflow and viable alternatives on the same input. Explain which option best preserves the evidence, what it costs and how to reproduce the checks. The [metric output decision](docs/decisions/0001-metric-output.md) shows why two different timelines can produce identical statistics.

Start with the [contribution guide](CONTRIBUTING.md), [architecture](docs/ARCHITECTURE.md) and [verification guide](docs/TESTING.md). See also the [project checklist](TODO.md), [code of conduct](CODE_OF_CONDUCT.md) and [license](LICENSE).
