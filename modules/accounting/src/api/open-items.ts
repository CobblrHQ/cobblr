// What customers owe and what is owed to vendors.
//   GET  /items?side&open&party&q         the items, newest first
//   GET  /items/:id                       one, with what it is matched with
//   GET  /aging/:side?as_of&format=csv    how late, per customer or vendor
//   GET  /statements/:side?party&from&to&currency&format=pdf
//   POST /payments                        a customer paid, or a vendor was paid
//   POST /items/:id/credit | /refund | /void
//   POST /matches, DELETE /matches/:id
import { optionalField } from "@cobblr/platform-contract/optional-fields";
import { Router, type Request } from "express";
import { z } from "zod";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { platform, unreadableFieldsOf } from "@cobblr/platform-contract";
import { toCsv } from "@cobblr/platform-contract/csv";
import { readListPage } from "@cobblr/platform-contract/list-page";
import { sessionUser, tenantContext, tenantDb } from "../db.js";
import { readItems } from "../items.js";
import { LedgerRefused } from "../ledger.js";
import { agingAt, CreditInput, figures, issueCredit, itemDetail, matchItems, PaymentInput, recordPayment, RefundInput, refundItem, statementFor, unmatch, voidOne } from "../open-service.js";
import { statementPdf } from "../statement-pdf.js";
import { sideOf } from "./open-action-handlers.js";
import { badBody, booksHandler, requireRole } from "./util.js";

export const openItemsRouter = Router({ mergeParams: true });
const whoOf = (req: Request) => ({ orgId: tenantContext(req).org.id, userId: sessionUser(req)?.id ?? null });
const said = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const idOf = (req: Request) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) throw new LedgerRefused("not_found", "That is not in the books.", 404);
  return id.data;
};

openItemsRouter.get("/items", booksHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const page = readListPage(req.query, 100);
  const f = { unreadable: unreadableFieldsOf(req), side: sideOf(req.query.side), openOnly: req.query.open === "true", withVoid: req.query.open !== "true", ...(said(req.query.party) ? { party: said(req.query.party)! } : {}), ...(said(req.query.q) ? { q: said(req.query.q)! } : {}) };
  const all = (await readItems(tenantDb(req), f)).reverse();
  res.json({ items: all.slice(page.offset, page.offset + page.limit).map(figures), total: all.length, complete: page.offset + page.limit >= all.length });
}));

openItemsRouter.get("/items/:id", booksHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  res.json(await itemDetail(tenantDb(req), idOf(req)));
}));

openItemsRouter.get("/aging/:side", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:read-open-items"))) return;
  const a = await agingAt(tenantDb(req), whoOf(req), sideOf(req.params.side), said(req.query.as_of));
  if (req.query.format !== "csv") { res.json(a); return; }
  const cells = (r: typeof a.totals) => [r.current, r.d30, r.d60, r.d90, r.over, r.unapplied, r.total];
  res.type("text/csv").attachment(`${a.side}-aging-${a.as_of}.csv`).send(toCsv([a.side === "receivable" ? "Customer" : "Vendor", "Not due", "1 to 30 days late", "31 to 60", "61 to 90", "Over 90", "Not applied", `Total (${a.currency})`], [...a.rows.map((r) => [r.party_name, ...cells(r)]), ["Total", ...cells(a.totals)]]));
}));

openItemsRouter.get("/statements/:side", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:read-open-items"))) return;
  const party = said(req.query.party);
  if (!party) throw new LedgerRefused("which_party", "Say whose statement.", 400);
  const s = await statementFor(tenantDb(req), whoOf(req), sideOf(req.params.side), party, { from: said(req.query.from), to: said(req.query.to), currency: said(req.query.currency) });
  if (req.query.format !== "pdf") { res.json(s); return; }
  // A party the books know only by a typed name has no record to carry a label.
  const about = s.party_key.startsWith("name:") ? [] : [{ kind: s.side === "receivable" ? "sales:customer" : "purchases:vendor", id: s.party_key }];
  const pdf = await platform().recordAccess.pdfLeaves(tenantContext(req).org.id, about, await statementPdf(s, tenantContext(req).org.name), { how: "Download", detail: `Statement to ${s.to}` });
  res.type("application/pdf").attachment(`statement-${s.to}.pdf`).send(Buffer.from(pdf));
}));

// AI-ACTION: accounting:record-payment
openItemsRouter.post("/payments", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:record-payment"))) return;
  const body = PaymentInput.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  res.status(201).json(await recordPayment(tenantDb(req), whoOf(req), body.data));
}));

// AI-ACTION: accounting:issue-credit
openItemsRouter.post("/items/:id/credit", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:issue-credit"))) return;
  const body = CreditInput.safeParse({ ...req.body, item: idOf(req) });
  if (!body.success) return badBody(res, body.error);
  res.status(201).json(await issueCredit(tenantDb(req), whoOf(req), body.data));
}));

// AI-ACTION: accounting:refund-credit
openItemsRouter.post("/items/:id/refund", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:refund-credit"))) return;
  const body = RefundInput.safeParse({ ...req.body, item: idOf(req) });
  if (!body.success) return badBody(res, body.error);
  res.status(201).json(await refundItem(tenantDb(req), whoOf(req), body.data));
}));

const VoidBody = z.object({ unapply: optionalField(z.boolean()).transform((v) => v ?? undefined), bank_cancelled: optionalField(z.boolean()).transform((v) => v ?? undefined), reason: optionalField(z.string().trim().max(500)) }).strict();
// AI-ACTION: accounting:void-item
openItemsRouter.post("/items/:id/void", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:void-item"))) return;
  const body = VoidBody.safeParse(req.body ?? {});
  if (!body.success) return badBody(res, body.error);
  res.json(await voidOne(tenantDb(req), whoOf(req), idOf(req), body.data));
}));

const MatchBody = z.object({ owed: z.string().uuid(), settles: z.string().uuid(), amount: z.number().positive().finite().nullish() }).strict();
// AI-ACTION: accounting:match-items
openItemsRouter.post("/matches", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:match-items"))) return;
  const body = MatchBody.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  res.status(201).json(await matchItems(tenantDb(req), whoOf(req), body.data));
}));

// AI-ACTION: accounting:unmatch-items
openItemsRouter.delete("/matches/:id", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:unmatch-items"))) return;
  await unmatch(tenantDb(req), whoOf(req), idOf(req));
  res.status(204).end();
}));
