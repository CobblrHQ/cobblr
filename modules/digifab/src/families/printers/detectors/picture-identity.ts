import type { lastKeptPicture } from "../camera/camera-feed.js";

export function pictureIdentityHeaders(machineId: string | null, frame: Buffer, kept: ReturnType<typeof lastKeptPicture>): Record<string, string> {
  const headers: Record<string, string> = {};
  if (machineId) headers["X-Cobblr-Printer"] = machineId;
  if (kept?.jpeg === frame) {
    headers["X-Cobblr-Taken-At"] = kept.at.toISOString();
    if (kept.printKey) headers["X-Cobblr-Job"] = kept.printKey;
    if (kept.print?.layer != null) headers["X-Cobblr-Layer"] = String(kept.print.layer);
    if (kept.print?.totalLayers != null) headers["X-Cobblr-Layers"] = String(kept.print.totalLayers);
  }
  return headers;
}
