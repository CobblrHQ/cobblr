// Entity-kind resolvers: how Search, views, labels and the assistant read
// work centres, estimates and jobs without knowing these tables.

import type { Kysely } from "kysely";
import { groupListRows } from "@cobblr/platform-contract/grouped-list";
import { platform, registerRowHistoryWriter, textSearchWhere, type ResolvedEntity } from "@cobblr/platform-contract";
import { byName } from "@cobblr/platform-contract/name-order";
import { dayText, type EstimatesDB } from "../db.js";
import { ESTIMATE_SEARCH, JOB_SEARCH, WORK_CENTRE_SEARCH } from "../search-columns.js";
import { numbersOf, type EstimateRow } from "../estimates.js";
import type { JobRow } from "../jobs.js";
import { workCentreView, type WorkCentreView } from "../work-centres.js";

let registered = false;
const dbOf = async (orgId: string) => (await platform().tenants.getDb(orgId)) as Kysely<EstimatesDB>;

const centre = (v: WorkCentreView): ResolvedEntity => ({ kind: "estimates:work-centre", id: v.id, title: v.name, detailUrl: `/estimates/work-centres/${v.id}`, fields: { ...v } });
const estimate = (r: EstimateRow): ResolvedEntity => ({
  kind: "estimates:estimate", id: r.id, title: `${r.number} · ${r.part_name}`, subtitle: [r.customer_name, r.status].filter(Boolean).join(" · "), detailUrl: `/estimates/${r.id}`,
  fields: { ...numbersOf(r), ...(r.priced ? { prices: r.priced.map((p) => ({ qty: p.qty, unit_price: p.unit_price, total: p.total })) } : {}) } as Record<string, unknown>,
});
const job = (r: JobRow): ResolvedEntity => ({
  kind: "estimates:job", id: r.id, title: `${r.number} · ${r.part_name}`, subtitle: [r.customer_name, `${Number(r.qty)}`, r.status].filter(Boolean).join(" · "), detailUrl: `/estimates/jobs/${r.id}`,
  fields: { ...r, qty: Number(r.qty) } as Record<string, unknown>,
});

export function registerEstimatesResolvers(): void {
  if (registered) return;
  registered = true;
  registerRowHistoryWriter("estimates:work-centre", "estimates_work_centres");
  registerRowHistoryWriter("estimates:estimate", "estimates_estimates");
  registerRowHistoryWriter("estimates:job", "estimates_jobs");
  const e = platform().entities;

  e.registerResolver("estimates:work-centre", async (orgId, id) => {
    const row = await (await dbOf(orgId)).selectFrom("estimates_work_centres").selectAll().where("id", "=", id).executeTakeFirst();
    return row ? centre(workCentreView(row)) : null;
  });
  e.registerListResolver("estimates:work-centre", async (orgId, query) => {
    const db = await dbOf(orgId);
    let q = db.selectFrom("estimates_work_centres").selectAll();
    if (query.q?.trim()) q = q.where((eb) => textSearchWhere(eb, query.q, { ...WORK_CENTRE_SEARCH, unreadable: query.unreadable })!);
    const rows = (await groupListRows(db, q.orderBy(byName("name")), query)) ?? await q.orderBy(byName("name")).limit(Math.min(query.limit ?? 50, 200)).offset(query.offset ?? 0).execute();
    return { items: rows.map((r) => centre(workCentreView(r))) };
  });

  e.registerResolver("estimates:estimate", async (orgId, id) => {
    const row = await (await dbOf(orgId)).selectFrom("estimates_estimates").selectAll().select(dayText("valid_until")).where("id", "=", id).executeTakeFirst();
    return row ? estimate(row) : null;
  });
  e.registerListResolver("estimates:estimate", async (orgId, query) => {
    const db = await dbOf(orgId);
    let q = db.selectFrom("estimates_estimates").selectAll().where("superseded_by", "is", null);
    if (typeof query.filter?.status === "string") q = q.where("status", "=", query.filter.status as never);
    if (query.q?.trim()) q = q.where((eb) => textSearchWhere(eb, query.q, { ...ESTIMATE_SEARCH, unreadable: query.unreadable })!);
    const rows = (await groupListRows(db, q.orderBy("created_at", "desc"), query)) ?? await q.orderBy("created_at", "desc").limit(Math.min(query.limit ?? 50, 200)).offset(query.offset ?? 0).execute();
    return { items: rows.map(estimate) };
  });

  e.registerResolver("estimates:job", async (orgId, id) => {
    const row = await (await dbOf(orgId)).selectFrom("estimates_jobs").selectAll().select(dayText("due_date")).where("id", "=", id).executeTakeFirst();
    return row ? job(row) : null;
  });
  e.registerListResolver("estimates:job", async (orgId, query) => {
    const db = await dbOf(orgId);
    let q = db.selectFrom("estimates_jobs").selectAll();
    if (typeof query.filter?.status === "string") q = q.where("status", "=", query.filter.status as never);
    if (query.q?.trim()) q = q.where((eb) => textSearchWhere(eb, query.q, { ...JOB_SEARCH, unreadable: query.unreadable })!);
    const rows = (await groupListRows(db, q.orderBy("created_at", "desc"), query)) ?? await q.orderBy("created_at", "desc").limit(Math.min(query.limit ?? 50, 200)).offset(query.offset ?? 0).execute();
    return { items: rows.map(job) };
  });
}
