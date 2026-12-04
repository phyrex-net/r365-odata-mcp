'use strict';
const { UserError } = require('./dates');

const DEFAULT_BASE = 'https://odata.restaurant365.net/api/v2/views/';
const PAGE_SIZE = 1000; // live-confirmed: $top=1000/2000/5000 all return that many; no @odata.nextLink
const SAFETY_CEILING = 20000;
function safetyCeiling(env = process.env) {
  const n = Number(env.R365_SAFETY_CEILING);
  return Number.isInteger(n) && n > 0 ? n : SAFETY_CEILING;
}

const MAX_REQUESTS_PER_CALL = 40;
const MAX_RETRY_AFTER_S = 60;
const DEFAULT_PAGE_DELAY_MS = 200;

class R365Error extends Error {
  constructor(message, { status, kind } = {}) {
    super(message);
    this.status = status;
    this.kind = kind;
  }
}

// Credentials are only ever sent to the R365 OData host (or loopback, for tests).
function resolveBase(env = process.env) {
  const override = env.R365_ODATA_BASE_URL;
  if (!override) return DEFAULT_BASE;
  const u = new URL(override);
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  if (!(u.origin === new URL(DEFAULT_BASE).origin || (loopback && u.protocol === 'http:'))) {
    throw new Error('R365_ODATA_BASE_URL may only point at odata.restaurant365.net or a loopback test server.');
  }
  return override.endsWith('/') ? override : override + '/';
}

const enc = (v) => encodeURIComponent(v);

function buildQuery(params) {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${enc(v)}`)
    .join('&');
}

class R365Client {
  constructor({ credentials, env = process.env, fetchImpl = globalThis.fetch, sleepImpl, timeoutMs = 30000 } = {}) {
    this.credentials = credentials;
    this.base = resolveBase(env);
    this.fetch = fetchImpl;
    this.sleep = sleepImpl || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timeoutMs = timeoutMs;
    this.requestCount = 0;
    const d = env.R365_PAGE_DELAY_MS;
    this.pageDelayMs = d === undefined || d === '' ? DEFAULT_PAGE_DELAY_MS : Math.max(0, Number(d) || 0);
  }

  authHeader() {
    const { username, password } = this.credentials;
    return 'Basic ' + Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
  }

  sameOrigin(url) {
    return new URL(url).origin === new URL(this.base).origin;
  }

  async getJson(url, { retried = false } = {}) {
    if (!this.credentials || this.credentials.error) {
      throw new UserError(this.credentials?.error || 'R365 credentials are not configured.');
    }
    if (!this.sameOrigin(url)) throw new R365Error('Refusing to send credentials to a different origin.', { kind: 'origin' });
    this.requestCount++;
    let res;
    try {
      res = await this.fetch(url, {
        method: 'GET',
        headers: { Authorization: this.authHeader(), Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new R365Error(`Network error talking to R365: ${e.cause?.code || e.name || 'error'} ${e.message}`.trim(), { kind: 'network' });
    }
    const text = await res.text();
    if (res.status === 429) {
      const ra = Math.min(Math.max(Number(res.headers.get('retry-after')) || 1, 0), MAX_RETRY_AFTER_S);
      if (!retried) {
        await this.sleep(ra * 1000);
        return this.getJson(url, { retried: true });
      }
      throw new R365Error(
        `R365 rate limit exceeded (750 requests per 15 seconds, shared by every integration on this R365 instance). Retried once after ${ra}s and was still limited. Wait and try again.`,
        { status: 429, kind: 'rate_limit' },
      );
    }
    if (res.status === 401 || res.status === 403) {
      const nobackslash = !String(this.credentials.username).includes('\\');
      throw new R365Error(
        `R365 rejected the credentials (HTTP ${res.status}). Check that: (1) the username is in the form Domain\\Username (for example mycompany\\apiuser)` +
          (nobackslash ? ' - the configured username has no backslash, which is the most common cause' : '') +
          '; (2) the password is correct; (3) the user has the Accounting Clerk or Full Access role in R365. ' +
          'Per-user logins only see that user\'s Location Access; a dedicated connector user sees all locations.',
        { status: res.status, kind: 'auth' },
      );
    }
    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = null;
    }
    if (!res.ok) {
      const looksHtml = /^\s*</.test(text);
      const msg = json?.error?.message || json?.Message || (looksHtml ? null : text.slice(0, 300)) || res.statusText || 'no details';
      const hint = res.status >= 500 ? ' (R365 service problem, not your query; try again shortly)' : '';
      throw new R365Error(`R365 returned HTTP ${res.status}: ${msg}${hint}`, { status: res.status, kind: res.status >= 500 ? 'server' : 'http' });
    }
    if (json === null) throw new R365Error('R365 returned a non-JSON response.', { status: res.status, kind: 'parse' });
    return json;
  }

  url(entitySet, params) {
    const q = buildQuery(params);
    return `${this.base}${entitySet}${q ? '?' + q : ''}`;
  }

  /**
   * Fetch up to `limit` unique rows. Follows same-origin @odata.nextLink when present;
   * otherwise pages with $top/$skip until a short or empty page. Dedupes by `keyField`
   * when given (sales $orderby is ignored by R365, so skip can theoretically overlap).
   * Never sends $select unless provided (sales endpoints reject it).
   */
  async fetchRows(entitySet, { filter, orderby, select, skip = 0 } = {}, opts = {}) {
    const limit = opts.limit ?? 100;
    const pageSize = opts.pageSize || PAGE_SIZE;
    const delayMs = opts.delayMs != null ? opts.delayMs : this.pageDelayMs;
    const keyField = opts.keyField;
    const maxRequests = opts.maxRequests || MAX_REQUESTS_PER_CALL;
    const rows = [];
    const seen = new Set();
    let duplicatesDropped = 0;
    let unstablePaging = false;
    let nextUrl = null;
    let offset = skip;
    let requests = 0;
    let linkMode = false;
    let hitCeiling = false;
    let stoppedOnAllDupes = false;

    for (;;) {
      if (rows.length >= limit) {
        hitCeiling = true;
        break;
      }
      if (requests >= maxRequests) {
        hitCeiling = true;
        break;
      }
      if (requests > 0 && delayMs > 0) await this.sleep(delayMs);
      // Always request a full page so a short reply means the end (a smaller $top would be ambiguous if the server caps pages).
      const top = pageSize;
      const url = nextUrl || this.url(entitySet, { $filter: filter, $orderby: orderby, $select: select, $top: top, $skip: offset || undefined });
      requests++;
      const json = await this.getJson(url);
      const page = Array.isArray(json.value) ? json.value : [];
      if (page.length === 0) break;

      let newOnPage = 0;
      for (const row of page) {
        if (keyField) {
          const k = row[keyField];
          if (k != null && k !== '') {
            const s = String(k);
            if (seen.has(s)) {
              duplicatesDropped++;
              continue;
            }
            seen.add(s);
          }
        }
        if (rows.length >= limit) {
          hitCeiling = true;
          break;
        }
        rows.push(row);
        newOnPage++;
      }
      if (keyField && page.length > 0 && newOnPage < page.length) unstablePaging = true;
      if (keyField && page.length > 0 && newOnPage === 0) {
        stoppedOnAllDupes = true;
        break;
      }
      offset += page.length;

      if (hitCeiling) break;

      nextUrl = json['@odata.nextLink'] || null;
      if (nextUrl) {
        linkMode = true;
        continue;
      }
      if (linkMode) break; // was paging by nextLink; a page without one is the last
      if (page.length < top) break; // short page, no nextLink: end of results
    }

    const complete = !hitCeiling && !stoppedOnAllDupes;
    return {
      rows,
      complete,
      truncated: !complete,
      incomplete: !complete,
      hitCeiling,
      requests,
      duplicatesDropped,
      unstablePaging,
    };
  }
}

module.exports = { R365Client, R365Error, DEFAULT_BASE, PAGE_SIZE, SAFETY_CEILING, safetyCeiling, MAX_REQUESTS_PER_CALL, DEFAULT_PAGE_DELAY_MS, resolveBase, buildQuery };
