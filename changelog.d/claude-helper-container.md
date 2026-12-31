---
type: feature
scope: core-ai
date: 2026-12-23
docs_target: docs/user-guide/ai.md#3.22 AI providers & the AI kill-switch (operator)
docs_published: 2026-12-31
---

Self-hosted Cobblr can use your own Claude subscription as its AI, through an optional extra container that is off unless you start it

## docs

## AI with your Claude subscription (self-hosted)

If you run Cobblr yourself and have a Claude plan, an optional extra container
can be the AI: the assistant, its tools and photo reading, with no API key.

1. On a computer with Claude Code installed, run `claude setup-token` and copy the token. It lasts one year.
2. Add `CLAUDE_CODE_OAUTH_TOKEN=<the token>` to `.env`, and add `claude` to the `COMPOSE_PROFILES` line, for example `COMPOSE_PROFILES=caddy,claude`. Keep the profiles you already have.
3. Run `docker compose pull && docker compose up -d`. If your `docker-compose.yml` has no `claude-helper` service, download the current one first.
4. Configuration, AI, add **Claude subscription (helper)** and press Test.

On its first start the helper downloads Claude Code from Anthropic, so for the first few minutes Test says it is still downloading.
It is off unless you ask for it, only Cobblr can reach it, and Cobblr's own
containers never get the token. It is for your own instance and your own
subscription, never for a hosted service or for sharing one plan.
