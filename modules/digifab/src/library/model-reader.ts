// A 3MF that lands on a model record is read: the record is credited and
// named from the file, its plate picture becomes its cover, and the filament
// it asks for is kept to be set against the stash. Registered on the one
// attachment event, so it serves any table whose files carry the role
// "model" (the Models table of 3D Printers is the first); nothing here names
// the table or its module. No AI and no outbound call: the file is read where
// core-files keeps it.

import type { Kysely } from "kysely";
import { platform, type EntityViewer } from "@cobblr/platform-contract";
import type { DigifabDB } from "../db.js";
import { readModel3mf, matchNeeds, type FilamentNeed, type NeedAnswer, type StashType } from "./model-3mf.js";

/** A 3MF is a zip a person slices; past this a read costs more than the facts are worth. */
const READ_MAX_BYTES = 120 * 1024 * 1024;

const tenant = async (orgId: string) => (await platform().tenants.getDb(orgId)) as Kysely<DigifabDB>;
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export interface AttachedModel {
  orgId: string;
  fileId: string;
  source_module: string;
  source_type: string;
  source_id: string;
}

const fileWords = (s: string) => s.toLowerCase().replace(/\.(3mf|zip|stl|step|stp|obj)$/, "").replace(/[_\-.]+/g, " ").replace(/\s+v?\d+(\s*\d+)*$/, "").replace(/\s+/g, " ").trim();

/** Is this record name still the one taken from a file name (a zip's or the file's own), or none at all? */
export function nameIsFromAFile(name: unknown, filename: string): boolean {
  const have = typeof name === "string" ? fileWords(name) : "";
  return !have || have === fileWords(filename);
}

/** Read one attached 3MF and put what it says on its record. Idempotent: a re-read replaces the file's needs and fills only what the record leaves empty. */
export async function readAttachedModel(a: AttachedModel): Promise<{ read: boolean }> {
  const [described] = (await platform().files.describe(a.orgId, [a.fileId])) ?? [];
  if (!described || !/\.3mf$/i.test(described.filename) || described.sizeBytes > READ_MAX_BYTES) return { read: false };
  const file = await platform().files.read(a.orgId, a.fileId);
  if (!file) return { read: false };
  const m = readModel3mf(Buffer.from(file.bytes));

  // What the file needs is kept for the needs route; failing to keep it never
  // stops the record being named and covered below.
  try {
    const db = await tenant(a.orgId);
    await db
      .insertInto("digifab_models")
      .values({ source_module: a.source_module, source_id: a.source_id, file_id: a.fileId, needs: JSON.stringify(m.filaments) })
      .onConflict((oc) => oc.columns(["source_module", "source_id", "file_id"]).doUpdateSet({ needs: JSON.stringify(m.filaments), read_at: new Date() }))
      .execute();
  } catch (err) {
    console.warn(`[digifab] model needs not kept (${a.fileId}):`, (err as Error).message);
  }

  const kind = `${a.source_module}:${a.source_type}`;
  const record = await platform().entities.lookup(a.orgId, kind, a.source_id).catch(() => null);
  const updater = platform().entities.updaterFor(kind);
  if (record && updater) {
    const meta = (record.fields.metadata && typeof record.fields.metadata === "object" ? record.fields.metadata : {}) as Record<string, unknown>;
    const has = (k: string) => !!text(meta[k]) || !!text(record.fields[k]);
    const fields: Record<string, unknown> = {};
    // A record still named for its zip or its file ("Cable_clip-v2.zip") is better named for the model's own
    // title; a name a person chose ("My clip") is theirs, on the first file and on every later one.
    if (m.title && !has("designer") && !has("license") && nameIsFromAFile(record.title ?? text(record.fields.name), described.filename)) fields.name = m.title;
    if (m.designer && !has("designer")) fields.designer = m.designer;
    if (m.license && !has("license")) fields.license = m.license;
    if (Object.keys(fields).length) await updater.update({ orgId: a.orgId, userId: null, role: "owner", kind, id: a.source_id, fields }).catch((e: unknown) => console.warn(`[digifab] model credit not kept (${a.source_id}):`, (e as Error).message));
  }

  if (m.cover) {
    const have = (await platform().files.listAttachments(a.orgId, { source_module: a.source_module, source_type: a.source_type, source_id: a.source_id })) ?? [];
    if (!have.some((x) => x.role === "photo")) {
      const w = await platform().files.write(a.orgId, new Uint8Array(m.cover), { filename: `${(m.title ?? "model").slice(0, 60)}.png`, mimeType: "image/png" });
      if (w) await platform().files.attach(a.orgId, { fileId: w.fileId, source_module: a.source_module, source_type: a.source_type, source_id: a.source_id, role: "photo" });
    }
  }
  return { read: true };
}

/** What a record's files ask for, per slot, the largest ask of any of its 3MFs (parts of one model are printed one at a time). */
export async function needsOf(orgId: string, sourceId: string): Promise<FilamentNeed[]> {
  const rows = await (await tenant(orgId)).selectFrom("digifab_models").select(["needs"]).where("source_id", "=", sourceId).execute();
  const best = new Map<number, FilamentNeed>();
  for (const r of rows) for (const n of (r.needs as FilamentNeed[]) ?? []) if (!best.has(n.slot) || best.get(n.slot)!.grams < n.grams) best.set(n.slot, n);
  return [...best.values()].sort((x, y) => x.slot - y.slot);
}

/** Grams in a stock figure: "0.947 kg", "947 g", or a bare number of kilograms. */
export function gramsOfStock(v: unknown): number {
  if (typeof v === "number") return Math.round(v * 1000);
  const m = /(-?\d+(?:[.,]\d+)?)\s*(kg|g)?/i.exec(String(v ?? ""));
  if (!m) return 0;
  const n = Number(m[1]!.replace(",", "."));
  return /^g$/i.test(m[2] ?? "") ? Math.round(n) : Math.round(n * 1000);
}

/** The filament types the workspace keeps, with what is left of each, when it keeps any. */
export async function stashOf(orgId: string, viewer: EntityViewer): Promise<StashType[]> {
  const listed = await platform().entities.listAll(orgId, "filament-types:item", {}, viewer, { cap: 500 }).catch(() => null);
  return (listed?.items ?? []).map((it) => {
    const f = it.fields as Record<string, unknown>;
    const meta = (f.metadata && typeof f.metadata === "object" ? f.metadata : {}) as Record<string, unknown>;
    return { id: it.id, name: it.title, material: text(f.material ?? meta.material), color: text(f.color ?? meta.color), grams_left: gramsOfStock(f.total_remaining ?? meta.total_remaining) };
  });
}

export async function modelNeeds(orgId: string, sourceId: string, viewer: EntityViewer): Promise<{ needs: NeedAnswer[]; has_stash: boolean }> {
  const stash = await stashOf(orgId, viewer);
  return { needs: matchNeeds(await needsOf(orgId, sourceId), stash), has_stash: stash.length > 0 };
}

export function registerModelReader(): void {
  // SAYS-WHY: keeps what the attached file itself says beside that file; no record, stock or machine is changed.
  platform().events.on("core-files.attachment.created", "digifab.model-3mf.read", async (raw: unknown) => {
    const p = raw as { orgId?: string; fileId?: string; source_module?: string; source_type?: string; source_id?: string; role?: string | null };
    if (p.role !== "model" || !p.orgId || !p.fileId || !p.source_module || !p.source_type || !p.source_id) return;
    const a = { orgId: p.orgId, fileId: p.fileId, source_module: p.source_module, source_type: p.source_type, source_id: p.source_id };
    setImmediate(() => {
      readAttachedModel(a).catch((err: unknown) => console.warn("[digifab] model read on attach failed:", (err as Error)?.message ?? err));
    });
  });
}
