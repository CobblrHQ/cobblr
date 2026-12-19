---
type: feature
scope: platform
date: 2026-12-17
docs_target: SELF_HOSTING.md#Where your users go with a question
docs_published: 2026-12-19
---

An assistant connected over MCP can now run a short read-only script that searches, joins and counts for it, so a question that took many tool calls takes one and only the answer comes back.

## docs

**Your assistant can answer a question that takes many lookups in one step.** When your own Claude is connected over MCP, it can write a short script that searches, joins and counts for it, and only the answer comes back, so a question like "which printer is each of this project's tasks on" is one step, not a dozen.

A script only reads. It cannot change, delete or start anything, and it sees only what the token it runs with can see, so a token that may only look can run one. A script that takes too long, uses too much memory or makes too many lookups is stopped, and the assistant is told which limit it reached. Writing changes from a script is not available yet.
