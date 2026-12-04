'use strict';

const DAY_MS = 86400000;
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

// Parse a strict, real calendar date (YYYY-MM-DD) to a UTC midnight timestamp.
function parseDay(s, label = 'date') {
  const m = ISO_DAY.exec(String(s));
  if (!m) throw new UserError(`${label} must be YYYY-MM-DD, got ${JSON.stringify(s)}.`);
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const d = new Date(t);
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) {
    throw new UserError(`${label} ${JSON.stringify(s)} is not a real calendar date.`);
  }
  return t;
}

const fmtDay = (t) => new Date(t).toISOString().slice(0, 10);
const odataDate = (t) => `${fmtDay(t)}T00:00:00Z`;

class UserError extends Error {}

/**
 * Inclusive day range [startDate, endDate] -> half-open chunks [from, to) of at most chunkDays days.
 * Refuses ranges longer than maxTotalDays or inverted ranges.
 */
function splitRange(startDate, endDate, { chunkDays = 30, maxTotalDays = 92 } = {}) {
  const start = parseDay(startDate, 'start_date');
  const end = parseDay(endDate, 'end_date');
  if (end < start) throw new UserError('end_date is before start_date.');
  const totalDays = (end - start) / DAY_MS + 1;
  if (totalDays > maxTotalDays) {
    throw new UserError(
      `Range is ${totalDays} days; this tool allows at most ${maxTotalDays} days per call. Call it again with narrower ranges.`,
    );
  }
  const chunks = [];
  for (let from = start; from <= end; from += chunkDays * DAY_MS) {
    const to = Math.min(from + chunkDays * DAY_MS, end + DAY_MS);
    chunks.push({ from: odataDate(from), to: odataDate(to), days: (to - from) / DAY_MS });
  }
  return { totalDays, chunks };
}

module.exports = { parseDay, fmtDay, odataDate, splitRange, UserError, DAY_MS };
