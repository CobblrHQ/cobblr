---
type: feature
scope: core-apps
date: 2026-12-30
docs_target: docs/user-guide/apps.md#3.15 Apps (`core-apps`, stock)
---
An app can now run on a wall screen nobody signs in on: pair it from your phone, choose what it may do to which machine, and take it away at any time.

## docs

**Show an app on a wall screen.** Open Configuration → Devices → App screens, pick the app and open its link on the tablet. The tablet shows a code. Type the code on your phone, check which app it asks for, name the screen and choose **Allow this screen**. The tablet opens that one app and nothing else in your workspace.

A new screen looks only. To let it do more, choose **Change what it may do** and tick actions for the machines you mean, such as starting a prepared print on one printer. Before a machine moves or heats, the screen asks, with the machine and what will happen. Stop and pause go at once. You can also let the screen answer questions the machines ask; one answer counts, and a later one is told who was first.

If the app changes, the screen only looks until you choose **Allow again**. **Remove** stops a screen at once. The list shows when each screen was last seen, and Activity names the screen for everything pressed on it. Only the workspace's owner can allow a screen or change what it may do.

An app's own code offers a press with `cobblr.invoke()`, and reads and answers questions with `cobblr.questions()` and `cobblr.answer()`. Forms, action buttons and the scanner block do not show on a wall screen.
