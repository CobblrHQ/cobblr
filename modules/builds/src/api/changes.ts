// Item revisions and change orders: reading them, and editing one still being
// worked on. Everything that decides something (take on, add a part, send,
// approve, decline) is an action (change-actions.ts), so the page, the API and
// an assistant go through one permission check.
//
//   GET   /changes                  every change (?status, ?part_id, ?q)
//   GET   /changes/:id              one change with its parts, their recipes and jobs
//   PATCH /changes/:id              its words, day and what happens to open jobs
//   GET   /item-revisions           every revision (?part_id, ?status, ?q)
//   GET   /item-revisions/:id       one revision with its recipes
//   PATCH /item-revisions/:id       label, notes and design links of a draft
//   GET   /parts/:id/revisions      a part's revisions, for its page

import { Router, type Request } from "express";
import { sql } from "kysely";
import { ActionRefusal, platform, textSearchWhere, unreadableFieldsOf } from "@cobblr/platform-contract";
import { pagedAnswer, readListPage, TOTAL_COLUMN } from "@cobblr/platform-contract/list-page";
import { withMetadataMerged } from "@cobblr/platform-contract/entity-metadata";
import { sessionUser, tenantContext, tenantDb, type Change, type ChangeStatus, type RevisionStatus } from "../db.js";
import { changeName, openJobs } from "../changes.js";
import { askedDay, workspaceDay, type Db } from "../revisions.js";
import { releaseDue } from "../release-changes.js";
import { ChangeUpdate, ItemRevisionUpdate } from "./change-schema.js";
import { CHANGE_SEARCH, REVISION_SEARCH } from "../search-columns.js";
import { asyncHandler, badBody, requireRole } from "./util.js";

export const changesRouter = Router({ mergeParams: true });

const missing = (what: string) => ({ error: { code: "not_found", message: `${what} not found.` } });
const orgOf = (req: Request) => tenantContext(req).org.id;
const userOf = (req: Request) => sessionUser(req)?.id ?? null;

const STAMPS = ["requested_by", "accepted_by", "submitted_by", "approved_by"] as const;
async function named(orgId: string, rows: readonly Change[]) {
  const ids = [...new Set(rows.flatMap((r) => STAMPS.flatMap((k) => r[k] ?? [])))];
  const n = ids.length ? await platform().accounts.displayNames(orgId, ids) : {};
  return rows.map((r) => ({ ...r, name: changeName(r), ...Object.fromEntries(STAMPS.map((k) => [`${k}_name`, r[k] ? (n[r[k]!] ?? null) : null])) }));
}

const recipesOf = async (db: Db, revisionIds: readonly string[]) =>
  revisionIds.length ? db.selectFrom("builds_builds").select(["id", "name", "item_revision_id"]).where("item_revision_id", "in", [...revisionIds]).orderBy("created_at").execute() : [];

changesRouter.get(
  "/changes",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const db = tenantDb(req);
    await releaseDue(db, orgOf(req));
    const page = readListPage(req.query);
    let q = db.selectFrom("builds_changes").selectAll();
    const status = req.query.status;
    if (status === "open") q = q.where("status", "in", ["requested", "in_work", "in_review", "approved"]);
    else if (typeof status === "string" && status) q = q.where("status", "=", status as ChangeStatus);
    const part = req.query.part_id;
    if (typeof part === "string" && part) q = q.where((eb) => eb.exists(eb.selectFrom("builds_change_items").select("change_id").whereRef("change_id", "=", "builds_changes.id").where("part_id", "=", part)));
    const term = typeof req.query.q === "string" ? req.query.q : "";
    if (term.trim()) q = q.where((eb) => textSearchWhere(eb, term, { ...CHANGE_SEARCH, unreadable: unreadableFieldsOf(req) }));
    const rows = await q.select(sql<string>`count(*) over()`.as(TOTAL_COLUMN)).orderBy("number", "desc").limit(page.limit).offset(page.offset).execute();
    const answer = pagedAnswer(rows, page);
    const ids = answer.items.map((r) => (r as Change).id);
    const items = ids.length ? await db.selectFrom("builds_change_items").select(["change_id", "part_name"]).where("change_id", "in", ids).orderBy("part_name").execute() : [];
    res.json({ ...answer, items: (await named(orgOf(req), answer.items as Change[])).map((c) => ({ ...c, parts: items.filter((i) => i.change_id === c.id).map((i) => i.part_name) })) });
  }),
);

changesRouter.get(
  "/changes/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const db = tenantDb(req);
    const orgId = orgOf(req);
    await releaseDue(db, orgId);
    const row = await db.selectFrom("builds_changes").selectAll().where("id", "=", req.params.id!).executeTakeFirst();
    if (!row) return void res.status(404).json(missing("Change"));
    const items = await db.selectFrom("builds_change_items").selectAll().where("change_id", "=", row.id).orderBy("part_name").execute();
    const partIds = items.map((i) => i.part_id);
    const revisions = partIds.length ? await db.selectFrom("builds_item_revisions").selectAll().where("part_id", "in", partIds).execute() : [];
    const recipes = await recipesOf(db, revisions.map((r) => r.id));
    const parts = await platform().db.fanOut(orgId, items, async (i) => {
      const to = revisions.find((r) => r.id === i.to_revision_id);
      // Before it is taken on, what it would replace is what is in use now.
      const from = revisions.find((r) => r.id === i.from_revision_id) ?? (to ? undefined : revisions.find((r) => r.part_id === i.part_id && r.status === "released"));
      const jobs = from ? await openJobs(db, from.id) : [];
      const live = await platform().entities.lookup(orgId, "inventory:part", i.part_id).catch(() => null);
      return {
        part_id: i.part_id,
        part_name: live?.title ?? i.part_name,
        part_url: live?.detailUrl ?? null,
        on_hand: live ? Number(live.fields?.qty ?? 0) || 0 : null,
        from: from ? { id: from.id, rev: from.rev, recipes: recipes.filter((b) => b.item_revision_id === from.id) } : null,
        to: to ? { ...to, recipes: recipes.filter((b) => b.item_revision_id === to.id) } : null,
        open_jobs: jobs.length,
        movable_jobs: jobs.filter((j) => !j.started).length,
      };
    });
    const [change] = await named(orgId, [row]);
    const asked = row.asked_person ? await platform().accounts.userForPerson(orgId, row.asked_person) : null;
    const askedName = asked ? ((await platform().accounts.displayNames(orgId, [asked]))[asked] ?? null) : null;
    res.json({ ...change, asked_name: askedName, parts, today: await workspaceDay(orgId) });
  }),
);

// AI-REACH: crud
changesRouter.patch(
  "/changes/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const parsed = ChangeUpdate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const { effective_date, metadata, ...rest } = parsed.data;
    const patch = { ...rest, ...(effective_date === undefined ? {} : { effective_date: askedDay(effective_date) }) };
    const set = withMetadataMerged({ ...patch, updated_at: new Date(), ...(metadata !== undefined ? { metadata } : {}) });
    const row = await platform().activity.transaction(orgOf(req), db, async (trx, log) => {
      const before = await trx.selectFrom("builds_changes").selectAll().where("id", "=", req.params.id!).forUpdate().executeTakeFirst();
      if (!before) return null;
      // Approved is what somebody agreed to: only the workspace's own fields stay open.
      if (Object.keys(patch).length && before.status !== "requested" && before.status !== "in_work") throw new ActionRefusal(`${changeName(before)} was sent for approval. Take it back to change it.`);
      const row = await trx.updateTable("builds_changes").set(set as never).where("id", "=", before.id).returningAll().executeTakeFirstOrThrow();
      await log({ orgId: orgOf(req), userId: userOf(req), action: "change_updated", ref: { module: "builds", entityType: "change", entityId: row.id }, diff: { ...patch, ...(metadata !== undefined ? { metadata } : {}) }, before });
      return row;
    });
    if (!row) return void res.status(404).json(missing("Change"));
    res.json((await named(orgOf(req), [row]))[0]);
  }),
);

changesRouter.get(
  "/item-revisions",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const db = tenantDb(req);
    await releaseDue(db, orgOf(req));
    const page = readListPage(req.query);
    let q = db.selectFrom("builds_item_revisions").selectAll();
    if (typeof req.query.part_id === "string" && req.query.part_id) q = q.where("part_id", "=", req.query.part_id);
    if (typeof req.query.status === "string" && req.query.status) q = q.where("status", "=", req.query.status as RevisionStatus);
    const term = typeof req.query.q === "string" ? req.query.q : "";
    if (term.trim()) q = q.where((eb) => textSearchWhere(eb, term, { ...REVISION_SEARCH, unreadable: unreadableFieldsOf(req) }));
    const rows = await q.select(sql<string>`count(*) over()`.as(TOTAL_COLUMN)).orderBy("updated_at", "desc").orderBy("id").limit(page.limit).offset(page.offset).execute();
    res.json(pagedAnswer(rows, page));
  }),
);

changesRouter.get(
  "/item-revisions/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const db = tenantDb(req);
    await releaseDue(db, orgOf(req));
    const row = await db.selectFrom("builds_item_revisions").selectAll().where("id", "=", req.params.id!).executeTakeFirst();
    if (!row) return void res.status(404).json(missing("Revision"));
    const change = row.change_id ? await db.selectFrom("builds_changes").select(["id", "number", "title"]).where("id", "=", row.change_id).executeTakeFirst() : undefined;
    const part = await platform().entities.lookup(orgOf(req), "inventory:part", row.part_id).catch(() => null);
    res.json({ ...row, part_url: part?.detailUrl ?? null, recipes: await recipesOf(db, [row.id]), change: change ? { id: change.id, name: changeName(change) } : null });
  }),
);

// AI-REACH: crud
changesRouter.patch(
  "/item-revisions/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const parsed = ItemRevisionUpdate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const { links, metadata, ...rest } = parsed.data;
    const patch = { ...rest, ...(links !== undefined ? { links: JSON.stringify(links) } : {}) };
    const set = withMetadataMerged({ ...patch, updated_at: new Date(), ...(metadata !== undefined ? { metadata } : {}) });
    const row = await platform().activity.transaction(orgOf(req), db, async (trx, log) => {
      const before = await trx.selectFrom("builds_item_revisions").selectAll().where("id", "=", req.params.id!).forUpdate().executeTakeFirst();
      if (!before) return null;
      if (Object.keys(patch).length && before.status !== "draft") throw new ActionRefusal(`Revision ${before.rev} of ${before.part_name} was sent for approval, so it cannot change.`);
      if (rest.rev && (await trx.selectFrom("builds_item_revisions").select("id").where("part_id", "=", before.part_id).where("id", "!=", before.id).where(sql<boolean>`lower(rev) = lower(${rest.rev})`).executeTakeFirst())) throw new ActionRefusal(`${before.part_name} already has a revision ${rest.rev}.`);
      const row = await trx.updateTable("builds_item_revisions").set(set as never).where("id", "=", before.id).returningAll().executeTakeFirstOrThrow();
      await log({ orgId: orgOf(req), userId: userOf(req), action: "item_revision_updated", ref: { module: "builds", entityType: "item-revision", entityId: row.id }, diff: { ...rest, ...(links !== undefined ? { links } : {}), ...(metadata !== undefined ? { metadata } : {}) }, before });
      return row;
    });
    if (!row) return void res.status(404).json(missing("Revision"));
    res.json(row);
  }),
);

changesRouter.get(
  "/parts/:id/revisions",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const db = tenantDb(req);
    const orgId = orgOf(req);
    await releaseDue(db, orgId);
    const partId = req.params.id!;
    const revisions = await db.selectFrom("builds_item_revisions").selectAll().where("part_id", "=", partId).orderBy("seq", "desc").execute();
    const recipes = await recipesOf(db, revisions.map((r) => r.id));
    const changes = await db
      .selectFrom("builds_changes as c")
      .innerJoin("builds_change_items as i", "i.change_id", "c.id")
      .select(["c.id", "c.number", "c.title", "c.status", "c.effective_date"])
      .where("i.part_id", "=", partId)
      .where("c.status", "in", ["requested", "in_work", "in_review", "approved"])
      .orderBy("c.number", "desc")
      .execute();
    res.json({ revisions: revisions.map((r) => ({ ...r, recipes: recipes.filter((b) => b.item_revision_id === r.id) })), changes: changes.map((c) => ({ ...c, name: changeName(c) })) });
  }),
);
