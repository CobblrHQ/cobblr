// The traveler that goes round the shop with a job: what is being made, how
// many, the steps in order with room to initial each, and the parts.
import { platform } from "@cobblr/platform-contract";
import type { PrintFormData, PrintFormDecl } from "@cobblr/platform-contract/print-form";
import type { Kysely } from "kysely";
import type { BuildsDB } from "./db.js";
import { revisionOf } from "./revisions.js";

const db = async (orgId: string) => (await platform().tenants.getDb(orgId)) as unknown as Kysely<BuildsDB>;

async function data(orgId: string, buildId: string, userId: string | null): Promise<PrintFormData | null> {
  const conn = await db(orgId);
  const build = await conn.selectFrom("builds_builds").selectAll().where("id", "=", buildId).executeTakeFirst();
  if (!build) return null;
  const steps = await conn.selectFrom("builds_operations").selectAll().where("build_id", "=", build.id).where("planned_id", "is", null).orderBy("seq").orderBy("created_at").execute();
  const planned = await conn.selectFrom("builds_planned").selectAll().where("build_id", "=", build.id).where("status", "=", "planned").orderBy("due_date").orderBy("created_at").execute();
  const parts = await conn.selectFrom("builds_components").selectAll().where("build_id", "=", build.id).orderBy("created_at").execute();
  const references = parts.flatMap((p) => p.part_id ?? p.sub_assembly_build_id ?? []);
  const hidden = userId ? await platform().recordAccess.hiddenFrom(orgId, userId, references) : new Set(references);
  const rev = await revisionOf(conn, build.id);
  const partLines: string[] = [];
  for (const p of parts) {
    const reference = p.part_id ?? p.sub_assembly_build_id;
    if (reference && hidden.has(reference)) {
      partLines.push(`${Number(p.quantity)} × Something you can't open`);
      continue;
    }
    const hit = p.part_id
      ? await platform().entities.lookup(orgId, "inventory:part", p.part_id)
      : p.sub_assembly_build_id ? await platform().entities.lookup(orgId, "builds:build", p.sub_assembly_build_id) : null;
    partLines.push(`${Number(p.quantity)} × ${hit?.title ?? "A part no longer here"}${p.notes ? ` (${p.notes})` : ""}`);
  }
  const added = await platform().fields.labelled({ orgId, kind: "builds:build", values: build.metadata as Record<string, unknown> | null });
  return {
    title: "Traveler",
    number: "",
    blocks: {
      shop: [(await platform().orgs.get(orgId))?.name ?? ""],
      job: [build.name, ...(rev ? [`Revision ${rev.rev}${rev.status === "released" ? "" : `, ${rev.status === "obsolete" ? "replaced" : "not released"}`}`] : []), ...(build.description ? build.description.split("\n") : [])],
      quantity: planned.length
        ? planned.map((p) => `${Number(p.qty)} to make${p.due_date ? `, due ${String(p.due_date).slice(0, 10)}` : ""}${p.resource_label ? `, on ${p.resource_label}` : ""}`)
        : [`Makes ${Number(build.output_qty)} per run`],
      added: added.map((f) => `${f.label}: ${f.value}`),
      parts: partLines,
      notes: build.notes ? build.notes.split("\n") : [],
    },
    rows: steps.map((s, i) => ({
      step: String(i + 1),
      name: s.name,
      instructions: s.description ?? "",
      station: s.resource_type ?? "",
      minutes: s.est_minutes === null ? "" : String(Number(s.est_minutes)),
      done: "",
      initials: "",
    })),
  };
}

export const TRAVELER_FORM: PrintFormDecl = {
  id: "builds:traveler",
  module: "builds",
  label: "Traveler",
  kind: "builds:build",
  blocks: [
    { id: "shop", label: "Your shop", kind: "letterhead" },
    { id: "job", label: "Job", kind: "fields" },
    { id: "quantity", label: "How many", kind: "fields" },
    { id: "added", label: "Your added fields", kind: "fields" },
    { id: "steps", label: "Steps", kind: "table", locked: true },
    { id: "parts", label: "Parts", kind: "fields" },
    { id: "notes", label: "Notes", kind: "fields" },
    { id: "wording", label: "Shop rules", kind: "text", optional: true, text: "Keep this sheet with the job." },
    { id: "signature", label: "Signature line", kind: "signature", optional: true, text: "Checked by" },
  ],
  columns: [
    { id: "step", label: "#" },
    { id: "name", label: "Step", locked: true },
    { id: "instructions", label: "Instructions" },
    { id: "station", label: "Station", optional: true },
    { id: "minutes", label: "Minutes", optional: true, align: "right" },
    { id: "done", label: "Qty done" },
    { id: "initials", label: "Initials" },
  ],
  async records(orgId) {
    const conn = await db(orgId);
    const rows = await conn.selectFrom("builds_builds").select(["id", "name"]).orderBy("updated_at", "desc").limit(20).execute();
    return rows.map((b) => ({ id: b.id, label: b.name }));
  },
  data,
};
