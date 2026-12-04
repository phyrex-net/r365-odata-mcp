'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { R365Client, resolveBase } = require('../server/odata');
const { mockR365 } = require('./helpers');

const creds = { username: 'acme\\svc', password: 'pw' };
const mk = async (handler, extra = {}) => {
  const m = await mockR365(handler);
  const client = new R365Client({ credentials: creds, env: { R365_ODATA_BASE_URL: m.base }, sleepImpl: async () => {}, ...extra });
  return { m, client };
};

test('sends Basic auth Domain\\User:password, JSON accept, GET only', async () => {
  const { m, client } = await mk(() => ({ body: { value: [] } }));
  await client.fetchRows('Location', {}, { limit: 5 });
  assert.equal(m.seen[0].method, 'GET');
  assert.equal(m.seen[0].auth, 'Basic ' + Buffer.from('acme\\svc:pw').toString('base64'));
  await m.close();
});

test('401 -> clean actionable error mentioning Domain\\Username and roles', async () => {
  const { m, client } = await mk(() => ({ status: 401, headers: { 'www-authenticate': 'Basic' }, body: { error: { code: '', message: 'Authorization has been denied for this request.' } } }));
  await assert.rejects(client.fetchRows('Location'), (e) => e.kind === 'auth' && /Domain\\Username/.test(e.message) && /Accounting Clerk or Full Access/.test(e.message) && !/pw/.test(e.message));
  await m.close();
});

test('401 hint flags a username with no backslash', async () => {
  const m = await mockR365(() => ({ status: 401, body: {} }));
  const client = new R365Client({ credentials: { username: 'nodomain', password: 'x' }, env: { R365_ODATA_BASE_URL: m.base } });
  await assert.rejects(client.getJson(m.base + 'Location'), /no backslash/);
  await m.close();
});

test('429 retries exactly once after Retry-After, then succeeds', async () => {
  const sleeps = [];
  let n = 0;
  const { m, client } = await mk(() => (++n === 1 ? { status: 429, headers: { 'retry-after': '3' }, body: { error: { code: 'requestLimitExceeded' } } } : { body: { value: [{ a: 1 }] } }), { sleepImpl: async (ms) => sleeps.push(ms) });
  const j = await client.getJson(m.base + 'Location');
  assert.deepEqual(j.value, [{ a: 1 }]);
  assert.deepEqual(sleeps, [3000]);
  assert.equal(m.seen.length, 2);
  await m.close();
});

test('429 twice -> rate_limit error, no third request', async () => {
  const { m, client } = await mk(() => ({ status: 429, headers: { 'retry-after': '1' }, body: {} }));
  await assert.rejects(client.getJson(m.base + 'Location'), (e) => e.kind === 'rate_limit');
  assert.equal(m.seen.length, 2);
  await m.close();
});

test('pagination: advances $skip until a short page; limit caps collected rows', async () => {
  const all = Array.from({ length: 7 }, (_, i) => ({ i, id: 'id' + i }));
  const { m, client } = await mk((req, url) => {
    const skip = Number(url.searchParams.get('$skip') || 0);
    const top = Number(url.searchParams.get('$top'));
    return { body: { value: all.slice(skip, skip + top) } };
  });
  const r = await client.fetchRows('Item', {}, { limit: 5, pageSize: 3, delayMs: 0, keyField: 'id' });
  assert.equal(r.rows.length, 5);
  assert.equal(r.complete, false);
  assert.equal(r.truncated, true);
  assert.equal(r.hitCeiling, true);
  assert.ok(r.requests >= 2);
  const r2 = await client.fetchRows('Item', {}, { limit: 20, pageSize: 3, delayMs: 0, keyField: 'id' });
  assert.equal(r2.rows.length, 7);
  assert.equal(r2.complete, true);
  assert.equal(r2.truncated, false);
  assert.equal(r2.duplicatesDropped, 0);
  await m.close();
});

test('follows same-origin @odata.nextLink and refuses a foreign one', async () => {
  let base;
  const { m, client } = await mk((req, url) => {
    if (url.searchParams.get('page') === '2') return { body: { value: [{ i: 2 }] } };
    return { body: { value: [{ i: 1 }], '@odata.nextLink': `${base}Item?page=2` } };
  });
  base = m.base;
  const r = await client.fetchRows('Item', {}, { limit: 10 });
  assert.deepEqual(r.rows, [{ i: 1 }, { i: 2 }]);
  await m.close();

  const evil = await mk(() => ({ body: { value: [{ i: 1 }], '@odata.nextLink': 'https://evil.example/steal' } }));
  await assert.rejects(evil.client.fetchRows('Item', {}, { limit: 10 }), /different origin/);
  await evil.m.close();
});

test('400 date-limit message from R365 is surfaced verbatim', async () => {
  const msg = 'The filter exceeds the date limit of 31 days, please limit your date range and try again.';
  const { m, client } = await mk(() => ({ status: 400, body: { error: { code: '', message: msg } } }));
  await assert.rejects(client.fetchRows('SalesEmployee'), (e) => e.message.includes(msg));
  await m.close();
});

test('base URL override is restricted (credentials cannot be redirected to a random host)', () => {
  assert.throws(() => resolveBase({ R365_ODATA_BASE_URL: 'https://evil.example/' }), /may only point/);
  assert.throws(() => resolveBase({ R365_ODATA_BASE_URL: 'http://odata.restaurant365.net/' }), /may only point/);
  assert.match(resolveBase({}), /^https:\/\/odata\.restaurant365\.net\/api\/v2\/views\/$/);
});

test('5xx with an HTML error page is summarized, not dumped', async () => {
  const { m, client } = await mk(() => ({ status: 503, body: '<!DOCTYPE HTML><HTML><BODY><h2>Service Unavailable</h2></BODY></HTML>' }));
  await assert.rejects(client.getJson(m.base + 'Location'), (e) => e.kind === 'server' && /HTTP 503/.test(e.message) && !/<HTML>/i.test(e.message) && /try again/.test(e.message));
  await m.close();
});

test('pagination: dedupes overlapping $skip pages and flags unstable paging', async () => {
  // Unstable order: each "page" overlaps the previous id.
  const pages = [
    [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    [{ id: 'c' }, { id: 'd' }, { id: 'e' }],
    [{ id: 'e' }, { id: 'f' }],
  ];
  let n = 0;
  const { m, client } = await mk(() => ({ body: { value: pages[n++] || [] } }));
  const r = await client.fetchRows('Item', {}, { limit: 20, pageSize: 3, delayMs: 0, keyField: 'id' });
  assert.deepEqual(r.rows.map((x) => x.id), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.equal(r.duplicatesDropped, 2);
  assert.equal(r.unstablePaging, true);
  assert.equal(r.complete, true);
  await m.close();
});

test('pagination: a full page of only duplicates stops and is not complete', async () => {
  const pages = [
    [{ id: 'a' }, { id: 'b' }],
    [{ id: 'a' }, { id: 'b' }],
  ];
  let n = 0;
  const { m, client } = await mk(() => ({ body: { value: pages[n++] || [] } }));
  const r = await client.fetchRows('Item', {}, { limit: 20, pageSize: 2, delayMs: 0, keyField: 'id' });
  assert.deepEqual(r.rows.map((x) => x.id), ['a', 'b']);
  assert.equal(r.duplicatesDropped, 2);
  assert.equal(r.complete, false);
  assert.equal(r.unstablePaging, true);
  await m.close();
});

test('pagination: safety ceiling stops at limit and sets complete false', async () => {
  const all = Array.from({ length: 10 }, (_, i) => ({ id: 'id' + i }));
  const { m, client } = await mk((req, url) => {
    const skip = Number(url.searchParams.get('$skip') || 0);
    const top = Number(url.searchParams.get('$top'));
    return { body: { value: all.slice(skip, skip + top) } };
  });
  const r = await client.fetchRows('Item', {}, { limit: 4, pageSize: 3, delayMs: 0, keyField: 'id' });
  assert.equal(r.rows.length, 4);
  assert.equal(r.hitCeiling, true);
  assert.equal(r.complete, false);
  await m.close();
});

test('pagination: delays between pages using sleepImpl', async () => {
  const sleeps = [];
  const all = Array.from({ length: 4 }, (_, i) => ({ id: 'id' + i }));
  const { m, client } = await mk((req, url) => {
    const skip = Number(url.searchParams.get('$skip') || 0);
    const top = Number(url.searchParams.get('$top'));
    return { body: { value: all.slice(skip, skip + top) } };
  }, { sleepImpl: async (ms) => sleeps.push(ms) });
  await client.fetchRows('Item', {}, { limit: 20, pageSize: 2, delayMs: 25, keyField: 'id' });
  assert.ok(sleeps.filter((x) => x === 25).length >= 1);
  await m.close();
});
