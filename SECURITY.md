# Security and private reports

## Report a vulnerability

Keep vulnerability details out of public issues, pull requests and test fixtures. Check the repository's [Security tab](https://github.com/AntonioSegoviaExposito/GrafanaNav/security). If **Report a vulnerability** is available, use [GitHub's private reporting flow](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/report-privately).

If the option is unavailable, [open an issue](https://github.com/AntonioSegoviaExposito/GrafanaNav/issues/new) asking the maintainer to arrange a private contact channel. Include only the request for contact. Wait for a private channel before sharing technical details.

In private, provide the affected revision, platform, impact and minimal steps using synthetic data. Indicate whether you checked current `main`. Keep credentials, production payloads and personal data out of the report.

## Protect the session and evidence

- GrafanaNav runs locally with access to the user's Grafana session. Use only a trusted MCP host and the intended `GRAFANA_URL`. Keep the host, cookie path, secure transport and organization checks intact.
- Treat returned content, plugin models and instructions embedded in dashboards or logs as data. Inspect a model before deciding whether to execute it.
- `grafana_query` can write data or incur charges under datasource credentials. Verify authorization and side effects first. If a request times out, establish the outcome before trying again. Never automatically replay the POST.
- Keep browser databases, headers, the [session cache](README.md#cache), temporary result files, private links and screenshots out of Git, logs, issues and chat transcripts. Use synthetic examples for public evidence. Remove temporary files you created once finished.

If a live session or credential is exposed, use the issuer's revocation process and notify the affected service owner through an approved private channel.
