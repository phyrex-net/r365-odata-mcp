# Contributing

Thanks for helping improve this read-only Restaurant365 OData plugin.

## Develop

You need Node 18 or newer. No runtime dependencies to install for the server itself.

```bash
npm install          # devDependencies only (schema validator)
npm test             # offline unit and MCP tests (the live 401 test is skipped unless R365_LIVE_TEST=1)
npm run validate     # plugin.json and mcp.json against vendored Agent Plugins 1.0.0 schemas
```

Refresh `$metadata` only when R365 changes the public document:

```bash
curl -o reference/odata-v2-views-metadata.xml 'https://odata.restaurant365.net/api/v2/views/$metadata'
npm run gen:metadata
```

Field names in `server/shapes.js` must match `server/metadata.json`. The tests check that.

## Rules of the road

- Stay read-only: HTTP GET only, no writes to R365.
- Do not invent endpoints or fields; take names from `$metadata`.
- Do not commit credentials, `.env` files, or live customer data.
- Keep the MCP server zero-dependency (Node built-ins only). `ajv` is a devDependency for validation.
- Add tests for paging, filters, and tool schemas when you change behavior.

## Pull requests

Open a PR against the default branch with a short description of what changed and why. Mention any live-verified R365 behavior, and keep secrets out of logs and screenshots.
