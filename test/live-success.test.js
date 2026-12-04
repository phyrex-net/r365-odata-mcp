'use strict';
// Optional live check of the SUCCESS path: with real R365 credentials, prove that read-only
// tools return data rather than merely rejecting bad credentials.
//
// The existing live-401 test proves rejection. This one proves the promise the launch copy
// makes — that an agent can actually query Restaurant365 — so it is the test a maintainer
// should run before announcing a release.
//
// Skipped in CI and in default `npm test`. To run it:
//   R365_LIVE_TEST=1 R365_USERNAME='DOMAIN\user' R365_PASSWORD='…' npm test
//
// Two calls, because the copy names sales checks first:
//   - r365_list_locations  — proves auth + shape mapping; a real tenant has locations.
//   - r365_sales_checks    — proves date-splitting/paging/totals. ZERO ROWS IS A PASS:
//     R365 only populates sales after it polls the Daily Sales Summary, so a
//     yesterday→today window on a fresh day (or a test tenant) is legitimately empty.
//     Asserting rows here would fail on healthy software and teach the operator to
//     distrust the result.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startMcp } = require('./helpers');

test('live: real credentials -> locations and sales checks succeed', async (t) => {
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
    assert.doesNotMatch(text, /HTTP 401|credentials are not configured/i, `${name} auth failed: ${text.slice(0, 200)}`);

    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = undefined;
    }

    if (name === 'r365_list_locations') {
      assert.ok(payload && Array.isArray(payload.locations), `${name}: expected a locations array, got: ${text.slice(0, 160)}`);
      assert.ok(payload.locations.length > 0, `${name}: no visible locations — check the connector user's Location Access`);
    }

    if (name === 'r365_sales_checks') {
      assert.ok(payload && typeof payload.count === 'number', `${name}: expected a count field, got: ${text.slice(0, 160)}`);
      assert.equal(typeof payload.complete, 'boolean', `${name}: expected a complete flag`);
      if (payload.count === 0) {
        t.diagnostic('sales_checks returned 0 rows — valid when R365 has not polled the DSS for this window yet');
      }
    }
  }

  await c.close();
});
