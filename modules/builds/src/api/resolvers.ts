import { groupListRows } from "@cobblr/platform-contract/grouped-list";
// Entity-kind resolver — lets other modules + core-views read builds via
// platform().entities.lookup()/list() without knowing our tables.

import { registerRowHistoryWriter, columnSet, countOf } from "@cobblr/platform-contract";
import { sql, type Kysely } from "kysely";
import { platform, type ResolvedEntity, textSearchWhere } from "@cobblr/platform-contract";
import type { BuildsDB } from "../db.js";
import type { AssemblyOrder } from "./assembly-orders.js";
import { byName } from "@cobblr/platform-contract/name-order";

let registered = false;

/** The transfer this order's finish stands for: while it is under way, and once
 *  it is done, so a repeat of the same transfer is answered, not refused. */
export function finishProof(id: string, a: AssemblyOrder): Record<string, unknown> | null {
  if (a.finish_intent) return { ...a.finish_intent };
  if (!a.finished || !a.placement) return null;
  return { source_id: id, input_kind: a.placement.output_kind, input_id: a.placement.output_id, output_kind: a.finished.output_kind, output_id: a.finished.output_id, accepted: a.finished.accepted };
}

export function registerBuildsResolvers(): void {
  if (registered) return;
  registered = true;
  registerRowHistoryWriter("builds:build", "builds_builds");
  platform().entities.registerResolver("builds:work-order", async (orgId, id) => {
    const db = await platform().tenants.getDb(orgId) as Kysely<BuildsDB>;
    const row = await db.selectFrom("builds_planned").selectAll().where("id", "=", id).executeTakeFirst();
    return row?.assembly ? { kind: "builds:work-order", id: row.id, title: countOf(Number(row.qty), "board"), detailUrl: `/builds/${row.build_id}?order=${row.id}`, fields: { name: countOf(Number(row.qty), "board"), state: row.assembly.state, assembly_finish_proof: finishProof(row.id, row.assembly), assembly_kit_proof: { reserve: row.assembly.state === "draft" && row.assembly.kit_intent === "kit" ? row.assembly.kit_plan ?? null : null, release: row.assembly.kit_intent === "cancel" || row.assembly.state === "cancelled", consume: row.assembly.consume_intent ?? null } } } : null;
  });
  platform().entities.registerResolver("builds:inspection", async (orgId, id) => {
    const db = await platform().tenants.getDb(orgId) as Kysely<BuildsDB>;
    const row = await db.selectFrom("builds_inspections").selectAll().where("id", "=", id).executeTakeFirst();
    return row ? { kind: "builds:inspection", id: row.id, title: row.serial_code || `Board ${row.ordinal}`, detailUrl: `/builds/inspections/${row.id}`, fields: { name: row.serial_code || `Board ${row.ordinal}`, status: row.status, serial_code: row.serial_code, ordinal: row.ordinal, order_id: row.order_id, front_file_id: row.front_file_id, back_file_id: row.back_file_id, metadata: row.metadata } } : null;
  });
  platform().entities.registerListResolver("builds:inspection", async (orgId, query) => {
    const db = await platform().tenants.getDb(orgId) as Kysely<BuildsDB>;
    let q = db.selectFrom("builds_inspections").selectAll();
    const native = columnSet<BuildsDB["builds_inspections"]>()(["id", "serial_code", "status", "ordinal", "order_id"]);
    for (const [key, value] of Object.entries(query.filter ?? {})) {
      if (value === undefined) continue;
      if (native.has(key)) q = q.where(key as never, value === null ? "is" : "=", value as never);
      else q = q.where(sql<boolean>`metadata ->> ${key} = ${String(value)}`);
    }
    if (query.q?.trim()) q = q.where(eb => textSearchWhere(eb, query.q, { unreadable: query.unreadable, text: ["serial_code", "notes", "status"] })!);
    const rows = await q.orderBy("inspected_at", "desc").limit(Math.min(query.limit ?? 50, 200)).offset(query.offset ?? 0).execute();
    return { items: rows.map(row => ({ kind: "builds:inspection", id: row.id, title: row.serial_code || `Board ${row.ordinal}`, detailUrl: `/builds/inspections/${row.id}`, fields: { name: row.serial_code || `Board ${row.ordinal}`, status: row.status, serial_code: row.serial_code, ordinal: row.ordinal, order_id: row.order_id, metadata: row.metadata } })) };
  });
  platform().entities.registerListResolver("builds:work-order", async (orgId, query) => {
    const db = await platform().tenants.getDb(orgId) as Kysely<BuildsDB>;
    let q = db.selectFrom("builds_planned").selectAll().where("assembly", "is not", null);
    if (query.q?.trim()) q = q.where(eb => textSearchWhere(eb, query.q, { unreadable: query.unreadable, text: ["notes", "status"] })!);
    const rows = await q.orderBy("created_at", "desc").limit(Math.min(query.limit ?? 50, 200)).offset(query.offset ?? 0).execute();
    return { items: rows.map(row => ({ kind: "builds:work-order", id: row.id, title: countOf(Number(row.qty), "board"), detailUrl: `/builds/${row.build_id}?order=${row.id}`, fields: { name: countOf(Number(row.qty), "board"), state: row.assembly!.state } })) };
  });



  platform().entities.registerResolver("builds:build", async (orgId, id) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<BuildsDB>;
    const row = await db.selectFrom("builds_builds").selectAll().where("id", "=", id).executeTakeFirst();
    return row ? buildToResolved(row) : null;
  });

  platform().entities.registerListResolver("builds:build", async (orgId, query) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<BuildsDB>;
    let q = db.selectFrom("builds_builds").selectAll();
    if (query.q?.trim()) q = q.where((eb) => textSearchWhere(eb, query.q, { unreadable: query.unreadable, text: ["name", "description", "notes"] })!);
    const rows = (await groupListRows(db, q .orderBy(byName("name"), "asc"), query)) ?? await q
      .limit(Math.min(query.limit ?? 50, 200))
      .offset(query.offset ?? 0)
      .orderBy(byName("name"), "asc")
      .execute();
    return { items: rows.map(buildToResolved) };
  });
}

function buildToResolved(row: {
  id: string;
  name: string;
  description: string | null;
  notes: string | null;
  metadata?: unknown;
}): ResolvedEntity {
  return {
    kind: "builds:build",
    id: row.id,
    title: row.name,
    subtitle: row.description ?? undefined,
    detailUrl: `/builds/${row.id}`,
    fields: { name: row.name, description: row.description, notes: row.notes, metadata: row.metadata ?? {} },
  };
}
