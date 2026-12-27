import { canonicalLink } from "@cobblr/platform-contract/link-key";
// Save from a link (#9880): a page address on a table that makes records from
// files becomes a record, read by a plain request.
//
// Two steps, the way every import here works: PREVIEW says what a page
// offers (its name, credit, license, pictures, the files it links to) and
// changes nothing; SAVE re-reads the page, takes only what the person kept
// (and only what the page really offered: an address in the request that the
// page did not offer is never fetched), downloads it and hands it to the same
// intake a dropped file goes through (instance-file-intake.ts: deduped by
// bytes, one record per link, the source link kept on it).
//
// What it will not do, and says in words:
//   - run a page's script or sign in as anyone: a page that needs either is
//     reported ("MakerWorld gives its files to people in a browser"),
//     and what could be read (a name from the address, the link) is kept;
//   - fetch files from a site the table's bundle marks `files: "never"` (a
//     site that signs you in for files, or whose terms forbid fetching them by
//     program): its page is read for name, credit and pictures, and the
//     bundle's guide for downloading by hand is shown instead;
//   - reach anything the workspace's egress policy refuses: every request,
//     the page, each picture and each file, goes through
//     platform().egress.guardedFetch, which pins each hop's address.
//
// The kernel's own modules (the session signer, the databases, the intake) are
// imported inside the functions that need them, so the reading and the saving
// logic load, and are tested, without a database or an environment.
//
// The fetch is passed in (`Fetcher`) so a test supplies pages as fixtures and
// no test ever reaches a real site.
import { productName } from "./product-name.js";
import { platform, type FileIntakeDecl, type FileLinkSite } from "@cobblr/platform-contract";
import { apiFetch, selfOrigin } from "@cobblr/platform-contract/self-api";
import type { intakeFiles, IntakeLineIn, IntakeOutcome } from "./instance-file-intake.js";
import { readPageFacts, siteOf, whyUnreadable, type LinkedFile, type PageFacts } from "./link-page.js";

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

/** The fetcher a request uses: this workspace's own egress policy, per hop. */
export function egressFetcher(orgId: string): Fetcher {
  return (url, init) => platform().egress.guardedFetch(orgId, url, init);
}

/** Everything a save reaches outside this file's own logic. The defaults are
 *  the real doors (the workspace's egress, core-files, the table's own intake);
 *  a test passes fixtures and no real page or site is ever reached. */
export interface LinkDeps {
  fetcher: Fetcher;
  /** The record this link already made on the table, if any. */
  findExisting(url: string): Promise<string | null>;
  /** The table's own spelling of a choice for this site, if it has one. */
  siteChoice(field: string, site: string): Promise<string | null>;
  maxBytes(filename: string, mime: string): number;
  /** Keep bytes as a file in Files (deduped by bytes). */
  store(bytes: Uint8Array, filename: string, mime: string): Promise<{ fileId: string; existed: boolean; mimeType: string } | null>;
  /** Unpack a zip through the one zip door. */
  unzip(bytes: Uint8Array, filename: string, zipTag: string): Promise<IntakeLineIn[] | { why: string }>;
  intake: typeof intakeFiles;
}

export function realDeps(ctx: LinkCtx): LinkDeps {
  const { orgId } = ctx;
  let folder: Promise<string | null> | null = null;
  return {
    fetcher: egressFetcher(orgId),
    findExisting: (url) => recordForLink(ctx, url).catch(() => null),
    siteChoice: async (field, site) => {
      const { listKindsForOrg } = await import("./entities.js");
      const { kindForInstance } = await import("./instance-file-intake.js");
      const k = kindForInstance(await listKindsForOrg(orgId), ctx.instance);
      return k ? choiceFor(orgId, k.id, field, site) : null;
    },
    maxBytes: (filename, mime) => platform().http.uploadSizeFor(filename, mime).maxBytes,
    store: async (bytes, filename, mime) => {
      const w = await platform().files.write(orgId, bytes, { filename, mimeType: mime });
      if (!w) return null;
      if (ctx.decl.folder && !w.existed) {
        folder ??= platform().files.ensureFolder(orgId, [ctx.decl.folder!]).catch(() => null);
        const id = await folder;
        if (id) await platform().files.fileInto(orgId, w.fileId, id).catch(() => null);
      }
      return { fileId: w.fileId, existed: !!w.existed, mimeType: w.mimeType };
    },
    unzip: (bytes, filename, zipTag) => unpackZip(ctx, bytes, filename, zipTag),
    intake: async (o) => (await import("./instance-file-intake.js")).intakeFiles(o),
  };
}

const PAGE_MAX_BYTES = 3 * 1024 * 1024;
const IMAGE_MAX_BYTES = 12 * 1024 * 1024;
const PAGE_TIMEOUT_MS = 20_000;
const FILE_TIMEOUT_MS = 180_000;
const FILES_PER_SAVE = 12;
const TOTAL_FILE_BYTES = 600 * 1024 * 1024;
const ua = (): string => `${productName()}-save-from-a-link (one page, read on a person's request; not a browser)`;

export interface LinkGuide {
  title: string;
  steps: string[];
}

/** What a pasted address turned out to be. */
export interface LinkPreview {
  /** The address as kept on the record. */
  url: string;
  site: string;
  /** False when the page could not be read at all; `name` is then the address's own words. */
  readable: boolean;
  name: string | null;
  name_from_address: boolean;
  designer: string | null;
  license: string | null;
  description: string | null;
  images: string[];
  files: LinkedFile[];
  /** Whether this site's files may be fetched at all. */
  files_allowed: boolean;
  /** In words, what could not be done and why. Shown as they are. */
  notes: string[];
  /** How to get the files by hand, from the bundle, when they are not fetched. */
  guide: LinkGuide | null;
  /** The record this link already made, so a second save changes nothing. */
  existing_record_id: string | null;
}

export type LinkRefusal = { ok: false; code: string; message: string };

/** Tidy an address a person pasted: https assumed, no sign-in in it, no fragment. */
export function cleanLink(raw: unknown): { ok: true; url: string } | LinkRefusal {
  const t = typeof raw === "string" ? raw.trim() : "";
  if (!t) return { ok: false, code: "no_link", message: "Paste the address of a page." };
  if (t.length > 2000) return { ok: false, code: "bad_link", message: "That address is too long." };
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    return { ok: false, code: "bad_link", message: "That does not look like an address." };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, code: "bad_link", message: "Only web addresses (http or https) can be saved." };
  if (u.username || u.password) return { ok: false, code: "bad_link", message: "An address with a name and password in it is not kept; paste the plain address." };
  if (!u.hostname.includes(".") && !/^\[/.test(u.hostname)) return { ok: false, code: "bad_link", message: "That does not look like a web address." };
  u.hash = "";
  return { ok: true, url: u.href };
}

/** The same page, spelled differently: scheme, www, trailing slash, tracking. */
export function sameLink(a: string, b: string): boolean {
  try { return canonicalLink(a) === canonicalLink(b); } catch { return a === b; }
}

/** The rule a bundle declared for this host (the host itself or any of its subdomains). */
export function siteRuleFor(decl: FileIntakeDecl, host: string): FileLinkSite | null {
  const h = host.toLowerCase().replace(/^www\./, "");
  return (decl.from_link?.sites ?? []).find((s) => h === s.host.toLowerCase() || h.endsWith(`.${s.host.toLowerCase()}`)) ?? null;
}

/** A name from the words in an address, for a page nothing could be read from. */
export function nameFromAddress(url: string): string | null {
  try {
    const parts = new URL(url).pathname.split("/").filter(Boolean).map((p) => decodeURIComponent(p));
    const last = [...parts].reverse().find((p) => /[a-z]{3}/i.test(p) && !/^(models?|things?|thing:\d+|en|de|fr|es|pages?|view|detail)$/i.test(p));
    const words = (last ?? "").replace(/^\d+[-_]/, "").replace(/\.(html?|php)$/i, "").replace(/[-_+]+/g, " ").replace(/\s+/g, " ").trim();
    return words ? words.charAt(0).toUpperCase() + words.slice(1) : null;
  } catch {
    return null;
  }
}

function failureWords(err: unknown, site: string): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/^egress:/i.test(msg)) return `${productName()}'s outbound rules do not allow reaching ${site || "that address"}.`;
  if (/abort|timeout|timed out/i.test(msg)) return `${site || "That site"} took too long to answer.`;
  return `${site || "That site"} could not be reached.`;
}

async function readCapped(res: Response, max: number, truncate: boolean): Promise<Uint8Array | null> {
  const declared = Number(res.headers.get("content-length"));
  if (!truncate && Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(await res.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      if (!truncate) return null;
      chunks.push(value.subarray(0, value.byteLength - (total - max)));
      break;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

function decodeBody(bytes: Uint8Array, contentType: string | null): string {
  const charset = /charset\s*=\s*"?([\w-]+)/i.exec(contentType ?? "")?.[1] ?? /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(new TextDecoder("latin1").decode(bytes.subarray(0, 2048)))?.[1];
  try {
    return new TextDecoder(charset ?? "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

interface PageRead {
  facts: PageFacts | null;
  /** Why nothing could be read; null when the page was read. */
  unreadable: string | null;
}

async function readPage(fetcher: Fetcher, url: string, accept: readonly string[]): Promise<PageRead> {
  const site = siteOf(url);
  let res: Response;
  try {
    res = await fetcher(url, {
      method: "GET",
      headers: { "User-Agent": ua(), Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5", "Accept-Language": "en" },
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    });
  } catch (err) {
    return { facts: null, unreadable: failureWords(err, site) };
  }
  const finalUrl = res.url || url;
  const type = res.headers.get("content-type");
  if (res.ok && type && !/html|xml|text\/plain/i.test(type)) {
    await res.body?.cancel().catch(() => undefined);
    return { facts: null, unreadable: "That address is a file, not a page. Drop the file on the table with Import instead." };
  }
  let html = "";
  try {
    const bytes = await readCapped(res, PAGE_MAX_BYTES, true);
    html = bytes ? decodeBody(bytes, type) : "";
  } catch (err) {
    return { facts: null, unreadable: failureWords(err, site) };
  }
  const why = whyUnreadable({ status: res.status, requested: url, finalUrl, headers: res.headers, html });
  if (why) return { facts: null, unreadable: why };
  return { facts: readPageFacts(html, finalUrl, accept), unreadable: null };
}

const wants = (decl: FileIntakeDecl): { images: boolean; accept: string[] } => ({
  images: (decl.companions ?? []).some((c) => c.accept.some((a) => a === "image/*" || a.startsWith("image/"))),
  // A zip a page links to is unpacked by the same door a dropped zip is, so it is always worth offering.
  accept: [...decl.accept, ...(decl.group === "zip" ? ["application/zip"] : []), ...(decl.companions ?? []).filter((c) => !c.accept.every((a) => a.startsWith("image/"))).flatMap((c) => c.accept)],
});

/** The record a link already made on this table, if any. */
async function recordForLink(ctx: LinkCtx, url: string): Promise<string | null> {
  const { orgId, slug, userId, instance, decl } = ctx;
  const field = decl.from_link?.fields?.url;
  if (!field) return null;
  const { listKindsForOrg } = await import("./entities.js");
  const { kindForInstance } = await import("./instance-file-intake.js");
  const { signSession } = await import("../auth/jwt.js");
  const k = kindForInstance(await listKindsForOrg(orgId), instance);
  const list = k?.endpoints?.list;
  if (!k || !list) return null;
  const session = await signSession(userId);
  const base = `${selfOrigin()}/api/v1/orgs/${encodeURIComponent(slug)}/instances/${encodeURIComponent(instance)}`;
  const res = await apiFetch(`${base}${list}?intake_link=${encodeURIComponent(url)}&intake_link_field=${encodeURIComponent(field)}`, { headers: { Authorization: `Bearer ${session}` } }).catch(() => null);
  if (!res?.ok) return null;
  const body = (await res.json().catch(() => null)) as { items?: Array<{ id?: string; metadata?: Record<string, unknown> | null; fields?: { metadata?: Record<string, unknown> | null } }> } | null;
  for (const it of body?.items ?? []) {
    const m = it.metadata ?? it.fields?.metadata ?? {};
    const have = typeof m[field] === "string" ? (m[field] as string) : "";
    if (it.id && have && sameLink(have, url)) return it.id;
  }
  return null;
}

/** The file intake a table's bundle declared, or null when it has none. */
export async function declaredIntake(orgId: string, instance: string): Promise<FileIntakeDecl | null> {
  const { listInstances } = await import("./instances.js");
  const { listOverrides } = await import("./entity-kind-overrides.js");
  const row = (await listInstances(orgId)).find((i) => i.instance_name === instance);
  const declared = row
    ? ((await listOverrides(orgId)).find((o) => o.target_kind === "instance" && o.target_id === `${row.module_name}:${instance}`)?.config as
        | { file_intake?: FileIntakeDecl | null }
        | undefined)
    : undefined;
  const decl = declared?.file_intake;
  return row && decl && Array.isArray(decl.accept) && decl.role ? decl : null;
}

export interface LinkCtx {
  orgId: string;
  slug: string;
  userId: string;
  instance: string;
  decl: FileIntakeDecl;
}

export async function previewLink(ctx: LinkCtx, rawUrl: unknown, deps: LinkDeps = realDeps(ctx)): Promise<{ ok: true; preview: LinkPreview } | LinkRefusal> {
  if (!ctx.decl.from_link) return { ok: false, code: "no_from_link", message: "This table does not save from a link." };
  const clean = cleanLink(rawUrl);
  if (!clean.ok) return clean;
  const { accept, images: wantsImages } = wants(ctx.decl);
  const read = await readPage(deps.fetcher, clean.url, accept);
  const facts = read.facts;
  const site = facts?.site ?? siteOf(clean.url);
  const rule = siteRuleFor(ctx.decl, site);
  const notes: string[] = [];
  let guide: LinkGuide | null = null;
  const filesAllowed = rule?.files !== "never";

  if (read.unreadable) notes.push(read.unreadable);
  const offered = facts?.files ?? [];
  if (!filesAllowed) {
    notes.push(rule?.reason ?? `${site} does not give its files to a plain request.`);
    guide = rule?.guide ?? null;
  } else if (facts && !offered.length) {
    notes.push(`${site} shows no file this table keeps on the page itself. The name, credit and pictures can be saved; add the files by hand.`);
    guide = rule?.guide ?? null;
  }
  if (read.unreadable) guide = rule?.guide ?? guide;

  const name = facts?.title ?? nameFromAddress(clean.url);
  const existing = await deps.findExisting(clean.url);
  return {
    ok: true,
    preview: {
      url: clean.url,
      site,
      readable: !read.unreadable,
      name,
      name_from_address: !facts?.title && !!name,
      designer: facts?.designer ?? null,
      license: facts?.license ?? null,
      description: facts?.description ?? null,
      images: wantsImages ? (facts?.images ?? []) : [],
      files: filesAllowed ? offered : [],
      files_allowed: filesAllowed,
      notes,
      guide,
      existing_record_id: existing,
    },
  };
}

export interface SavedLink {
  ok: true;
  record_id: string | null;
  title: string;
  created: boolean;
  outcomes: IntakeOutcome[];
  kept: { images: number; files: number };
  /** What was asked for or offered and not kept, with why. */
  skipped: Array<{ what: string; why: string }>;
  notes: string[];
  guide: LinkGuide | null;
  url: string;
}

type Got = { bytes: Uint8Array; mime: string } | { why: string };

async function download(fetcher: Fetcher, url: string, max: number, timeoutMs: number, kind: "image" | "file"): Promise<Got> {
  let res: Response;
  try {
    res = await fetcher(url, { method: "GET", headers: { "User-Agent": ua(), Accept: kind === "image" ? "image/*" : "*/*" }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    return { why: failureWords(err, siteOf(url)) };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return { why: res.status === 401 || res.status === 403 ? `${siteOf(url)} asks for a sign-in for this ${kind}.` : `${siteOf(url)} answered HTTP ${res.status}.` };
  }
  const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  // A link that was meant to be a file but answers with a page is nearly always a sign-in wall.
  if (/^text\/html|^application\/xhtml/.test(type)) {
    await res.body?.cancel().catch(() => undefined);
    return { why: `${siteOf(url)} sent a web page where the ${kind} should be (it likely needs a sign-in).` };
  }
  if (kind === "image" && type && !type.startsWith("image/")) {
    await res.body?.cancel().catch(() => undefined);
    return { why: "It is not a picture." };
  }
  let bytes: Uint8Array | null;
  try {
    bytes = await readCapped(res, max, false);
  } catch (err) {
    return { why: failureWords(err, siteOf(url)) };
  }
  if (!bytes) return { why: `Bigger than the ${Math.round(max / 1024 / 1024)} MB a ${kind} may be.` };
  if (!bytes.byteLength) return { why: "It was empty." };
  return { bytes, mime: type };
}

const IMAGE_EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif" };

function pictureName(url: string, mime: string, n: number): string {
  let base = "";
  try {
    base = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
  } catch {
    /* none */
  }
  base = base.replace(/[\u0000-\u001f/\\]/g, "").slice(0, 80);
  const ext = IMAGE_EXT[mime] ?? "jpg";
  return /\.(jpe?g|png|webp|gif|avif)$/i.test(base) ? base : `${base.replace(/\.[a-z0-9]{1,5}$/i, "") || `picture-${n + 1}`}.${ext}`;
}

/** A choice of a field written in the host's own words (model_source: MakerWorld for makerworld.com). */
async function choiceFor(orgId: string, kindId: string, field: string, site: string): Promise<string | null> {
  const { meta } = await import("../db/meta.js");
  const def = await meta
    .selectFrom("module_field_defs")
    .select(["choices"])
    .where("org_id", "=", orgId)
    .where("entity_kind", "=", kindId)
    .where("name", "=", field)
    .executeTakeFirst();
  const c = (def as { choices?: unknown } | undefined)?.choices;
  const choices = Array.isArray(c) ? c.filter((x): x is string => typeof x === "string") : [];
  const stem = site.replace(/^www\./, "").split(".")[0]!.toLowerCase();
  return choices.find((x) => x.trim().toLowerCase() === stem) ?? null;
}

const short = (v: string | null | undefined, n: number): string | undefined => (v && v.trim() ? v.trim().slice(0, n) : undefined);

/** The lines of a zip a page linked to, through the one zip door, tagged to the record's zip. */
async function unpackZip(ctx: LinkCtx, bytes: Uint8Array, filename: string, zipTag: string): Promise<IntakeLineIn[] | { why: string }> {
  const { signSession } = await import("../auth/jwt.js");
  const session = await signSession(ctx.userId);
  const form = new FormData();
  form.append("file", new Blob([bytes as unknown as ArrayBuffer], { type: "application/zip" }), filename);
  if (ctx.decl.folder) form.append("folder_path", ctx.decl.folder);
  const res = await apiFetch(`${selfOrigin()}/api/v1/orgs/${encodeURIComponent(ctx.slug)}/modules/core-files/files/import-zip`, { method: "POST", headers: { Authorization: `Bearer ${session}` }, body: form });
  if (!res.ok) {
    const err = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    return { why: err?.error?.message ?? `The zip could not be unpacked (HTTP ${res.status}).` };
  }
  const body = (await res.json()) as { lines?: IntakeLineIn[] };
  return (body.lines ?? []).map((l) => ({ ...l, zip: zipTag }));
}

export async function saveLink(
  ctx: LinkCtx,
  input: { url: unknown; keepImages?: string[] | null; keepFiles?: string[] | null; name?: string | null; values?: Record<string, string> },
  deps: LinkDeps = realDeps(ctx),
): Promise<SavedLink | LinkRefusal> {
  const pv = await previewLink(ctx, input.url, deps);
  const fetcher = deps.fetcher;
  if (!pv.ok) return pv;
  const p = pv.preview;
  const { orgId, decl } = ctx;
  const title = short(input.name, 200) ?? p.name;
  if (!title) return { ok: false, code: "no_name", message: "Nothing on the page names it. Say what to call it." };

  const skipped: Array<{ what: string; why: string }> = [];
  // Only what the page itself offered, and only what was kept: the address a
  // request names is checked against the page, never fetched on its word.
  const pick = (offered: string[], keep: string[] | null | undefined, label: string): string[] => {
    const chosen = keep == null ? offered : offered.filter((u) => keep.includes(u));
    for (const u of keep ?? []) if (!offered.includes(u)) skipped.push({ what: u, why: `The page does not offer that ${label}.` });
    return chosen;
  };
  const imageUrls = pick(p.images, input.keepImages, "picture");
  const fileUrls = pick(p.files.map((f) => f.url), input.keepFiles, "file").slice(0, FILES_PER_SAVE);
  const files = p.files.filter((f) => fileUrls.includes(f.url));

  const lines: IntakeLineIn[] = [];
  const zipTag = title;
  let keptImages = 0;
  let keptFiles = 0;
  const store = async (bytes: Uint8Array, filename: string, mime: string): Promise<IntakeLineIn | null> => {
    const w = await deps.store(bytes, filename, mime);
    if (!w) return null;
    return { status: w.existed ? "duplicate" : "stored", filename, path: `${zipTag}/${filename}`, file_id: w.fileId, mime_type: w.mimeType || mime, zip: zipTag };
  };

  let spent = 0;
  for (const f of files) {
    if (spent >= TOTAL_FILE_BYTES) {
      skipped.push({ what: f.filename, why: "Left out: this link's files are past what one save takes." });
      continue;
    }
    const limit = Math.min(deps.maxBytes(f.filename, f.mime), TOTAL_FILE_BYTES - spent);
    const got = await download(fetcher, f.url, limit, FILE_TIMEOUT_MS, "file");
    if ("why" in got) {
      skipped.push({ what: f.filename, why: got.why });
      continue;
    }
    if (got.mime && got.mime !== "application/octet-stream" && got.mime !== f.mime && !(f.mime === "model/3mf" && got.mime === "application/zip")) {
      skipped.push({ what: f.filename, why: "The download is a different file type than the page offered." });
      continue;
    }
    spent += got.bytes.byteLength;
    if (f.mime === "application/zip") {
      const unpacked = await deps.unzip(got.bytes, f.filename, zipTag);
      if ("why" in unpacked) skipped.push({ what: f.filename, why: unpacked.why });
      else {
        lines.push(...unpacked);
        keptFiles += unpacked.length;
      }
      continue;
    }
    const line = await store(got.bytes, f.filename, f.mime);
    if (line) {
      lines.push(line);
      keptFiles += 1;
    } else skipped.push({ what: f.filename, why: "Could not be stored." });
  }
  for (const [i, u] of imageUrls.entries()) {
    const got = await download(fetcher, u, IMAGE_MAX_BYTES, PAGE_TIMEOUT_MS, "image");
    if ("why" in got) {
      skipped.push({ what: u, why: got.why });
      continue;
    }
    const mime = got.mime.startsWith("image/") ? got.mime : "image/jpeg";
    const line = await store(got.bytes, pictureName(u, mime, i), mime);
    if (line) {
      lines.push(line);
      keptImages += 1;
    } else skipped.push({ what: u, why: "Could not be stored." });
  }

  const fields = decl.from_link?.fields ?? {};
  const metadata: Record<string, string> = {};
  const put = (field: string | undefined, value: string | undefined): void => {
    if (field && field !== "description" && value) metadata[field] = value;
  };
  put(fields.designer, short(p.designer, 200));
  put(fields.license, short(p.license, 120));
  put(fields.url, p.url);
  if (fields.site) put(fields.site, (await deps.siteChoice(fields.site, p.site).catch(() => null)) ?? undefined);
  const description = fields.description === "description" ? short(p.description, 4000) : undefined;
  if (fields.description && fields.description !== "description") put(fields.description, short(p.description, 1000));

  const results = await deps.intake({
    orgId,
    slug: ctx.slug,
    userId: ctx.userId,
    instance: ctx.instance,
    // One link is one record, whatever the table does with loose files.
    decl: { ...decl, group: "zip" },
    lines,
    values: input.values,
    record: { title, description, metadata, existingId: p.existing_record_id, link: p.url, linkField: fields.url },
  });
  const recordId = results.find((r) => r.record_id)?.record_id ?? null;
  const failed = results.filter((r) => r.outcome === "failed");
  if (!recordId) return { ok: false, code: "not_saved", message: failed[0]?.reason ?? "The record could not be made." };
  return {
    ok: true,
    record_id: recordId,
    title,
    created: results.some((r) => r.outcome === "created"),
    outcomes: results,
    kept: { images: keptImages, files: keptFiles },
    skipped,
    notes: p.notes,
    guide: p.guide,
    url: p.url,
  };
}
