---
type: fix
scope: digifab
date: 2026-12-21
---

**A printer that does not answer is no longer treated as free.** A print that was sent with no reply keeps its bed marked as printing until you choose "It is printing" or "It did not start".

- A print started at the printer itself now ends on any brand and marks its bed as needing clearing.
- A bed stuck on printing has a button to clear it. It works when the printer itself reads as finished.
- Move and heat commands wait for an idle printer.
- Uploads get their full 120 seconds.
- A pause that fails is tried again, and the alert names the failure.
