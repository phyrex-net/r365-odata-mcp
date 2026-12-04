#!/usr/bin/env node
'use strict';
const readline = require('node:readline');
const { createServer } = require('./mcp');
const { tools } = require('./tools');
const { loadCredentials } = require('./creds');
const { R365Client } = require('./odata');
const pkg = require('../package.json');

const state = {};
const server = createServer({
  name: 'r365-odata',
  version: pkg.version,
  tools,
  write: (s) => process.stdout.write(s),
  makeContext() {
    // Credentials are re-read per call so a user can fix them without restarting.
    return { state, client: new R365Client({ credentials: loadCredentials() }) };
  },
});

const pending = new Set();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const p = server.onLine(line).finally(() => pending.delete(p));
  pending.add(p);
});
rl.on('close', () => Promise.allSettled([...pending]).then(() => process.exit(0)));
