import { customFieldsReader } from "@cobblr/platform-contract/entity-metadata";
import { groupListRows } from "@cobblr/platform-contract/grouped-list";
// Entity-kind resolvers for digifab:job. Lets other modules look a job
// up via platform.entities.lookup(), lets the wire composer render
// digifab:job as a real source kind (the seeded completion wire's
// source), and lets search, views and an assistant list and count jobs.
// Registered as a side-effect of mounting the api.

import { registerRowHistoryWriter } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import { platform, type ResolvedEntity, textSearchWhere } from "@cobblr/platform-contract";
import type { DigifabDB } from "../db.js";
import { listMakes } from "./makes.js";
import { poolGroupCondition } from "../pool-groups.js";
import { byName } from "@cobblr/platform-contract/name-order";

let registered = false;

export function registerFarmResolvers(): void {
  if (registered) return;
  registered = true;
  registerRowHistoryWriter("digifab:job", "digifab_jobs");
  registerRowHistoryWriter("digifab:make", "digifab_makes");

  // A Make: found by name, prompt, printer, material and outcome, from
  // search and from any view (services.md §13).
  const makeEntity = (r: { id: string; name: string; prompt: string | null; start_step: string; printer_name: string | null; material: string | null; outcome: string | null; created_at: Date; metadata?: unknown; last_step?: { step: string; status: string } | null }, own: (metadata: unknown) => Record<string, unknown> | undefined) =>
    ({
      kind: "digifab:make",
      id: r.id,
      title: r.name,
      subtitle: [r.last_step ? `${r.last_step.step}${r.last_step.status === "done" ? "" : ` (${r.last_step.status.replace("_", " ")})`}` : null, r.printer_name, r.material, r.outcome === "pass" ? "came out well" : r.outcome === "fail" ? "failed" : null]
        .filter(Boolean)
        .join(" · "),
      detailUrl: `/makes/${r.id}`,
      fields: {
        name: r.name,
        prompt: r.prompt,
        start_step: r.start_step,
        printer_name: r.printer_name,
        material: r.material,
        outcome: r.outcome,
        created_at: r.created_at,
        metadata: own(r.metadata),
      },
    }) satisfies ResolvedEntity;

  platform().entities.registerResolver("digifab:make", async (orgId, id) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<DigifabDB>;
    const row = await db.selectFrom("digifab_makes").selectAll().where("id", "=", id).executeTakeFirst();
    return row ? makeEntity(row, await customFieldsReader(orgId, "digifab:make")) : null;
  });

  platform().entities.registerListResolver("digifab:make", async (orgId, query) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<DigifabDB>;
    let source = db.selectFrom("digifab_makes").selectAll();
    if (query.q?.trim()) source = source.where((eb) => textSearchWhere(eb, query.q, { unreadable: query.unreadable, text: ["name", "prompt", "material", "outcome"] })!);
    const rows = (await groupListRows(db, source.orderBy("created_at", "desc"), query)) ?? await listMakes(db, query.q, Math.min(query.limit ?? 50, 200), query.offset ?? 0);
    const own = await customFieldsReader(orgId, "digifab:make");
    return { items: rows.map((r) => makeEntity(r, own)) };
  });

  // A pool and a print file are kinds so a project task can be linked to them
  // (prints-on a pool, prints-file a file): read only, from the pool and library tables.
  const poolEntity = (r: { id: string; name: string; printers: number }) =>
    ({ kind: "digifab:pool", id: r.id, title: r.name, subtitle: `${r.printers} ${r.printers === 1 ? "printer" : "printers"}`, fields: { name: r.name, printers: r.printers } }) satisfies ResolvedEntity;
  const poolRows = (db: Kysely<DigifabDB>) =>
    db.selectFrom("digifab_pools as p").where(poolGroupCondition("p.config")).select(["p.id", "p.name", (eb) => eb.selectFrom("digifab_pool_members as m").whereRef("m.pool_id", "=", "p.id").select((e) => e.fn.countAll<number>().as("n")).as("printers")]);
  platform().entities.registerResolver("digifab:pool", async (orgId, id) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<DigifabDB>;
    const row = await poolRows(db).where("p.id", "=", id).executeTakeFirst();
    return row ? poolEntity({ id: row.id, name: row.name, printers: Number(row.printers ?? 0) }) : null;
  });
  platform().entities.registerListResolver("digifab:pool", async (orgId, query) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<DigifabDB>;
    let q = poolRows(db);
    if (query.q?.trim()) q = q.where((eb) => textSearchWhere(eb, query.q, { unreadable: query.unreadable, text: ["p.name"] })!);
    const rows = await q.orderBy(byName("p.name")).orderBy("p.id").limit(Math.min(query.limit ?? 50, 200)).offset(query.offset ?? 0).execute();
    return { items: rows.map((r) => poolEntity({ id: r.id, name: r.name, printers: Number(r.printers ?? 0) })) };
  });
  const fileEntity = (r: { id: string; name: string; kind: string; metadata: Record<string, unknown> | null }) => {
    const m = r.metadata ?? {};
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    return {
      kind: "digifab:print-file", id: r.id, title: r.name, subtitle: r.kind,
      fields: { name: r.name, kind: r.kind, estimated_sec: num(m.estimated_sec), filament_g: num(m.filament_g), material: typeof m.material === "string" ? m.material : null },
    } satisfies ResolvedEntity;
  };
  platform().entities.registerResolver("digifab:print-file", async (orgId, id) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<DigifabDB>;
    const row = await db.selectFrom("digifab_library").select(["id", "name", "kind", "metadata"]).where("id", "=", id).executeTakeFirst();
    return row ? fileEntity(row) : null;
  });
  platform().entities.registerListResolver("digifab:print-file", async (orgId, query) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<DigifabDB>;
    let q = db.selectFrom("digifab_library").select(["id", "name", "kind", "metadata"]).where("kind", "not in", ["svg", "dxf"]);
    if (query.q?.trim()) q = q.where((eb) => textSearchWhere(eb, query.q, { unreadable: query.unreadable, text: ["name"] })!);
    const rows = await q.orderBy(byName("name")).orderBy("id").limit(Math.min(query.limit ?? 50, 200)).offset(query.offset ?? 0).execute();
    return { items: rows.map(fileEntity) };
  });

  platform().entities.registerResolver("digifab:job", async (orgId, id) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<DigifabDB>;
    const row = await db.selectFrom("digifab_jobs").select(JOB_COLUMNS).where("id", "=", id).executeTakeFirst();
    return row ? jobToResolved(row) : null;
  });

  platform().entities.registerListResolver("digifab:job", async (orgId, query) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<DigifabDB>;
    let q = db.selectFrom("digifab_jobs").select(JOB_COLUMNS);
    const status = query.filter?.status;
    if (typeof status === "string") q = q.where("status", "=", status as never);
    if (query.q?.trim()) q = q.where((eb) => textSearchWhere(eb, query.q, { unreadable: query.unreadable, text: ["file_ref", "status", "target_device", "error"] })!);
    const rows = (await groupListRows(db, q.orderBy("created_at", "desc"), query)) ?? await q.orderBy("created_at", "desc").limit(Math.min(query.limit ?? 50, 200)).offset(query.offset ?? 0).execute();
    return { items: rows.map(jobToResolved) };
  });
}

const JOB_COLUMNS = ["id", "file_ref", "status", "target_device", "progress", "remote_job_id", "material_pending"] as const;

function jobToResolved(row: {
  id: string; file_ref: string; status: string; target_device: string | null; progress: number | null; remote_job_id: string | null; material_pending: boolean;
}): ResolvedEntity {
  return {
    kind: "digifab:job",
    id: row.id,
    title: row.file_ref,
    subtitle: row.status,
    detailUrl: `/digifab?job=${encodeURIComponent(row.id)}`,
    fields: {
      file_ref: row.file_ref,
      status: row.status,
      target_device: row.target_device,
      progress: row.progress,
      remote_job_id: row.remote_job_id,
      material_pending: row.material_pending,
    },
  };
}
