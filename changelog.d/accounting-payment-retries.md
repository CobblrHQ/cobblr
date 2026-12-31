---
type: feature
scope: accounting
date: 2026-12-25
docs_target: docs/user-guide/accounting.md#The books
docs_published: 2026-12-31
---

Payment retries keep the original payment and its invoice matches. Sales payments and refunds use their own dated exchange rates. ACH runs keep the first downloaded instructions.

## docs

Keep the same request identifier and inputs when retrying a payment. Downloading an ACH run again returns its saved file; use a new run for replacement instructions.
