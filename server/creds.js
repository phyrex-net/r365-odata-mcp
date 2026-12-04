'use strict';
const fs = require('node:fs');

// Credentials never live in plugin.json / mcp.json (the Agent Plugins spec says `env` is visible
// package data). Read them from the process environment, else from a user-created JSON file.
function loadCredentials(env = process.env) {
  let username = env.R365_USERNAME;
  let password = env.R365_PASSWORD;
  let source = 'environment';
  if ((!username || !password) && env.R365_CREDENTIALS_FILE) {
    try {
      const j = JSON.parse(fs.readFileSync(env.R365_CREDENTIALS_FILE, 'utf8'));
      username = username || j.username;
      password = password || j.password;
      source = 'credentials file';
    } catch (e) {
      if (e.code !== 'ENOENT') {
        return { error: `Could not read R365_CREDENTIALS_FILE (${e.code || 'invalid JSON'}).` };
      }
    }
  }
  if (!username || !password) {
    return {
      error:
        'R365 credentials are not configured. Set R365_USERNAME (format: Domain\\Username) and R365_PASSWORD in the environment that launches the MCP client, ' +
        'or create the file at R365_CREDENTIALS_FILE (JSON: {"username":"Domain\\\\Username","password":"..."}). See the plugin README.',
    };
  }
  return { username, password, source };
}

module.exports = { loadCredentials };
