---
type: feature
scope: core-scan, core-catalogs, records
date: 2026-12-25
docs_target: docs/modules/core-scan.md#The pages
docs_published: 2026-12-27
---
Unfinished scans return to the inbox after their filing claim ages, and retrying a record creation resumes the same record. Spreadsheet entries stay in their named Records collection. Catalog imports save their rows, count and columns together.

## docs

Scan recovery keeps running after a workspace has had a clean round. Confirm reuses saved create requests and recovers interrupted filings by their scan source in the original list. Lists without source metadata ask the person to check before filing again. Catalog imports serialize changes to each catalog and use its current saved column mappings.
