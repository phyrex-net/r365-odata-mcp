'use strict';
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');

const SERVER = path.join(__dirname, '..', 'server', 'index.js');

// Local mock of the R365 OData host: records requests, answers via handler(req, url) -> {status, headers, body}.
function mockR365(handler) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    seen.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization });
    const r = (handler && handler(req, url, seen.length)) || { status: 200, body: { value: [] } };
    res.writeHead(r.status || 200, { 'content-type': 'application/json', ...(r.headers || {}) });
    res.end(typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
  });
  return new Promise((resolve) =>
    srv.listen(0, '127.0.0.1', () => resolve({ seen, base: `http://127.0.0.1:${srv.address().port}/api/v2/views/`, close: () => new Promise((r) => { srv.close(r); srv.closeAllConnections(); }) })),
  );
}

// Drive the real server process over stdio.
function startMcp(env = {}) {
  const child = spawn(process.execPath, [SERVER], { env: { PATH: process.env.PATH, R365_PAGE_DELAY_MS: '0', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const waiters = new Map();
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const m = JSON.parse(line);
      if (waiters.has(m.id)) {
        waiters.get(m.id)(m);
        waiters.delete(m.id);
      }
    }
  });
  let n = 0;
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++n;
      const t = setTimeout(() => reject(new Error(`timeout ${method}; stderr=${stderr}`)), 20000);
      waiters.set(id, (m) => (clearTimeout(t), resolve(m)));
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args });
    return r;
  };
  const text = (r) => r.result.content[0].text;
  const close = () => new Promise((res) => { child.on('close', res); child.stdin.end(); });
  return { rpc, notify, call, text, close, stderr: () => stderr };
}

// Respond to $top/$skip like a real OData service.
const paged = (rows) => (req, url) => {
  const skip = Number(url.searchParams.get('$skip') || 0);
  return { body: { value: rows.slice(skip, skip + Number(url.searchParams.get('$top') || rows.length)) } };
};

const FAKE_ENV = { R365_USERNAME: 'fakedomain\\fakeuser', R365_PASSWORD: 'not-a-real-password' };
module.exports = { paged, mockR365, startMcp, FAKE_ENV };
