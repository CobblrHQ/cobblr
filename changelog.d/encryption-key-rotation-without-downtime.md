---
type: security
scope: platform
date: 2026-12-21
docs_target: none (documented directly in docs/operations/PRODUCTION_DEPLOY.md "Key rotation")
---
Self-hosters can replace the encryption key without stopping the server: keep the old one in TENANT_CREDS_PREVIOUS_KEYS, re-seal, and a status check says when the old key can be dropped. Vault documents, which rotation used to leave behind, are covered.
