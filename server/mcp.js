'use strict';
// Minimal MCP server over stdio: newline-delimited JSON-RPC 2.0 (initialize, ping, tools/list, tools/call).
const { UserError } = require('./dates');
const { R365Error } = require('./odata');

const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

function createServer({ name, version, tools, makeContext, write }) {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const send = (msg) => write(JSON.stringify(msg) + '\n');
  const ok = (id, result) => send({ jsonrpc: '2.0', id, result });
  const err = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

  async function callTool(params) {
    const tool = byName.get(params?.name);
    if (!tool) return { error: { code: -32602, message: `Unknown tool ${params?.name}` } };
    try {
      const out = await tool.handler(params.arguments || {}, makeContext());
      return { result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] } };
    } catch (e) {
      if (!(e instanceof UserError) && !(e instanceof R365Error)) process.stderr.write(`[r365-odata] unexpected error: ${e.stack}\n`);
      return { result: { isError: true, content: [{ type: 'text', text: e.message || String(e) }] } };
    }
  }

  async function handle(msg) {
    const { id, method, params } = msg;
    const isRequest = id !== undefined && id !== null;
    if (!method) return; // a response from the client; we send no requests
    if (!isRequest) return; // notifications (initialized, cancelled) need no reply
    switch (method) {
      case 'initialize': {
        const want = params?.protocolVersion;
        return ok(id, {
          protocolVersion: SUPPORTED.includes(want) ? want : SUPPORTED[1],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name, version },
          instructions: 'Read-only Restaurant365 OData tools. Sales/labor lag until the Daily Sales Summary is polled; sales queries are capped at 31 days. Never invent figures.',
        });
      }
      case 'ping':
        return ok(id, {});
      case 'tools/list':
        return ok(id, { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } })) });
      case 'tools/call': {
        const r = await callTool(params);
        return r.error ? err(id, r.error.code, r.error.message) : ok(id, r.result);
      }
      default:
        return err(id, -32601, `Method not found: ${method}`);
    }
  }

  async function onLine(line) {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return err(null, -32700, 'Parse error');
    }
    if (Array.isArray(msg)) return err(null, -32600, 'Batch requests are not supported');
    try {
      await handle(msg);
    } catch (e) {
      process.stderr.write(`[r365-odata] internal error: ${e.stack}\n`);
      if (msg.id !== undefined && msg.id !== null) err(msg.id, -32603, 'Internal error');
    }
  }

  return { onLine };
}

module.exports = { createServer, SUPPORTED };
