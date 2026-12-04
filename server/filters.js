'use strict';
const { UserError, parseDay, odataDate, DAY_MS } = require('./dates');

const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function guid(v, label = 'id') {
  const s = String(v ?? '').trim().replace(/^\(|\)$/g, '');
  if (!GUID.test(s)) throw new UserError(`${label} must be a GUID like xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx.`);
  return s.toLowerCase();
}
const isGuid = (v) => GUID.test(String(v ?? '').trim());

// OData string literal: single quotes doubled.
const str = (v) => `'${String(v).replace(/'/g, "''")}'`;

const eq = (field, literal) => `${field} eq ${literal}`;
const and = (...parts) => parts.filter(Boolean).join(' and ');

// Half-open day window for a DateTimeOffset field, from inclusive YYYY-MM-DD days.
function dayWindow(field, startDate, endDate) {
  const s = parseDay(startDate, 'start_date');
  const e = parseDay(endDate, 'end_date');
  if (e < s) throw new UserError('end_date is before start_date.');
  return `${field} ge ${odataDate(s)} and ${field} lt ${odataDate(e + DAY_MS)}`;
}

// Raw $filter sanity check for the generic query tool: no control chars, bounded length.
function checkRawFilter(f) {
  if (typeof f !== 'string' || f.length > 2000 || /[\u0000-\u001f]/.test(f)) {
    throw new UserError('filter must be a string under 2000 characters with no control characters.');
  }
  return f;
}

// If a raw filter has `date ge X ... date lt|le Y` style bounds, return span in days; else null.
function filterSpanDays(filter, field = 'date') {
  const lo = new RegExp(`\\b${field}\\s+(?:ge|gt)\\s+(\\d{4}-\\d{2}-\\d{2})T[0-9:.]+Z`, 'i').exec(filter);
  const hi = new RegExp(`\\b${field}\\s+(?:le|lt)\\s+(\\d{4}-\\d{2}-\\d{2})T[0-9:.]+Z`, 'i').exec(filter);
  const eqm = new RegExp(`\\b${field}\\s+eq\\s+(\\d{4}-\\d{2}-\\d{2})T[0-9:.]+Z`, 'i').exec(filter);
  if (eqm) return 1;
  if (!lo || !hi) return null;
  return (parseDay(hi[1]) - parseDay(lo[1])) / DAY_MS;
}

module.exports = { guid, isGuid, str, eq, and, dayWindow, checkRawFilter, filterSpanDays };
