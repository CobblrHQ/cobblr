---
type: feature
scope: digifab
date: 2026-12-17
docs_target: docs/user-guide/digifab.md#3.19 Digital Fabrication (`digifab`, stock)
docs_published: 2026-12-21
---

Each printer's bed now reads Printing, Needs clearing or Clear, the next print starts only from Clear, and the card says what happened to each print's parts.

## docs

Each printer's card now says whether its bed is Printing, Needs clearing or Clear. Needs clearing says how the print ended and where the clearing has got to; Clear says who confirmed it: a person, the camera, or a person through an assistant. The next print starts only from Clear, whoever starts it, and two starts reaching one bed at once cannot both go. Prints you started from the printer's own screen or the slicer go through the same states. The card also says what happened to the newest print's parts: removed, still there, or not known. Each printer has a switch, off until an owner or admin turns it on in the app, that lets a printer with a removal procedure clear its own bed; the camera marks the bed clear only after a removal it watched.
