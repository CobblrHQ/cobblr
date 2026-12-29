---
type: feature
scope: digifab
date: 2026-12-23
docs_target: docs/user-guide/digifab.md#3.19 Digital Fabrication (`digifab`, stock)
docs_published: 2026-12-29
---
Print straight from your slicer: add Cobblr as an OctoPrint server in OrcaSlicer, PrusaSlicer or Cura, then Upload, or Upload and print.

## docs

**Print from your slicer.** On the page of a linked printer, or on the Digital Fabrication page for the whole farm, open **Print from your slicer**, copy the address and make a key. In your slicer add a printer connection of type OctoPrint, paste both and press Test. **Upload** puts the sliced file in Cobblr's print files. **Upload and print** also starts it after the same checks as Start: the bed is clear, the printer is idle, the file fits the printer and the loaded spool has enough. When a check says no, the slicer shows the reason as an error and the file is kept. Before the first print on a printer, press **Mark bed clear** on its card once. Everyone in the workspace can see files sent this way.
