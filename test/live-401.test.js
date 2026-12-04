'use strict';
// Optional live check against the real R365 OData host with obviously fake credentials.
// Skipped in CI and default `npm test`. Set R365_LIVE_TEST=1 to run (needs network; no real password).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startMcp, FAKE_ENV } = require('./helpers');

test('live: fake credentials -> clean 401 message from the real endpoint', async (t) => {
  if (process.env.R365_LIVE_TEST !== '1') {
    return t.skip('Skipped without R365_LIVE_TEST=1 (CI and default npm test stay offline).');
  }
  const c = startMcp({ ...FAKE_ENV });
  await c.rpc('initialize', { protocolVersion: '2025-06-18' });
  let r;
  try {
    r = await c.call('r365_list_locations', {});
  } catch (e) {
    await c.close();
    return t.skip(`R365 did not answer in time: ${e.message.slice(0, 40)}`);
  }
  const text = c.text(r);
  await c.close();
  if (/Network error|HTTP 5\d\d/.test(text)) return t.skip(`R365 unreachable or unavailable right now: ${text.slice(0, 80)}`);
  assert.equal(r.result.isError, true);
  assert.match(text, /HTTP 401/);
  assert.match(text, /Domain\\Username/);
  assert.doesNotMatch(text, /not-a-real-password/);
});
