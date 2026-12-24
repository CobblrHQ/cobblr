---
type: feature
scope: core-ai
date: 2026-12-23
docs_target: docs/user-guide/ai.md#3.22 AI providers & the AI kill-switch (operator)
docs_hold: the container cannot be downloaded yet, its package is still private
---

Self-hosted Cobblr can use your own Claude subscription as its AI, through an optional extra container that is off unless you start it

## docs

## AI with your Claude subscription (self-hosted)

If you run Cobblr yourself and have a Claude plan, an optional extra container
can be the AI: the assistant, its tools and photo reading, with no API key.

1. Run `claude setup-token` and copy the token.
2. Add `CLAUDE_CODE_OAUTH_TOKEN=<the token>` and `COMPOSE_PROFILES=caddy,claude` to `.env`.
3. `docker compose pull && docker compose up -d`
4. Configuration, AI, add **Claude subscription (helper)** and press Test.

It is off unless you ask for it, only Cobblr can reach it, and Cobblr's own
containers never get the token. It is for your own instance and your own
subscription, never for a hosted service or for sharing one plan.
