# Getting help

Start with [configuration and sign-in](README.md#configuration) and the [tool reference](README.md#tools). Check the [changelog](CHANGELOG.md) if a client relied on an earlier response shape.

| Symptom | First check |
| --- | --- |
| A sign-in prompt keeps returning | Open the configured Grafana URL in the supported browser. Check the scheme, host, sub-path and active session. |
| A tool asks which source to use | List sources of that type and pass its exact UID. A default for one type does not select another type. |
| A panel differs from the UI | Compare the organization, tab, variables, absolute times, step and visible targets. Inspect the saved query and check for frontend transformations. |
| A time range looks incomplete | Check warnings, partial coverage, paging, sampling and the evaluation interval. Use the saved file for the exact samples behind a summary. |

For usage questions, [search existing issues](https://github.com/AntonioSegoviaExposito/GrafanaNav/issues?q=is%3Aissue) or open a question with a small synthetic example. Include the revision, Node.js version, MCP client, tool, expected result and observed behavior. Mention what you already tried.

For suspected vulnerabilities or exposed credentials, follow [SECURITY.md](SECURITY.md).
