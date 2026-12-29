import { Router } from "express";
import { z } from "zod";
import { platform } from "@cobblr/platform-contract";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { optionalText, optionalUuid } from "@cobblr/platform-contract/optional-fields";
import { pagedAnswer, readListPage } from "@cobblr/platform-contract/list-page";
import { unreadableFieldsOf } from "@cobblr/platform-contract/text-search";
import { tenantContext, tenantDb, userIdOf } from "../db.js";
import { invoiceService, InvoiceInput } from "../invoices.js";
import { packingListPdf } from "../packing-list.js";
import { changeLine, changeReceipt, deleteReceipt, LinePatch, onTheFloor, readReceipt, receiptRows, receiveParts, ReceiptInput, ReceiptPatch } from "../receipts.js";
import { returnParts, ReturnInput } from "../returns.js";
import { reportWork, undoMoves } from "../work.js";
import { custodyHiddenFields, refuseCustodyWrite } from "../read-permission.js";
import { withoutHiddenFields } from "@cobblr/platform-contract/field-scope-projection";
import { Refused } from "../refused.js";
import { asyncHandler, badBody, idOf } from "./util.js";

export const receiptsRouter = Router({ mergeParams: true });
receiptsRouter.use(asyncHandler(async (req, res, next) => {
  const hidden = await custodyHiddenFields(tenantContext(req).org.id, userIdOf(req));
  for (const field of unreadableFieldsOf(req) ?? []) hidden.add(field);
  res.locals.custodyHidden = hidden;
  if (["POST", "PATCH", "PUT"].includes(req.method)) refuseCustodyWrite(req.body ?? {}, hidden);
  const json = res.json.bind(res);
  res.json = ((body: unknown) => json(withoutHiddenFields(body, hidden, true))) as typeof res.json;
  next();
}));

const notHere = { error: { code: "not_found", message: "That receipt is not here any more." } };

receiptsRouter.get("/receipts", asyncHandler(async (req, res) => {
  const page = readListPage(req.query);
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : undefined);
  const rows = await receiptRows(tenantDb(req), {
    q: text(req.query.q), customer: text(req.query.customer), unreadable: unreadableFieldsOf(req),
    ...(req.query.here === "true" ? { here: true } : req.query.here === "false" ? { here: false } : {}),
  }).limit(page.limit).offset(page.offset).execute();
  res.json(pagedAnswer(rows, page));
}));

// AI-REACH: action customer-material:whats-here
receiptsRouter.get("/floor", asyncHandler(async (req, res) => {
  const customer = typeof req.query.customer === "string" ? req.query.customer : undefined;
  res.json({ customers: await onTheFloor(tenantDb(req), tenantContext(req).org.id, customer) });
}));

/** The customers to pick from: Sales' own, where Sales is on. */
// AI-REACH: exempt — a picker's search; the assistant lists sales:customer records itself.
receiptsRouter.get("/customers", asyncHandler(async (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 200) : "";
  const { org, role } = tenantContext(req);
  const found = await platform().entities.list(org.id, "sales:customer", { ...(q ? { q } : {}), limit: 20 }, { userId: userIdOf(req) ?? undefined, role }).catch(() => ({ items: [] }));
  res.json({ items: found.items.map((e) => ({ kind: "sales:customer", id: e.id, name: e.title })) });
}));

/** The jobs to pick from: any kind that says which operation it is at. */
// AI-REACH: exempt — a picker's search; the assistant finds the job record itself.
receiptsRouter.get("/jobs", asyncHandler(async (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 200) : "";
  const { org, role } = tenantContext(req);
  const kinds = (await platform().entities.listKindsForOrg(org.id)).filter((k) => (k.fields ?? []).some((f) => f.name === "current_operation"));
  const found = await Promise.all(kinds.map((k) => platform().entities.list(org.id, k.id, { ...(q ? { q } : {}), limit: 20 }, { userId: userIdOf(req) ?? undefined, role }).catch(() => ({ items: [] }))));
  res.json({ items: found.flatMap((f) => f.items).map((e) => ({ kind: e.kind, id: e.id, title: e.title, subtitle: e.subtitle ?? null })) });
}));

// AI-REACH: action customer-material:receive
receiptsRouter.post("/receipts", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "customer-material:receive"))) return;
  const body = ReceiptInput.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  const db = tenantDb(req);
  const orgId = tenantContext(req).org.id;
  const made = await receiveParts(db, orgId, userIdOf(req), body.data);
  res.status(201).json(await readReceipt(db, orgId, made.id));
}));

receiptsRouter.get("/receipts/:id", asyncHandler(async (req, res) => {
  const row = await readReceipt(tenantDb(req), tenantContext(req).org.id, idOf(req.params.id));
  if (!row) return void res.status(404).json(notHere);
  res.json(row);
}));

// AI-REACH: crud
receiptsRouter.patch("/receipts/:id", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "customer-material:receive"))) return;
  const body = ReceiptPatch.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  res.json(await changeReceipt(tenantDb(req), tenantContext(req).org.id, userIdOf(req), idOf(req.params.id), body.data));
}));

// AI-REACH: crud
receiptsRouter.delete("/receipts/:id", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "customer-material:receive"))) return;
  await deleteReceipt(tenantDb(req), tenantContext(req).org.id, userIdOf(req), idOf(req.params.id));
  res.status(204).end();
}));

// AI-REACH: action customer-material:set-line
receiptsRouter.patch("/lines/:id", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "customer-material:set-line"))) return;
  const body = LinePatch.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  res.json(await changeLine(tenantDb(req), tenantContext(req).org.id, userIdOf(req), idOf(req.params.id), body.data));
}));

const count = z.coerce.number().finite().min(0).optional();
export const WorkInput = z.object({
  line_id: optionalUuid(),
  job_kind: optionalText(100),
  job_id: optionalText(100),
  processed: count, scrapped: count, short: count,
  reason: z.string().trim().max(1000).nullable().optional(),
  operation: z.string().trim().max(200).nullable().optional(),
  key: z.string().trim().min(1).max(200).nullable().optional(),
});

// AI-REACH: action customer-material:report-work
receiptsRouter.post("/work", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "customer-material:report-work"))) return;
  const body = WorkInput.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  res.json(await reportWork(tenantDb(req), tenantContext(req).org.id, userIdOf(req), body.data));
}));

const Undo = z.union([z.object({ move_ids: z.array(z.string().uuid()).min(1).max(100) }), z.object({ return_id: z.string().uuid() })]);
// AI-REACH: action customer-material:undo-work
receiptsRouter.post("/work/undo", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "customer-material:undo-work"))) return;
  const body = Undo.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  res.json(await undoMoves(tenantDb(req), tenantContext(req).org.id, userIdOf(req), body.data));
}));

// AI-REACH: action customer-material:return-parts
receiptsRouter.post("/receipts/:id/returns", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "customer-material:return-parts"))) return;
  const body = ReturnInput.safeParse(req.body ?? {});
  if (!body.success) return badBody(res, body.error);
  res.status(201).json(await returnParts(tenantDb(req), tenantContext(req).org.id, userIdOf(req), idOf(req.params.id), body.data));
}));

receiptsRouter.get("/returns/:id/packing-list.pdf", asyncHandler(async (req, res) => {
  const row = await tenantDb(req).selectFrom("customer_material_returns").select(["return_number", "receipt_id", "packing_list"]).where("id", "=", idOf(req.params.id)).executeTakeFirst();
  if (!row) return void res.status(404).json({ error: { code: "not_found", message: "That shipment is not here any more." } });
  const receipt = await tenantDb(req).selectFrom("customer_material_receipts").select(["customer_kind", "customer_id"]).where("id", "=", row.receipt_id).executeTakeFirst();
  const about = [{ kind: "customer-material:receipt", id: row.receipt_id }, ...(receipt?.customer_kind && receipt.customer_id ? [{ kind: receipt.customer_kind, id: receipt.customer_id }] : [])];
  const pdf = await platform().recordAccess.pdfLeaves(tenantContext(req).org.id, about, await packingListPdf(row.packing_list, res.locals.custodyHidden), { how: "Download", detail: `Packing list ${row.return_number}` });
  res.type("application/pdf").attachment(`packing-list-${row.return_number}.pdf`).send(Buffer.from(pdf));
}));

// AI-REACH: action customer-material:invoice-service
receiptsRouter.post("/receipts/:id/invoice", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "customer-material:invoice-service"))) return;
  if (res.locals.custodyHidden.has("unit_price") || res.locals.custodyHidden.has("price_basis")) throw new Refused("field_not_readable", '"unit_price" or "price_basis" is hidden from you, so it cannot be used to invoice.', 403);
  const body = InvoiceInput.safeParse(req.body ?? {});
  if (!body.success) return badBody(res, body.error);
  res.status(201).json(await invoiceService(tenantDb(req), tenantContext(req).org.id, userIdOf(req), idOf(req.params.id), body.data));
}));
