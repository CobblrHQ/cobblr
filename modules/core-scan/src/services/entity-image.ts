// Auto-fetch a representative image for an entity from a text query — so the
// user does NOTHING. Reuses the exact pipeline that gives a scanned product its
// photo: DDG image search → pick the best title match → download into the
// workspace file store → set the entity's image_path. Best-effort + FREE (no AI).
//
// Used for 3D printers (query "<manufacturer> <model> 3D printer"), so a
// connected printer just shows its product photo. The image lands in the user's
// OWN file store (not bundled in the app), which also keeps us clear of shipping
// manufacturer photos.

import { platform } from "@cobblr/platform-contract";
import { pictureOptions } from "./picture-options.js";
import { pickPhotoOf } from "./shows-the-thing.js";
import { guardedImageFetch } from "./enrich.js";
import { curatedImageUrl } from "./curated-images.js";
import { browserImageHeaders } from "./image-fetch-headers.js";
import { deriveImageQuery, withoutUnitNumber } from "./ddg-images.js";
import { scanTargetOf } from "./scan-target.js";
import { fileIdOfImagePath } from "./record-photo-searches.js";
import type { PhotoSource } from "@cobblr/platform-contract/photo-source";
import { apiFetch, selfOrigin } from "@cobblr/platform-contract/self-api";

const INTERNAL_API = selfOrigin();
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** Why a picture could not be kept, in words for the person who picked it. */
export type StoreOutcome = { fileId: string } | { fileId: null; why: string };

/** A picture fetched from the web and checked, not yet stored anywhere: what a
 *  suggestion holds until a person says Use it (#7447). */
export interface FetchedImage {
  bytes: Uint8Array;
  mimeType: string;
  filename: string;
}

/** Fetch an external image (SSRF-guarded, size/timeout-bounded) and check it
 *  is a picture. Stores nothing. Never throws; a refusal says why. */
/** `gone`: the site answered, and the picture is not there to be had (refused,
 *  missing, not a picture). A timeout or a site that could not be reached is
 *  not: it may answer next time. */
export async function fetchImage(imageUrl: string): Promise<{ image: FetchedImage } | { image: null; why: string; gone: boolean }> {
  try {
    const dl = await guardedImageFetch(imageUrl, { headers: browserImageHeaders(imageUrl), signal: AbortSignal.timeout(8_000) });
    if (!dl.ok) {
      if (dl.status === 401 || dl.status === 403) return { image: null, why: "That site doesn't allow its pictures to be saved elsewhere.", gone: true };
      if (dl.status === 404 || dl.status === 410) return { image: null, why: "That picture is no longer on the site it came from.", gone: true };
      return { image: null, why: `That site answered with an error (${dl.status}) instead of the picture.`, gone: dl.status < 500 && dl.status !== 408 && dl.status !== 429 };
    }
    const declared = Number(dl.headers.get("content-length") ?? 0);
    if (declared && declared > MAX_IMAGE_BYTES) return { image: null, why: "That picture is too large to keep (over 10 MB).", gone: true };
    const blob = await dl.blob();
    if (blob.size > MAX_IMAGE_BYTES) return { image: null, why: "That picture is too large to keep (over 10 MB).", gone: true };
    if (blob.size === 0 || (blob.type && !blob.type.startsWith("image/"))) return { image: null, why: "That address gave back a page, not a picture.", gone: true };
    const filename = (imageUrl.split("/").pop() ?? "image").split("?")[0] || "image.jpg";
    return { image: { bytes: new Uint8Array(await blob.arrayBuffer()), mimeType: blob.type || "image/jpeg", filename } };
  } catch (err) {
    const e = err as Error;
    if (e.name === "TimeoutError" || e.name === "AbortError") return { image: null, why: "That site took too long to send the picture.", gone: false };
    if (e.name === "StockPreviewRefused") return { image: null, why: "That is a stock agency's watermarked preview.", gone: true };
    if (/blocked/i.test(e.message)) return { image: null, why: "That address can't be reached from here.", gone: false };
    return { image: null, why: "That site couldn't be reached.", gone: false };
  }
}

/** Store a fetched picture in the workspace file store, through the platform
 *  files seam (in-process), NOT the HTTP upload route: a system-fetched image
 *  is not a user upload, so it must bypass any gate on that route (e.g. the
 *  trial tier withholds user uploads). */
export async function storeFetchedImage(orgId: string, image: FetchedImage, photoSource: PhotoSource): Promise<string | null> {
  const written = await platform().files.write(orgId, image.bytes, { filename: image.filename, mimeType: image.mimeType, photoSource });
  return written?.fileId ?? null;
}

/** Fetch an external image and store it in the workspace file store. Never
 *  throws; a refusal says why. */
export async function storeImageFrom(orgId: string, imageUrl: string, photoSource?: PhotoSource): Promise<StoreOutcome> {
  const got = await fetchImage(imageUrl);
  if (!got.image) return { fileId: null, why: got.why };
  try {
    const fileId = await storeFetchedImage(orgId, got.image, photoSource ?? { kind: "web", original_url: imageUrl, at: new Date().toISOString() });
    return fileId ? { fileId } : { fileId: null, why: "The picture came, but storing it failed." };
  } catch {
    return { fileId: null, why: "The picture came, but storing it failed." };
  }
}

/** storeImageFrom, for a caller that only needs the file. */
export async function fetchAndStoreImage(orgId: string, imageUrl: string): Promise<string | null> {
  return (await storeImageFrom(orgId, imageUrl)).fileId;
}

/** Keep the picture a person picked from a strip. The strip shows each
 *  picture through its search engine's copy; the pick names the original. A
 *  host that will not hand its original to another server (hotlink rules, a
 *  403) still showed the person a picture, so that picture is what is kept.
 *  Only when neither comes does it say no, with the reason. */
export async function storePickedImage(orgId: string, url: string, shownUrl?: string | null, photoSource?: PhotoSource): Promise<StoreOutcome> {
  // The copy shown is still the picture at `url`: the file says that address.
  const source = photoSource ?? { kind: "web" as const, original_url: url, at: new Date().toISOString() };
  const original = await storeImageFrom(orgId, url, source);
  if (original.fileId || !shownUrl || shownUrl === url) return original;
  const shown = await storeImageFrom(orgId, shownUrl, source);
  return shown.fileId ? shown : original;
}

/** Search the web for a representative image of `query`, store the best match in
 *  the file store, and set it as `entityKind:entityId`'s image_path. Returns the
 *  new image_path, or null. Best-effort: never throws. */
export async function enrichEntityImage(opts: {
  orgId: string;
  orgSlug: string;
  bearer: string;
  entityKind: string;
  entityId: string;
  query: string;
  unitless?: string | null;
  /** For an INSTANCE entity (e.g. a machine in the "3d-printers" instance) the
   *  CRUD route is /instances/<instance>/items/<id>, not the base module route —
   *  the base PATCH filters by instance and would 404. */
  instance?: string | null;
  /** A SPECIFIC image url the user picked (interactive web-image picker). When
   *  set, skip the curated/search auto-pick and store exactly this one. */
  imageUrl?: string | null;
  /** The record's own name and maker, for judging a searched picture. */
  name?: string | null;
  brand?: string | null;
}): Promise<string | null> {
  try {
    const [moduleName, type] = opts.entityKind.split(":");
    if (!moduleName || !type) return null;
    // A user-picked url wins outright. Otherwise: curated catalog first
    // (hand-picked, correct model), then the DDG image search (best-effort).
    let imageUrl = opts.imageUrl ?? null;
    if (!imageUrl) {
      imageUrl = await curatedImageUrl(opts.query);
      if (!imageUrl) {
        const results = (await pictureOptions({ query: opts.query, unitless: opts.unitless })).items;
        imageUrl = pickPhotoOf(results, { name: opts.name ?? opts.query, brand: opts.brand ?? null })?.url ?? null;
      }
    }
    if (!imageUrl) return null;
    const fileId = (await storeImageFrom(opts.orgId, imageUrl, { kind: "web", original_url: imageUrl, query: opts.query, at: new Date().toISOString() })).fileId;
    if (!fileId) return null;
    return setEntityImageFile({ ...opts, fileId });
  } catch (err) {
    console.error("[core-scan] entity-image enrich failed:", (err as Error).message);
    return null;
  }
}

/** The image_path a stored file renders at. One spelling, because the scan
 *  inbox, the entity picker and this module's own enrich all point records at
 *  the same file store. */
export function imagePathForFile(orgSlug: string, fileId: string): string {
  return `/api/v1/orgs/${orgSlug}/modules/core-files/files/${fileId}/raw?variant=medium`;
}

/** Point an entity at a file ALREADY in the store: a scan's catalog picture
 *  handed to the record it matched, with no second download. The "Already
 *  tracked" banner offers this when the tracked record has no picture and the
 *  scan just found one. Best-effort like the enrich; null on any failure. */
export async function setEntityImageFile(opts: {
  orgSlug: string;
  bearer: string;
  entityKind: string;
  entityId: string;
  instance?: string | null;
  fileId: string;
}): Promise<string | null> {
  const imagePath = imagePathForFile(opts.orgSlug, opts.fileId);
  return (await setEntityImagePath(opts, imagePath)) ? imagePath : null;
}

/** Why a record's photo was not changed, in the record's own words: its
 *  update route's status and sentence (a member without the right to change
 *  it is told so, #9396), or a plain "try again" when no answer came. */
export type PhotoRefusal = { status: number; message: string };
const NOT_CHANGED: PhotoRefusal = { status: 409, message: "The record's photo could not be changed. Try again." };

/** PATCH a record's image_path to exactly this value (a file's address, an
 *  older outside address being put back by Undo, or nothing). Answers the
 *  record's refusal when it says no, so a caller never turns "you may not"
 *  into "try again". */
export async function writeImagePath(
  opts: { orgSlug: string; bearer: string; entityKind: string; entityId: string; instance?: string | null },
  imagePath: string | null,
): Promise<{ ok: true } | { ok: false; refused: PhotoRefusal }> {
  try {
    const [moduleName, type] = opts.entityKind.split(":");
    if (!moduleName || !type) return { ok: false, refused: NOT_CHANGED };
    // Set image_path via the entity's CRUD route (loopback only, carries the
    // bearer). Instance items live under /instances/<instance>/items/<id>.
    const route = opts.instance
      ? `/api/v1/orgs/${opts.orgSlug}/instances/${opts.instance}/items/${opts.entityId}`
      : `/api/v1/orgs/${opts.orgSlug}/modules/${moduleName}/${type}s/${opts.entityId}`;
    const patch = await apiFetch(`${INTERNAL_API}${route}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${opts.bearer}`, "Content-Type": "application/json" },
      body: JSON.stringify({ image_path: imagePath }),
    });
    if (patch.ok) return { ok: true };
    const said = ((await patch.json().catch(() => null)) as { error?: { message?: unknown } } | null)?.error?.message;
    // A refusal the person can act on keeps its words and status; a server
    // fault or an answer without words stays a "try again".
    if (patch.status < 500 && typeof said === "string" && said.trim()) return { ok: false, refused: { status: patch.status, message: said } };
    return { ok: false, refused: NOT_CHANGED };
  } catch (err) {
    console.error("[core-scan] entity-image set failed:", (err as Error).message);
    return { ok: false, refused: NOT_CHANGED };
  }
}

/** writeImagePath, for a caller that only needs to know whether it went. */
export async function setEntityImagePath(
  opts: { orgSlug: string; bearer: string; entityKind: string; entityId: string; instance?: string | null },
  imagePath: string | null,
): Promise<boolean> {
  return (await writeImagePath(opts, imagePath)).ok;
}

/** Make a stored picture the record's main photo, keeping the one it had.
 *
 *  The photo it replaces is never thrown away: it is put in the record's
 *  photos (an attachment), where it stays one tap from being main again. The
 *  owner's main picture was a VIN label he needed; AI Pick replacing it must
 *  not lose it (#4515). The new one is attached too, so the strip shows every
 *  picture the record has had, the main one first. Returns the address the
 *  record had, for Undo. */
export async function setMainPhoto(opts: {
  orgId: string;
  orgSlug: string;
  bearer: string;
  entityKind: string;
  entityId: string;
  instance?: string | null;
  fileId: string;
}): Promise<{ image_path: string; previous_image_path: string | null } | { refused: PhotoRefusal }> {
  const [sourceModule, sourceType] = opts.entityKind.split(":");
  if (!sourceModule || !sourceType) return { refused: NOT_CHANGED };
  const before = await platform().entities.lookup(opts.orgId, opts.entityKind, opts.entityId).catch(() => null);
  const previous = (before?.image_path ?? (before?.fields as { image_path?: unknown } | undefined)?.image_path ?? null) as string | null;
  // An item in a collection is changed through the collection's own route.
  const instance = opts.instance ?? before?.instance ?? null;
  // The record is changed first: one that refuses (a member who may not edit
  // it) is left as it was, with no picture attached to it (#9396).
  const image_path = imagePathForFile(opts.orgSlug, opts.fileId);
  const wrote = await writeImagePath({ ...opts, instance }, image_path);
  if (!wrote.ok) return { refused: wrote.refused };
  const keep = async (fileId: string) => {
    await platform()
      .files.attach(opts.orgId, { fileId, source_module: sourceModule, source_type: sourceType, source_id: opts.entityId, role: "gallery" })
      .catch((err: Error) => console.error("[core-scan] keeping a photo on the record failed:", err.message));
  };
  const previousFile = fileIdOfImagePath(previous);
  if (previousFile && previousFile !== opts.fileId) await keep(previousFile);
  await keep(opts.fileId);
  return { image_path, previous_image_path: previous || null };
}

/** The image-search phrase for an entity, derived server-side from its own
 *  name / brand / fields. Shared by the options strip and the auto-fetch so
 *  they can never search differently for the same thing. */
export async function derivedQueryFor(
  orgId: string,
  kind: string,
  id: string,
  override?: string | null,
): Promise<{ query: string | null; unitless: string | null; brand: string | null; name: string | null; resolved: boolean }> {
  const e = await platform().entities.lookup(orgId, kind, id).catch(() => null);
  // `resolved` separates "this kind has no single-entity resolver" (a wiring
  // gap) from "resolved fine but there's nothing to search for" (a data gap).
  if (!e) return { query: (override ?? "").trim() || null, unitless: null, brand: null, name: null, resolved: false };
  const fields = (e.fields ?? {}) as Record<string, unknown>;
  // The custom-field bag lives under `metadata` for the physical kinds; merge
  // it so a declared author/director/colour sharpens the phrase just like a
  // native column does.
  const meta = (fields.metadata ?? {}) as Record<string, unknown>;
  const merged = { ...meta, ...fields };
  const brand = typeof merged.manufacturer === "string" ? (merged.manufacturer as string) : null;
  const laser = "bed_size_laser" in merged || "tube_type" in merged;
  const model = typeof merged.family === "string" ? merged.family.trim() : "";
  const hardwareName = laser ? model && brand?.trim() ? `${model} laser cutter` : null : e.title;
  const phrase = (name: string | null) =>
    deriveImageQuery({ name, brand, fields: merged, override: override ?? null, collection: e.instance ?? null });
  // A machine's or a tool's "#2" says which of the owner's own it is, and is
  // left out. Any other thing's is kept, and dropped only if nothing answers.
  const searchedName = hardwareName && (await isMachineOrTool(orgId, kind, `${e.instance ?? ""} ${typeof merged.category === "string" ? merged.category : ""}`))
    ? withoutUnitNumber(hardwareName)
    : hardwareName;
  const query = phrase(searchedName);
  const bare = searchedName && !override?.trim() ? phrase(withoutUnitNumber(searchedName)) : null;
  return { query, unitless: bare === query ? null : bare, brand, name: e.title, resolved: true };
}

async function isMachineOrTool(orgId: string, kind: string, filedAs: string): Promise<boolean> {
  if (/(^|[\s_-])(tools?|machines?|equipment)($|[\s_-])/i.test(filedAs)) return true;
  try {
    // The kind's own module says what one of its records is called.
    return (await scanTargetOf(orgId, kind))?.scannable.noun === "machine";
  } catch {
    return false;
  }
}
