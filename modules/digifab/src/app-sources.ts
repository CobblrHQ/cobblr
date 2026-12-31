// What an app may read from Digital Fabrication (packages/platform-contract/
// src/app-sources.ts): the floor, a printer's camera picture and the print
// history. Reads only: nothing here names a control, and an app token reaches
// no route of this module that is not listed. Each is read as the viewer, so a
// route that refuses a role or a part that is off refuses the app the same way.

import type { AppSourceDecl } from "@cobblr/platform-contract/app-sources";

export const DIGIFAB_APP_SOURCES: AppSourceDecl[] = [
  {
    id: "floor",
    label: "Printer farm",
    description:
      "Every machine on the floor as it is now: its name, the machine record it is linked to (what an action takes), state (printing, paused, idle, complete, offline, error), the file it is on and when that began, whoever started it, layer, progress, time left, temperatures, the bed's state, the spool in each slot, whether there is a camera picture and when the last was taken (or why there is none), what it will do next, and when it was last heard from. Read as the viewer.",
    route: "/fleet",
    query: [{ name: "loaded", description: "1 adds what is loaded on each printer: slot, colour and words." }],
    method: "floor",
    block: { renderer: "farm", label: "Printer farm", description: "A card per printer: its name, state, progress, temperatures and picture." },
  },
  {
    id: "camera-frame",
    label: "Printer camera picture",
    description:
      "The newest picture there is of a printer, by any route Cobblr has to its camera: one taken now, or the last one the watch took, always with when it was taken. When there is none it says why, from a short fixed list. Takes the printer's connection_id and device_id (both are on every printer cobblr.floor() returns). Never a public link.",
    route: "/fleet/:connection_id/:device_id/newest-picture",
    returns: "image",
    method: "cameraFrame",
  },
  {
    id: "print-history",
    label: "Print history",
    description:
      "Finished prints over the last days (1 to 365, default 30): counts, filament, hours and cost, per printer and per day, and the 50 newest prints each with its outcome. Read as the viewer.",
    route: "/history",
    query: [{ name: "days", description: "How many days back, 1 to 365." }],
    method: "printHistory",
    block: { renderer: "history", label: "Print history", description: "What printed lately and how it came out, for the farm or one printer." },
  },
];
