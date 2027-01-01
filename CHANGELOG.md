# Changelog

Selected changes on `main` that affect MCP callers. Entries link to the commits that introduced them.

## Unreleased

### Changed

- Dashboard, panel, label and PromQL tools now explain unrecognized options before making requests. Use `contains` for label searches and `query` for dashboard titles.
- Tempo trace lookups restore leading zeros for hexadecimal IDs of 17–31 digits. Variable metadata marks active filters with `selectedBy`.

- [Tempo trace navigation](https://github.com/AntonioSegoviaExposito/GrafanaNav/commit/bb521997978b13234632f28d21fefa185e6bf0f9) matches span references regardless of case. With `spanId`, follow `nextPage` to read all direct children. The summary adds up to 25 service names alongside the count.
- [Metric summaries](https://github.com/AntonioSegoviaExposito/GrafanaNav/commit/27d351690359bd5750a991ff11d6ccd7c40892c6) save the returned samples to a private JSON file. `compact` remains the default. Read the file notice when a report exceeds the inline limit.
- [Loki output](https://github.com/AntonioSegoviaExposito/GrafanaNav/commit/27d351690359bd5750a991ff11d6ccd7c40892c6) preserves individual, repeated and long lines by default. Remove `groupPatterns` from existing calls. Use a more selective query or request a line limit if needed.

### Added

- [Structured output](README.md#json-for-scripts) with `format: "json"` on every tool and `output: "labels"` for Prometheus label combinations.
- [Dashboard audits and batches](README.md#batch-and-inspect-dashboards) with bounded search by datasource or query content.
- [TraceQL search and metrics](README.md#following-a-request-into-tempo) with `tempo_query`.

- [Grafana alerts and Tempo traces](https://github.com/AntonioSegoviaExposito/GrafanaNav/commit/5d1edd9) with on-demand detail.
- [Time comparisons, variable discovery and dashboard annotations](https://github.com/AntonioSegoviaExposito/GrafanaNav/commit/db83367).
- [Dashboard and datasource discovery, saved query inspection and raw plugin queries](https://github.com/AntonioSegoviaExposito/GrafanaNav/commit/143f0ee). The raw tool can have side effects.
- [Focused review links and native panel screenshots](https://github.com/AntonioSegoviaExposito/GrafanaNav/commit/c447ab1).
- [PromQL and Grafana panel queries](https://github.com/AntonioSegoviaExposito/GrafanaNav/commit/b4679c6).
