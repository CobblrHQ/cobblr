// PrintGuard in FRAME-SCORER mode — the "Cobblr owns the printer, relays frames"
// path (Mode A / direction 1). Cobblr grabs a frame and POSTs it to PrintGuard's
// classify endpoint; PrintGuard scores it and returns a verdict. Use this when
// PrintGuard CAN'T reach the camera but Cobblr can (cloud Cobblr + LAN camera via
// the bridge), where the camera-watcher `printguard` package doesn't fit.
//
// TARGETS PrintGuard v3.1.1 (checked against its published API): `POST /api/v1/classify` takes the raw JPEG
// (`Content-Type: image/jpeg`, up to 32 MB) and answers `{ prediction, defect_score }`, where `defect_score`
// (0..1) is the chance the print is failing. `GET /api/health` answers `{ ok, version }` with no key. A key,
// when one exists, is `Authorization: Bearer pg_...` and scope `read` is enough. 503 with Retry-After means
// it is busy: that is no reading, never a zero.
//
// Cobblr hands it the picture it already took (through the owner's bridge when the hub is on a home network),
// so PrintGuard needs no camera or monitor of its own.

import type { DetectorPackage } from "../types.js";
import { DetectorManifest } from "../manifest.js";

export const builtin: DetectorPackage = {
  key: "printguard-frame",
  name: "PrintGuard (send frames)",
  summary: "Cobblr posts the picture it took to PrintGuard's /classify and reads its defect score. PrintGuard needs no camera of its own. Needs PrintGuard 2.3.0 or newer (checked on 3.1.1).",
  external: true,
  manifest: DetectorManifest.parse({
    id: "printguard-frame",
    name: "PrintGuard (frame scorer)",
    shape: "frame-scorer",
    auth: { kind: "header", header: "Authorization", from: "apiKey", prefix: "Bearer " },
    // /classify lands in 2.3.0 — Cobblr's Test gates on this so an older instance
    // reports incompatible instead of silently returning "no reading".
    health: { method: "GET", path: "/api/health" },
    serviceVersion: { method: "GET", path: "/api/health", extract: "$.version" },
    minServiceVersion: "2.3.0",
    detect: {
      method: "POST",
      path: "/api/v1/classify",
      frameRef: "body",
      bodyType: "raw",
      contentType: "image/jpeg",
      probability: "$.defect_score",
    },
  }),
};
