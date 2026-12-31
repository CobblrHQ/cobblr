---
type: feature
scope: ai
date: 2026-12-25
docs_target: docs/user-guide/ai.md#3.22 AI providers & the AI kill-switch (operator)
docs_published: 2026-12-31
---
**Your assistant can plan many changes at once, and you agree to them once.** When Claude or another assistant you connected needs to change several things, it can now write them all down as one plan first. Nothing changes until the plan is agreed to. You can leave lines out, and each change that was made can be undone by itself.

## docs

**A plan of changes from your assistant.** An assistant you connected can look things up with a short script, and the same script can ask for changes. Nothing is changed while it runs. The changes come back as a plan: one line each, under the steps the script went through. Each line says whether it was checked first. A line that cannot be done says why.

Tell your assistant to go ahead, or which lines to leave out. A line that needs another one is left out with it. Afterwards the assistant says what was done, what was not and why. Each change that was made can be undone by itself.

- A plan is good for one day and is used once.
- If somebody changed a record after the plan was made, that line stops and leaves the record as it is.
- Your assistant can do nothing with a plan that its token could not do one change at a time. Deleting a record still waits for your yes.
- Starting or stopping a machine, spending money and sending something out are never part of a plan. Those stay one action at a time, each with its own yes.
