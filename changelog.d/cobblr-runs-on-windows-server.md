---
type: feature
scope: selfhost
date: 2026-12-21
docs_target: docs/operations/WINDOWS_SERVER.md#Cobblr on Windows Server 2022
docs_published: 2026-12-31
---

Added a way to run Cobblr on Windows Server 2022, natively or in a Hyper-V virtual machine

## docs

Cobblr can run on Windows Server 2022. The simplest way is a Linux virtual machine on Hyper-V, running the same containers as any other self-host install. There is also a native install with IIS, a Windows service and PostgreSQL for Windows, with scripts to install, upgrade, back up and restore it, built from the source code on your server. The native scripts have not yet been run on a Windows machine, so try them on a spare server first. The steps are in the self-hosting guide.
