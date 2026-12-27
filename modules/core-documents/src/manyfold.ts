// Manyfold (manyfold.app, a self-hosted library of 3D models) as the third
// library: library.find, library.get and library.copy, spoken in Manyfold's own
// API (#9881).
//
// It offers no library.link: Manyfold has no field this adapter may write a
// Cobblr address into, so the panel draws no link-back for it. library.copy
// brings the model's main file (a 3MF, else an STL, STEP or OBJ) into Cobblr
// attached to the record it was asked for; a model is a folder of parts, and
// the rest stay in Manyfold behind "Open in Manyfold".
//
// Held to Manyfold's published description (app/api/v0/openapi.json, "not yet
// v1, subject to breaking changes"): OAuth client credentials at /oauth/token
// (scopes public and read), `application/vnd.manyfold.v0+json`, GET /models
// with page and order and NO text search, a list member of only @id, @type and
// name, paged by `view.next`. A model names its creator and collections only
// by address, lists its files in hasPart (@id, name, encodingFormat), and its
// files' own records carry filename and contentSize. The API serves no picture
// of a model, so none is shown. Every field is optional: a missing one makes a
// plainer item, never a failed find.
//
// Like every adapter, it reaches Manyfold only through ctx.fetch, directly or
// through the person's bridge.

import type { AdapterResponse, BuiltInConnectionDef, BuiltInServiceContext, BuiltInServiceDef } from "@cobblr/platform-contract/services";
import { ADAPTER_TRANSIT_PROPERTY } from "@cobblr/platform-contract/services";
import { platform } from "@cobblr/platform-contract";
import {
  LIBRARY_CAPABILITY_DECLS,
  LIBRARY_COPY,
  LIBRARY_FIND,
  LIBRARY_GET,
  type LibraryCopyInput,
  type LibraryFindInput,
  type LibraryGetInput,
  type LibraryItem,
} from "@cobblr/platform-contract/library";

export const MANYFOLD_GROUP = "manyfold";
const MEDIA = "application/vnd.manyfold.v0+json";
const COPY_MAX = 200 * 1024 * 1024;

const connection: BuiltInConnectionDef = {
  title: "Manyfold",
  summary: "Your library of 3D models, matched to your projects, printer parts and Models. Cobblr links to each model in Manyfold; nothing is copied unless you ask.",
  disconnect: {
    stops: "Matching, previews, and new links or copies from Manyfold stop until you reconnect.",
    keeps: "Existing links stay on records, and files already copied into Cobblr stay in Files.",
  },
  group: MANYFOLD_GROUP,
  config_schema: {
    type: "object",
    properties: {
      base_url: { type: "string", title: "Address", format: "uri", description: "Where Manyfold answers, e.g. http://192.168.1.30:3214" },
      client_id: { type: "string", title: "Client ID", description: "In Manyfold: /oauth/applications, make an application that uses client credentials with the public and read scopes." },
      client_secret: { type: "string", title: "Client secret", writeOnly: true, description: "Shown once, when the application is made." },
      transit: ADAPTER_TRANSIT_PROPERTY,
    },
    required: ["base_url", "client_id", "client_secret"],
  },
  async test(config, ctx) {
    if (!ctx.fetch) return { ok: false, reason: "unreachable", error: "Give the address Manyfold answers at." };
    const started = Date.now();
    let got: { token: string } | { refused: AdapterResponse };
    try {
      got = await tokenFor((req) => ctx.fetch!(req), config);
    } catch (err) {
      return { ok: false, reason: "unreachable", error: `Manyfold did not answer: ${plainError(err)}` };
    }
    if ("refused" in got) {
      const s = got.refused.status;
      if (s === 400 || s === 401 || s === 403) return invalid();
      if (s >= 500) return { ok: false, reason: "busy", error: `Manyfold answered ${s}.` };
      return { ok: false, reason: "unknown", error: `That address answered ${s}, not like Manyfold does.` };
    }
    let res: AdapterResponse;
    try {
      res = await ctx.fetch({ path: "/models?page=1", headers: headers(got.token) });
    } catch (err) {
      return { ok: false, reason: "unreachable", error: `Manyfold did not answer: ${plainError(err)}` };
    }
    if (res.status === 401 || res.status === 403) return invalid();
    if (res.status >= 500) return { ok: false, reason: "busy", error: `Manyfold answered ${res.status}.` };
    const body = res.json as Record<string, unknown> | null;
    if (res.status !== 200 || !Array.isArray(membersOf(body))) return { ok: false, reason: "unknown", error: `That address answered ${res.status}, not like Manyfold does.` };
    const total = typeof body?.totalItems === "number" ? body.totalItems : null;
    if (total === 0) return { ok: true, warning: `Manyfold answered in ${Date.now() - started} ms, but its library has no models yet` };
    return { ok: true, note: `Manyfold${total != null ? `, ${total} model${total === 1 ? "" : "s"}` : ""}, answered in ${Date.now() - started} ms` };
  },
};

function invalid(): { ok: false; reason: "invalid_key"; error: string } {
  return { ok: false, reason: "invalid_key", error: "Manyfold did not accept this client. Make an application in Manyfold's settings (client credentials, public and read scopes) and paste its ID and secret here." };
}

function headers(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, accept: MEDIA };
}

function plainError(err: unknown): string {
  const m = err instanceof Error ? err.message : String(err);
  return m.replace(/Bearer\s+\S+/gi, "Bearer [hidden]").slice(0, 200);
}

type Send = (req: { method?: "GET" | "POST"; path: string; headers?: Record<string, string>; body?: unknown }) => Promise<AdapterResponse>;

/** A bearer from Manyfold's own token door, by client credentials. */
async function tokenFor(send: Send, config: Record<string, string> | undefined): Promise<{ token: string } | { refused: AdapterResponse }> {
  const res = await send({
    method: "POST",
    path: "/oauth/token",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: { grant_type: "client_credentials", client_id: config?.client_id ?? "", client_secret: config?.client_secret ?? "", scope: "public read" },
  });
  const token = (res.json as { access_token?: unknown } | null)?.access_token;
  return res.status === 200 && typeof token === "string" && token ? { token } : { refused: res };
}

async function call(ctx: BuiltInServiceContext, path: string): Promise<AdapterResponse> {
  if (!ctx.fetch || !ctx.config) throw new Error("This Manyfold connection has no address.");
  const got = await tokenFor((r) => ctx.fetch!(r), ctx.config);
  if ("refused" in got) throw new Error(got.refused.status >= 500 ? `Manyfold answered ${got.refused.status}.` : "Manyfold did not accept the client on this connection.");
  const res = await ctx.fetch({ path, headers: headers(got.token) });
  if (res.status === 401 || res.status === 403) throw new Error("Manyfold did not accept the client on this connection.");
  if (res.status === 404) throw new Error("Manyfold has no such model.");
  if (res.status >= 400) throw new Error(`Manyfold answered ${res.status}.`);
  return res;
}

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** The members of a Hydra collection, under either of its spellings. */
function membersOf(body: Record<string, unknown> | null): unknown[] | null {
  const m = body?.member ?? body?.["hydra:member"];
  return Array.isArray(m) ? m : null;
}

/** A name from a JSON-LD value: a string, an object with a name, or the first of a list. */
function nameOf(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (Array.isArray(v)) return nameOf(v[0]);
  if (v && typeof v === "object") return nameOf((v as Record<string, unknown>).name);
  return "";
}

function namesOf(v: unknown): string[] {
  return (Array.isArray(v) ? v : v == null ? [] : [v]).map(nameOf).filter(Boolean);
}

/** The public id a model goes by: the last part of its address. */
export function refOf(id: unknown): string {
  const t = text(id).split(/[?#]/)[0]!.replace(/\/+$/, "");
  return t.split("/").pop() ?? "";
}

function baseOf(ctx: BuiltInServiceContext): string {
  return (ctx.config?.base_url ?? "").trim().replace(/\/+$/, "");
}

/** The path part of an address Manyfold gave, to ask the same connection again. */
function pathOf(url: string, base: string): string | null {
  if (url.startsWith("/")) return url;
  try {
    const u = new URL(url);
    const b = new URL(base);
    return u.origin === b.origin ? `${u.pathname}${u.search}` : null;
  } catch {
    return null;
  }
}

/** A list member is only @id, @type and name; the rest is read per model. */
export function itemOf(m: Record<string, unknown>, base: string): LibraryItem | null {
  const ref = refOf(m["@id"]);
  if (!ref) return null;
  const title = (nameOf(m.name) || `Model ${ref}`).slice(0, 500);
  const creator = text((m as { creatorName?: unknown }).creatorName);
  const collections = namesOf((m as { collectionNames?: unknown }).collectionNames);
  const license = text((m["spdx:license"] as { licenseId?: unknown } | undefined)?.licenseId);
  const tags = namesOf(m.keywords).slice(0, 8);
  return {
    ref,
    type: "model",
    type_label: "3D models",
    title,
    subtitle: [creator, collections[0]].filter(Boolean).join(" \u00b7 ") || null,
    tags,
    open_url: base ? `${base}/models/${ref}` : null,
    open_label: "Open in Manyfold",
    has_thumb: false,
    excerpt: [title, text(m.caption), text(m.description), creator, license, ...collections, ...tags].filter(Boolean).join(" ").slice(0, 2000),
  };
}

const words = (s: string): string[] => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3);

/** What a record's name asks Manyfold's model list to find: Manyfold's list has
 *  no search, so Cobblr reads names and keeps the ones that hold every word. */
function wanted(input: LibraryFindInput): string[] {
  const q = typeof input.query === "string" && input.query.trim() ? input.query : (input.facts?.name ?? "").replace(/[([][^)\]]*[)\]]/g, " ");
  return words(q);
}

/** Pages of names read per find, so a big library is never read to the end for one question. */
export const MANYFOLD_PAGE_CAP = 10;

const find: BuiltInServiceDef = {
  id: "manyfold.find",
  name: "Manyfold",
  capability: LIBRARY_CAPABILITY_DECLS[LIBRARY_FIND],
  connection,
  async run(ctx) {
    const input = (ctx.input ?? {}) as LibraryFindInput;
    const limit = Math.min(Math.max(input.limit ?? 10, 1), 50);
    const start = Math.max(1, Number(input.cursor) || 1);
    const base = baseOf(ctx);
    const page = async (n: number, order: string) => {
      const body = (await call(ctx, `/models?order=${order}&page=${n}`)).json as Record<string, unknown> | null;
      const members = (membersOf(body) ?? []).filter((x): x is Record<string, unknown> => !!x && typeof x === "object");
      return { members, more: !!(body?.view as { next?: unknown } | undefined)?.next };
    };
    const pick = (ms: Record<string, unknown>[]) => ms.map((m) => itemOf(m, base)).filter((i): i is LibraryItem => !!i);
    const need = wanted(input);
    // The catch-up and a plain listing: one page, newest changes first. A
    // list member carries no date, so nothing is dropped here; the rule
    // that matches decides.
    if (input.since || need.length === 0) {
      if (!input.since && !input.query && !input.facts?.name) return { output: { items: [] } };
      const got = await page(start, "updated");
      return { output: { items: pick(got.members).slice(0, 50), next: got.more ? String(start + 1) : null } };
    }
    const found: LibraryItem[] = [];
    let n = start;
    let more = true;
    for (; n < start + MANYFOLD_PAGE_CAP && more; n++) {
      const got = await page(n, "name");
      more = got.more;
      found.push(...pick(got.members.filter((m) => { const t = words(nameOf(m.name)); return need.every((w) => t.includes(w)); })));
      if (found.length >= limit) { n++; break; }
    }
    if (!found.length && more) throw new Error(`Manyfold has no search, so Cobblr looked through the first ${MANYFOLD_PAGE_CAP} pages of model names and did not reach the rest of the library.`);
    return { output: { items: found.slice(0, limit), next: more ? String(n) : null } };
  },
};

async function nameAt(ctx: BuiltInServiceContext, url: unknown): Promise<string> {
  const path = typeof url === "string" ? pathOf(url, baseOf(ctx)) : null;
  if (!path) return "";
  try {
    return nameOf(((await call(ctx, path)).json as Record<string, unknown> | null)?.name);
  } catch {
    return "";
  }
}

const get: BuiltInServiceDef = {
  id: "manyfold.get",
  name: "Manyfold",
  capability: LIBRARY_CAPABILITY_DECLS[LIBRARY_GET],
  connection,
  async run(ctx) {
    const input = (ctx.input ?? {}) as LibraryGetInput;
    const ref = String(input.ref ?? "").trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(ref)) throw new Error("That is not a Manyfold model.");
    const model = ((await call(ctx, `/models/${ref}`)).json ?? {}) as Record<string, unknown>;
    // The model names its creator and collections only by address.
    const creatorName = await nameAt(ctx, (model.creator as { "@id"?: unknown } | undefined)?.["@id"]);
    const parts = Array.isArray(model.isPartOf) ? (model.isPartOf as Array<{ "@id"?: unknown }>).slice(0, 3) : [];
    const collectionNames = (await Promise.all(parts.map((c) => nameAt(ctx, c["@id"])))).filter(Boolean);
    const item = itemOf({ ...model, "@id": model["@id"] ?? ref, creatorName, collectionNames }, baseOf(ctx));
    if (!item) throw new Error("Manyfold answered without the model.");
    // The published API serves no picture of a model (a preview file is the
    // 3D file itself), so there is none to show.
    return { output: { item, thumb: null } };
  },
};

const MODEL_EXT = /\.(3mf|stl|step|stp|obj)$/i;
const RANK: Record<string, number> = { "3mf": 0, stl: 1, step: 2, stp: 2, obj: 3 };

/** The file worth bringing in: a 3MF first, then STL, STEP, OBJ; of two alike the larger. */
export function mainFileOf(files: Array<{ name: string; size: number }>): { name: string; size: number } | null {
  const model = files.filter((f) => MODEL_EXT.test(f.name));
  model.sort((a, b) => (RANK[a.name.split(".").pop()!.toLowerCase()] ?? 9) - (RANK[b.name.split(".").pop()!.toLowerCase()] ?? 9) || b.size - a.size);
  return model[0] ?? null;
}

const copy: BuiltInServiceDef = {
  id: "manyfold.copy",
  name: "Manyfold",
  capability: LIBRARY_CAPABILITY_DECLS[LIBRARY_COPY],
  connection,
  async run(ctx) {
    const input = (ctx.input ?? {}) as LibraryCopyInput;
    const ref = String(input.ref ?? "").trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(ref)) throw new Error("That is not a Manyfold model.");
    const model = ((await call(ctx, `/models/${ref}`)).json ?? {}) as Record<string, unknown>;
    // hasPart lists the files by address, name and format only; each file's
    // own record has its filename and size.
    const parts = (Array.isArray(model.hasPart) ? (model.hasPart as Array<Record<string, unknown>>) : []).filter((p) => MODEL_EXT.test(text(p.name)) || /model\/(3mf|stl|step|obj)|application\/(sla|vnd\.ms-package\.3dmanufacturing)/i.test(text(p.encodingFormat)));
    const files: Array<{ name: string; size: number }> = [];
    for (const p of parts.slice(0, 12)) {
      const id = refOf(p["@id"]);
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) continue;
      try {
        const f = ((await call(ctx, `/models/${ref}/model_files/${id}`)).json ?? {}) as Record<string, unknown>;
        const name = text(f.filename) || text(f.name);
        if (name) files.push({ name, size: Number(f.contentSize) || 0 });
      } catch {
        continue;
      }
    }
    const main = mainFileOf(files);
    if (!main) throw new Error("This model has no 3D file to copy (a 3MF, STL, STEP or OBJ).");
    if (main.size > COPY_MAX) throw new Error(`${main.name} is bigger than the ${COPY_MAX / 1024 / 1024} MB Cobblr copies; open it in Manyfold.`);
    const res = await call(ctx, `/models/${ref}/raw/${main.name.split("/").map(encodeURIComponent).join("/")}`);
    if (!res.bytes.byteLength || res.bytes.byteLength > COPY_MAX) throw new Error("Manyfold sent no usable file.");
    const filename = main.name.split("/").pop()!;
    const type = "application/octet-stream";
    const stored = ctx.keepFile ? await ctx.keepFile(res.bytes, { filename, mimeType: type }) : await platform().files.write(ctx.orgId, res.bytes, { filename, mimeType: type });
    if (!stored) throw new Error("This workspace cannot store files right now.");
    return { output: { name: filename, type }, files: { file: stored.fileId } };
  },
};

export const MANYFOLD_BUILT_INS: BuiltInServiceDef[] = [find, get, copy];

let registered = false;
export function registerManyfold(): void {
  if (registered) return;
  registered = true;
  for (const def of MANYFOLD_BUILT_INS) platform().services.registerBuiltIn(def);
}
