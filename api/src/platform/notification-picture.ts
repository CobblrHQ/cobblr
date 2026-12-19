// A notification's picture: the stored file behind a record's `image_path`,
// read back as bytes for the channels that can carry an image.
//
// Only a file this workspace stores qualifies. Its address is never put in a
// message: an email or a Discord post gets the bytes (resized, capped) and
// nothing a stranger could open later. A picture that is another site's link
// or is missing is dropped, and the message goes out as text.

import { platform } from "@cobblr/platform-contract";
import { fileIdFromRawPath } from "./file-paths.js";

const STORED_RELATIVE = /^\/files\/([^/?]+)\/raw/;
const SENDABLE = /^image\/(jpeg|png|webp|gif)$/;
const EXTENSION: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };

/** What one message may carry: a resized copy is read, never the original. */
export const PICTURE_MAX_BYTES = 1_500_000;

/** The stored file a record's picture path names, or null for anything else. */
export function storedPictureId(path: unknown): string | null {
  if (typeof path !== "string") return null;
  return fileIdFromRawPath(path) ?? path.match(STORED_RELATIVE)?.[1] ?? null;
}

export interface SendablePicture {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
}

/** The picture as bytes small enough to send, or null (no reader, a file that
 *  is gone, not an image, or too big even as its resized copies). */
export async function readPictureForSend(orgId: string, fileId: string, alt?: string): Promise<SendablePicture | null> {
  for (const variant of ["medium", "thumb"] as const) {
    const got = await platform().files.read(orgId, fileId, variant).catch(() => null);
    if (!got || got.bytes.length === 0 || got.bytes.length > PICTURE_MAX_BYTES || !SENDABLE.test(got.mimeType)) continue;
    const stem = (alt ?? "").normalize("NFKD").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "picture";
    return { filename: `${stem}.${EXTENSION[got.mimeType]}`, mimeType: got.mimeType, bytes: got.bytes };
  }
  return null;
}
