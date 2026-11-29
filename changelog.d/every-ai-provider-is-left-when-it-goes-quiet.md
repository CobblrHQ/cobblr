---
type: fix
scope: core-ai
date: 2026-11-29
---
Every hosted AI provider (Anthropic, OpenAI, OpenRouter and any OpenAI-compatible service, not only Google) now moves on to the next model when it takes a request and sends nothing for a minute, instead of waiting up to five minutes and saying it could not be reached. A model on your own network is never held to that minute: it still gets the full deadline, and you can give a slow machine longer with the connection's new "Longest wait for an answer" field.
