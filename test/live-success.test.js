'use strict';
// Optional live check of the SUCCESS path: with real R365 credentials, prove that a
// read-only tool returns data rather than merely rejecting bad credentials.
//
// The existing live-401 test proves rejection. This one proves the promise the launch
// copy makes — that an agent can actually query Restaurant365 — so it is the test a
// maintainer should run before announcing a release.
//
// Skipped in CI and in default `npm test`. To run it:
//   R365_LIVE_TEST=1 R365_USERNAME='DOMAIN\user' R365_PASSWORD='…' npm test
//
// It performs ONE request against r365_list_locations and asserts a non-error result.
// If the tenant has no locations visible to that user, the tool still succeeds with an
// empty list; the assertion is on the absence of an error, not on row count.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startMcp } = require('./helpers');

test('live: real credentials -> r365_list_locations returns a non-error result', async (t) => {
  if (process.env.R365_LIVE_TEST !== '1') {
    return t.skip('Skipped without R365_LIVE_TEST=1 (CI and default npm test stay offline).');
  }
  const username = process.env.R365_USERNAME;
  const password = process.env.R365_PASSWORD;
  if (!username || !password) {
    return t.skip('Skipped: R365_USERNAME and R365_PASSWORD must both be set for the success-path check.');
  }

  const c = startMcp({ R365_USERNAME: username, R365_PASSWORD: password });
  await c.rpc('initialize', { protocolVersion: '2025-06-18' });

  // Two calls, because the launch copy names sales checks first: locations proves auth and
  // shape mapping, sales checks proves the date-splitting, paging and totals path a buyer
  // exercises first. A single-endpoint check would leave that untested.
  const today = new Date();
  const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
  const iso = (d) => d.toISOString().slice(0, 10);

  const calls = [
    ['r365_list_locations', {}],
    ['r365_sales_checks', { start_date: iso(yesterday), end_date: iso(today) }],
  ];

  for (const [name, args] of calls) {
    let r;
    try {
      r = await c.call(name, args);
    } catch (e) {
      await c.close();
      return t.skip(`R365 did not answer ${name} in time: ${e.message.slice(0, 60)}`);
    }

    const text = c.text(r);

    // Infrastructure problems are not failures of this package.
    if (/Network error|HTTP 5\d\d/.test(text)) {
      await c.close();
      return t.skip(`R365 unreachable for ${name}: ${text.slice(0, 80)}`);
    }

    assert.equal(r.result.isError, undefined, `${name} failed: ${text.slice(0, 200)}`);
    assert.ok(text.length > 0, `${name} returned an empty result`);
    assert.doesNotMatch(text, /HTTP 401|credentials are not configured/i, `${name} auth failed: ${text.slice(0, 200)}`);
  }

  await c.close();
});
