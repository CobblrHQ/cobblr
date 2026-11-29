// Shots whose save failed, kept on this device until they land (#4115).
//
// The camera kept a failed shot for its retry tap in the page's memory only:
// a reload, the phone closing the tab, or a second failed shot replacing the
// first, and the picture was gone, though the drawer had said "still here".
// So each failed capture is kept here (IndexedDB: a photo is too big for
// localStorage) until it lands or the person discards it, and the camera
// offers them again when it opens. A kept capture is the same capture, with
// the same id, so its retry carries the same keys (lib/scanCapture.ts).
//
// A picture added at the desk (useScanIntake) is kept here the same way
// (#9678), marked "desk" with its own name and type, and offered again as a
// failed card in the inbox, never by the camera.
//
// Never in the way: a device with no IndexedDB, or one that refuses it
// outright, keeps nothing and the camera works as it did.

import { deviceKeeper, keeperOwner } from "@cobblr/platform-web";
import { getToken } from "./api/client";
import { newCapture, pickedCapture, type Capture, type CaptureStamps } from "./scanCapture";

const DB = "cobblr-kept-shots";
const STORE = "shots";

interface KeptShot {
  id: string;
  slug: string;
  takenAt: number;
  /** The picture's bytes. WebKit refuses a Blob in IndexedDB in a session it
   *  keeps nothing for (a private window, and every Playwright WebKit run), so
   *  the picture was never kept on an iPhone there; bytes it keeps (#9678). */
  bytes?: ArrayBuffer;
  /** How shots were kept before #9678. */
  blob?: Blob;
  stamps: CaptureStamps | null;
  /** Absent on a camera shot (all kept before #9678 were). */
  door?: "desk";
  name?: string;
  type?: string;
  code?: string | null;
  fileId?: string;
  /** Its save failed for want of a connection: sent by itself when the
   *  connection is back, after a reload too (#4115). */
  lost?: boolean;
  batchId?: string | null;
}

const store = deviceKeeper<KeptShot>(DB, STORE);

/** Whose shots these are: the person signed in, in this workspace. */
const ownerFor = (slug: string) => keeperOwner(getToken(), slug);

/** Landed or let go since a keep that waits for the connection was armed. */
const forgotten = new Set<string>();

/** Keep a capture whose save failed, with what its tries settled.
 *
 *  Its bytes are kept when they can be read. When they cannot (a picked file
 *  can be unreadable while the device is offline), the picture itself is kept
 *  instead, and if the store refuses that too, it tries again when the
 *  connection is back: a failed shot is never dropped for want of a read.
 *
 *  True when the device kept it. False when it did not (nobody signed in, a
 *  full disk, a private window that refuses the picture): the door then says
 *  this phone could not keep it, never "still here" (#4115). */
export async function keepShot(slug: string, c: Capture, lost = false, owner = ownerFor(slug)): Promise<boolean> {
  // Nobody signed in: nothing is kept, as it was before any keeping.
  if (!owner) return false;
  const kept: KeptShot = {
    id: c.id,
    slug,
    takenAt: c.file.lastModified,
    type: c.file.type,
    stamps: c.stamps,
    ...(c.door ? { door: c.door, name: c.file.name } : {}),
    ...(lost ? { lost: true } : {}),
    ...(c.code !== undefined ? { code: c.code } : {}),
    ...(c.fileId ? { fileId: c.fileId } : {}),
    ...(c.batchId !== undefined ? { batchId: c.batchId } : {}),
  };
  const bytes = await c.file.arrayBuffer().catch(() => null);
  if (bytes && (await store.put(owner, { ...kept, bytes }))) return true;
  if (await store.put(owner, { ...kept, blob: c.file })) return true;
  const later = (globalThis as { addEventListener?: typeof addEventListener }).addEventListener;
  forgotten.delete(c.id);
  later?.("online", () => void (forgotten.has(c.id) ? undefined : keepShot(slug, c, lost, owner)), { once: true });
  return false;
}

/** It landed, or the person let it go. */
export async function forgetShot(slug: string, id: string): Promise<void> {
  forgotten.add(id);
  const owner = ownerFor(slug);
  if (owner) await store.forget(owner, id);
}

/** The captures kept for this workspace through one door, oldest first, as
 *  the captures they were. */
export async function keptShots(slug: string, door: "camera" | "desk" = "camera"): Promise<{ capture: Capture; lost: boolean }[]> {
  const owner = ownerFor(slug);
  if (!owner) return [];
  return (await store.all(owner))
    .filter((k) => k.slug === slug && (k.door ?? "camera") === door)
    .sort((a, b) => a.takenAt - b.takenAt)
    .flatMap((k) => {
      const blob = k.bytes ? new Blob([k.bytes], { type: k.type || "image/jpeg" }) : k.blob;
      if (!blob) return [];
      const c =
        k.door === "desk"
          ? pickedCapture(new File([blob], k.name ?? "picture", { type: blob.type, lastModified: k.takenAt }), k.id)
          : newCapture(blob, k.stamps, k.takenAt, k.id);
      if (k.code !== undefined) c.code = k.code;
      if (k.fileId) c.fileId = k.fileId;
      if (k.batchId !== undefined) c.batchId = k.batchId;
      return [{ capture: c, lost: k.lost === true }];
    });
}
