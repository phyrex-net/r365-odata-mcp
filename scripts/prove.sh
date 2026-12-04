#!/usr/bin/env bash
# Local proof: offline tests, manifest validation, and a raw stdio MCP session.
# The stdio session uses obviously fake credentials against the real R365 host (expects 401 or a transient 5xx).
set -euo pipefail
cd "$(dirname "$0")/.."
echo "== tests (offline)"
npm test
echo "== validate manifests"
npm run validate
echo "== stdio session (fake creds, real R365 endpoint; optional)"
R365_USERNAME='fakedomain\fakeuser' R365_PASSWORD='not-a-real-password' node server/index.js <<'JSON' | cut -c1-400
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"prove","version":"0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"r365_list_locations","arguments":{}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"r365_odata_query","arguments":{"entity_set":"Users"}}}
JSON
