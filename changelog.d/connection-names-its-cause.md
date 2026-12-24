---
type: fix
scope: platform
date: 2026-12-23
---
**A connection that fails names the real reason.** Typing `localhost` for a printer, a Spoolman or an Ollama now says, as you type, that it means the container the app runs in, and shows the address that would work. A printer that refuses its API key is no longer called unreachable. A Spoolman is only connected once it has answered. An AI account with no credit left says so and links its billing page, instead of telling you to wait.
