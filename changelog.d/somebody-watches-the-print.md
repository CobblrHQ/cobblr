---
type: feature
scope: digifab
date: 2026-12-22
docs_target: docs/user-guide/digifab.md#3.19 Digital Fabrication (`digifab`, stock)
docs_published: 2026-12-25
---

A print started from Cobblr says when nobody is watching it, printers that need an access code are asked for once, a detector at home is reached through your bridge, and a loose part is caught sooner without pausing a good print

## docs

## Somebody watches the print, or Cobblr says nobody does

A print started from Cobblr now says "Nobody is watching this print" and why, whenever its printer's camera is not being watched. Printers whose camera needs an access code are named in one request that opens one form. A print failure detector on your home network is reached through your bridge, and the watch rings sooner on a real failure without pausing a good print on one odd picture.

No code needs typing for a printer on a linked Bambu account: its camera uses the code the account already holds and the address the printer reports, and an assistant can read a printer's latest picture with its time

Saying yes to **Watch every printer's camera for failures** lets Cobblr pause a print that looks failed. To be told without pausing and keep the pictures, switch off **Auto-pause** under **Setup**, **AI failure detection**.

A program of yours can collect a printer's pictures: make a token with **Only your printer pictures** under **Configuration**, **API tokens**. It reads `modules/digifab/fleet/printers` for the names and ids, and `modules/digifab/fleet/<connection>/<device>/picture` for the latest picture, with the time it was taken in `X-Cobblr-Taken-At`. `X-Cobblr-State`, `X-Cobblr-Layer`, `X-Cobblr-Layers` and `X-Cobblr-Job` (one id for the whole print) are those of the moment the picture was taken; when there is no picture, state and job are the last ones Cobblr read. `X-Cobblr-Printer-State` is what the printer is doing now, also on a 304 and a 404. It can be up to 90 seconds old for a Bambu and about two and a half minutes for a printer read through a manager, and is left out when unknown or when the printer is out of contact. Send the `ETag` back as `If-None-Match` to get 304 for the same picture. It can do nothing else.
