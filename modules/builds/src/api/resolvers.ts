import { groupListRows } from "@cobblr/platform-contract/grouped-list";
// Entity-kind resolver — lets other modules + core-views read builds via
// platform().entities.lookup()/list() without knowing our tables.

import { registerRowHistoryWriter, columnSet, countOf } from "@cobblr/platform-contract";
import { sql, type Kysely } from "kysely";
import { platform, type ResolvedEntity, textSearchWhere } from "@cobblr/platform-contract";
import type { BuildsDB } from "../db.js";
import { JOB_COLUMNS, listJobs, readJob, readJobs, type Job } from "../jobs.js";
import type { AssemblyOrder } from "./assembly-orders.js";
import { byName } from "@cobblr/platform-contract/name-order";
import { dayLabel } from "@cobblr/platform-contract/day";
import { changeName } from "../changes.js";
import { releaseDue } from "../release-changes.js";
import { CHANGE_SEARCH, REVISION_SEARCH } from "../search-columns.js";
import type { Change, ItemRevision } from "../db.js";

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



  platform().entities.registerResolver("builds:job", async (orgId, id) => {
    const job = await readJob((await platform().tenants.getDb(orgId)) as Kysely<BuildsDB>, id);
    return job ? jobToResolved(job) : null;
  }, async (orgId, ids) => new Map((await readJobs((await platform().tenants.getDb(orgId)) as Kysely<BuildsDB>, ids)).map((j) => [j.id, jobToResolved(j)])));
  platform().entities.registerListResolver("builds:job", async (orgId, query) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<BuildsDB>;
    const where = Object.fromEntries(Object.entries(query.filter ?? {}).filter(([k, v]) => v !== undefined && (JOB_COLUMNS as readonly string[]).includes(k)).map(([k, v]) => [k, v === null ? null : String(v)]));
    const page = await listJobs(db, { status: "all", where, q: query.q, unreadable: query.unreadable, limit: Math.min(query.limit ?? 50, 200), offset: query.offset ?? 0 });
    const items = page.items.map(jobToResolved);
    return { items };
  });

  platform().entities.registerResolver("builds:build", async (orgId, id) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<BuildsDB>;
    const row = await buildRows(db).where("builds_builds.id", "=", id).executeTakeFirst();
    return row ? buildToResolved(row) : null;
  });

  platform().entities.registerListResolver("builds:build", async (orgId, query) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<BuildsDB>;
    await releaseDue(db, orgId);
    // The recipe of a replaced revision is history: found from its revision, not among what can be made.
    let q = buildRows(db).where((eb) => eb.or([eb("r.id", "is", null), eb("r.status", "!=", "obsolete")]));
    if (query.q?.trim()) q = q.where((eb) => textSearchWhere(eb, query.q, { unreadable: query.unreadable, text: ["builds_builds.name", "builds_builds.description", "builds_builds.notes"] })!);
    const rows = (await groupListRows(db, q.orderBy(byName("builds_builds.name"), "asc"), query)) ?? await q
      .limit(Math.min(query.limit ?? 50, 200))
      .offset(query.offset ?? 0)
      .orderBy(byName("builds_builds.name"), "asc")
      .execute();
    return { items: rows.map(buildToResolved) };
  });

  registerRowHistoryWriter("builds:change", "builds_changes", { refuse: async (db, image) => {
    const now = await (db as Kysely<BuildsDB>).selectFrom("builds_changes").select("status").where("id", "=", String(image.id)).executeTakeFirst();
    return now && now.status === image.status && (now.status === "requested" || now.status === "in_work") ? null : "This change has moved on since then, so an earlier version cannot be put back over it.";
  } });
  registerRowHistoryWriter("builds:item-revision", "builds_item_revisions", { refuse: async (db, image) => {
    const now = await (db as Kysely<BuildsDB>).selectFrom("builds_item_revisions").select(["rev", "status"]).where("id", "=", String(image.id)).executeTakeFirst();
    return now?.status === "draft" && image.status === "draft" ? null : `Revision ${now?.rev ?? ""} was sent for approval, so it can no longer change.`;
  } });
  platform().entities.registerResolver("builds:change", async (orgId, id) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<BuildsDB>;
    await releaseDue(db, orgId);
    const row = await db.selectFrom("builds_changes").selectAll().where("id", "=", id).executeTakeFirst();
    return row ? changeToResolved(row) : null;
  });
  platform().entities.registerListResolver("builds:change", async (orgId, query) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<BuildsDB>;
    await releaseDue(db, orgId);
    let q = db.selectFrom("builds_changes").selectAll();
    if (typeof query.filter?.status === "string") q = q.where("status", "=", query.filter.status as Change["status"]);
    if (query.q?.trim()) q = q.where((eb) => textSearchWhere(eb, query.q, { ...CHANGE_SEARCH, unreadable: query.unreadable })!);
    const rows = await q.orderBy("number", "desc").limit(Math.min(query.limit ?? 50, 200)).offset(query.offset ?? 0).execute();
    return { items: rows.map(changeToResolved) };
  });
  platform().entities.registerResolver("builds:item-revision", async (orgId, id) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<BuildsDB>;
    await releaseDue(db, orgId);
    const row = await db.selectFrom("builds_item_revisions").selectAll().where("id", "=", id).executeTakeFirst();
    return row ? revisionToResolved(row) : null;
  });
  platform().entities.registerListResolver("builds:item-revision", async (orgId, query) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<BuildsDB>;
    await releaseDue(db, orgId);
    let q = db.selectFrom("builds_item_revisions").selectAll();
    if (typeof query.filter?.part_id === "string") q = q.where("part_id", "=", query.filter.part_id);
    if (typeof query.filter?.status === "string") q = q.where("status", "=", query.filter.status as ItemRevision["status"]);
    if (query.q?.trim()) q = q.where((eb) => textSearchWhere(eb, query.q, { ...REVISION_SEARCH, unreadable: query.unreadable })!);
    const rows = await q.orderBy("updated_at", "desc").limit(Math.min(query.limit ?? 50, 200)).offset(query.offset ?? 0).execute();
    return { items: rows.map(revisionToResolved) };
  });
}

/** Builds with the item revision each is the recipe of. */
const buildRows = (db: Kysely<BuildsDB>) =>
  db.selectFrom("builds_builds").leftJoin("builds_item_revisions as r", "r.id", "builds_builds.item_revision_id").selectAll("builds_builds").select(["r.rev as rev", "r.status as rev_status"]);

const CHANGE_STATUS: Record<Change["status"], string> = { requested: "asked for", in_work: "being worked on", in_review: "waiting for approval", approved: "approved", released: "released", declined: "declined" };
function changeToResolved(c: Change): ResolvedEntity {
  const { id, number, title, reason, status, effective_date, open_jobs, stock_note, released_at, metadata } = c;
  return { kind: "builds:change", id, title: changeName(c), subtitle: status === "approved" ? `approved, from ${dayLabel(effective_date)}` : CHANGE_STATUS[status], detailUrl: `/builds/changes/${id}`, fields: { title, number, reason, status, effective_date, open_jobs, stock_note, released_at, metadata } };
}
const REVISION_STATUS: Record<ItemRevision["status"], string> = { draft: "draft", in_review: "waiting for approval", approved: "approved", released: "in use", obsolete: "obsolete" };
function revisionToResolved(r: ItemRevision): ResolvedEntity {
  const { id, part_id, part_name, rev, status, effective_date, notes, links, change_id, released_at, obsoleted_at, metadata } = r;
  return { kind: "builds:item-revision", id, title: `${part_name} rev ${rev}`, subtitle: REVISION_STATUS[status], detailUrl: `/builds/revisions/${id}`, fields: { part_name, part_id, rev, status, effective_date, notes, links, change_id, released_at, obsoleted_at, metadata } };
}

function jobToResolved(j: Job): ResolvedEntity {
  return {
    kind: "builds:job",
    id: j.id,
    title: `${j.job_no} ${j.part}`,
    subtitle: j.customer ?? undefined,
    detailUrl: `/builds/jobs/${j.id}`,
    fields: { job_no: j.job_no, part: j.part, item_rev: j.item_rev, customer: j.customer, customer_po: j.customer_po, qty: j.qty, made: j.made, scrap: j.scrap, status: j.status, due_date: j.due_date, spec: j.spec, notes: j.notes },
  };
}

function buildToResolved(row: {
  id: string;
  name: string;
  description: string | null;
  notes: string | null;
  metadata?: unknown;
  rev: string | null;
  rev_status: string | null;
}): ResolvedEntity {
  return {
    kind: "builds:build",
    id: row.id,
    // Two revisions of one recipe share a name, so the title says which.
    title: row.rev ? `${row.name} rev ${row.rev}` : row.name,
    subtitle: row.description ?? undefined,
    detailUrl: `/builds/${row.id}`,
    fields: { name: row.name, description: row.description, notes: row.notes, metadata: row.metadata ?? {}, rev: row.rev, rev_status: row.rev_status },
  };
}
