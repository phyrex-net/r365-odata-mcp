# Changelog

All notable changes to this project are documented in this file.

## 0.1.0 - 2026-12-04

- Initial public release of the read-only Restaurant365 OData MCP server and Agent Plugin.
- Nine tools: schema, locations, sales checks and detail, GL transactions and detail, GL accounts, labor punches, and a generic allowlisted OData query.
- Pages with `$top`/`$skip` (R365 does not send `@odata.nextLink`), dedupes by id, and computes totals over every fetched row up to a 20,000-row safety ceiling.
- Optional `business_date_only` filter on sales checks for neighboring-day tickets.
- Zero runtime dependencies. Node 18+.
