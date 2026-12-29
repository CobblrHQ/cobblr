---
type: feature
scope: activity
date: 2026-12-24
docs_target: docs/user-guide/activity.md#4.6 Audit log (`/activity`)
docs_published: 2026-12-26
---
**See what your assistant's script really did.** When Claude or another assistant you connected answers with a script, Cobblr now lists its steps and, under each, every read that ran and whether it worked. You see it in the assistant's answer and in Activity, where the details open each step. What it searched for stays out of Activity.

## docs

**What an assistant's script did.** An assistant you connected can answer a longer question with a short script that reads several things at once. Activity shows each one as "had an assistant read with a script", with how many reads it made. Open **details** to see its steps, and under each step the reads that really ran, marked done or failed.

A step's title is the assistant's own words for what it was about to do. It carries no mark of its own, because only the reads under it are something Cobblr did. Twenty reads alike are one line with a count.

A script never changes a record or starts a machine itself. Changes it asks for are a plan, and each one appears in Activity once it is made. Activity does not say what was searched for or what came back.
