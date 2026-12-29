// The picture the printer's camera last gave (the feed's, or a print-update rule's), kept in the file store, as its
// `/files/<id>/raw` path, for the bell. Never asks the camera itself: it must not hold the notice back.
import { lastKeptPicture } from "./camera-feed.js";
import { platformFiles } from "../timelapse/timelapse-store.js";

export async function storedPicture(orgId: string, connId: string, deviceId: string): Promise<{ path: string; takenAt: Date } | null> {
  try {
    const kept = lastKeptPicture(connId, deviceId);
    const jpeg = kept?.jpeg;
    if (!kept || !jpeg?.length || Date.now() - kept.at.getTime() > 90_000) return null;
    const id = await platformFiles().write(orgId, jpeg, { filename: `print-update-${Date.now()}.jpg`, mimeType: "image/jpeg" }, "Timelapses");
    return id ? { path: `/files/${id}/raw`, takenAt: kept.at } : null;
  } catch {
    return null;
  }
}
