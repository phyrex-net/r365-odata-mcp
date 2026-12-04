'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mockR365, startMcp, paged, FAKE_ENV } = require('./helpers');

const LOC = 'a46e44dc-5c80-481a-8151-0d76bc3fefe6';
const SID = '321349be-9b04-eb11-a82c-000d3a92ad2e';

async function session(handler) {
  const m = await mockR365(handler);
  const c = startMcp({ ...FAKE_ENV, R365_ODATA_BASE_URL: m.base });
  const init = await c.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  c.notify('notifications/initialized');
  return { m, c, init, done: async () => { await c.close(); await m.close(); } };
}

test('initialize + tools/list: 9 read-only tools, schemas present', async () => {
  const { c, init, done } = await session();
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.name, 'r365-odata');
  const { result } = await c.rpc('tools/list');
  const names = result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['r365_describe_schema', 'r365_gl_accounts', 'r365_gl_transaction_detail', 'r365_gl_transactions', 'r365_labor_punches', 'r365_list_locations', 'r365_odata_query', 'r365_sales_check_detail', 'r365_sales_checks']);
  for (const t of result.tools) {
    assert.equal(t.inputSchema.type, 'object');
    assert.equal(t.annotations.readOnlyHint, true);
  }
  assert.equal((await c.rpc('nope')).error.code, -32601);
  assert.deepEqual((await c.rpc('ping')).result, {});
  await done();
});

test('only GET is ever issued, across every tool', async () => {
  const { m, c, done } = await session();
  await c.call('r365_list_locations', {});
  await c.call('r365_gl_accounts', {});
  await c.call('r365_labor_punches', { start_date: '2026-11-01', end_date: '2026-11-01' });
  await c.call('r365_odata_query', { entity_set: 'Item' });
  assert.ok(m.seen.length >= 4);
  assert.ok(m.seen.every((r) => r.method === 'GET'));
  await done();
});

test('sales_checks: 70-day range -> 3 chunks of <=30 days, no $select/$count, location filter, void exclusion', async () => {
  const { m, c, done } = await session((req, url) => {
    const f = url.searchParams.get('$filter') || '';
    if (url.pathname.endsWith('/SalesEmployee')) {
      if (Number(url.searchParams.get('$skip') || 0) > 0) return { body: { value: [] } };
      const f = url.searchParams.get('$filter') || '';
      const tag = f.includes('2026-10-01T') ? 'a' : f.includes('2026-10-31T') ? 'b' : 'c';
      return { body: { value: [
        { salesId: tag + '1', date: '2026-10-05T00:00:00Z', location: LOC, netSales: 10.1, grossSales: 11, taxAmount: 1, tipAmount: 2, totalAmount: 13, numberofGuests: 2, void: false },
        { salesId: tag + '2', date: '2026-10-05T00:00:00Z', location: LOC, netSales: 99, grossSales: 99, taxAmount: 0, tipAmount: 0, totalAmount: 99, numberofGuests: 1, void: true },
      ] } };
    }
    return { body: { value: [] } };
  });
  const r = await c.call('r365_sales_checks', { start_date: '2026-10-01', end_date: '2026-12-09', location: LOC });
  const out = JSON.parse(c.text(r));
  const sales = m.seen.filter((x) => x.path.endsWith('/SalesEmployee') && !x.query.$skip);
  assert.equal(sales.length, 3);
  const salesReqs = m.seen.filter((x) => x.path.endsWith('/SalesEmployee'));
  for (const s of salesReqs) {
    assert.equal(s.query.$select, undefined);
    assert.equal(s.query.$count, undefined);
    assert.match(s.query.$filter, new RegExp(`location eq ${LOC}`));
  }
  assert.equal(out.range.days, 70);
  assert.equal(out.range.requestChunks, 3);
  assert.equal(out.count, 6);
  assert.equal(out.rowsFetched, 6);
  assert.equal(out.complete, true);
  assert.equal(out.totals.checks, 3);
  assert.equal(out.totals.netSales, 30.3);
  assert.equal(out.voidsExcludedFromTotals, true);
  assert.equal(out.truncated, false);
  assert.equal(out.checks[0].locationId, LOC);
  assert.equal(out.byLocation[0].checks, 3);
  assert.equal(out.byLocation[0].netSales, 30.3);
  await done();
});

test('sales_checks: >92 days refused with no network call; bad date refused', async () => {
  const { m, c, done } = await session();
  const r = await c.call('r365_sales_checks', { start_date: '2026-01-01', end_date: '2026-12-31' });
  assert.equal(r.result.isError, true);
  assert.match(c.text(r), /at most 92 days/);
  const r2 = await c.call('r365_sales_checks', { start_date: '2026-02-30', end_date: '2026-03-01' });
  assert.equal(r2.result.isError, true);
  assert.equal(m.seen.length, 0);
  await done();
});

test('sales_checks: limit caps the sample only; totals use every fetched row', async () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({ salesId: `s${i}`, netSales: 1, void: false, location: LOC }));
  const { c, done } = await session((req, url) => {
    const skip = Number(url.searchParams.get('$skip') || 0);
    return { body: { value: rows.slice(skip, skip + Number(url.searchParams.get('$top'))) } };
  });
  const out = JSON.parse(c.text(await c.call('r365_sales_checks', { start_date: '2026-11-01', end_date: '2026-11-01', limit: 3 })));
  assert.equal(out.rowsFetched, 5);
  assert.equal(out.rowsReturned, 3);
  assert.equal(out.count, 5);
  assert.equal(out.complete, true);
  assert.equal(out.truncated, false);
  assert.equal(out.totals.checks, 5);
  assert.equal(out.totals.netSales, 5);
  assert.equal(out.checks.length, 3);
  await done();
});

test('sales_checks: business_date_only drops neighbor-date tickets and reports the count', async () => {
  const rows = [
    { salesId: 'in', netSales: 10, void: false, location: LOC, date: '2026-12-02T15:00:00Z', receiptNumber: 'x - 1001 - 12/02/2026' },
    { salesId: 'out', netSales: 99, void: false, location: LOC, date: '2026-12-03T00:10:00Z', receiptNumber: 'x - 1001 - 12/03/2026' },
  ];
  const { c, done } = await session((req, url) => {
    if (url.pathname.endsWith('/SalesEmployee')) return { body: { value: Number(url.searchParams.get('$skip') || 0) ? [] : rows } };
    return { body: { value: [] } };
  });
  const all = JSON.parse(c.text(await c.call('r365_sales_checks', { start_date: '2026-12-02', end_date: '2026-12-02' })));
  assert.equal(all.rowsFetched, 2);
  assert.equal(all.neighborDateTickets, 1);
  assert.equal(all.totals.netSales, 109);
  const strict = JSON.parse(c.text(await c.call('r365_sales_checks', { start_date: '2026-12-02', end_date: '2026-12-02', business_date_only: true })));
  assert.equal(strict.rowsFetched, 1);
  assert.equal(strict.totals.netSales, 10);
  assert.equal(strict.neighborDateTickets, 1);
  assert.equal(strict.businessDateOnly, true);
  await done();
});

test('sales_checks: safety ceiling sets complete false and totals cover fetched rows only', async () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ salesId: `s${i}`, netSales: 1, void: false, location: LOC }));
  const m = await mockR365((req, url) => {
    const skip = Number(url.searchParams.get('$skip') || 0);
    return { body: { value: rows.slice(skip, skip + Number(url.searchParams.get('$top') || rows.length)) } };
  });
  const c = startMcp({ ...FAKE_ENV, R365_ODATA_BASE_URL: m.base, R365_SAFETY_CEILING: '8' });
  await c.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  c.notify('notifications/initialized');
  const out = JSON.parse(c.text(await c.call('r365_sales_checks', { start_date: '2026-11-01', end_date: '2026-11-01', limit: 3 })));
  assert.equal(out.rowsFetched, 8);
  assert.equal(out.rowsReturned, 3);
  assert.equal(out.complete, false);
  assert.equal(out.hitCeiling, true);
  assert.equal(out.totals.netSales, 8);
  assert.match(out.note, /safety ceiling of 8/);
  await c.close(); await m.close();
});

test('labor_punches: totals and per-location/job breakdowns use every punch; limit is the sample', async () => {
  const punches = [
    { laborId: 'p1', employee: 'Ann Smith', jobTitle: 'FOH', location_ID: LOC, location: 'Grill', dateWorked: '2026-11-01T00:00:00Z', hours: 3, total: 30 },
    { laborId: 'p2', employee: 'Bob Lee', jobTitle: 'BOH', location_ID: LOC, location: 'Grill', dateWorked: '2026-11-01T00:00:00Z', hours: 5, total: 50 },
    { laborId: 'p3', employee: 'Ann Smith', jobTitle: 'FOH', location_ID: LOC, location: 'Grill', dateWorked: '2026-11-01T00:00:00Z', hours: 2, total: 20 },
  ];
  const { c, done } = await session((req, url) => {
    if (url.pathname.endsWith('/LaborDetail')) {
      const skip = Number(url.searchParams.get('$skip') || 0);
      return { body: { value: punches.slice(skip, skip + Number(url.searchParams.get('$top') || punches.length)) } };
    }
    return { body: { value: [] } };
  });
  const out = JSON.parse(c.text(await c.call('r365_labor_punches', { start_date: '2026-11-01', end_date: '2026-11-01', limit: 1 })));
  assert.equal(out.rowsFetched, 3);
  assert.equal(out.rowsReturned, 1);
  assert.equal(out.complete, true);
  assert.equal(out.totals.punches, 3);
  assert.equal(out.totals.hours, 10);
  assert.equal(out.byLocation[0].hours, 10);
  assert.equal(out.byLocation[0].punches, 3);
  const boh = out.byJob.find((j) => j.jobTitle === 'BOH');
  const foh = out.byJob.find((j) => j.jobTitle === 'FOH');
  assert.equal(boh.hours, 5);
  assert.equal(foh.hours, 5);
  assert.equal(out.punches.length, 1);
  await done();
});

test('location by name resolves through Location, ambiguous/unknown are refused', async () => {
  const locs = paged([{ locationId: LOC, name: 'Downtown Grill', locationNumber: '101' }, { locationId: 'b' + LOC.slice(1), name: 'Downtown Bar', locationNumber: '102' }]);
  const { m, c, done } = await session((req, url) => (url.pathname.endsWith('/Location') ? locs(req, url) : { body: { value: [] } }));
  await c.call('r365_sales_checks', { start_date: '2026-11-01', end_date: '2026-11-01', location: '101' });
  assert.match(m.seen.at(-1).query.$filter, new RegExp(`location eq ${LOC}`));
  const amb = await c.call('r365_sales_checks', { start_date: '2026-11-01', end_date: '2026-11-01', location: 'downtown' });
  assert.match(c.text(amb), /ambiguous/);
  const none = await c.call('r365_sales_checks', { start_date: '2026-11-01', end_date: '2026-11-01', location: 'nowhere' });
  assert.match(c.text(none), /No R365 location matches/);
  await done();
});

test('sales_check_detail: three queries by salesId, normalized', async () => {
  const { m, c, done } = await session((req, url) => {
    if (url.pathname.endsWith('/SalesEmployee')) return { body: { value: Number(url.searchParams.get('$skip') || 0) ? [] : [{ salesId: SID, netSales: 5 }] } };
    if (url.pathname.endsWith('/SalesDetail')) return { body: { value: Number(url.searchParams.get('$skip') || 0) ? [] : [{ salesID: SID, menuitem: 'Burger', quantity: 1, amount: 5 }] } };
    return { body: { value: Number(url.searchParams.get('$skip') || 0) ? [] : [{ salesID: SID, name: 'Visa', paymenttype: 'Credit', amount: 5 }] } };
  });
  const out = JSON.parse(c.text(await c.call('r365_sales_check_detail', { sales_id: SID, date: '2026-11-03' })));
  assert.equal(out.found, true);
  assert.equal(out.items[0].menuItem, 'Burger');
  assert.equal(out.payments[0].paymentType, 'Credit');
  assert.match(m.seen[0].query.$filter, new RegExp(`salesId eq ${SID} and date ge 2026-11-03T00:00:00Z and date lt 2026-11-04T00:00:00Z`));
  assert.ok(m.seen.every((x) => x.query.$select === undefined));
  const bad = await c.call('r365_sales_check_detail', { sales_id: "x' or 1 eq 1" });
  assert.equal(bad.result.isError, true);
  await done();
});

test('gl_transactions: filter building, rowVersion ordering, maxRowVersion', async () => {
  const { m, c, done } = await session((req, url) => ({ body: { value: Number(url.searchParams.get('$skip') || 0) ? [] : [{ transactionId: 't1', rowVersion: 5, type: 'AP Invoice' }, { transactionId: 't2', rowVersion: 9 }] } }));
  const out = JSON.parse(c.text(await c.call('r365_gl_transactions', { start_date: '2026-11-01', end_date: '2026-11-30', type: "AP Inv'oice", min_row_version: 4 })));
  const q = m.seen[0].query;
  assert.equal(q.$filter, "date ge 2026-11-01T00:00:00Z and date lt 2026-12-01T00:00:00Z and type eq 'AP Inv''oice' and rowVersion gt 4");
  assert.equal(q.$orderby, 'rowVersion');
  assert.equal(out.maxRowVersion, 9);
  const none = await c.call('r365_gl_transactions', {});
  assert.equal(none.result.isError, true);
  await done();
});

test('odata_query: allowlist, $select rules, sales date cap', async () => {
  const { m, c, done } = await session();
  const err = async (args) => { const r = await c.call('r365_odata_query', args); assert.equal(r.result.isError, true, JSON.stringify(args)); return c.text(r); };
  assert.match(await err({ entity_set: 'Users' }), /not allowed/);
  assert.match(await err({ entity_set: '../Company' }), /not allowed/);
  assert.match(await err({ entity_set: 'SalesDetail', select: ['amount'], filter: 'date ge 2026-11-01T00:00:00Z and date lt 2026-11-02T00:00:00Z' }), /does not support \$select/);
  assert.match(await err({ entity_set: 'SalesPayment' }), /needs a \$filter with a date range/);
  assert.match(await err({ entity_set: 'SalesEmployee', filter: 'date ge 2026-01-01T00:00:00Z and date lt 2026-03-01T00:00:00Z' }), /31 days/);
  assert.match(await err({ entity_set: 'Location', select: ['nope'] }), /not a field/);
  assert.match(await err({ entity_set: 'Location', orderby: 'name; drop' }), /invalid/);
  assert.equal(m.seen.length, 0);
  const ok = await c.call('r365_odata_query', { entity_set: 'location', select: ['NAME', 'locationNumber'], orderby: 'name desc', top: 5 });
  assert.notEqual(ok.result.isError, true);
  assert.equal(m.seen[0].path, '/api/v2/views/Location');
  assert.equal(m.seen[0].query.$select, 'name,locationNumber');
  assert.equal(m.seen[0].query.$orderby, 'name desc');
  await c.call('r365_odata_query', { entity_set: 'SalesDetail', filter: `salesID eq ${SID}` });
  assert.equal(m.seen.at(-1).query.$select, undefined);
  const ordered = await c.call('r365_odata_query', { entity_set: 'SalesEmployee', filter: `salesId eq ${SID}`, orderby: 'date desc' });
  const body = JSON.parse(c.text(ordered));
  assert.equal(body.orderbyIgnoredByR365, true);
  assert.match(body.note, /ignores/);
  assert.equal(m.seen.at(-1).query.$orderby, undefined);
  await done();
});

test('describe_schema works offline and matches $metadata', async () => {
  const { m, c, done } = await session();
  const all = JSON.parse(c.text(await c.call('r365_describe_schema', {})));
  assert.equal(all.entitySets.length, 19);
  const one = JSON.parse(c.text(await c.call('r365_describe_schema', { entity_set: 'SalesEmployee' })));
  assert.equal(one.fields.netSales, 'Decimal');
  assert.ok(one.notes.some((n) => /31-day/.test(n)));
  assert.equal(m.seen.length, 0);
  await done();
});

test('no credentials -> clear isError result, no network, never crashes', async () => {
  const m = await mockR365();
  const c = startMcp({ R365_ODATA_BASE_URL: m.base });
  await c.rpc('initialize', { protocolVersion: '2025-06-18' });
  const r = await c.call('r365_list_locations', {});
  assert.equal(r.result.isError, true);
  assert.match(c.text(r), /R365_USERNAME.*Domain\\Username/);
  assert.equal(m.seen.length, 0);
  await c.close(); await m.close();
});

test('credentials file fallback works and password never appears in output or stderr', async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r365-'));
  const file = path.join(dir, 'credentials.json');
  fs.writeFileSync(file, JSON.stringify({ username: 'd\\u', password: 'sekret-pw-123' }), { mode: 0o600 });
  const m = await mockR365((req) => ({ status: 401, body: {} }));
  const c = startMcp({ R365_CREDENTIALS_FILE: file, R365_ODATA_BASE_URL: m.base });
  await c.rpc('initialize', { protocolVersion: '2025-06-18' });
  const r = await c.call('r365_list_locations', {});
  assert.equal(m.seen[0].auth, 'Basic ' + Buffer.from('d\\u:sekret-pw-123').toString('base64'));
  assert.doesNotMatch(JSON.stringify(r), /sekret-pw-123/);
  await c.close(); await m.close();
  assert.doesNotMatch(c.stderr(), /sekret-pw-123/);
  fs.rmSync(dir, { recursive: true });
});

