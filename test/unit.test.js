'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { splitRange, parseDay, UserError } = require('../server/dates');
const F = require('../server/filters');
const S = require('../server/shapes');
const meta = require('../server/metadata.json');

test('splitRange: single day is one half-open chunk', () => {
  const r = splitRange('2026-11-01', '2026-11-01');
  assert.deepEqual(r.chunks, [{ from: '2026-11-01T00:00:00Z', to: '2026-11-02T00:00:00Z', days: 1 }]);
});

test('splitRange: 31 inclusive days -> chunks never exceed 30 days and tile the range exactly', () => {
  const r = splitRange('2026-10-01', '2026-10-31');
  assert.equal(r.totalDays, 31);
  assert.deepEqual(r.chunks.map((c) => c.days), [30, 1]);
  assert.equal(r.chunks[0].to, r.chunks[1].from);
  assert.equal(r.chunks.at(-1).to, '2026-11-01T00:00:00Z');
});

test('splitRange: 92 days ok, 93 refused; all chunks <= 30 days', () => {
  const ok = splitRange('2026-01-01', '2026-04-02');
  assert.equal(ok.totalDays, 92);
  assert.ok(ok.chunks.every((c) => c.days <= 30));
  assert.equal(ok.chunks.reduce((a, c) => a + c.days, 0), 92);
  assert.throws(() => splitRange('2026-01-01', '2026-04-03'), /at most 92 days/);
});

test('splitRange: inverted and malformed input rejected', () => {
  assert.throws(() => splitRange('2026-02-02', '2026-02-01'), UserError);
  assert.throws(() => parseDay('2026-02-30'), /not a real calendar date/);
  assert.throws(() => parseDay('11/01/2026'), /YYYY-MM-DD/);
});

test('splitRange: leap day and month/year boundaries', () => {
  const r = splitRange('2028-02-28', '2028-03-01');
  assert.equal(r.totalDays, 3);
  assert.equal(r.chunks[0].to, '2028-03-02T00:00:00Z');
});

test('filters: dayWindow is inclusive start, exclusive day after end', () => {
  assert.equal(F.dayWindow('date', '2026-11-01', '2026-11-07'), 'date ge 2026-11-01T00:00:00Z and date lt 2026-11-08T00:00:00Z');
});

test('filters: string literals double quotes (no injection)', () => {
  assert.equal(F.str("O'Brien' or 1 eq 1"), "'O''Brien'' or 1 eq 1'");
});

test('filters: guid validation lowercases and strips parens, rejects junk', () => {
  assert.equal(F.guid('(A46E44DC-5C80-481A-8151-0D76BC3FEFE6)'), 'a46e44dc-5c80-481a-8151-0d76bc3fefe6');
  assert.throws(() => F.guid("x' or 1 eq 1"), UserError);
});

test('filters: and() skips empties', () => {
  assert.equal(F.and('a eq 1', '', undefined, null, 'b eq 2'), 'a eq 1 and b eq 2');
});

test('filters: filterSpanDays reads bounded date windows', () => {
  assert.equal(F.filterSpanDays('location eq x and date ge 2026-11-01T00:00:00Z and date lt 2026-12-02T00:00:00Z'), 31);
  assert.equal(F.filterSpanDays('date ge 2026-01-01T00:00:00Z and date le 2026-12-01T00:00:00Z'), 334);
  assert.equal(F.filterSpanDays('date eq 2026-11-01T00:00:00Z'), 1);
  assert.equal(F.filterSpanDays('void eq false'), null);
});

test('metadata: 19 entity sets, includes every set from the service root', () => {
  assert.equal(S.SET_NAMES.length, 19);
  for (const n of ['Company', 'GlAccount', 'Item', 'Location', 'Transaction', 'TransactionDetail', 'Employee', 'JobTitle', 'LaborDetail', 'PosEmployee', 'SalesDetail', 'SalesEmployee', 'SalesPayment', 'EntityDeleted', 'PayrollSummary', 'EmployeeLite', 'EmployeeLiteDto', 'MenuItemCategory', 'SalesEmployeeTax']) {
    assert.ok(meta.entitySets[n], n);
  }
  assert.equal(S.canonicalSet('salesemployee'), 'SalesEmployee');
  assert.equal(S.canonicalSet('Users'), null);
});

test('shapes: every source field used by every normalizer exists in $metadata', () => {
  for (const [shape, [set, map]] of Object.entries(S.MAPS)) {
    for (const [to, from] of Object.entries(map)) {
      assert.ok(meta.entitySets[set].fields[from], `${shape}.${to} -> ${set}.${from} is not in $metadata`);
    }
  }
});

test('shapes: normalize fills missing fields with null and drops extras', () => {
  const o = S.normalize('SalesCheck', { salesId: 'a', netSales: 10, location: 'L', junk: 1 });
  assert.equal(o.salesId, 'a');
  assert.equal(o.locationId, 'L');
  assert.equal(o.tip, null);
  assert.equal(o.junk, undefined);
});

test('shapes: sum rounds to cents', () => {
  assert.equal(S.sum([{ a: 0.1 }, { a: 0.2 }], 'a'), 0.3);
});

const A = require('../server/aggregate');

test('businessDateFromCheck reads trailing receipt date and falls back to UTC date', () => {
  assert.equal(A.businessDateFromCheck({ receiptNumber: 'abc - 1001 - 12/02/2026', date: '2026-12-03T00:02:55Z' }), '2026-12-02');
  assert.equal(A.businessDateFromCheck({ receiptNumber: 'x - 1/5/2026' }), '2026-01-05');
  assert.equal(A.businessDateFromCheck({ date: '2026-11-30T17:48:51Z' }), '2026-11-30');
  assert.equal(A.businessDateFromCheck({}), null);
  assert.equal(A.inInclusiveDayRange('2026-12-02', '2026-12-02', '2026-12-02'), true);
  assert.equal(A.inInclusiveDayRange('2026-12-03', '2026-12-02', '2026-12-02'), false);
});

test('dedupeBy keeps first occurrence and counts drops', () => {
  const r = A.dedupeBy([{ salesId: 'a' }, { salesId: 'b' }, { salesId: 'a' }, { salesId: 'c' }], 'salesId');
  assert.deepEqual(r.rows.map((x) => x.salesId), ['a', 'b', 'c']);
  assert.equal(r.dropped, 1);
});

test('salesBreakdown and labor totals group correctly', () => {
  const loc = new Map([['L1', { locationNumber: '1001', name: 'Aub' }]]);
  const sales = A.salesBreakdown([
    { locationId: 'L1', netSales: 10, grossSales: 10, tax: 1, tip: 0, total: 11, guests: 1 },
    { locationId: 'L1', netSales: 5.55, grossSales: 5.55, tax: 0.4, tip: 0, total: 5.95, guests: 2 },
    { locationId: 'L2', netSales: 20, grossSales: 20, tax: 1, tip: 1, total: 22, guests: 3 },
  ], loc);
  assert.equal(sales[0].locationId, 'L2');
  assert.equal(sales[0].netSales, 20);
  assert.equal(sales[1].locationName, 'Aub');
  assert.equal(sales[1].netSales, 15.55);
  assert.equal(sales[1].checks, 2);
  const labor = A.laborByLocation([
    { locationId: 'A', locationName: 'Store A', hours: 3.45, total: 10 },
    { locationId: 'A', locationName: 'Store A', hours: 1.05, total: 4 },
  ]);
  assert.equal(labor[0].punches, 2);
  assert.equal(labor[0].hours, 4.5);
  const jobs = A.laborByJob([
    { jobTitle: 'FOH', hours: 1, total: 1 },
    { jobTitle: 'BOH', hours: 2, total: 2 },
    { jobTitle: 'FOH', hours: 0.5, total: 1 },
  ]);
  assert.equal(jobs[0].jobTitle, 'BOH');
  assert.equal(jobs[1].hours, 1.5);
});
