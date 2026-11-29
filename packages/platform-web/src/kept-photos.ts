// A photo chosen for a record whose upload could not reach the server, kept on
// this device until it lands (#4115).
//
// Offline, a part's photo was dropped: a toast said the upload was cut off and
// to try again, while the banner above it said changes wait until you're back,
// and the picture the person had just taken was gone. A photo is kept here
// (IndexedDB: too big for localStorage) under the place it was meant for, sent
// again by itself when the connection is back (useKeptPhotos), and offered with
// Retry and Discard until it lands. The scan camera keeps its own shots
// (web/src/lib/keptShots.ts); this is every other photo door.
//
// Never in the way: a device with no IndexedDB, or one that refuses it (a
// private window), keeps nothing and the door works as it did.

//
// Kept for its person in one workspace, through the device's one keeper
// (device-keeper.ts, #9823): a photo is offered and sent only to the person who
// took it, signing out hides it rather than deleting it, and the same person
// signing back in gets it back.
import { deviceKeeper, keeperOwner, type KeeperOwner } from "./device-keeper";

/** Where a kept photo waits: its owner, and the place it is meant for
 *  ("acme:cover:part:42": workspace first, then door and record). */
export interface KeptDoor {
  owner: KeeperOwner;
  where: string;
}

/** The door for this place and token, or null when nobody is signed in (then
 *  nothing is kept). The workspace is the place's first part. */
export function keptDoor(where: string, token: string | null | undefined): KeptDoor | null {
  const owner = keeperOwner(token, where.split(":")[0] ?? "");
  return owner ? { owner, where } : null;
}

export interface KeptPhoto {
  /** This photo's own id, which is also its upload's Idempotency-Key (and the
   *  store's key, under both names, so a store made before the keeper reads it). */
  id: string;
  key: string;
  /** The place it was meant for. A gallery keeps several. */
  where: string;
  /** The photo's bytes. Never a Blob: WebKit refuses a Blob in IndexedDB in a
   *  private window, so an iPhone kept nothing (scan pipeline #9680). */
  bytes?: ArrayBuffer;
  /** An earlier record's photo, read as before. */
  blob?: Blob;
  name: string;
  type: string;
  lastModified: number;
  /** Its upload failed for want of a connection, so it sends itself when the connection is back. */
  lost: boolean;
}

// The store kept photos have always had, under its own key path, so a photo
// kept before the keeper is still found (and adopted by its person).
const keeper = deviceKeeper<KeptPhoto>("cobblr-kept-photos", "photos", { keyPath: "key" });

/** Keeps a photo meant for `door` under its own `key`, replacing that key's.
 *  False when this device would not keep it (no IndexedDB, a private window,
 *  storage full): the door then says so, never that it is waiting. */
export async function keepPhoto(door: KeptDoor, key: string, file: File, lost: boolean): Promise<boolean> {
  const base = { id: key, key, where: door.where, name: file.name, type: file.type, lastModified: file.lastModified, lost };
  // Its bytes where the browser will read them; else the file itself. Either
  // one a browser refuses (a private window, a file it will not read) leaves
  // the other to try, and only both refused is "not kept".
  const bytes = await file.arrayBuffer().catch(() => null);
  if (bytes && (await keeper.put(door.owner, { ...base, bytes }))) return true;
  return keeper.put(door.owner, { ...base, blob: file });
}

/** The photos kept for `door`, oldest first, as the files they were. A photo
 *  kept before the keeper named its person in its door ("<person>:<where>"):
 *  it is that person's, and only theirs, from now on. */
export async function keptPhotos(door: KeptDoor): Promise<{ key: string; file: File; lost: boolean }[]> {
  const legacy = `${door.owner.person}:${door.where}`;
  await keeper.adopt(door.owner, (r) => r.door === legacy);
  const all = (await keeper.all(door.owner)) as (KeptPhoto & { door?: string })[];
  return all
    .filter((k) => (k.where ?? (k.door === legacy ? door.where : undefined)) === door.where)
    .sort((a, b) => a.lastModified - b.lastModified)
    .filter((k) => k.bytes || k.blob)
    .map((k) => ({ key: k.key ?? k.id, file: new File([(k.bytes ?? k.blob)!], k.name, { type: k.type, lastModified: k.lastModified }), lost: k.lost }));
}

/** It landed, or its person let it go. Another person's photo is left alone. */
export async function forgetPhoto(door: KeptDoor, key: string): Promise<void> {
  await keeper.forget(door.owner, key);
}

/** An upload that failed for want of a connection (no answer, a gateway, or an
 *  offline worker standing in for the api), as opposed to a refusal. */
export function lostConnection(e: unknown): boolean {
  if (e instanceof TypeError) return true;
  const status = typeof (e as { status?: unknown })?.status === "number" ? (e as { status: number }).status : null;
  return status === 0 || status === 502 || status === 503 || status === 504;
}
