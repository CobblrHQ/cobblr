---
type: feature
scope: builds
date: 2026-12-25
docs_target: docs/user-guide/builds.md#3.25 Builds (light bill-of-materials)
docs_published: 2026-12-31
---
Estimates kept the floor's actual work under the right step, and operators could finish started work while its order was held.

## docs

Released jobs keep the source step's reference through splits and rework. Older
jobs recover it when read. Template steps and their logs do not inflate actuals.
An order hold refuses Release and Start, with its reason and a link on the job,
floor and station. Work already started can still be stopped and reported.
Zero markup says **Sold at cost** beside **Quote it**. Hold histories without
an old subject still end with a complete sentence.
