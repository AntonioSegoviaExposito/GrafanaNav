# Testing and evidence

Every change needs a check that could fail if the change were wrong. For example, to verify that panel inspection avoids data queries, assert the returned targets **and** the absence of datasource requests. A successful response alone proves only that the call completed.

## Compare solutions

Write down the user-visible outcome and the constraints before selecting an implementation.

1. Record the baseline revision and reproduce the current behavior. For bugs, run the new regression against the original code and capture the failure.
2. Use one fixture and the same acceptance checks for every viable option, including the simplest existing workflow. Prefer a small experiment over building several complete implementations. Keep the inputs and commands needed to repeat each experiment.
3. Compare correctness first. Test what can be recovered, which requests ran and what failed. Measure cost when it affects the decision. A smaller response that hides a required event fails the check.
4. Record each result in the [review template](../.github/pull_request_template.md). Include unsuccessful alternatives. If a constraint rules out a trial, cite the constraint and mark it **untested**. Distinguish assumptions from observations. State which result would change the decision.

For a typo, checking the old and corrected text against the actual command or schema may be enough. For a change to data handling, verify the transformation with a round trip or compare it with the original response. See the [reproducible comparison](decisions/0001-metric-output.md).

## Local checks

Use [the setup instructions](../CONTRIBUTING.md#set-up). Run focused tests while iterating, then run the full suite from the repository root.

```sh
node --test test/series.test.js test/queries.test.js
pnpm test
git diff --check
```

Use `git diff --cached --check` for staged changes and inspect untracked files separately. For Markdown, verify relative links, anchors, code examples and any template front matter. Check user-visible claims against the code.

Use `node:test` with `node:assert/strict`. [test/helpers.js](../test/helpers.js) provides a temporary home, Firefox fixture, local Grafana server and MCP client. Close the client and server and clean up the sandbox even on failure. Automated tests must run without a real profile, credentials or VPN.

| Change | Check at the relevant boundary |
| --- | --- |
| Tool schema or defaults | Exercise the tool through MCP. Check omitted options, invalid input, errors and unexpected requests. |
| Discovery or panels | Check ambiguous matches, scoped variables, hidden targets, unsupported sources, partial failures and calls that must be skipped. |
| Series or logs | Compare labels, timestamps and values. Include gaps, zero, non-finite values, histograms, repeats, page boundaries and long lines as appropriate. |
| Transport or storage | Test rejection, timeout, partial transfer, exact UTF-8 byte limits, cleanup and permissions. Assert a raw POST cannot be replayed. |
| Alerts or traces | Test empty, forbidden, missing and partial responses. Walk pages and check the IDs against the input. |
| Time or links | Pin absolute times, zone and step. Check shifted windows, boundary precision and whether the linked selection matches the query. |

## Live integration checks

For changes involving Grafana behavior, verify the affected path against an authorized instance when available. Use a small read-only query, an absolute interval and explicit filters. Avoid re-running arbitrary saved models. Compare against the same response where possible. A second request can include late samples, and the UI can apply transformations.

Record the tested path, sanitized input shape, counts and discrepancies. If access is unavailable or the server returns no matching data, identify the exact scenario still unverified and the fixture coverage. An empty list cannot verify how a populated rule is displayed. Follow [SECURITY.md](../SECURITY.md) before sharing results.

## Performance claims

Keep the runtime, workload, sample count, time range, query step and output scope constant. Record Node.js version, repetitions, units and the statistic reported. Count UTF-8 bytes, requests and files separately. Separate local CPU time from network latency. Use an isolated process for peak resident memory and state whether startup and parsing are included. A heap delta cannot establish peak memory.

Run the final checks after the last edit. Report failures, skips and remaining uncertainty alongside successful results. A change is ready when the checks for its stated success criteria pass and another contributor can reproduce the evidence.
