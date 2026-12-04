#!/usr/bin/env node
'use strict';
// Parses reference/odata-v2-views-metadata.xml (OData 4.0 EDMX downloaded without login from
// https://odata.restaurant365.net/api/v2/views/$metadata) into server/metadata.json.
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const xml = fs.readFileSync(path.join(root, 'reference', 'odata-v2-views-metadata.xml'), 'utf8');

const attr = (s, name) => {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(s);
  return m ? m[1] : undefined;
};

const entityTypes = {};
for (const m of xml.matchAll(/<EntityType\b([^>]*)>([\s\S]*?)<\/EntityType>/g)) {
  const name = attr(m[1], 'Name');
  const key = [...m[2].matchAll(/<PropertyRef\b([^>]*)\/>/g)].map((k) => attr(k[1], 'Name'));
  const fields = {};
  for (const p of m[2].matchAll(/<Property\b([^>]*)\/>/g)) {
    fields[attr(p[1], 'Name')] = {
      type: attr(p[1], 'Type'),
      nullable: attr(p[1], 'Nullable') !== 'false',
    };
  }
  entityTypes[name] = { key, fields };
}
const typeShort = (t) => t.split('.').pop();

const entitySets = {};
for (const m of xml.matchAll(/<EntitySet\b([^>]*?)\/?>/g)) {
  const name = attr(m[1], 'Name');
  const type = typeShort(attr(m[1], 'EntityType'));
  if (!entityTypes[type]) throw new Error(`EntitySet ${name} references unknown type ${type}`);
  entitySets[name] = { entityType: type, key: entityTypes[type].key, fields: entityTypes[type].fields };
}
if (Object.keys(entitySets).length === 0) throw new Error('no entity sets parsed');

const out = {
  source: 'https://odata.restaurant365.net/api/v2/views/$metadata',
  odataVersion: attr(/<edmx:Edmx\b([^>]*)>/.exec(xml)[1], 'Version'),
  entitySets,
};
fs.writeFileSync(path.join(root, 'server', 'metadata.json'), JSON.stringify(out, null, 2) + '\n');
console.log(`wrote server/metadata.json: ${Object.keys(entitySets).length} entity sets`);
