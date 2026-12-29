# GrafanaNav

Read-only MCP server for Loki logs, Prometheus metrics and Grafana panels. It uses your Firefox session to inspect dashboard links, discover datasources and labels, and run LogQL and PromQL queries. The tools include query examples and usage instructions.

## Configuration

| Variable | Required | Meaning |
|----------|----------|---------|
| `GRAFANA_URL` | yes | Grafana address as opened in the browser, including any sub-path, e.g. `https://grafana.example.com` |
| `LOKI_DATASOURCE` | no | Name or uid of the Loki datasource used when a tool call does not pass `datasource`. Without it, the only Loki datasource, or the one marked default in Grafana. |
| `PROM_DATASOURCE` | no | Name or uid of the preferred Prometheus datasource. The same selection rules apply within Prometheus. |

With one datasource of each type, `GRAFANA_URL` is sufficient. Either type can be used independently. When several sources of one type are available and none is the default, pass `datasource` to the tool or set the corresponding preference.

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
| `loki_query` | Any LogQL query: log lines (with stream labels, tail/middle truncation, optional regex `extract`, and paging) or metric series; optional Explore link |
| `prom_datasources` | Prometheus datasources and the one selected by default |
| `prom_labels` | Discover metrics with `label: "__name__"` and `contains`. Pass a metric or series selector to discover its labels and their values. |
| `prom_query` | PromQL range or instant query, with an optional Explore link |
| `grafana_dashboards` | List visualization IDs and titles by tab and row without running queries |
| `grafana_panel` | Read one selected visualization or Explore pane, with optional links and a native dashboard panel PNG |

Times accept `now`, `now-30m` (units `s m h d w`), short dates (`2026-02-11` or `11/02/2026`, spanning 00:00:00.000 in `from` to 23:59:59.999 in `to` local time), ISO timestamps (without zone = local time), and epoch seconds, milliseconds or nanoseconds. Multi-day ranges exceeding Loki's `max_query_length` are transparently split into sub-windows. The default range is the last hour.

### Reviewing a dashboard

First, pass the complete URL to `grafana_dashboards`. A dashboard URL without a panel selection also returns this index in `grafana_panel`, even when the tab contains a single visualization. Neither path runs datasource queries or loads library panels.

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

### Metric results

`prom_query`, `loki_query` and `grafana_panel` accept `output`. It only changes how metric samples are displayed. Log lines keep their usual format.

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

**`output: "summary"`** returns statistics for each series over the selected time range. To compare periods, repeat the call with different `from` and `to` values and the same `step`.

- `first` and `last` follow time order. `max` includes the time of its first occurrence. `points` counts finite numbers. Non-finite values and native histograms are counted separately. When a regular grid can be established, `missing` counts absent slots between the earliest and latest observed timestamps on the page.
- `stddev` is the population standard deviation. The median and p90, p95 and p99 use linear interpolation at rank `(n - 1) × p` in the sorted samples, with zero-based ranks. These are percentiles of sampled values. For request latency percentiles, query the appropriate histogram in PromQL.
- Every finite sample has equal weight. The sample sum can double-count events in overlapping windows.

```
2 series  ·  summary
{job="payments"}  min=0  avg=6  max=9 at 2026-10-08T10:15:00.000Z  last=9  sum=24  points=4  missing=0  first=0  stddev=3.53553390593  median=7.5  p90=8.7  p95=8.85  p99=8.97
{job="orders"}  min=0  avg=2  max=4 at 2026-10-08T10:15:00.000Z  last=4  sum=6  points=3  missing=1  first=0  stddev=1.63299316186  median=2  p90=3.6  p95=3.8  p99=3.96
```

`step` controls the query resolution at the datasource. Prometheus defaults to roughly 300 intervals with a minimum of 15 seconds. Loki chooses its own step when omitted. Use `instant: true` with `prom_query` to evaluate once at `to` (default `now`), for example `sum(increase(http_requests_total[1h]))`. Instant queries ignore `from` and `step`. Scalar and string results show their single timestamp and value. Set `link: true` to open a query in Explore.

### Log results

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

Everything lives under `<os temp dir>/grafana-nav/<hash of GRAFANA_URL>/`, readable only by the user:

- `session.json`: Grafana cookies and the browser profile they came from.
- `datasources-v2.json`: Loki and Prometheus datasources, refreshed after an hour or when a requested one is missing.

Deleting the folder is harmless: the cookies are read again from the browser.

## Limits

- Requests that Grafana does not answer within 60s (or tool calls exceeding 120s) are aborted with an error, so a hung request cannot block later calls. Multi-day ranges split into sub-windows stop at 24 windows or at the call deadline and return what was collected, ending with a `PARTIAL RESULT` notice stating the covered range.
- Queries go through Grafana's datasource proxy (`/api/datasources/proxy/uid/<uid>/` followed by `loki/api/v1/` or `api/v1/`) with the permissions and server limits of the signed-in user.
- Up to 5000 log lines per call; page with the `to` (or `from`) given in the footer. Loki's `end` is exclusive, so going backward the footer gives the last timestamp plus 1 ns: lines that share the boundary timestamp are then repeated instead of skipped.
- `extract` is applied to the first 100000 characters of each line.
- `loki_labels` and `prom_labels` list up to 500 names or values per call.
- Metric queries, including panel queries, have no client-side series or sample cap. Narrow the selector or time range for large queries. Summary mode computes statistics from the same samples. Panel log queries return up to 100 lines each.
