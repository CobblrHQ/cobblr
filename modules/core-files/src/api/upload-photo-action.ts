// Upload a photo (core-files:upload-photo): the handler its manifest entry names. Wired in ./index.ts.
// The assistant's form of POST /files for a picture it was handed: the bytes arrive as base64 in
// the action's args (the invoke door reads up to 12 MB, large-bodies.ts), take the same plan and
// storage checks as an upload from the app, and come back as a file id any picture door accepts.
import { platform } from "@cobblr/platform-contract";
import { sniffType } from "@cobblr/platform-contract/sniff-type";
import sharp from "sharp";
import type { Kysely } from "kysely";
import type { CoreFilesDB } from "../db.js";
import { intakeFile } from "./intake.js";
import { notePhotoSource } from "./photo-source.js";
import { bytesUsed, QUOTA_BYTES, quotaDecision } from "./quota.js";

/** What the invoke door can carry: 12 MB of JSON holds 8 MB of picture as base64. */
export const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const PHOTO_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

export interface Crop {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The part of the picture to keep, as shares of its width and height (0 to 1):
 *  the left half is left 0, top 0, width 0.5, height 1. Null when it is not one. */
export function readCrop(raw: unknown): Crop | null {
  const o = typeof raw === "string" ? safeJson(raw) : raw;
  if (!o || typeof o !== "object") return null;
  const c = o as Record<string, unknown>;
  const [left, top, width, height] = [c.left, c.top, c.width, c.height].map(Number);
  if (![left, top, width, height].every(Number.isFinite)) return null;
  if (left! < 0 || top! < 0 || width! <= 0 || height! <= 0 || left! + width! > 1.0001 || top! + height! > 1.0001) return null;
  return { left: left!, top: top!, width: width!, height: height! };
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/** The bytes of a base64 string, or a data: address of one. Null when it is not base64. */
export function decodeBase64(raw: string): Uint8Array | null {
  const body = raw.trim().replace(/^data:[^,]*;base64,/i, "").replace(/\s+/g, "");
  if (!body || body.length % 4 === 1 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(body)) return null;
  const bytes = Buffer.from(body, "base64");
  return bytes.length ? new Uint8Array(bytes) : null;
}

export function registerUploadPhotoAction(): void {
  platform().actions.registerHandler("core-files.upload-photo", async (ctx) => {
    const a = (ctx.args ?? {}) as Record<string, unknown>;
    const raw = typeof a.image_base64 === "string" ? a.image_base64 : "";
    if (!raw.trim()) return { ok: false, error: "Send the picture as image_base64 (its bytes, base64), or ask for an upload address (core-files:make-upload-address) and send the file there." };
    const bytes = decodeBase64(raw);
    if (!bytes) return { ok: false, error: "image_base64 is not base64. Send the picture's bytes, base64 encoded." };
    return storePhoto({ orgId: ctx.orgId, userId: ctx.userId }, bytes, a, MAX_PHOTO_BYTES);
  });
  // The uploaded file goes to Recently deleted when the upload is undone.
  platform().actions.registerUndo("core-files.upload-photo", (result) => {
    const d = result as { ok?: unknown; data?: { file_id?: unknown } } | null;
    if (d?.ok !== true || typeof d.data?.file_id !== "string") return null;
    return { tool: "delete", entity_kind: "core-files:file", entity_id: d.data.file_id };
  });
}

/** Store one picture the way an upload from the app is stored: sniffed, optionally cropped,
 *  checked against the plan and the room, kept as a file. Shared by the action (bytes in the
 *  call) and the single-use upload address (bytes sent to it). */
export async function storePhoto(
  ctx: { orgId: string; userId: string | null },
  input: Uint8Array,
  a: Record<string, unknown>,
  maxBytes: number,
): Promise<{ ok: boolean; error?: string; summary?: string; data?: Record<string, unknown> }> {
  {
    let bytes = input;
    if (bytes.length > maxBytes) return { ok: false, error: `That picture is ${Math.ceil(bytes.length / 1048576)} MB; the most that can be sent this way is ${maxBytes / 1048576} MB. Send it smaller.` };
    let mime = sniffType(bytes.subarray(0, 64));
    if (!mime || !PHOTO_TYPES.has(mime)) return { ok: false, error: "That is not a JPEG, PNG, WebP or GIF picture. Convert it first." };

    const want = a.crop === undefined || a.crop === null || a.crop === "" ? null : readCrop(a.crop);
    if (a.crop !== undefined && a.crop !== null && a.crop !== "" && !want) {
      return { ok: false, error: "crop is the part to keep as shares of the picture, each 0 to 1: {left, top, width, height}. The left half is {left: 0, top: 0, width: 0.5, height: 1}." };
    }
    if (want) {
      if (mime === "image/gif") return { ok: false, error: "A GIF cannot be cropped here. Send a JPEG, PNG or WebP." };
      try {
        const upright = await sharp(bytes, { failOn: "none" }).rotate().toBuffer();
        const meta = await sharp(upright).metadata();
        const w = meta.width ?? 0;
        const h = meta.height ?? 0;
        const region = {
          left: Math.min(w - 1, Math.round(want.left * w)),
          top: Math.min(h - 1, Math.round(want.top * h)),
          width: Math.max(1, Math.min(w, Math.round(want.width * w))),
          height: Math.max(1, Math.min(h, Math.round(want.height * h))),
        };
        region.width = Math.min(region.width, w - region.left);
        region.height = Math.min(region.height, h - region.top);
        const cut = sharp(upright).extract(region);
        bytes = new Uint8Array(await (mime === "image/png" ? cut.png() : mime === "image/webp" ? cut.webp({ quality: 92 }) : cut.jpeg({ quality: 92 })).toBuffer());
      } catch {
        return { ok: false, error: "That picture could not be read to crop it." };
      }
      mime = sniffType(bytes.subarray(0, 64)) ?? mime;
    }

    // The checks an upload from the app takes (files.ts): the plan, then the workspace's room.
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<CoreFilesDB>;
    const used = await bytesUsed(db);
    const ent = await platform().entitlements.check({ orgId: ctx.orgId, feature: "files.upload", userId: ctx.userId ?? undefined, quantity: bytes.length, used });
    if (!ent.allow) return { ok: false, error: ent.reason ?? "File uploads aren't available on your plan." };
    const room = quotaDecision(used, bytes.length, QUOTA_BYTES);
    if (!room.allow) return { ok: false, error: room.reason ?? "This workspace's storage is full." };

    const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : mime === "image/gif" ? "gif" : "jpg";
    const named = typeof a.filename === "string" ? a.filename.trim().replace(/[\\/]/g, "_").slice(0, 120) : "";
    const filename = named ? (/\.[A-Za-z0-9]{2,5}$/.test(named) ? named : `${named}.${ext}`) : `photo.${ext}`;
    try {
      const { row, stored } = await intakeFile(db, ctx.orgId, ctx.userId, { source: bytes, filename, mime: mime!, folderId: null });
      if (stored.kind !== "image") return { ok: false, error: "That picture could not be read as an image." };
      await notePhotoSource(db, row.id, { kind: "upload", at: new Date().toISOString() });
      return { ok: true, summary: `Uploaded ${row.filename}.`, data: { file_id: row.id, filename: row.filename, width: row.width, height: row.height, cropped: !!want } };
    } catch (err) {
      if ((err as Error).name === "PersonalDocumentRefused") return { ok: false, error: (err as Error).message };
      console.error("[core-files] storing an uploaded photo failed:", err);
      return { ok: false, error: "The picture could not be stored. Try again." };
    }
  }
}
