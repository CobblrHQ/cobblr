// The part of an uploaded plate file the extractors read, taken from the file
// on disk without reading the whole of it: a large multi-plate 3MF or a long
// gcode can run to hundreds of MB, and the upload door streams it to disk so
// the api never holds it whole.
//
//   • gcode: its first and last SCAN_BYTES, joined. The extractors only ever
//     read a gcode's head (thumbnails, Orca/Bambu comments) and tail (Prusa
//     comments), so the join reads the same to them as the whole file.
//   • 3MF: a small zip holding only the entries they read (the preview PNGs
//     and the slicer's config), each inflated on its own from the archive's
//     central directory.
//
// Anything else: an empty buffer (the filename convention is all there is).

import { open } from "node:fs/promises";
import unzipper from "unzipper";
import { zipOnDisk } from "@cobblr/platform-contract/zip-on-disk";
import { PRINT_ENTRIES_MAX, readZipEntryCapped, UnpackedTooLarge, zipEntryCount } from "@cobblr/platform-contract/zip-capped";
import { zipSync } from "fflate";

const SCAN_BYTES = 512 * 1024;
/** One kept 3MF entry at most: a preview PNG or a config is kilobytes. */
const ENTRY_MAX_BYTES = 8 * 1024 * 1024;
/** Everything kept from one 3MF. */
const KEPT_MAX_BYTES = 32 * 1024 * 1024;

const KEEP = /(?:\.png$|(?:^|\/)metadata\/slice_info\.config$)/i;

export async function plateView(path: string, filename: string, entryMax = ENTRY_MAX_BYTES, entriesMax = PRINT_ENTRIES_MAX): Promise<Buffer> {
  if (/\.3mf$/i.test(filename)) {
    if ((await zipEntryCount(path)) > entriesMax) throw new UnpackedTooLarge();
    return threeMfView(path, entryMax);
  }
  if (/\.(lbrn2|goo)$/i.test(filename)) {
    const file = await open(path, "r");
    try { const head = Buffer.alloc(SCAN_BYTES); const { bytesRead } = await file.read(head, 0, head.length, 0); return head.subarray(0, bytesRead); }
    finally { await file.close(); }
  }
  if (/\.(gcode|gco|g)$/i.test(filename)) return gcodeView(path);
  return Buffer.alloc(0);
}

async function gcodeView(path: string): Promise<Buffer> {
  const fh = await open(path, "r");
  try {
    const { size } = await fh.stat();
    if (size <= 2 * SCAN_BYTES) {
      const all = Buffer.alloc(size);
      await fh.read(all, 0, size, 0);
      return all;
    }
    const head = Buffer.alloc(SCAN_BYTES);
    const tail = Buffer.alloc(SCAN_BYTES);
    await fh.read(head, 0, SCAN_BYTES, 0);
    await fh.read(tail, 0, SCAN_BYTES, size - SCAN_BYTES);
    return Buffer.concat([head, tail]);
  } finally {
    await fh.close();
  }
}

async function threeMfView(path: string, entryMax: number): Promise<Buffer> {
  const zip = await zipOnDisk(path);
  try {
    const dir = await unzipper.Open.custom(zip.source);
    const kept: Record<string, Uint8Array> = {};
    let total = 0;
    for (const f of dir.files) {
      if (f.type !== "File" || !KEEP.test(f.path)) continue;
      if (f.uncompressedSize > entryMax || total + f.uncompressedSize > KEPT_MAX_BYTES) continue;
      // The check above is on what the zip says; this stops an entry that says less than it is.
      const bytes = await readZipEntryCapped(f, Math.min(entryMax, KEPT_MAX_BYTES - total));
      total += bytes.length;
      kept[f.path] = bytes;
    }
    return Buffer.from(zipSync(kept, { level: 0 }));
  } finally {
    await zip.close();
  }
}
