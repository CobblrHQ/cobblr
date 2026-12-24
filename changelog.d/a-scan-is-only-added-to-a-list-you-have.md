---
type: fix
scope: core-scan
date: 2026-12-23
---

A scan is only offered a list your workspace has. Some scans offered to add to a list from an app that was never turned on, such as Components, and adding them failed. Those scans now go to a list you have, or offer to turn the app on, and scans already waiting correct themselves after the update. When adding a scan fails, its card says why
