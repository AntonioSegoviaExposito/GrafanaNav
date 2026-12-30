# Contributing to GrafanaNav

Start with the investigation someone needs to perform. A good change helps them reach the right evidence in fewer steps while keeping the result verifiable.

## Set up

Use Node.js 22.13 or newer and pnpm. Run from the repository root.

```sh
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm test
```

There is no build step. Tests use local fixtures, a temporary browser profile and a local HTTP server. No Grafana credentials are required. For a live check, point your MCP client's command at `node` with the absolute path to this checkout's `src/server.js`. Set `GRAFANA_URL` as in the [README](README.md#configuration). Confirm the client is running your checkout.

## Choose the smallest solution that works

1. Describe the failing call or missing user outcome. Search existing issues and check current `main`. If someone already owns the work, coordinate before starting.
2. Write down what must stay true. Include defaults, evidence the caller needs, permission boundaries and any cost that matters for this change.
3. Try the current workflow and each viable alternative with the same inputs. Consider a better query, an existing option or a smaller change to a shared helper. A minimal probe or failing test can rule an option out.
4. Choose the simplest option that passes the required checks. Explain what each alternative did better, where it fell short and why the trade-off matters. When two options preserve the same evidence, favor fewer requests, less output and less code to maintain.

A new tool needs a distinct user task. A new dependency needs a demonstrated gap in Node.js or the existing packages. Keep unrelated refactors and speculative plugin support out of the change.

## Code style

- Use native JavaScript ES modules, explicit `.js` imports, two spaces, single quotes and semicolons. Match nearby naming and file layout.
- Keep validation and tool descriptions together. Share Zod definitions across tools with the same inputs. Keep parsing and formatting testable without network access.
- Name helpers after what they do. Extract shared behavior when two paths have the same semantics. Comment on non-obvious constraints such as Loki's exclusive end timestamp.
- Keep MCP examples, defaults and errors in sync with the [README](README.md). Document compatibility changes in the [changelog](CHANGELOG.md).

## Verify and submit

Follow [Testing and evidence](docs/TESTING.md). Include a regression test for a bug and an unchanged-default test for an optional feature. Update relevant examples and run them. Review added files as well as the diff for private data.

Use the [pull request template](.github/pull_request_template.md) to record the decision and results. For a direct commit, use the same format in the linked issue or handoff. Keep small corrections brief. For decisions other contributors are likely to revisit, save the comparison under `docs/decisions/`. See the [metric output example](docs/decisions/0001-metric-output.md).

Follow the [code of conduct](CODE_OF_CONDUCT.md). Use the [security policy](SECURITY.md) for private reports and [support guide](SUPPORT.md) for usage questions.
