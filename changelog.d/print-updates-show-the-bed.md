---
type: feature
scope: digifab
date: 2026-12-22
docs_target: docs/user-guide/digifab.md#Digital fabrication
docs_published: 2026-12-25
---
**Print updates carry a fresh picture of the bed, and say why when they cannot.** A print-update rule with a photo takes its own picture on every event (started, progress, finished, failed), whether or not you answered the camera-watch question, and a rule that covers printers by tag or family now gets its pictures too. If a picture cannot be taken, the message ends with one line ("No picture: the camera did not answer through the bridge") and the rule shows its last picture error to you and to the assistant. Print started no longer shows the print before it (100%, no time left), and Print failed gives the printer's own reason or "cancelled at the printer". A print that starts while an old outside print is still open now gets its own record, so the bed, the history and the filament follow the right print.

## docs

**A rule's photo is its own choice.** A print-update rule with a photo takes its picture when the event happens, on Started, Progress, Finished and Failed, even when you never answered the question about watching cameras for failures; choosing a photo never turns that watch on. If the camera cannot give a picture, the post ends with **No picture:** and the reason, and the rule keeps its last picture error until the next picture is taken; Setup, Print updates and your assistant both show it. **Print started** leaves out progress and time that still belong to the print before, and **Print failed** adds **Reason**, the printer's own error or "cancelled at the printer" (use `{{reason}}` in your own message, or leave it out and the line is added). A print that begins on a printer that still has an older outside print open closes the old one and gets its own record.
