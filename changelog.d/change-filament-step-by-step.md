---
type: feature
scope: digifab
date: 2026-12-30
docs_target: docs/user-guide/digifab.md#3.19 Digital Fabrication (`digifab`, stock)
---

Changing the filament on a Bambu P1P is one guided action now: Cobblr heats it, says when to pull the old spool out and push the new one in, and writes both spools down.

## docs

Open a printer's page and press **Change filament**. Scan the new spool or pick it, then press **Heat up and start**. Cobblr heats the nozzle for the material that is in it and tells you when to pull it out. If you miss that moment the printer cools down, and Cobblr asks whether to heat it again. Then it says when to push the new one in and asks if it comes out of the nozzle. At the end it sets the colour and material on the printer, puts the new spool on it in your records, and sends the old one back to where it is kept.

Nothing heats while a print runs or is paused. When Cobblr does not know a material it asks. If the next print waiting for that printer wants another material, it says so first. **Only take the old one out** and **Only put a new one in** use the same steps.

If you load filament at the printer yourself, Cobblr asks which spool it is. An assistant can ask you to start a change, and you approve it; it never answers what only you can see at the printer. On each printer you can let Cobblr answer "is it coming out?" by itself while the printer feels filament. That is off until you turn it on.

This works on a P1P connected through your Bambu account, for the spool on the outside holder. An AMS keeps changing its own filament, and other models are refused with a sentence that says so.
