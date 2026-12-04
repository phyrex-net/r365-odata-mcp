#!/usr/bin/env node
'use strict';
// Validates plugin.json and mcp.json against the vendored Agent Plugins 1.0.0 JSON Schemas.
// devDependency: ajv, ajv-formats. Usage: npm run validate
// Optional args: plugin.schema.json mcp.schema.json (defaults to schemas/ in this repo).
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const req = require('node:module').createRequire(path.join(root, 'package.json'));
let Ajv, addFormats;
try {
  Ajv = req('ajv/dist/2020');
  try { addFormats = req('ajv-formats'); } catch { /* formats optional */ }
} catch {
  console.error('ajv is required for validation. Run npm install (devDependencies) first.');
  process.exit(2);
}
const pluginSchema = process.argv[2] || path.join(root, 'schemas', 'plugin.schema.json');
const mcpSchema = process.argv[3] || path.join(root, 'schemas', 'mcp.schema.json');
let bad = 0;
for (const [file, schemaFile] of [['plugin.json', pluginSchema], ['mcp.json', mcpSchema]]) {
  const ajv = new Ajv({ strict: false, allErrors: true });
  if (addFormats) addFormats(ajv);
  const validate = ajv.compile(JSON.parse(fs.readFileSync(schemaFile, 'utf8')));
  const ok = validate(JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')));
  console.log(`${ok ? 'PASS' : 'FAIL'} ${file}`);
  if (!ok) { bad++; console.log(JSON.stringify(validate.errors, null, 2)); }
}
process.exit(bad ? 1 : 0);
