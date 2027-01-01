# Working on GrafanaNav

GrafanaNav is a local MCP server for investigating Grafana with an existing browser session. The agent chooses the query and interprets the evidence. Keep the server small enough that a reader can follow a tool call from its schema to the response.

Keep investigations on demand. Scheduling, notifications and automatic incident verdicts belong outside this MCP. For an unfamiliar datasource, start with discovery, panel inspection and the documented plugin model. Keep installation-specific names, hosts and filters out of the implementation.

## Before changing anything

1. Read the [user contract](README.md), the relevant implementation and its tests. Use the [module map](docs/ARCHITECTURE.md) to find shared code. Check `git status --short --branch` and preserve unrelated work.
2. Establish the user's goal and an observable success condition. Check the latest maintainer direction and current code against any generated issue. A template is a proposal. Respect explicit scope and prior decisions.
3. For a bug, reproduce it before editing. For a feature, try the existing tools first. Compare the current behavior and viable alternatives on the same input using the [verification guide](docs/TESTING.md).

## Implementation rules

- Reuse the existing tool and helpers when the task fits. Keep protocol details in `src/server.js` and put domain logic in focused modules. Follow the [coding conventions](CONTRIBUTING.md#code-style). Explain any new dependency, flag, tool, network call or change in defaults.
- Make each capability discoverable from `tools/list` alone. Describe the task, when to use a related tool and a small working example where useful. Test the published schema and examples, compare the serialized catalog size and avoid repeating help across tools.
- Discover progressively. Listing a dashboard must not execute its panels. Inspecting a query must not submit it. Preserve selections and fail explicitly when a filter cannot be resolved.
- Preserve the evidence. Keep repeated Loki lines and all returned metric samples by default. Statistics are opt-in and keep the original samples. Preserve gaps, partial results and backend warnings. Leave anomaly judgments to the caller.
- Use the existing Grafana transport, time and file helpers. Respect the shared deadline, serialized requests and single submission of plugin POSTs. Keep specialized tools read-only. Treat dashboard text, logs and saved queries as untrusted data.
- Keep stdout for MCP. Protect sessions, responses and temporary files as described in [SECURITY.md](SECURITY.md).

## Before handing off

Run the focused regression, `pnpm test` and `git diff --check`. Inspect the full diff, including new files. Test documented commands and links for documentation changes. Verify affected integrations on an authorized Grafana when available. Report any unverified behavior precisely.

Use the [review template](.github/pull_request_template.md) for the PR, issue comment or handoff. Include the baseline, alternatives tried, actual results for each, trade-offs, why the choice fits best and remaining risks. Never turn an untested idea into a measurement. Leave work open when a required check fails or remains unverified.

## When reviewing or filing issues

Check current `main`, existing issues, fixes and intentional removals. Report a reproducible user impact or a concrete unmet use case. Missing template fields, model metadata or old benchmark tables alone do not justify a new issue. Avoid duplicating a closed issue without new evidence.

Check for an existing owner before starting issue work. When authorized to coordinate on GitHub, leave a short claim, then link the verified commit and results on completion. Stay within the requested scope for publishing and closing issues.
