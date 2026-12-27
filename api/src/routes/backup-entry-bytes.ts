// One entry of a backup archive, unpacked in large pieces (#10005).
//
// unzipper unpacks an entry 16 KB at a time, and every piece is a job on the
// shared thread pool and a turn of the event loop before the next can start. A
// 571 MB table was about 35,000 turns: 4 s on an idle server, and past 100 s on
// one answering other people, whose requests each turn waits behind. The
// export has no such cost (a well-packed table leaves it in few pieces), so the
// same server that made a backup in 20 s could not read it back in 100.
// Unpacked a megabyte at a time the same table is about 570 turns.
import { PassThrough, Readable, pipeline } from "node:stream";
import { crc32, createInflateRaw } from "node:zlib";

/** Where an archive's bytes are read from: a file held open, or a buffer. */
export interface ZipSource {
  size: () => Promise<number>;
  stream: (offset: number, length: number) => Readable;
}

/** What the archive's own directory says about an entry. */
export interface ZipEntryPlace {
  flags: number;
  compressionMethod: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  offsetToLocalFileHeader: number;
}

/** An entry whose bytes are not the ones the archive was made with. */
export class DamagedBackupError extends Error {
  code = "bad_archive";
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DamagedBackupError";
  }
}

const INFLATE_PIECE_BYTES = 1024 * 1024;
const SMALLEST_PIECE_BYTES = 16 * 1024;
const LOCAL_HEADER_BYTES = 30;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const STORED = 0;
const DEFLATED = 8;
/** What zlib says of bytes that are wrong, or stop too soon. */
const NOT_DEFLATED = new Set(["Z_DATA_ERROR", "Z_BUF_ERROR", "Z_NEED_DICT"]);

/** An archive already in memory, read the way one on disk is. */
export function zipInMemory(bytes: Buffer): ZipSource {
  return {
    size: async () => bytes.length,
    stream(offset, length) {
      const out = new PassThrough();
      out.end(bytes.subarray(offset, length ? offset + length : undefined));
      return out;
    },
  };
}

/** Exactly `length` bytes from `offset`. A source may hand over more than was
 *  asked (zipOnDisk's span is inclusive); one that ends early is a cut archive. */
async function* span(source: ZipSource, offset: number, length: number): AsyncGenerator<Buffer> {
  let left = length;
  if (left <= 0) return;
  for await (const chunk of source.stream(offset, length) as AsyncIterable<Buffer>) {
    const piece = chunk.length > left ? chunk.subarray(0, left) : chunk;
    left -= piece.length;
    yield piece;
    if (left === 0) return;
  }
  throw new DamagedBackupError("The archive ends before its entry does.");
}

/** The entry's bytes, unpacked, and refused unless they are as many as the
 *  archive's directory says and add up to its CRC-32. The check ends with the
 *  last byte, so nothing read here may be acted on before the loop is over. The
 *  sizes are the directory's, so an entry written as a stream (its own header
 *  carries no size) reads the same. How much comes out is the reader's to bound
 *  (backup-limits.ts): leaving the loop stops the unpacking. */
export async function* zipEntryBytes(source: ZipSource, entry: ZipEntryPlace): AsyncGenerator<Buffer> {
  let length = 0;
  let sum = 0;
  for await (const piece of unpackedBytes(source, entry)) {
    length += piece.length;
    if (length > entry.uncompressedSize) throw new DamagedBackupError("An archive entry holds more bytes than the archive says.");
    sum = crc32(piece, sum);
    yield piece;
  }
  if (length !== entry.uncompressedSize) throw new DamagedBackupError("An archive entry holds fewer bytes than the archive says.");
  if (sum !== entry.crc32) throw new DamagedBackupError("An archive entry's bytes changed after the archive was made.");
}

async function* unpackedBytes(source: ZipSource, entry: ZipEntryPlace): AsyncGenerator<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of span(source, entry.offsetToLocalFileHeader, LOCAL_HEADER_BYTES)) parts.push(part);
  const header = Buffer.concat(parts);
  if (header.readUInt32LE(0) !== LOCAL_HEADER_SIGNATURE) throw new DamagedBackupError("An archive entry is not where the archive says it is.");
  if (entry.flags & 1) throw new Error("An archive entry is locked with a password.");
  const at = entry.offsetToLocalFileHeader + LOCAL_HEADER_BYTES + header.readUInt16LE(26) + header.readUInt16LE(28);
  if (entry.compressedSize === 0) return;
  const packed = span(source, at, entry.compressedSize);
  if (entry.compressionMethod === STORED) {
    yield* packed;
    return;
  }
  if (entry.compressionMethod !== DEFLATED) throw new Error(`An archive entry is packed in a way this cannot read (${entry.compressionMethod}).`);
  // A small entry takes a small piece; the declared size decides nothing else.
  const chunkSize = Math.min(INFLATE_PIECE_BYTES, Math.max(SMALLEST_PIECE_BYTES, entry.uncompressedSize || 0));
  const inflate = createInflateRaw({ chunkSize });
  // pipeline ends each side when the other fails or is let go of; the error
  // itself reaches the reader through `inflate`.
  pipeline(Readable.from(packed, { objectMode: false }), inflate, () => {});
  try {
    yield* inflate as AsyncIterable<Buffer>;
  } catch (err) {
    if (NOT_DEFLATED.has((err as { code?: string }).code ?? "")) throw new DamagedBackupError("An archive entry could not be unpacked.", { cause: err });
    throw err;
  }
}
