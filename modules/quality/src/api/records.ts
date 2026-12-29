// Reading inspections, holds and reports, and correcting a report's words.
//
// Everything that decides something (record, hold, release, dispose, close) is an
// action and only an action: the page, the API and an assistant all go through
// the one permission check that a custom role's grant is read by.

import { Router, type Request } from "express";
import { sql } from "kysely";
import { z } from "zod";
import { platform, textSearchWhere, unreadableFieldsOf } from "@cobblr/platform-contract";
import { pagedAnswer, readListPage, TOTAL_COLUMN } from "@cobblr/platform-contract/list-page";
import { withMetadataMerged } from "@cobblr/platform-contract/entity-metadata";
import { optionalField } from "@cobblr/platform-contract/optional-fields";
import { sessionUser, tenantContext, tenantDb, type Hold, type Inspection, type Ncr } from "../db.js";
import { reportForReader } from "../ncrs.js";
import { ORDER } from "../certificates.js";
import { pick } from "../pick.js";
import { plansFor } from "../plans.js";
import { DISPOSITION_WORDS, holdNumber, inspectionNumber, ncrNumber } from "../rules.js";
import { HOLD_SEARCH, INSPECTION_SEARCH, NCR_SEARCH } from "../search-columns.js";
import { isStock, readSubject } from "../subject.js";
import { summary } from "../summary.js";
import { saveOwnFields } from "./fields-route.js";
import { asyncHandler, badBody, requireRole } from "./util.js";

export const recordsRouter = Router({ mergeParams: true });

type People = Record<string, string>;
const who = (names: People, id: string | null) => (id ? (names[id] ?? null) : null);
async function people(req: Request, ids: (string | null)[]): Promise<People> {
  const some = [...new Set(ids.filter((x): x is string => !!x))];
  return some.length ? platform().accounts.displayNames(tenantContext(req).org.id, some) : {};
}

async function sayInspections(req: Request, rows: Inspection[]) {
  const names = await people(req, rows.map((r) => r.inspected_by));
  return platform().entities.withFieldLabels(tenantContext(req).org.id, "quality:inspection", rows.map((r) => ({ ...r, name: inspectionNumber(r.number), inspected_by_name: who(names, r.inspected_by) })));
}
async function sayHolds(req: Request, rows: Hold[]) {
  const names = await people(req, rows.flatMap((r) => [r.placed_by, r.released_by]));
  return platform().entities.withFieldLabels(tenantContext(req).org.id, "quality:hold", rows.map((r) => ({ ...r, qty: r.qty === null ? null : Number(r.qty), name: holdNumber(r.number), placed_by_name: who(names, r.placed_by), released_by_name: who(names, r.released_by) })));
}
async function sayNcrs(req: Request, rows: Ncr[]) {
  const names = await people(req, rows.flatMap((r) => [r.opened_by, r.disposed_by, r.closed_by]));
  return platform().entities.withFieldLabels(tenantContext(req).org.id, "quality:ncr", rows.map((r) => ({
    ...reportForReader(r),
    qty: r.qty === null ? null : Number(r.qty),
    name: ncrNumber(r.number),
    disposition_words: r.disposition ? DISPOSITION_WORDS[r.disposition] : null,
    opened_by_name: who(names, r.opened_by),
    disposed_by_name: who(names, r.disposed_by),
    closed_by_name: who(names, r.closed_by),
  })));
}

/** Where what a record is about opens, in whichever collection holds it. */
async function withSubjectUrl<T extends { subject_kind: string | null; subject_id: string | null }>(req: Request, row: T) {
  const found = row.subject_kind && row.subject_id ? await platform().entities.lookup(tenantContext(req).org.id, row.subject_kind, row.subject_id).catch(() => null) : null;
  return { ...row, subject_url: found?.detailUrl ?? null };
}

const asked = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const missing = (what: string) => ({ error: { code: "not_found", message: `That ${what} is not here any more.` } });

recordsRouter.get(
  "/inspections",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const page = readListPage(req.query);
    let q = tenantDb(req).selectFrom("quality_inspections").selectAll();
    const result = asked(req.query.result);
    if (result === "pass" || result === "fail") q = q.where("result", "=", result);
    const term = asked(req.query.q);
    if (term) q = q.where((eb) => textSearchWhere(eb, term, { ...INSPECTION_SEARCH, unreadable: unreadableFieldsOf(req) }));
    const rows = await q.select(sql<string>`count(*) over()`.as(TOTAL_COLUMN)).orderBy("number", "desc").limit(page.limit).offset(page.offset).execute();
    const answer = pagedAnswer(rows, page);
    res.json({ ...answer, items: await sayInspections(req, answer.items as Inspection[]) });
  }),
);

recordsRouter.get(
  "/inspections/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const row = await tenantDb(req).selectFrom("quality_inspections").selectAll().where("id", "=", req.params.id!).executeTakeFirst();
    if (!row) return void res.status(404).json(missing("inspection"));
    res.json(await withSubjectUrl(req, (await sayInspections(req, [row]))[0]!));
  }),
);

recordsRouter.get(
  "/holds",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const page = readListPage(req.query);
    let q = tenantDb(req).selectFrom("quality_holds").selectAll();
    const status = asked(req.query.status);
    if (status === "held" || status === "released") q = q.where("status", "=", status);
    const term = asked(req.query.q);
    if (term) q = q.where((eb) => textSearchWhere(eb, term, { ...HOLD_SEARCH, unreadable: unreadableFieldsOf(req) }));
    const rows = await q.select(sql<string>`count(*) over()`.as(TOTAL_COLUMN)).orderBy("number", "desc").limit(page.limit).offset(page.offset).execute();
    const answer = pagedAnswer(rows, page);
    res.json({ ...answer, items: await sayHolds(req, answer.items as Hold[]) });
  }),
);

recordsRouter.get(
  "/holds/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const row = await tenantDb(req).selectFrom("quality_holds").selectAll().where("id", "=", req.params.id!).executeTakeFirst();
    if (!row) return void res.status(404).json(missing("hold"));
    res.json(await withSubjectUrl(req, (await sayHolds(req, [row]))[0]!));
  }),
);

recordsRouter.get(
  "/ncrs",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const page = readListPage(req.query);
    let q = tenantDb(req).selectFrom("quality_ncrs").selectAll();
    const status = asked(req.query.status);
    if (status === "active") q = q.where("status", "<>", "closed");
    else if (status === "open" || status === "dispositioned" || status === "closed") q = q.where("status", "=", status);
    const term = asked(req.query.q);
    if (term) q = q.where((eb) => textSearchWhere(eb, term, { ...NCR_SEARCH, unreadable: unreadableFieldsOf(req) }));
    const rows = await q.select(sql<string>`count(*) over()`.as(TOTAL_COLUMN)).orderBy("number", "desc").limit(page.limit).offset(page.offset).execute();
    const answer = pagedAnswer(rows, page);
    res.json({ ...answer, items: await sayNcrs(req, answer.items as Ncr[]) });
  }),
);

/** A report with what led to it and what it holds. */
recordsRouter.get(
  "/ncrs/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const db = tenantDb(req);
    const row = await db.selectFrom("quality_ncrs").selectAll().where("id", "=", req.params.id!).executeTakeFirst();
    if (!row) return void res.status(404).json(missing("report"));
    const holds = await db.selectFrom("quality_holds").selectAll().where("ncr_id", "=", row.id).orderBy("number").execute();
    const inspections = await db.selectFrom("quality_inspections").selectAll().where("ncr_id", "in", row.split_from ? [row.id, row.split_from] : [row.id]).orderBy("number").execute();
    res.json({ ...(await withSubjectUrl(req, (await sayNcrs(req, [row]))[0]!)), holds: await sayHolds(req, holds), inspections: await sayInspections(req, inspections) });
  }),
);

// AI-REACH: crud
recordsRouter.patch("/inspections/:id", saveOwnFields("inspection"));
// AI-REACH: crud
recordsRouter.patch("/holds/:id", saveOwnFields("hold"));

const NcrUpdate = z.object({
  title: optionalField(z.string().trim().min(1, "Say what is wrong.").max(300)),
  description: z.string().trim().max(5_000).nullable().optional(),
  cause: z.string().trim().max(300).nullable().optional(),
  corrective_action: z.string().trim().max(2_000).nullable().optional(),
  metadata: z.record(z.unknown()).optional(),
});

// AI-REACH: crud
recordsRouter.patch(
  "/ncrs/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const parsed = NcrUpdate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const orgId = tenantContext(req).org.id;
    const db = tenantDb(req);
    const row = await platform().activity.transaction(orgId, db, async (trx, log) => {
      const before = await trx.selectFrom("quality_ncrs").selectAll().where("id", "=", req.params.id!).forUpdate().executeTakeFirst();
      if (!before) return null;
      if (before.status === "closed" && parsed.data.cause === null) return "cause" as const;
      const row = await trx.updateTable("quality_ncrs").set(withMetadataMerged({ ...parsed.data, updated_at: new Date() }) as never).where("id", "=", before.id).returningAll().executeTakeFirstOrThrow();
      await log({ orgId, userId: sessionUser(req)?.id ?? null, action: "ncr_updated", ref: { module: "quality", entityType: "ncr", entityId: row.id }, diff: parsed.data, before: reportForReader(before) });
      return row;
    });
    if (row === "cause") return void res.status(400).json({ error: { code: "invalid_body", message: "A closed report keeps its cause. Change it, or leave it." } });
    if (!row) return void res.status(404).json(missing("report"));
    res.json((await sayNcrs(req, [row]))[0]);
  }),
);

/** The Quality panel on a record: what may judge it, and what has been said. */
recordsRouter.get(
  "/subjects/:kind/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const db = tenantDb(req);
    const s = await readSubject(tenantContext(req).org.id, String(req.params.kind), String(req.params.id));
    const plans = await plansFor(db, s);
    const holds = await db.selectFrom("quality_holds").selectAll().where("subject_kind", "=", s.kind).where("subject_id", "=", s.id).where("status", "=", "held").orderBy("number").execute();
    const ncrs = await db.selectFrom("quality_ncrs").selectAll().where("subject_kind", "=", s.kind).where("subject_id", "=", s.id).where("status", "<>", "closed").orderBy("number").execute();
    const inspections = await db.selectFrom("quality_inspections").selectAll().where("subject_kind", "=", s.kind).where("subject_id", "=", s.id).orderBy("number", "desc").limit(10 /* list-cap-ok: the latest ten; the Quality page has them all */).execute();
    res.json({ subject: { kind: s.kind, id: s.id, title: s.title, stock: isStock(s), certifiable: s.kind === ORDER }, plans, holds: await sayHolds(req, holds), ncrs: await sayNcrs(req, ncrs), inspections: await sayInspections(req, inspections) });
  }),
);

/** What a plan can be for (?for=subject) or a check was read with (?for=gauge). */
recordsRouter.get(
  "/pick",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const q = asked(req.query.q);
    const { org, role } = tenantContext(req);
    res.json({ items: q ? await pick(org.id, req.query.for === "gauge" ? "gauge" : "subject", q, { userId: sessionUser(req)?.id, role }) : [] });
  }),
);

recordsRouter.get(
  "/summary",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const days = Math.min(3_650, Math.max(1, Math.round(Number(req.query.days) || 90)));
    res.json(await summary(tenantDb(req), days));
  }),
);
