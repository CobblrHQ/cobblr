// A Motion-JPEG AVI, written straight from the pictures' own JPEG bytes.
//
// The api image carries no video encoder (no ffmpeg, no libx264), and a timelapse
// of 850 pictures must not be decoded into memory to be re-encoded. An AVI whose
// every frame is a JPEG needs neither: the bytes are copied, one picture at a
// time, into a file. Nothing is shelled out, so no path can reach a shell.
//
// The result plays in VLC, QuickTime and most desktop players, and in Discord's
// and Windows' viewers; a browser's <video> does not play it, so the page plays
// the pictures themselves while they are kept and offers this file to download.
import { open } from "node:fs/promises";

export interface AviOptions {
  fps: number;
  width: number;
  height: number;
}
export interface AviResult {
  frames: number;
  bytes: number;
}

/** Width and height from a JPEG's start-of-frame marker; null when it is not a JPEG. */
export function jpegSize(b: Buffer): { width: number; height: number } | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) { i++; continue; }
    const marker = b[i + 1]!;
    if (marker === 0xff) { i++; continue; }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { i += 2; continue; }
    const len = b.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

/** How fast the video plays: long prints are many pictures, so they play faster. */
export function fpsFor(frameCount: number): number {
  if (frameCount >= 120) return 30;
  if (frameCount >= 40) return 15;
  return 6;
}

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const tag = (s: string) => Buffer.from(s, "latin1");

function header(o: AviOptions): Buffer {
  const avih = Buffer.concat([
    u32(Math.round(1_000_000 / o.fps)), u32(0), u32(0), u32(0x10), u32(0), u32(0), u32(1), u32(0),
    u32(o.width), u32(o.height), u32(0), u32(0), u32(0), u32(0),
  ]);
  const strh = Buffer.concat([
    tag("vids"), tag("MJPG"), u32(0), u16(0), u16(0), u32(0), u32(1), u32(o.fps), u32(0), u32(0), u32(0),
    u32(0xffffffff), u32(0), u16(0), u16(0), u16(o.width), u16(o.height),
  ]);
  const strf = Buffer.concat([
    u32(40), u32(o.width), u32(o.height), u16(1), u16(24), tag("MJPG"), u32(o.width * o.height * 3),
    u32(0), u32(0), u32(0), u32(0),
  ]);
  const chunk = (id: string, d: Buffer) => Buffer.concat([tag(id), u32(d.length), d]);
  const strl = Buffer.concat([tag("strl"), chunk("strh", strh), chunk("strf", strf)]);
  const hdrl = Buffer.concat([tag("hdrl"), chunk("avih", avih), Buffer.concat([tag("LIST"), u32(strl.length), strl])]);
  return Buffer.concat([tag("RIFF"), u32(0), tag("AVI "), tag("LIST"), u32(hdrl.length), hdrl, tag("LIST"), u32(0), tag("movi")]);
}

const RIFF_SIZE_AT = 4;
const TOTAL_FRAMES_AT = 48;
const STREAM_LENGTH_AT = 140;
const MOVI_SIZE_AT = 216;
const MOVI_TAG_AT = 220;

/** Write the pictures, in order, to `path` as one Motion-JPEG AVI. A picture that is not a
 *  JPEG of the first picture's size is skipped, so one bad frame never ruins the video. */
export async function writeMjpegAvi(path: string, frames: AsyncIterable<Buffer>, o: AviOptions): Promise<AviResult> {
  const fh = await open(path, "w");
  try {
    const head = header(o);
    await fh.write(head, 0, head.length, 0);
    let pos = head.length;
    const index: Buffer[] = [];
    let n = 0;
    for await (const jpeg of frames) {
      const size = jpegSize(jpeg);
      if (!size || size.width !== o.width || size.height !== o.height) continue;
      const pad = jpeg.length % 2;
      const chunk = Buffer.concat([tag("00dc"), u32(jpeg.length), jpeg, ...(pad ? [Buffer.alloc(1)] : [])]);
      await fh.write(chunk, 0, chunk.length, pos);
      index.push(Buffer.concat([tag("00dc"), u32(0x10), u32(pos - MOVI_TAG_AT), u32(jpeg.length)]));
      pos += chunk.length;
      n++;
    }
    const moviSize = pos - MOVI_TAG_AT;
    const idx = Buffer.concat([tag("idx1"), u32(index.length * 16), ...index]);
    await fh.write(idx, 0, idx.length, pos);
    pos += idx.length;
    await fh.write(u32(pos - 8), 0, 4, RIFF_SIZE_AT);
    await fh.write(u32(n), 0, 4, TOTAL_FRAMES_AT);
    await fh.write(u32(n), 0, 4, STREAM_LENGTH_AT);
    await fh.write(u32(moviSize), 0, 4, MOVI_SIZE_AT);
    return { frames: n, bytes: pos };
  } finally {
    await fh.close();
  }
}
