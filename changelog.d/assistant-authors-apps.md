---
type: feature
scope: apps
date: 2026-12-17
docs_target: docs/user-guide/apps.md#3.15 Apps (`core-apps`, stock)
docs_published: 2026-12-21
---

Your AI assistant can build, check, change and remove apps for you; custom code it writes waits for the owner to allow it, and a block whose view is gone says so.

## docs

## Apps

Ask your AI assistant to build an app for you. It builds, checks and changes the app itself, with an Undo for what it built or changed. Removing an app always waits for your confirm.

A view or stat block must point at a shared saved view that exists, and if a view is later deleted the block says "This block's view is gone" instead of showing nothing.

Custom code an assistant wrote runs only for you, the owner, until you tap **Allow for everyone** on the app. Everyone else sees "Waiting for the owner to allow this app's custom code". Each app says who wrote its current version.
