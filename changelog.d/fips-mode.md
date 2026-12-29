---
type: feature
scope: platform
date: 2026-12-21
docs_target: none (operator documentation is docs/operations/FIPS.md)
ui: none (a server setting)
---
Self-hosters can turn on FIPS mode, which runs the server with OpenSSL's FIPS provider and approved algorithms only, and refuses to start when the provider is missing. It is off unless set.
