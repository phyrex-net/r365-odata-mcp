'use strict';
const { sum } = require('./shapes');

function dedupeBy(rows, key) {
  const seen = new Set();
  const out = [];
  let dropped = 0;
  for (const r of rows) {
    const k = r[key];
    if (k == null || k === '') {
      out.push(r);
      continue;
    }
    const s = String(k);
    if (seen.has(s)) {
      dropped++;
      continue;
    }
    seen.add(s);
    out.push(r);
  }
  return { rows: out, dropped };
}

// POS receiptNumber often ends with " - <locationNumber> - M/D/YYYY". Fall back to the UTC calendar date of `date`.
function businessDateFromCheck(row) {
  const rec = String(row.receiptNumber || '');
  const m = /(\d{1,2})\/(\d{1,2})\/(\d{4})\s*$/.exec(rec);
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  if (row.date && /^\d{4}-\d{2}-\d{2}/.test(String(row.date))) return String(row.date).slice(0, 10);
  return null;
}

const inInclusiveDayRange = (day, start, end) => !!day && day >= start && day <= end;

function groupBy(rows, keyFn) {
  const map = new Map();
  for (const r of rows) {
    const raw = keyFn(r);
    const k = raw == null || raw === '' ? '(unknown)' : String(raw);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return map;
}

function salesBreakdown(rows, locLookup = new Map()) {
  return [...groupBy(rows, (r) => r.locationId).entries()]
    .map(([id, rs]) => {
      const loc = locLookup.get(id) || {};
      return {
        locationId: id === '(unknown)' ? null : id,
        locationNumber: loc.locationNumber || null,
        locationName: loc.name || null,
        checks: rs.length,
        netSales: sum(rs, 'netSales'),
        grossSales: sum(rs, 'grossSales'),
        tax: sum(rs, 'tax'),
        tip: sum(rs, 'tip'),
        total: sum(rs, 'total'),
        guests: sum(rs, 'guests'),
      };
    })
    .sort((a, b) => b.netSales - a.netSales || String(a.locationNumber || '').localeCompare(String(b.locationNumber || '')));
}

function laborByLocation(rows) {
  return [...groupBy(rows, (r) => r.locationId || r.locationName).entries()]
    .map(([, rs]) => ({
      locationId: rs[0].locationId || null,
      locationName: rs[0].locationName || null,
      punches: rs.length,
      hours: sum(rs, 'hours'),
      total: sum(rs, 'total'),
    }))
    .sort((a, b) => b.hours - a.hours || String(a.locationName || '').localeCompare(String(b.locationName || '')));
}

function laborByJob(rows) {
  return [...groupBy(rows, (r) => r.jobTitle).entries()]
    .map(([job, rs]) => ({
      jobTitle: job === '(unknown)' ? null : job,
      punches: rs.length,
      hours: sum(rs, 'hours'),
      total: sum(rs, 'total'),
    }))
    .sort((a, b) => b.hours - a.hours || String(a.jobTitle || '').localeCompare(String(b.jobTitle || '')));
}

module.exports = { dedupeBy, businessDateFromCheck, inInclusiveDayRange, groupBy, salesBreakdown, laborByLocation, laborByJob };
