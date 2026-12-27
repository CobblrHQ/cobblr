// "Keep this model" on a MakerWorld print made on a Bambu: a Models record for
// the design (found by its number, never made twice), with its title, its
// MakerWorld link and, when the maker's signed link still answers, the 3MF
// itself, which Bambu Studio downloads the same way. Every later print of
// the design is the same record's. The one outbound read is the signed link
// stored in the person's own print history, to a host the maker owns.

import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { apiFetch, selfOrigin } from "@cobblr/platform-contract/self-api";
import type { DigifabDB } from "../db.js";
import { makerworldOf, modelFileUrls, signedLinkAllowed } from "./makerworld.js";

/** The Models table is a projects instance named by the 3D Printers bundle. */
export const MODELS_INSTANCE = "models";
/** The kind a Models record is: the bundle's projects instance. */
const MODEL_KIND = "projects:project";
/** A Models record as the platform looks it up: the named instance is its own kind. */
export const MODELS_ITEM_KIND = `${MODELS_INSTANCE}:item`;
export const [MODEL_MODULE, MODEL_TYPE] = MODEL_KIND.split(":") as [string, string];
const MAX_BYTES = 200 * 1024 * 1024;

export type Fetcher = (url: string) => Promise<{ ok: boolean; status: number; bytes: () => Promise<Buffer> }>;

export async function readModelBytes(res: Response): Promise<Buffer> {
  if (Number(res.headers.get("content-length")) > MAX_BYTES) {
    await res.body?.cancel();
    throw new Error("The file is too big to keep.");
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) throw new Error("The file is too big to keep.");
      chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

const liveFetch = (orgId: string): Fetcher => async (url) => {
  const res = await platform().egress.guardedFetch(orgId, url, { redirect: "error", signal: AbortSignal.timeout(120_000) });
  return { ok: res.ok, status: res.status, bytes: async () => readModelBytes(res) };
};

export type KeepResult =
  | { ok: true; record_id: string; created: boolean; design_id: string; file: "kept" | "already" | "none"; why_no_file?: string; attachment_id?: string }
  | { ok: false; code: string; error: string };

export async function keepModel(
  db: Kysely<DigifabDB>,
  a: { orgId: string; userId: string; connectionId: string; taskId: string },
  fetcher: Fetcher = liveFetch(a.orgId),
): Promise<KeepResult> {
  const task = await db.selectFrom("digifab_bambu_tasks").select(["raw"]).where("connection_id", "=", a.connectionId).where("task_id", "=", a.taskId).executeTakeFirst();
  if (!task) return { ok: false, code: "no_task", error: "That print is not in the print history." };
  const raw = (typeof task.raw === "string" ? JSON.parse(task.raw) : task.raw) as Record<string, unknown>;
  const ref = makerworldOf(raw);
  if (!ref) return { ok: false, code: "no_design", error: "That print did not come from a MakerWorld model, so there is no model to keep." };

  const known = await db.selectFrom("digifab_model_designs").select(["source_id"]).where("design_id", "=", ref.design_id).executeTakeFirst();
  // The row remembers design to record; a record deleted since is gone, so the row is trusted only while it is there.
  const stillThere = known?.source_id ? await platform().entities.lookup(a.orgId, MODELS_ITEM_KIND, known.source_id) : null;
  let recordId = stillThere ? known!.source_id : null;
  let created = false;
  if (!recordId) {
    const org = await platform().orgs.get(a.orgId);
    if (!org) return { ok: false, code: "no_workspace", error: "That workspace is gone." };
    const token = await platform().auth.mintSession({ userId: a.userId });
    const res = await apiFetch(`${selfOrigin()}/api/v1/orgs/${encodeURIComponent(org.slug)}/instances/${MODELS_INSTANCE}/items`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ intake_link: ref.url, intake_link_field: "model_url", name: ref.title ?? `MakerWorld model ${ref.design_id}`, metadata: { model_source: "MakerWorld", model_url: ref.url, makerworld_id: ref.design_id } }),
      signal: AbortSignal.timeout(30_000),
    });
    const made = (await res.json().catch(() => null)) as { id?: string; item?: { id?: string }; error?: { message?: string } } | null;
    recordId = made?.id ?? made?.item?.id ?? null;
    if (!res.ok || !recordId) return { ok: false, code: "no_models_table", error: made?.error?.message ?? "Turn on the Models table in 3D Printers first, then keep the model." };
    created = res.status !== 200;
    await db
      .insertInto("digifab_model_designs")
      .values({ design_id: ref.design_id, source_module: MODEL_MODULE, source_id: recordId })
      .onConflict((oc) => oc.column("design_id").doUpdateSet({ source_module: MODEL_MODULE, source_id: recordId! }))
      .execute();
  }

  const have = (await platform().files.listAttachments(a.orgId, { source_module: MODEL_MODULE, source_type: MODEL_TYPE, source_id: recordId })) ?? [];
  if (have.some((x) => x.role === "model")) return { ok: true, record_id: recordId, created, design_id: ref.design_id, file: "already" };

  const urls = modelFileUrls(raw).filter(signedLinkAllowed);
  if (!urls.length) return { ok: true, record_id: recordId, created, design_id: ref.design_id, file: "none", why_no_file: "The print history holds no usable link to this model's file." };
  let why = "The link to the file did not answer.";
  for (const url of urls) {
    try {
      const r = await fetcher(url);
      if (!r.ok) {
        why = r.status === 403 || r.status === 401 ? "Bambu's link to the file has expired; it is renewed the next time the print history is read." : `Bambu's link to the file answered ${r.status}.`;
        continue;
      }
      const bytes = await r.bytes();
      if (!bytes.length || bytes.length > MAX_BYTES) { why = "The file was empty or too big to keep."; continue; }
      const stored = await platform().files.write(a.orgId, new Uint8Array(bytes), { filename: `${(ref.title ?? ref.design_id).replace(/[\\/:*?"<>|]+/g, " ").trim().slice(0, 80)}.3mf`, mimeType: "model/3mf" });
      if (!stored) { why = "Files could not store it."; continue; }
      const attached = await platform().files.attach(a.orgId, { fileId: stored.fileId, source_module: MODEL_MODULE, source_type: MODEL_TYPE, source_id: recordId, role: "model" });
      return { ok: true, record_id: recordId, created, design_id: ref.design_id, file: "kept", ...(attached && !attached.existed ? { attachment_id: attached.attachmentId } : {}) };
    } catch (e) {
      why = `The file could not be fetched: ${(e as Error).message}`;
    }
  }
  return { ok: true, record_id: recordId, created, design_id: ref.design_id, file: "none", why_no_file: why };
}

/** How the prints of a kept design add up on its model: count, printers and grams. */
export async function printsOfModel(db: Kysely<DigifabDB>, sourceId: string): Promise<{ design_id: string | null; prints: Array<{ task_id: string; at: string | null; printer: string | null; grams: number | null; status: number | null }>; total_grams: number }> {
  const d = await db.selectFrom("digifab_model_designs").select(["design_id"]).where("source_id", "=", sourceId).executeTakeFirst();
  if (!d) return { design_id: null, prints: [], total_grams: 0 };
  const rows = await db.selectFrom("digifab_bambu_tasks").select(["task_id", "raw"]).execute();
  const prints = rows
    .map((r) => ({ task_id: r.task_id, raw: (typeof r.raw === "string" ? JSON.parse(r.raw) : r.raw) as Record<string, unknown> }))
    .filter((r) => String(r.raw.designId ?? "") === d.design_id)
    .map((r) => ({ task_id: r.task_id, at: typeof r.raw.endTime === "string" ? r.raw.endTime : null, printer: typeof r.raw.deviceName === "string" ? r.raw.deviceName : null, grams: r.raw.weight != null && Number(r.raw.status) === 2 ? Number(r.raw.weight) : null, status: r.raw.status != null ? Number(r.raw.status) : null }));
  return { design_id: d.design_id, prints, total_grams: Math.round(prints.reduce((g, p) => g + (p.grams ?? 0), 0) * 10) / 10 };
}
