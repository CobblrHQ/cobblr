---
type: feature
scope: digifab
date: 2026-12-21
docs_target: docs/user-guide/digifab.md#3.19 Digital Fabrication (`digifab`, stock)
docs_published: 2026-12-23
---

A Bambu printer can purge only when its filament changes: a per-printer switch, off until you turn it on, then the files Cobblr sends it purge nothing for the same filament, a short purge for a darker colour of the same type, and Bambu's own otherwise, and the job says which.

## docs

Under Digital Fabrication, Purge only when the filament changes has one checkbox per Bambu printer, off until you turn it on (your assistant can turn it on too). When it is on, Cobblr compares the filament in the file it sends with the spool placed on the printer and the last print it sent there. The same type and colour skips the start purge, a darker colour of the same type purges 50 mm, and anything else keeps Bambu's own purge. It changes the print file it sends, so it only applies to a P1P file Cobblr recognises with one filament; anything else is sent as it is. The job keeps what it chose and why.
