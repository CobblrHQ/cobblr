// Bills, what arrived without one, and paying them.
//   GET  /receipts                         arrived, not billed yet
//   POST /bills                            enter a bill
//   GET  /bills/due?by
//   GET|PUT /banks                         accounts that pay
//   GET|PUT /payees                        where a vendor's check or ACH goes
//   GET|POST /runs, GET /runs/:id/ach
//   GET  /checks?bank&from&to, POST /checks/print, POST /checks/:id/void
//   GET  /banks/:id/positive-pay?from&to
import { Router, type Request } from "express";
import { z } from "zod";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { platform } from "@cobblr/platform-contract";
import { isRealDay } from "@cobblr/platform-contract/day";
import { sessionUser, tenantContext, tenantDb } from "../db.js";
import { BillInput, enterBill } from "../bills.js";
import { achFile, BankInput, dueBills, listBanks, listChecks, listRuns, PayeeInput, payRun, positivePay, printChecks, readPayee, RunInput, saveBank, savePayee, voidCheck } from "../banks.js";
import { LedgerRefused } from "../ledger.js";
import { figures } from "../open-service.js";
import { waitingReceipts } from "../receipts.js";
import { badBody, booksHandler, requireRole } from "./util.js";

export const payablesRouter = Router({ mergeParams: true });
const whoOf = (req: Request) => ({ orgId: tenantContext(req).org.id, userId: sessionUser(req)?.id ?? null });
const dayOf = (v: unknown) => (isRealDay(v) ? v : null);
const uuid = (v: unknown) => z.string().uuid().safeParse(v).data ?? null;
const idOf = (req: Request) => {
  const id = uuid(req.params.id);
  if (!id) throw new LedgerRefused("not_found", "That is not in the books.", 404);
  return id;
};
const shopName = (req: Request) => tenantContext(req).org.name;
const all = <T>(items: T[]) => ({ items, total: items.length, complete: true });

payablesRouter.get("/receipts", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:read-payables"))) return;
  res.json(all(await waitingReceipts(tenantDb(req))));
}));

// AI-ACTION: accounting:enter-bill
payablesRouter.post("/bills", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:enter-bill"))) return;
  const body = BillInput.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  res.status(201).json(await enterBill(tenantDb(req), whoOf(req), body.data));
}));

payablesRouter.get("/bills/due", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:read-payables"))) return;
  const by = dayOf(req.query.by) ?? (await platform().accounts.dayFor(sessionUser(req)?.id ?? null));
  res.json(all((await dueBills(tenantDb(req), by)).map(figures)));
}));

payablesRouter.get("/banks", booksHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  res.json(all(await listBanks(tenantDb(req))));
}));

// AI-REACH: exempt (an account number is typed by a person on the page: it never passes through a chat, where it would stay in the transcript)
payablesRouter.put("/banks", booksHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const body = BankInput.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  res.json(await saveBank(tenantDb(req), whoOf(req), body.data));
}));

payablesRouter.get("/payees", booksHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  res.json({ payee: typeof req.query.party === "string" ? await readPayee(tenantDb(req), req.query.party) : null });
}));

// AI-REACH: exempt (where a vendor's money goes is what a forged email asks an assistant to change; a person types it on the page)
payablesRouter.put("/payees", booksHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const body = PayeeInput.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  res.json(await savePayee(tenantDb(req), whoOf(req), body.data));
}));

payablesRouter.get("/runs", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:read-payables"))) return;
  res.json(all(await listRuns(tenantDb(req))));
}));

// AI-ACTION: accounting:pay-bills
payablesRouter.post("/runs", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:pay-bills"))) return;
  const body = RunInput.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  res.status(201).json(await payRun(tenantDb(req), whoOf(req), body.data));
}));

payablesRouter.get("/runs/:id/ach", booksHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const f = await achFile(tenantDb(req), whoOf(req), idOf(req), shopName(req));
  res.type("text/plain").attachment(f.name).send(f.text);
}));

payablesRouter.get("/checks", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:read-payables"))) return;
  res.json(all(await listChecks(tenantDb(req), { bank: uuid(req.query.bank), run: uuid(req.query.run), from: dayOf(req.query.from), to: dayOf(req.query.to) })));
}));

const PrintBody = z.object({ checks: z.array(z.string().uuid()).min(1).max(500) }).strict();
// AI-REACH: exempt (a person loads the check stock and prints: the answer is a PDF, and the checks are marked printed)
// UI-SCREEN: /accounting
payablesRouter.post("/checks/print", booksHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const body = PrintBody.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  res.type("application/pdf").attachment("checks.pdf").send(Buffer.from(await printChecks(tenantDb(req), whoOf(req), body.data.checks, shopName(req))));
}));

const VoidBody = z.object({ reprint: z.boolean(), reason: z.string().trim().max(500).nullish() }).strict();
// AI-ACTION: accounting:void-check
payablesRouter.post("/checks/:id/void", booksHandler(async (req, res) => {
  // ADMIN-ONLY: the books show what everyone is paid and what the shop earns; the admin tier keeps them
  if (!(await requireCapability(req, res, "accounting:void-check"))) return;
  const body = VoidBody.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  res.json(await voidCheck(tenantDb(req), whoOf(req), idOf(req), body.data));
}));

payablesRouter.get("/banks/:id/positive-pay", booksHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const today = await platform().accounts.dayFor(sessionUser(req)?.id ?? null);
  const f = await positivePay(tenantDb(req), whoOf(req), idOf(req), dayOf(req.query.from) ?? today, dayOf(req.query.to) ?? today);
  res.type(f.name.endsWith(".csv") ? "text/csv" : "text/plain").attachment(f.name).send(f.text);
}));
