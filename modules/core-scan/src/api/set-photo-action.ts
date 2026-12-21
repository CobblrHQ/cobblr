// Set a record's photo (core-scan:set-photo): the handler its manifest entry names. Wired in ./index.ts.
// The assistant's form of the star on a photo tile and of picking a picture in the photo search
// (POST /entity-image/main and /entity-image): the same setMainPhoto, as the person who asked, so the
// record's own update route decides whether they may change it.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { setMainPhoto, storePickedImage } from "../services/entity-image.js";

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function registerSetPhotoAction(): void {
  platform().actions.registerHandler("core-scan.set-photo", async (ctx) => {
    const entity = requireActionEntity(ctx);
    const a = (ctx.args ?? {}) as Record<string, unknown>;
    let fileId = text(a.file_id);
    const url = text(a.image_url);
    if (!fileId && !url) return { ok: false, error: "Say which picture: file_id from upload-photo, or an https image_url." };
    if (fileId && url) return { ok: false, error: "Give file_id or image_url, not both." };
    if (!ctx.userId) return { ok: false, error: "Nobody to change it as: sign in again." };
    const orgSlug = (await platform().orgs.get(ctx.orgId).catch(() => null))?.slug ?? "";
    const bearer = orgSlug ? await platform().auth.mintSession({ userId: ctx.userId }).catch(() => null) : null;
    if (!bearer) return { ok: false, error: "Nobody to change it as: sign in again." };
    if (fileId) {
      if (!UUID.test(fileId)) return { ok: false, error: "file_id is the id upload-photo returned." };
      const described = ((await platform().files.describe(ctx.orgId, [fileId]).catch(() => null)) ?? [])[0];
      if (!described) return { ok: false, error: "There is no such file in this workspace's Files." };
      if (described.kind !== "image") return { ok: false, error: `${described.filename} is not a picture.` };
    } else {
      if (!/^https:\/\//i.test(url!)) return { ok: false, error: "image_url must be an https address." };
      const kept = await storePickedImage(ctx.orgId, url!, null, { kind: "web", original_url: url!, at: new Date().toISOString() });
      if (kept.fileId === null) return { ok: false, error: `${kept.why} Try another picture.` };
      fileId = kept.fileId;
    }
    const set = await setMainPhoto({ orgId: ctx.orgId, orgSlug, bearer, entityKind: entity.kind, entityId: entity.id, fileId });
    if ("refused" in set) return { ok: false, error: set.refused.message };
    return { ok: true, summary: "Its photo is set.", data: { file_id: fileId, image_path: set.image_path, previous_image_path: set.previous_image_path } };
  });
  platform().actions.registerUndo("core-scan.set-photo", (result, uctx) => {
    const d = result as { ok?: unknown; data?: { image_path?: string; previous_image_path?: string | null } } | null;
    if (d?.ok !== true || !d.data?.image_path || d.data.image_path === d.data.previous_image_path || !uctx.entity) return null;
    return {
      action_id: "core-scan:put-back-main-photo",
      args: { entity_kind: uctx.entity.kind, entity_id: uctx.entity.id, made: d.data.image_path, ...(d.data.previous_image_path ? { previous: d.data.previous_image_path } : {}) },
    };
  });
}
