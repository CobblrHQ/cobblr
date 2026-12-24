// The picture the printer's camera last gave (the feed's, or a print-update rule's), kept in the file store, as its
// `/files/<id>/raw` path, for the bell. Never asks the camera itself: it must not hold the notice back.
import { currentPicture } from "./camera-feed.js";
import { platformFiles } from "../timelapse/timelapse-store.js";

export async function storedPicture(orgId: string, connId: string, deviceId: string): Promise<string | null> {
  try {
    const jpeg = currentPicture(connId, deviceId);
    if (!jpeg?.length) return null;
    const id = await platformFiles().write(orgId, jpeg, { filename: `print-update-${Date.now()}.jpg`, mimeType: "image/jpeg" }, "Timelapses");
    return id ? `/files/${id}/raw` : null;
  } catch {
    return null;
  }
}
