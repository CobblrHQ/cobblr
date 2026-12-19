---
type: feature
scope: digifab
date: 2026-12-18
docs_target: docs/user-guide/digifab.md#3.19 Digital Fabrication (`digifab`, stock)
docs_published: 2026-12-19
---

When an assistant is refused starting a print, you now get a Start / Don't start request to tap, and Bambu printers on the cloud take heater and filament commands.

## docs

**A refused start leaves you a request to tap.** When an assistant asks to start a print and Cobblr refuses it because it needs you, you now get a high-priority notification, "An assistant wants to start a print", naming the assistant, the file, the printer and the words it says you gave it, with **Start** and **Don't start**. The same request sits at the top of **Needs you** on the dashboard. **Start** runs it as you and reads the printer again first: a busy or held printer, or a bed not recorded clear after a finished print, is refused and nothing is sent. A request lasts 30 minutes and starts at most one print. Only you, signed in yourself, can tap it: no assistant can approve its own request. On a Bambu printer on the cloud, an assistant can also set the nozzle or bed temperature, load or unload filament, and answer a filament change with done or retry; each asks a person first, stays within the printer model's limits, and is never sent while a print is running.
