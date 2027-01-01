# How GrafanaNav works

A local process serves MCP over stdio. It uses the user's browser session to reach the configured Grafana instance. Grafana handles datasource access. The caller chooses the investigation, writes the query and decides what the evidence means.

## Follow a request

1. [server.js](../src/server.js) registers tools, Zod schemas and read-only hints. Tool handlers return text or MCP content. The shared wrapper reports execution failures with `isError`.
2. [time.js](../src/time.js) resolves relative times against a supplied clock and keeps nanosecond boundaries as `BigInt`. Pass the same reference time and deadline through related requests.
3. [grafana.js](../src/grafana.js) handles the configured base URL, session cache, datasource selection, request queue, timeouts and response handling. [firefox.js](../src/firefox.js) reads eligible cookies from a copied browser database.
4. The selected domain module issues the required requests. Formatting uses the returned data. A second query can produce different results even at fixed absolute times.

## Where a change belongs

| Task | Start here | Contract to preserve |
| --- | --- | --- |
| Find a dashboard or panel | [search.js](../src/search.js), [dashboard.js](../src/dashboard.js) | Browse folders, then list titles and IDs without querying panel data. Validate the instance, sub-path and organization. |
| Inspect dashboard definitions | [audit.js](../src/audit.js) | Match stored targets locally. Mark missing or variable sources and skipped libraries. Bound the candidate page before loading dashboards. |
| Resolve filters and events | [discovery.js](../src/discovery.js), [variables.js](../src/variables.js), [annotations.js](../src/annotations.js) | Load requested options only. Respect variable scope, explicit selections and enabled annotations. |
| Execute a visualization | [panel.js](../src/panel.js) | Run the selected panel's visible targets. Keep successful targets when a sibling fails. `inspect` exposes saved models without executing them. |
| Read metrics or logs | [prometheus.js](../src/prometheus.js), [loki.js](../src/loki.js) | Use the datasource proxy. Preserve source-specific units, query boundaries and log order. |
| Compare, format and save | [results.js](../src/results.js), [series.js](../src/series.js), [files.js](../src/files.js) | Share metric output across panels and direct calls. Keep the original samples for summaries and oversized reports. |
| Inspect alerts or traces | [alerts.js](../src/alerts.js), [trace.js](../src/trace.js), [tempo.js](../src/tempo.js), [frames.js](../src/frames.js) | Page through evidence and retrieve detail by ID. Keep absent, partial and failed results distinct. |
| Discover or query another plugin | [datasource.js](../src/datasource.js) | Resolve the datasource for this session. The caller builds the plugin model. Preserve the raw response and submit the POST once. |
| Review the result | [links.js](../src/links.js), [render.js](../src/render.js) | Pin absolute times. Focus affects the review link or native PNG. `reviewOnly` skips MCP data queries but rendering can read data. |

## Two boundaries worth testing

**Query execution.** `grafana_trace`, `tempo_query` and `grafana_query` share the same POST transport. Tempo tools build fixed models for validated IDs or TraceQL. Search returns representative trace fields and metrics reuse the series formatter. The raw tool accepts a caller-supplied model and may have side effects. Keep permissions and retry behavior explicit at both call sites.

**Evidence and presentation.** A query step determines what the backend evaluates. `compact` preserves returned points and `summary` saves those points before returning statistics. Neither can recover a peak between evaluations. See the [measured comparison](decisions/0001-metric-output.md) and the [test guide](TESTING.md).
