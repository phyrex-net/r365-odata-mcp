'use strict';
const { splitRange, UserError } = require('./dates');
const F = require('./filters');
const S = require('./shapes');
const A = require('./aggregate');
const { SAFETY_CEILING, safetyCeiling } = require('./odata');

const dateProp = (d) => ({ type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: d });
const sampleProp = (def, max) => ({
  type: 'integer',
  minimum: 1,
  maximum: max,
  default: def,
  description: `Max rows to return in the sample (default ${def}, max ${max}). Totals and counts use every fetched row, up to ${SAFETY_CEILING}.`,
});

function limitOf(args, def, max, name = 'limit') {
  const raw = args[name] === undefined ? args.limit : args[name];
  if (raw === undefined) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new UserError(`${name} must be an integer from 1 to ${max}.`);
  return n;
}

function locLookup(locs) {
  return new Map(locs.map((l) => [l.locationId, l]));
}

function pagingNotes({ complete, hitCeiling, unstablePaging, duplicatesDropped }) {
  const notes = [];
  if (hitCeiling) notes.push(`Stopped at the safety ceiling of ${safetyCeiling()} rows; totals cover only the rows fetched. Narrow the date range or location and call again.`);
  else if (!complete) notes.push('Could not confirm that every matching row was fetched; totals may be incomplete.');
  if (unstablePaging) notes.push(`Paging order looked unstable; dropped ${duplicatesDropped} duplicate id(s) and may have missed rows. Totals are from unique ids only.`);
  else if (duplicatesDropped) notes.push(`Dropped ${duplicatesDropped} duplicate id(s) while paging.`);
  return notes;
}

async function fetchAll(ctx, entitySet, query, keyField) {
  const cap = safetyCeiling();
  return ctx.client.fetchRows(entitySet, query, { limit: cap, keyField, maxRequests: 25 });
}

// ---- location resolution (name / number / GUID -> locationId) --------------------------------
async function allLocations(ctx) {
  if (!ctx.state.locationCache || Date.now() - ctx.state.locationCache.at > 300000) {
    const r = await ctx.client.fetchRows('Location', {}, { limit: 2000, keyField: 'locationId' });
    ctx.state.locationCache = { at: Date.now(), rows: r.rows.map((x) => S.normalize('Location', x)), complete: r.complete };
  }
  return ctx.state.locationCache.rows;
}

async function resolveLocation(ctx, input) {
  if (input === undefined || input === null || input === '') return null;
  if (F.isGuid(input)) return F.guid(input, 'location');
  const q = String(input).trim().toLowerCase();
  const locs = await allLocations(ctx);
  let hits = locs.filter((l) => String(l.locationNumber).toLowerCase() === q || String(l.name).toLowerCase() === q);
  if (hits.length === 0) hits = locs.filter((l) => String(l.name).toLowerCase().includes(q));
  if (hits.length === 1) return hits[0].locationId;
  if (hits.length === 0) throw new UserError(`No R365 location matches ${JSON.stringify(input)}. Use r365_list_locations to see valid names, numbers, and ids.`);
  throw new UserError(
    `Location ${JSON.stringify(input)} is ambiguous (${hits.length} matches: ${hits.slice(0, 8).map((l) => `${l.locationNumber} ${l.name}`).join('; ')}). Use the locationNumber or locationId.`,
  );
}

// ---- tools -----------------------------------------------------------------------------------
const tools = [
  {
    name: 'r365_describe_schema',
    description:
      'List the R365 OData entity sets this plugin can query and their field names/types (from the published $metadata). No network call. Call this before r365_odata_query.',
    inputSchema: { type: 'object', properties: { entity_set: { type: 'string', description: 'Optional entity set name for its fields; omit to list all.' } }, additionalProperties: false },
    async handler(args) {
      if (args.entity_set) {
        const name = S.canonicalSet(args.entity_set);
        if (!name) throw new UserError(`Unknown entity set ${JSON.stringify(args.entity_set)}. Known: ${S.SET_NAMES.join(', ')}.`);
        const e = S.entitySets[name];
        return {
          entitySet: name,
          key: e.key,
          fields: Object.fromEntries(Object.entries(e.fields).map(([k, v]) => [k, v.type.replace('Edm.', '')])),
          notes: S.SALES_SETS.has(name) ? ['31-day max date range per request', '$select and $count are not supported', '$orderby is accepted but ignored by R365'] : [],
        };
      }
      return { odataVersion: '4.0', entitySets: S.SET_NAMES.map((n) => ({ name: n, key: S.entitySets[n].key, fieldCount: Object.keys(S.entitySets[n].fields).length })) };
    },
  },
  {
    name: 'r365_list_locations',
    description: 'List R365 locations (restaurants) with locationId (GUID), locationNumber, name, and legal entity. Use it to find the location filter for other tools.',
    inputSchema: {
      type: 'object',
      properties: { name_contains: { type: 'string', description: 'Case-insensitive substring match on name or locationNumber (applied locally).' }, limit: sampleProp(200, 2000) },
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const limit = limitOf(args, 200, 2000);
      let rows = await allLocations(ctx);
      if (args.name_contains) {
        const q = String(args.name_contains).toLowerCase();
        rows = rows.filter((l) => String(l.name).toLowerCase().includes(q) || String(l.locationNumber).toLowerCase().includes(q));
      }
      const complete = rows.length <= limit;
      return { count: rows.length, rowsFetched: rows.length, rowsReturned: Math.min(rows.length, limit), complete, truncated: !complete, locations: rows.slice(0, limit) };
    },
  },
  {
    name: 'r365_sales_checks',
    description:
      'Sales checks (ticket headers) from SalesEmployee for an inclusive day range. Pages through every matching row (up to a 20,000-row safety ceiling) and computes totals and a per-location breakdown over all fetched checks; `limit` only caps the sample of checks returned. ' +
      'R365 caps each sales request at 31 days, so ranges up to 92 days are split into 30-day requests; longer ranges are refused. ' +
      'Sales appear only after R365 polls the Daily Sales Summary (DSS). Voided checks are excluded from totals unless include_voids is true. Prefer netSales for totals: grossSales is sometimes 0 on delivery-platform tickets. ' +
      'R365 may return a few tickets whose date/receipt date falls on a neighboring day; set business_date_only to drop those from totals.',
    inputSchema: {
      type: 'object',
      properties: {
        start_date: dateProp('First business date, YYYY-MM-DD (inclusive).'),
        end_date: dateProp('Last business date, YYYY-MM-DD (inclusive).'),
        location: { type: 'string', description: 'Optional location GUID, locationNumber, or name. Omit for all locations you can see.' },
        include_voids: { type: 'boolean', default: false },
        business_date_only: { type: 'boolean', default: false, description: 'If true, keep only tickets whose receiptNumber date (or, if missing, the UTC date of `date`) falls in start_date..end_date.' },
        limit: sampleProp(50, 1000),
      },
      required: ['start_date', 'end_date'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const sample = limitOf(args, 50, 1000);
      const { totalDays, chunks } = splitRange(args.start_date, args.end_date);
      const loc = await resolveLocation(ctx, args.location);
      const locs = await allLocations(ctx);
      const checks = [];
      let complete = true;
      let hitCeiling = false;
      let unstablePaging = false;
      let duplicatesDropped = 0;
      let requests = 0;
      for (const c of chunks) {
        if (checks.length >= safetyCeiling()) {
          hitCeiling = true;
          complete = false;
          break;
        }
        const filter = F.and(loc && F.eq('location', loc), `date ge ${c.from} and date lt ${c.to}`);
        const r = await fetchAll(ctx, 'SalesEmployee', { filter }, 'salesId');
        requests += r.requests;
        duplicatesDropped += r.duplicatesDropped;
        if (r.unstablePaging) unstablePaging = true;
        checks.push(...r.rows.map((x) => S.normalize('SalesCheck', x)));
        if (!r.complete) {
          complete = false;
          if (r.hitCeiling) hitCeiling = true;
          break;
        }
      }
      const deduped = A.dedupeBy(checks, 'salesId');
      duplicatesDropped += deduped.dropped;
      let rows = deduped.rows;
      const neighborOutside = rows.filter((r) => !A.inInclusiveDayRange(A.businessDateFromCheck(r), args.start_date, args.end_date));
      if (args.business_date_only) rows = rows.filter((r) => A.inInclusiveDayRange(A.businessDateFromCheck(r), args.start_date, args.end_date));
      const counted = args.include_voids ? rows : rows.filter((c) => !c.void);
      const sampleRows = rows.slice(0, sample);
      const notes = [
        'Most recent days may be incomplete until R365 polls the Daily Sales Summary.',
        'Prefer netSales for totals; grossSales is sometimes 0 on delivery-platform tickets, so summed gross can be below net.',
        args.business_date_only
          ? `business_date_only excluded ${neighborOutside.length} ticket(s) whose receipt/UTC date falls outside ${args.start_date}..${args.end_date}.`
          : `R365 may include tickets whose date (and the mm/dd/yyyy in receiptNumber) falls on a neighboring day (${neighborOutside.length} of ${deduped.rows.length} in this result). Set business_date_only to exclude them.`,
        ...pagingNotes({ complete, hitCeiling, unstablePaging, duplicatesDropped }),
      ];
      return {
        range: { start_date: args.start_date, end_date: args.end_date, days: totalDays, requestChunks: chunks.length },
        location: loc,
        rowsFetched: rows.length,
        rowsReturned: sampleRows.length,
        count: rows.length,
        complete,
        truncated: !complete,
        hitCeiling,
        requests,
        duplicatesDropped,
        unstablePaging,
        businessDateOnly: !!args.business_date_only,
        neighborDateTickets: neighborOutside.length,
        voidsExcludedFromTotals: !args.include_voids,
        totals: {
          checks: counted.length,
          netSales: S.sum(counted, 'netSales'),
          grossSales: S.sum(counted, 'grossSales'),
          tax: S.sum(counted, 'tax'),
          tip: S.sum(counted, 'tip'),
          total: S.sum(counted, 'total'),
          guests: S.sum(counted, 'guests'),
        },
        byLocation: A.salesBreakdown(counted, locLookup(locs)),
        note: notes.filter(Boolean).join(' '),
        checks: sampleRows,
      };
    },
  },
  {
    name: 'r365_sales_check_detail',
    description:
      'One sales check: header (SalesEmployee), item lines (SalesDetail), and payments (SalesPayment) by salesId. Pass the check date (from r365_sales_checks) when you have it; R365 sales endpoints are built around date ranges.',
    inputSchema: {
      type: 'object',
      properties: { sales_id: { type: 'string', description: 'salesId GUID from r365_sales_checks.' }, date: dateProp('Optional check date YYYY-MM-DD to bound the query.') },
      required: ['sales_id'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const id = F.guid(args.sales_id, 'sales_id');
      const win = args.date ? splitRange(args.date, args.date).chunks[0] : null;
      const w = win ? ` and date ge ${win.from} and date lt ${win.to}` : '';
      const get = (set, idField, keyField) => fetchAll(ctx, set, { filter: `${idField} eq ${id}${w}` }, keyField);
      const [h, d, p] = [await get('SalesEmployee', 'salesId', 'salesId'), await get('SalesDetail', 'salesID', 'salesdetailID'), await get('SalesPayment', 'salesID', 'salespaymentId')];
      if (h.rows.length === 0 && d.rows.length === 0 && p.rows.length === 0) {
        return { found: false, salesId: id, note: 'No rows returned. The check may not exist, may be outside the date given, or R365 may not have polled its Daily Sales Summary yet.' };
      }
      const items = d.rows.map((x) => S.normalize('SalesItem', x));
      const payments = p.rows.map((x) => S.normalize('SalesPaymentLine', x));
      const complete = h.complete && d.complete && p.complete;
      return {
        found: true,
        check: h.rows[0] ? S.normalize('SalesCheck', h.rows[0]) : null,
        items,
        payments,
        rowsFetched: { header: h.rows.length, items: items.length, payments: payments.length },
        complete,
        truncated: !complete,
      };
    },
  },
  {
    name: 'r365_gl_transactions',
    description:
      'GL/accounting transaction headers (AP invoices, journal entries, deposits, etc.) from Transaction, by date range and/or rowVersion. Pages through every matching row (up to 20,000) and returns a sample; `limit` only caps the sample. Transactions are near real-time. Use min_row_version for incremental sync (results are ordered by rowVersion then). Use r365_gl_transaction_detail for lines.',
    inputSchema: {
      type: 'object',
      properties: {
        start_date: dateProp('Transaction date from, YYYY-MM-DD (inclusive).'),
        end_date: dateProp('Transaction date to, YYYY-MM-DD (inclusive).'),
        location: { type: 'string', description: 'Optional location GUID, locationNumber, or name.' },
        type: { type: 'string', description: 'Optional exact transaction type string as R365 returns it (e.g. from an earlier result).' },
        min_row_version: { type: 'integer', minimum: 0, description: 'Only rows with rowVersion greater than this.' },
        limit: sampleProp(50, 1000),
      },
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const sample = limitOf(args, 50, 1000);
      const hasRange = args.start_date || args.end_date;
      if (hasRange && !(args.start_date && args.end_date)) throw new UserError('Provide both start_date and end_date, or neither.');
      if (!hasRange && args.min_row_version === undefined) throw new UserError('Provide start_date and end_date, or min_row_version.');
      const loc = await resolveLocation(ctx, args.location);
      let rv;
      if (args.min_row_version !== undefined) {
        if (!Number.isInteger(Number(args.min_row_version)) || Number(args.min_row_version) < 0) throw new UserError('min_row_version must be a non-negative integer.');
        rv = `rowVersion gt ${Number(args.min_row_version)}`;
      }
      const filter = F.and(hasRange && F.dayWindow('date', args.start_date, args.end_date), loc && F.eq('locationId', loc), args.type && F.eq('type', F.str(args.type)), rv);
      const r = await fetchAll(ctx, 'Transaction', { filter, orderby: rv ? 'rowVersion' : 'date' }, 'transactionId');
      const rows = A.dedupeBy(r.rows.map((x) => S.normalize('GlTransaction', x)), 'transactionId').rows;
      const sampleRows = rows.slice(0, sample);
      const maxRv = rows.reduce((m, x) => (x.rowVersion > m ? x.rowVersion : m), -1);
      return {
        rowsFetched: rows.length,
        rowsReturned: sampleRows.length,
        count: rows.length,
        complete: r.complete,
        truncated: !r.complete,
        hitCeiling: r.hitCeiling,
        requests: r.requests,
        duplicatesDropped: r.duplicatesDropped,
        unstablePaging: r.unstablePaging,
        maxRowVersion: maxRv >= 0 ? maxRv : null,
        note: pagingNotes({ complete: r.complete, hitCeiling: r.hitCeiling, unstablePaging: r.unstablePaging, duplicatesDropped: r.duplicatesDropped }).join(' ') || undefined,
        transactions: sampleRows,
      };
    },
  },
  {
    name: 'r365_gl_transaction_detail',
    description: 'Debit/credit lines (TransactionDetail) for one GL transaction by transactionId.',
    inputSchema: { type: 'object', properties: { transaction_id: { type: 'string', description: 'transactionId GUID.' }, limit: sampleProp(500, 2000) }, required: ['transaction_id'], additionalProperties: false },
    async handler(args, ctx) {
      const sample = limitOf(args, 500, 2000);
      const id = F.guid(args.transaction_id, 'transaction_id');
      const r = await fetchAll(ctx, 'TransactionDetail', { filter: F.eq('transactionId', id) }, 'transactionDetailId');
      const lines = r.rows.map((x) => S.normalize('GlTransactionLine', x));
      const sampleRows = lines.slice(0, sample);
      return {
        transactionId: id,
        rowsFetched: lines.length,
        rowsReturned: sampleRows.length,
        count: lines.length,
        complete: r.complete,
        truncated: !r.complete,
        totals: { debit: S.sum(lines, 'debit'), credit: S.sum(lines, 'credit') },
        lines: sampleRows,
      };
    },
  },
  {
    name: 'r365_gl_accounts',
    description: 'The chart of accounts (GlAccount): account number, name, type, class, and location scope. Filter by exact account number, type, or location; name_contains is applied locally. Pages up to the 20,000-row ceiling; `limit` caps the sample.',
    inputSchema: {
      type: 'object',
      properties: {
        gl_account_number: { type: 'string' },
        gl_type: { type: 'string', description: 'Exact glType string as R365 returns it.' },
        location: { type: 'string', description: 'Optional location GUID, locationNumber, or name.' },
        name_contains: { type: 'string' },
        limit: sampleProp(200, 2000),
      },
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const sample = limitOf(args, 200, 2000);
      const loc = await resolveLocation(ctx, args.location);
      const filter = F.and(args.gl_account_number && F.eq('glAccountNumber', F.str(args.gl_account_number)), args.gl_type && F.eq('glType', F.str(args.gl_type)), loc && F.eq('locationId', loc));
      const r = await fetchAll(ctx, 'GlAccount', { filter }, 'glAccountId');
      let rows = r.rows.map((x) => S.normalize('GlAccount', x));
      if (args.name_contains) {
        const q = String(args.name_contains).toLowerCase();
        rows = rows.filter((a) => String(a.name).toLowerCase().includes(q));
      }
      const sampleRows = rows.slice(0, sample);
      return {
        rowsFetched: rows.length,
        rowsReturned: sampleRows.length,
        count: rows.length,
        complete: r.complete,
        truncated: !r.complete,
        accounts: sampleRows,
      };
    },
  },
  {
    name: 'r365_labor_punches',
    description:
      'Labor punches (LaborDetail) by worked date range. Pages through every matching punch (up to 20,000) and computes total hours plus per-location and per-job totals over all fetched rows; `limit` only caps the sample. Labor appears only after R365 polls the Daily Sales Summary (DSS).',
    inputSchema: {
      type: 'object',
      properties: {
        start_date: dateProp('First worked date YYYY-MM-DD (inclusive).'),
        end_date: dateProp('Last worked date YYYY-MM-DD (inclusive).'),
        location: { type: 'string', description: 'Optional location GUID, locationNumber, or name.' },
        limit: sampleProp(50, 1000),
      },
      required: ['start_date', 'end_date'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const sample = limitOf(args, 50, 1000);
      const loc = await resolveLocation(ctx, args.location);
      const filter = F.and(F.dayWindow('dateWorked', args.start_date, args.end_date), loc && F.eq('location_ID', loc));
      const r = await fetchAll(ctx, 'LaborDetail', { filter, orderby: 'dateWorked' }, 'laborId');
      const rows = A.dedupeBy(r.rows.map((x) => S.normalize('LaborPunch', x)), 'laborId').rows;
      const sampleRows = rows.slice(0, sample);
      return {
        rowsFetched: rows.length,
        rowsReturned: sampleRows.length,
        count: rows.length,
        complete: r.complete,
        truncated: !r.complete,
        hitCeiling: r.hitCeiling,
        requests: r.requests,
        duplicatesDropped: r.duplicatesDropped,
        unstablePaging: r.unstablePaging,
        totals: { punches: rows.length, hours: S.sum(rows, 'hours'), total: S.sum(rows, 'total') },
        byLocation: A.laborByLocation(rows),
        byJob: A.laborByJob(rows),
        note: [
          'Labor appears after the Daily Sales Summary is polled.',
          ...pagingNotes({ complete: r.complete, hitCeiling: r.hitCeiling, unstablePaging: r.unstablePaging, duplicatesDropped: r.duplicatesDropped }),
        ].filter(Boolean).join(' '),
        punches: sampleRows,
      };
    },
  },
  {
    name: 'r365_odata_query',
    description:
      'Generic read-only OData GET against one allowlisted R365 entity set (see r365_describe_schema). Supports $filter, $orderby, $select, $top, $skip. ' +
      'SalesEmployee/SalesDetail/SalesPayment: no $select, $orderby is accepted but ignored by R365, and the $filter must bound a date range of at most 31 days (or filter by a single salesId). ' +
      'By default only `top` rows are fetched. Set fetch_all=true to page through every matching row (up to 20,000); totals/count use the full fetch and `top` caps the sample.',
    inputSchema: {
      type: 'object',
      properties: {
        entity_set: { type: 'string', description: `One of: ${S.SET_NAMES.join(', ')}` },
        filter: { type: 'string', description: "OData $filter, e.g. \"locationId eq <guid> and date ge 2026-11-01T00:00:00Z and date lt 2026-11-08T00:00:00Z\"" },
        orderby: { type: 'string', description: 'e.g. "date desc". Ignored by R365 on sales entity sets.' },
        select: { type: 'array', items: { type: 'string' }, description: 'Field names (not for sales entity sets).' },
        top: sampleProp(100, 1000),
        skip: { type: 'integer', minimum: 0 },
        fetch_all: { type: 'boolean', default: false, description: `If true, page through all matching rows up to ${SAFETY_CEILING}; top only caps the returned sample.` },
      },
      required: ['entity_set'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const set = S.canonicalSet(args.entity_set);
      if (!set) throw new UserError(`entity_set ${JSON.stringify(args.entity_set)} is not allowed. Allowed: ${S.SET_NAMES.join(', ')}.`);
      const sales = S.SALES_SETS.has(set);
      if (sales && args.select) throw new UserError(`${set} does not support $select. Omit select.`);
      let select;
      if (args.select) {
        select = args.select.map((f) => {
          const c = S.canonicalField(set, f);
          if (!c) throw new UserError(`${JSON.stringify(f)} is not a field of ${set}. See r365_describe_schema.`);
          return c;
        }).join(',');
      }
      let orderby;
      if (args.orderby) {
        orderby = String(args.orderby).split(',').map((t) => {
          const m = /^\s*([A-Za-z0-9_]+)(?:\s+(asc|desc))?\s*$/i.exec(t);
          const c = m && S.canonicalField(set, m[1]);
          if (!c) throw new UserError(`orderby ${JSON.stringify(t.trim())} is invalid for ${set}.`);
          return m[2] ? `${c} ${m[2].toLowerCase()}` : c;
        }).join(',');
      }
      const filter = args.filter ? F.checkRawFilter(args.filter) : undefined;
      if (sales) {
        const idOnly = filter && /\bsalesid\s+eq\b/i.test(filter);
        if (!idOnly) {
          const span = filter ? F.filterSpanDays(filter) : null;
          if (span === null) throw new UserError(`${set} needs a $filter with a date range, for example "date ge 2026-11-01T00:00:00Z and date lt 2026-11-08T00:00:00Z" (max 31 days), or a salesId eq filter.`);
          if (span > 31) throw new UserError(`Date range is ${span} days; R365 limits ${set} to 31 days per request.`);
        }
      }
      const sample = limitOf({ limit: args.top }, 100, 1000, 'top');
      if (args.skip !== undefined && (!Number.isInteger(args.skip) || args.skip < 0)) throw new UserError('skip must be a non-negative integer.');
      const keyField = (S.entitySets[set].key && S.entitySets[set].key[0]) || undefined;
      const r = await ctx.client.fetchRows(
        set,
        { filter, orderby: sales ? undefined : orderby, select, skip: args.skip || 0 },
        { limit: args.fetch_all ? safetyCeiling() : sample, keyField, maxRequests: args.fetch_all ? 25 : 5 },
      );
      const fetched = r.rows;
      const sampleRows = fetched.slice(0, sample);
      const result = {
        entitySet: set,
        rowsFetched: fetched.length,
        rowsReturned: sampleRows.length,
        count: fetched.length,
        complete: r.complete,
        truncated: !r.complete,
        hitCeiling: r.hitCeiling,
        requests: r.requests,
        duplicatesDropped: r.duplicatesDropped,
        unstablePaging: r.unstablePaging,
        rows: sampleRows,
      };
      if (sales && args.orderby) {
        result.orderbyIgnoredByR365 = true;
        result.note = `${set} accepts $orderby but R365 ignores it (live-confirmed). Results are in R365's default order. $orderby works on non-sales sets such as Transaction.`;
      }
      const extra = pagingNotes({ complete: r.complete, hitCeiling: r.hitCeiling, unstablePaging: r.unstablePaging, duplicatesDropped: r.duplicatesDropped });
      if (extra.length) result.note = [result.note, ...extra].filter(Boolean).join(' ');
      return result;
    },
  },
];

module.exports = { tools, resolveLocation };
