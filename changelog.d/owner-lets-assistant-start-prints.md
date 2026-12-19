---
type: feature
scope: digifab
date: 2026-12-17
docs_target: docs/user-guide/ai.md#3.22 AI providers & the AI kill-switch (operator)
docs_published: 2026-12-19
---

You can let one connected assistant start a print on a Bambu printer when you tell it to, with a switch per assistant that is off until you turn it on.

## docs

**May start prints when I tell it to.** If you are the workspace's owner, the Connect an AI assistant page lists each assistant you have connected here (each API token, each connected app) with a switch of this name, off until you turn it on. Turn it on for one assistant and it may start a print on a Bambu printer when you tell it to: a file already on the printer's card, on a printer that is not busy, not held and not locked by Bambu, with the bed said to be empty. It cannot start anything else, and every other assistant stays as it was. Each time it starts one, the assistant sends the words it says you gave it; Cobblr keeps them in the activity log beside the file and the printer, shows them as what the assistant says you said, and sends you a notification. **Cobblr cannot check that the words are yours; it takes the assistant's word for it.** Turn the switch off and the very next call is refused. Only you, signed in yourself, can turn it on: an assistant cannot do it, whatever it is connected with.
