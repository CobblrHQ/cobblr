// The chart of accounts: the one part of the books that is a record kind.
import { Router } from "express";
import { sql } from "kysely";
import { z } from "zod";
import { optionalField } from "@cobblr/platform-contract/optional-fields";
import { platform } from "@cobblr/platform-contract";
import { readableNameField } from "@cobblr/platform-contract/readable-text";
import { pagedAnswer, readListPage, TOTAL_COLUMN } from "@cobblr/platform-contract/list-page";
import { ACCOUNT_TYPES, sessionUser, tenantContext, tenantDb, type Trx } from "../db.js";
import { LedgerRefused } from "../ledger.js";
import { change } from "../service.js";
import { accountTotals } from "../reports.js";
import { badBody, booksHandler, requireRole } from "./util.js";

export const accountsRouter = Router({ mergeParams: true });

const AccountCreate = z.object({
  number: readableNameField(20),
  name: readableNameField(120),
  type: z.enum(ACCOUNT_TYPES),
  parent_id: optionalField(z.string().uuid()),
  notes: optionalField(z.string().trim().max(2000)),
  metadata: z.record(z.unknown()).optional(),
});
const AccountUpdate = AccountCreate.partial().extend({ archived: z.boolean().optional() });

async function checkPlace(trx: Trx, id: string | null, a: { number?: string; type?: string; parent_id?: string | null }) {
  if (a.number !== undefined) {
    let q = trx.selectFrom("accounting_accounts").select("name").where(sql<boolean>`lower(number) = lower(${a.number})`);
    if (id) q = q.where("id", "!=", id);
    const taken = await q.executeTakeFirst();
    if (taken) throw new LedgerRefused("number_taken", `Number ${a.number} is already ${taken.name}.`);
  }
  // A parent of another type would put one report's figure under another's heading.
  for (let at = a.parent_id ?? null, first = true; at; first = false) {
    if (at === id) throw new LedgerRefused("parent_loop", "An account can't sit under itself.", 400);
    const p: { type: string; parent_id: string | null } | undefined = await trx.selectFrom("accounting_accounts").select(["type", "parent_id"]).where("id", "=", at).executeTakeFirst();
    if (!p) throw new LedgerRefused("no_account", "The account above it is not in the chart.", 400);
    if (first && p.type !== a.type) throw new LedgerRefused("parent_type", "An account sits under one of its own type.", 400);
    at = p.parent_id;
  }
}

accountsRouter.get("/accounts", booksHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const page = readListPage(req.query);
  const db = tenantDb(req);
  const rows = await db.selectFrom("accounting_accounts").selectAll().select(sql<string>`count(*) over()`.as(TOTAL_COLUMN))
    .orderBy("number").orderBy("id").limit(page.limit).offset(page.offset).execute();
  const nets = new Map((await accountTotals(db, {})).map((t) => [t.account_id, t.net]));
  const answer = pagedAnswer(rows, page);
  res.json({ ...answer, items: answer.items.map((a) => ({ ...a, balance: ["asset", "expense"].includes(a.type) ? (nets.get(a.id) ?? 0) : -(nets.get(a.id) ?? 0) || 0 })) });
}));

accountsRouter.get("/accounts/:id", booksHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const row = await tenantDb(req).selectFrom("accounting_accounts").selectAll().where("id", "=", req.params.id!).executeTakeFirst();
  if (!row) throw new LedgerRefused("not_found", "That account is not in the chart.", 404);
  res.json(row);
}));

// AI-REACH: crud
accountsRouter.post("/accounts", booksHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const body = AccountCreate.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  const who = { orgId: tenantContext(req).org.id, userId: sessionUser(req)?.id ?? null };
  const row = await change(tenantDb(req), who, async (trx, log) => {
    await checkPlace(trx, null, body.data);
    const { metadata, ...a } = body.data;
    const made = await trx.insertInto("accounting_accounts").values({ ...a, parent_id: a.parent_id ?? null, notes: a.notes ?? null, role: null, metadata: sql`${JSON.stringify(metadata ?? {})}::jsonb` as never }).returningAll().executeTakeFirstOrThrow();
    await log({ ...who, action: "account_created", ref: { module: "accounting", entityType: "account", entityId: made.id }, diff: { name: `${made.number} ${made.name}` } });
    return made;
  });
  res.status(201).json(row);
}));

// AI-REACH: crud
accountsRouter.patch("/accounts/:id", booksHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const body = AccountUpdate.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  const who = { orgId: tenantContext(req).org.id, userId: sessionUser(req)?.id ?? null };
  const id = req.params.id!;
  const row = await change(tenantDb(req), who, async (trx, log) => {
    const before = await trx.selectFrom("accounting_accounts").selectAll().where("id", "=", id).forUpdate().executeTakeFirst();
    if (!before) throw new LedgerRefused("not_found", "That account is not in the chart.", 404);
    const { metadata, ...a } = body.data;
    if (a.type && a.type !== before.type) {
      if (before.role) throw new LedgerRefused("role_account", `${before.name} is posted to automatically, so its type stays.`);
      const used = await trx.selectFrom("accounting_lines").select("id").where("account_id", "=", id).limit(1).executeTakeFirst();
      const child = await trx.selectFrom("accounting_accounts").select("id").where("parent_id", "=", id).limit(1).executeTakeFirst();
      if (used || child) throw new LedgerRefused("type_in_use", "Its type decides which report it is on, so it can't change once the account is in use. Make a new account instead.");
    }
    if (a.archived && before.role) throw new LedgerRefused("role_account", `${before.name} is posted to automatically, so it can't be archived.`);
    if (a.number !== undefined || a.parent_id !== undefined || a.type !== undefined) await checkPlace(trx, id, { number: a.number, type: a.type ?? before.type, parent_id: a.parent_id === undefined ? before.parent_id : a.parent_id });
    const after = await trx.updateTable("accounting_accounts").set({ ...a, ...(metadata ? { metadata: platform().db.mergeJsonb("metadata", metadata) as never } : {}), updated_at: new Date() }).where("id", "=", id).returningAll().executeTakeFirstOrThrow();
    await log({ ...who, action: "account_updated", ref: { module: "accounting", entityType: "account", entityId: id }, diff: body.data as Record<string, unknown>, before });
    return after;
  });
  res.json(row);
}));

// AI-REACH: crud
accountsRouter.delete("/accounts/:id", booksHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const who = { orgId: tenantContext(req).org.id, userId: sessionUser(req)?.id ?? null };
  const id = req.params.id!;
  await change(tenantDb(req), who, async (trx, log) => {
    const a = await trx.selectFrom("accounting_accounts").selectAll().where("id", "=", id).forUpdate().executeTakeFirst();
    if (!a) throw new LedgerRefused("not_found", "That account is not in the chart.", 404);
    if (a.role) throw new LedgerRefused("role_account", `${a.name} is posted to automatically, so it stays in the chart. You can rename or renumber it.`);
    const used = await trx.selectFrom("accounting_lines").select("id").where("account_id", "=", id).limit(1).executeTakeFirst();
    const child = await trx.selectFrom("accounting_accounts").select("id").where("parent_id", "=", id).limit(1).executeTakeFirst();
    if (used || child) throw new LedgerRefused("account_in_use", used ? "Entries are posted to this account, so it stays. Archive it to stop using it." : "Other accounts sit under this one. Move them first.");
    await trx.deleteFrom("accounting_accounts").where("id", "=", id).execute();
    await log({ ...who, action: "account_deleted", ref: { module: "accounting", entityType: "account", entityId: id }, diff: { name: `${a.number} ${a.name}` } });
  });
  res.status(204).end();
}));
