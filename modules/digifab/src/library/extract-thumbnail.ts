// Pull the slicer-embedded preview out of a 3MF or gcode file — no slicer, no
// renderer, no external dependency. Both formats already carry a PNG:
//   • 3MF is a ZIP; plate previews live at Metadata/plate_<n>.png.
//   • gcode embeds a base64 PNG between "; thumbnail begin … ; thumbnail end".
// We read the ZIP via its central directory (always has correct sizes/offsets,
// unlike local headers when a data-descriptor is used) and inflate with zlib.

import { inflateRawSync } from "node:zlib";

const EOCD_SIG = 0x06054b50;
const CDH_SIG = 0x02014b50;

/** Find a file in a ZIP buffer by predicate and return its decompressed bytes.
 *  Exported so slicer-meta.ts can pull Metadata/slice_info.config out of a 3MF. */
export function readZipEntry(buf: Buffer, match: (name: string) => boolean): Buffer | null {
  // Locate the End-Of-Central-Directory record (scan back from the end; the
  // trailing comment is almost always empty, but allow up to 64 KB).
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 22 - 65536; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16); // central-directory offset
  for (let i = 0; i < count && p + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(p) !== CDH_SIG) break;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const expandedSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    if (match(name)) {
      if (expandedSize > 8 * 1024 * 1024 || localOff + 30 > buf.length) return null;
      // The local header's name/extra lengths can differ from the central one,
      // so re-read them to find where the data actually starts.
      const lhNameLen = buf.readUInt16LE(localOff + 26);
      const lhExtraLen = buf.readUInt16LE(localOff + 28);
      const start = localOff + 30 + lhNameLen + lhExtraLen;
      if (start + compSize > buf.length || (method === 0 && compSize > 8 * 1024 * 1024)) return null;
      const data = buf.subarray(start, start + compSize);
      if (method === 0) return Buffer.from(data); // stored
      if (method === 8) { try { return inflateRawSync(data, { maxOutputLength: 8 * 1024 * 1024 }); } catch { return null; } } // deflate
      return null;
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

/** Count the plate_<n>.png entries a 3MF carries (≥1). */
function countPlates(buf: Buffer): number {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 22 - 65536; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) return 1;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const plates = new Set<string>();
  for (let i = 0; i < count && p + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(p) !== CDH_SIG) break;
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    const m = /(?:^|\/)plate_(\d+)\.png$/i.exec(name);
    if (m) plates.add(m[1]!);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return Math.max(1, plates.size);
}

/** Extract the largest embedded gcode thumbnail (base64 PNG). */
function extractGcodeThumb(buf: Buffer): Buffer | null {
  // Only scan the head + tail — thumbnails sit in the file's comment header (and
  // some slicers repeat them at the end). Decoding the whole multi-MB file as
  // text would be wasteful.
  const head = buf.subarray(0, Math.min(buf.length, 512 * 1024)).toString("latin1");
  let best: Buffer | null = null;
  // Line by line: a search for the closing line from every opening one takes the square of the file.
  let block: string[] | null = null;
  for (const line of head.split("\n")) {
    if (/;[ \t]{0,20}thumbnail begin[ \t]{1,20}\d{1,6}[xX]\d{1,6}[ \t]{1,20}\d/.test(line)) block = [];
    else if (block && /;[ \t]{0,20}thumbnail end/.test(line)) {
      const png = Buffer.from(block.join("").replace(/[;\s]/g, ""), "base64");
      if (png.length > 8 && png[0] === 0x89 && png[1] === 0x50 && (!best || png.length > best.length)) best = png;
      block = null;
    } else block?.push(line);
  }
  return best;
}

export interface ExtractedThumb {
  png: Buffer | null;
  plateCount: number;
}

/** Pull the preview PNG (and plate count) out of a 3MF or gcode upload. */
export function extractThumbnail(filename: string, bytes: Buffer): ExtractedThumb {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".lbrn2")) {
    const source = /<Thumbnail\b[^<>]{0,1000}?\bSource=["']([A-Za-z0-9+/=\s]+)["']/i.exec(bytes.subarray(0, 512 * 1024).toString("utf8"))?.[1];
    const png = source ? Buffer.from(source.replace(/\s/g, ""), "base64") : null;
    return { png: png && png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? png : null, plateCount: 1 };
  }
  if (lower.endsWith(".3mf")) {
    const png =
      readZipEntry(bytes, (n) => /(?:^|\/)metadata\/plate_1\.png$/i.test(n)) ??
      readZipEntry(bytes, (n) => n.toLowerCase().includes("metadata/") && /\.png$/i.test(n)) ??
      readZipEntry(bytes, (n) => /\.png$/i.test(n));
    return { png, plateCount: countPlates(bytes) };
  }
  if (/\.(gcode|gco|g)$/i.test(lower)) {
    return { png: extractGcodeThumb(bytes), plateCount: 1 };
  }
  return { png: null, plateCount: 1 };
}

/** The library accepts these (a .bgcode binary has no extractable PNG here). */
export function isLibraryFile(filename: string): boolean {
  return /\.(3mf|gcode|gco|g|goo|nc|tap|svg|dxf|ai|pdf|png|jpg|jpeg|lbrn2)$/i.test(filename);
}
