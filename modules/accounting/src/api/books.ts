// Entries, periods, reports and the setting that says where the books are kept.
//   GET  /entries?from&to&account&q   posted entries, newest first
//   GET  /entries.csv?from&to         every line, for another program's journal import
//   GET  /entries/:id                 one entry with its lines
//   POST /entries                     post one by hand
//   POST /entries/:id/reverse         the correction
//   GET|POST /periods, POST /periods/:id/status, DELETE /periods/:id
//   GET  /reports/:name?from&to&format=csv
//   GET|PUT /settings
import { Router } from "express";
import { sql } from "kysely";
import { z } from "zod";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { isRealDay } from "@cobblr/platform-contract/day";
import { pagedAnswer, readListPage, TOTAL_COLUMN } from "@cobblr/platform-contract/list-page";
import { platform, unreadableFieldsOf } from "@cobblr/platform-contract";
import { sessionUser, tenantContext, tenantDb } from "../db.js";
import { LedgerRefused } from "../ledger.js";
import { addPeriod, entryDetail, EntryInput, journalCsv, PeriodInput, postManualEntry, readReport, removePeriod, reportCsv, REPORTS, reverse, setBooks, setPeriodStatus } from "../service.js";
import { badBody, booksHandler, requireRole } from "./util.js";
import type { Request, Response } from "express";

export const booksRouter = Router({ mergeParams: true });
const whoOf = (req: Request) => ({ orgId: tenantContext(req).org.id, userId: sessionUser(req)?.id ?? null });
const dayOf = (v: unknown) => (isRealDay(v) ? v : null);
const sendCsv = (res: Response, name: string, text: string) => void res.type("text/csv").attachment(name).send(text);

booksRouter.get("/entries", booksHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const page = readListPage(req.query, 100);
  const [from, to] = [dayOf(req.query.from), dayOf(req.query.to)];
  const account = z.string().uuid().safeParse(req.query.account).data;
  const text = typeof req.query.q === "string" ? req.query.q.trim() : "";
  let q = tenantDb(req).selectFrom("accounting_entries as e").select(["e.id", "e.number", "e.entry_date", "e.memo", "e.kind", "e.currency", "e.home_currency", "e.reverses_id", "e.source_kind", "e.source_id"])
    .select(sql<string>`(select sum(l.debit) from accounting_lines l where l.entry_id = e.id)`.as("amount"))
    .select(sql<boolean>`exists(select 1 from accounting_entries r where r.reverses_id = e.id)`.as("reversed"))
    .select(sql<string>`count(*) over()`.as(TOTAL_COLUMN));
  if (from) q = q.where("e.entry_date", ">=", from);
  if (to) q = q.where("e.entry_date", "<=", to);
  if (account) q = q.where(sql<boolean>`exists(select 1 from accounting_lines l where l.entry_id = e.id and l.account_id = ${account})`);
  if (text) q = q.where(sql<boolean>`((${!unreadableFieldsOf(req)?.has("memo")} and strpos(lower(e.memo), lower(${text})) > 0) or (${!unreadableFieldsOf(req)?.has("number")} and e.number::text = ${text}))`);
  const rows = await q.orderBy("e.entry_date", "desc").orderBy("e.number", "desc").limit(page.limit).offset(page.offset).execute();
  const answer = pagedAnswer(rows, page);
  res.json({ ...answer, items: answer.items.map((e) => ({ ...e, amount: Number(e.amount) })) });
}));

booksRouter.get("/entries.csv", booksHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const to = dayOf(req.query.to) ?? (await platform().accounts.dayFor(sessionUser(req)?.id ?? null));
  const from = dayOf(req.query.from) ?? `${to.slice(0, 4)}-01-01`;
  sendCsv(res, `journal-${from}-to-${to}.csv`, await journalCsv(tenantDb(req), from, to));
}));

booksRouter.get("/entries/:id", booksHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const entry = await entryDetail(tenantDb(req), req.params.id!);
  if (!entry) throw new LedgerRefused("not_found", "That entry is not in the ledger.", 404);
  res.json(entry);
}));

// AI-ACTION: accounting:post-entry
booksRouter.post("/entries", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:post-entry"))) return;
  const body = EntryInput.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  res.status(201).json(await postManualEntry(tenantDb(req), whoOf(req), body.data));
}));

const ReverseBody = z.object({ date: z.string().nullish(), memo: z.string().trim().max(500).nullish() }).strict();
// AI-ACTION: accounting:reverse-entry
booksRouter.post("/entries/:id/reverse", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:reverse-entry"))) return;
  const body = ReverseBody.safeParse(req.body ?? {});
  if (!body.success) return badBody(res, body.error);
  res.status(201).json(await reverse(tenantDb(req), whoOf(req), req.params.id!, body.data));
}));

booksRouter.get("/periods", booksHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const page = readListPage(req.query);
  const rows = await tenantDb(req).selectFrom("accounting_periods").selectAll().select(sql<string>`count(*) over()`.as(TOTAL_COLUMN)).orderBy("starts_on", "desc").limit(page.limit).offset(page.offset).execute();
  res.json(pagedAnswer(rows, page));
}));

// AI-ACTION: accounting:add-period
booksRouter.post("/periods", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:add-period"))) return;
  const body = PeriodInput.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  res.status(201).json(await addPeriod(tenantDb(req), whoOf(req), body.data));
}));

const StatusBody = z.object({ status: z.enum(["open", "closed", "locked"]) }).strict();
// AI-ACTION: accounting:set-period
booksRouter.post("/periods/:id/status", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:set-period"))) return;
  const body = StatusBody.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  res.json((await setPeriodStatus(tenantDb(req), whoOf(req), req.params.id!, body.data.status)).period);
}));

// AI-ACTION: accounting:remove-period
booksRouter.delete("/periods/:id", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:remove-period"))) return;
  await removePeriod(tenantDb(req), whoOf(req), req.params.id!);
  res.status(204).end();
}));

booksRouter.get("/reports/:name", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:read-report"))) return;
  const name = REPORTS.find((r) => r === req.params.name);
  if (!name) throw new LedgerRefused("not_found", "There is no report by that name.", 404);
  const said = (v: unknown) => (typeof v === "string" && v ? v : null);
  const report = await readReport(tenantDb(req), whoOf(req), name, { from: said(req.query.from), to: said(req.query.to) });
  if (req.query.format === "csv") return sendCsv(res, `${name}.csv`, reportCsv(report));
  res.json(report);
}));

booksRouter.get("/settings", booksHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const s = await tenantDb(req).selectFrom("accounting_settings").select(["books", "starts_on"]).where("id", "=", 1).executeTakeFirstOrThrow();
  res.json({ books: s.books, starts_on: s.starts_on, currency: await platform().money.currency(tenantContext(req).org.id) });
}));

const SettingsBody = z.object({ books: z.enum(["cobblr", "elsewhere"]).optional(), starts_on: z.string().optional() }).strict();
// AI-ACTION: accounting:set-books
booksRouter.put("/settings", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:set-books"))) return;
  const body = SettingsBody.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  const now = await setBooks(tenantDb(req), whoOf(req), body.data);
  res.json({ books: now.books, starts_on: now.starts_on });
}));
