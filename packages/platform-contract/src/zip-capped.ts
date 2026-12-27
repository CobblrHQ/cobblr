// Unpacking a file a person uploaded. The size a zip declares for an entry is only a claim: a few kilobytes can unpack to
// gigabytes. Everything that unzips an upload counts the bytes as they come out and stops at its cap.
import { open } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";

/** Entries a print file's zip may list: far past any real one, far short of what fills memory with names. */
export const PRINT_ENTRIES_MAX = 10_000;

/** How many entries a zip on disk says it has, from its end record, before anything reads the list. Infinity for a
 *  zip64 one, which no print file needs. 0 when there is no end record. */
export async function zipEntryCount(path: string): Promise<number> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const tail = Buffer.alloc(Math.min(size, 65536 + 22));
    await file.read(tail, 0, tail.length, size - tail.length);
    const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (end < 0 || end + 22 > tail.length) return 0;
    const count = tail.readUInt16LE(end + 10);
    const wide = tail.readUInt16LE(end + 4) === 0xffff || count === 0xffff || tail.readUInt32LE(end + 16) === 0xffffffff;
    return wide ? Infinity : count;
  } finally {
    await file.close();
  }
}

export class UnpackedTooLarge extends Error {
  readonly code = "unpacked_too_large";
  constructor() {
    super("This file unpacks to more than Cobblr takes.");
  }
}

/** One entry of a zip on disk (unzipper's), read no further than `cap` bytes. */
export async function readZipEntryCapped(entry: { stream(): unknown }, cap: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of entry.stream() as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > cap) throw new UnpackedTooLarge();
    parts.push(part);
  }
  return Buffer.concat(parts);
}

/** For a zip already in memory, before it is handed to a library that unpacks all of it: does it declare, and really
 *  unpack to, no more than `cap` bytes in all? True for bytes that are no zip. */
export function zipUnpacksWithin(bytes: Uint8Array, cap: number): boolean {
  const zip = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = zip.length - 22;
  while (end >= 0 && end > zip.length - 22 - 65536 && zip.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0 || zip.readUInt32LE(end) !== 0x06054b50) return true;
  try {
    let count = zip.readUInt16LE(end + 10);
    let at = zip.readUInt32LE(end + 16);
    if (count === 0xffff || at === 0xffffffff) {
      const record = Number(zip.readBigUInt64LE(end - 20 + 8));
      count = Number(zip.readBigUInt64LE(record + 32));
      at = Number(zip.readBigUInt64LE(record + 48));
    }
    let left = cap;
    let declared = 0;
    for (let i = 0; i < count; i++) {
      if (zip.readUInt32LE(at) !== 0x02014b50) return false;
      const method = zip.readUInt16LE(at + 10);
      let packed = zip.readUInt32LE(at + 20);
      let size = zip.readUInt32LE(at + 24);
      let local = zip.readUInt32LE(at + 42);
      const nameLength = zip.readUInt16LE(at + 28);
      const extraLength = zip.readUInt16LE(at + 30);
      // zip64 keeps the large numbers in an extra field, in this order.
      for (let x = at + 46 + nameLength; x + 4 <= at + 46 + nameLength + extraLength; x += 4 + zip.readUInt16LE(x + 2)) {
        if (zip.readUInt16LE(x) !== 1) continue;
        let v = x + 4;
        const next = () => { const n = Number(zip.readBigUInt64LE(v)); v += 8; return n; };
        if (size === 0xffffffff) size = next();
        if (packed === 0xffffffff) packed = next();
        if (local === 0xffffffff) local = next();
      }
      declared += size;
      if (declared > cap) return false;
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(start, start + packed);
      const out = method === 8 ? inflateRawSync(data, { maxOutputLength: Math.max(1, left) }).length : data.length;
      left -= out;
      if (left < 0) return false;
      at += 46 + nameLength + extraLength + zip.readUInt16LE(at + 32);
    }
    return true;
  } catch {
    // Past the cap, or not readable enough to tell.
    return false;
  }
}
