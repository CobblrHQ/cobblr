// /customers/:id/… — what a customer is to the shop: contacts, places, notes
// with follow-ups, and the one page that says where things stand.

import { platform } from "@cobblr/platform-contract";
import { arrivedEverywhere } from "@cobblr/platform-contract/day";
import { Router, type Request } from "express";
import { optionalField } from "@cobblr/platform-contract/optional-fields";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { z } from "zod";
import { addAddress, addContact, addNote, changeAddress, changeContact, CustomerRefused, linkedJobsForCustomer, relationshipOf, removeAddress, removeContact, setFollowUpDone } from "../customer-relationship.js";
import { customersOfOneName, mergeCustomers, undoMerge } from "../customer-merge.js";
import { instanceOf, sessionUser, tenantContext, tenantDb } from "../db.js";
import { asyncHandler, badBody, requireRole } from "./util.js";

export const customerRelationshipRouter = Router({ mergeParams: true });

const maybe = (max: number) => z.string().trim().max(max).nullable().optional();
const Contact = z.object({
  name: z.string().trim().min(1).max(200),
  role: maybe(120),
  email: z.string().trim().max(320).refine((t) => !t || z.string().email().safeParse(t).success, "That is not an email address.").nullable().optional(),
  phone: maybe(80),
  is_primary: z.boolean().optional(),
  notes: maybe(2_000),
});
const Address = z.object({
  kind: optionalField(z.enum(["billing", "shipping", "other"])),
  label: maybe(120),
  address: z.string().trim().min(1).max(2_000),
  is_default: z.boolean().optional(),
});
const Note = z.object({
  kind: z.enum(["note", "call", "visit", "complaint"]).optional(),
  body: z.string().trim().min(1).max(10_000),
  follow_up_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "The follow-up day has to be a date like 2026-03-14.").nullable().optional(),
});

/** The customer in this workspace's instance, or the refusal the route answers with. */
async function mine(req: Request): Promise<string> {
  const row = await tenantDb(req).selectFrom("sales_customers").select("id").where("id", "=", req.params.id!).where("instance", "=", instanceOf(req)).executeTakeFirst();
  if (!row) throw new CustomerRefused("customer not found", 404, "not_found");
  return row.id;
}

const refusal = (res: import("express").Response, e: unknown): boolean => {
  if (!(e instanceof CustomerRefused)) return false;
  res.status(e.status).json({ error: { code: e.code, message: e.message } });
  return true;
};
const guarded = (fn: (req: Request, res: import("express").Response) => Promise<void>) => asyncHandler(async (req, res) => {
  try { await fn(req, res); } catch (e) { if (!refusal(res, e)) throw e; }
});

const who = (req: Request) => { const u = sessionUser(req); return { id: u?.id ?? null, name: u?.display_name || null }; };

/** The names more than one customer has: what the Customers page offers to merge. */
// AI-REACH: a read the assistant makes with sales:same-name-customers
customerRelationshipRouter.get("/same-name", guarded(async (req, res) => {
  res.json(await customersOfOneName(tenantDb(req), instanceOf(req)));
}));

const Merge = z.object({ customer_ids: z.array(z.string().uuid()).min(1).max(500) });
// AI-REACH: action sales:merge-customers
customerRelationshipRouter.post("/:id/merge", guarded(async (req, res) => {
  if (!(await requireCapability(req, res, "sales:merge-customers"))) return;
  const parsed = Merge.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  const id = await mine(req);
  res.json(await mergeCustomers(tenantDb(req), tenantContext(req).org.id, sessionUser(req)?.id ?? null, id, parsed.data.customer_ids, instanceOf(req)));
}));

const UndoMerge = z.object({ merge_id: z.string().uuid() });
// AI-REACH: action sales:undo-merge-customers
customerRelationshipRouter.post("/:id/merge/undo", guarded(async (req, res) => {
  if (!(await requireCapability(req, res, "sales:undo-merge-customers"))) return;
  const parsed = UndoMerge.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  const id = await mine(req);
  res.json(await undoMerge(tenantDb(req), tenantContext(req).org.id, sessionUser(req)?.id ?? null, id, parsed.data.merge_id));
}));

// AI-REACH: a read of what the customer's page shows; get_record and list_related give the assistant the same
customerRelationshipRouter.get("/:id/relationship", guarded(async (req, res) => {
  const id = await mine(req);
  const ctx = tenantContext(req);
  const answer = await relationshipOf(tenantDb(req), id, await platform().money.currency(ctx.org.id), arrivedEverywhere(new Date()));
  const jobs = await linkedJobsForCustomer(ctx.org.id, id, { userId: sessionUser(req)?.id, role: ctx.role });
  // Names are read now, so a rename shows on old notes; a person who has left keeps the name written then.
  const names = await platform().accounts.displayNames(ctx.org.id, [...new Set(answer.notes.flatMap((n) => (n.author_id ? [n.author_id] : [])))]);
  const named = <T extends { author_id: string | null; author_name: string | null }>(n: T) => ({ ...n, author_name: (n.author_id && names[n.author_id]) || n.author_name });
  res.json({ ...answer, notes: answer.notes.map(named), complaints: answer.complaints.map(named), follow_ups: answer.follow_ups.map(named), jobs: jobs.map((j) => ({ id: j.id, title: j.title, number: j.fields?.number ?? null, status: j.fields?.status ?? null, due_date: j.fields?.due_date ?? null, detail_url: j.detailUrl ?? null })) });
}));

// AI-ACTION: sales:add-customer-contact
customerRelationshipRouter.post("/:id/contacts", guarded(async (req, res) => {
  if (!(await requireCapability(req, res, "sales:add-customer-contact"))) return;
  const parsed = Contact.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  const row = await addContact(tenantDb(req), await mine(req), parsed.data);
  res.status(201).json(row);
}));
// AI-REACH: exempt — correcting a contact is a record edit the person makes on the customer page; the assistant adds one with sales:add-customer-contact and asks the person to say which to change
customerRelationshipRouter.patch("/:id/contacts/:contactId", guarded(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin", "member")) return;
  const parsed = Contact.partial().safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  res.json(await changeContact(tenantDb(req), await mine(req), req.params.contactId!, parsed.data));
}));
// AI-REACH: exempt — removing a contact is the person's own choice on the customer page
customerRelationshipRouter.delete("/:id/contacts/:contactId", guarded(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin", "member")) return;
  await removeContact(tenantDb(req), await mine(req), req.params.contactId!);
  res.status(204).end();
}));

// AI-ACTION: sales:add-customer-address
customerRelationshipRouter.post("/:id/addresses", guarded(async (req, res) => {
  if (!(await requireCapability(req, res, "sales:add-customer-address"))) return;
  const parsed = Address.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  res.status(201).json(await addAddress(tenantDb(req), await mine(req), { ...parsed.data, kind: parsed.data.kind ?? undefined }));
}));
// AI-REACH: exempt — correcting an address is a record edit the person makes on the customer page
customerRelationshipRouter.patch("/:id/addresses/:addressId", guarded(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin", "member")) return;
  const parsed = Address.partial().safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  res.json(await changeAddress(tenantDb(req), await mine(req), req.params.addressId!, { ...parsed.data, kind: parsed.data.kind ?? undefined }));
}));
// AI-REACH: exempt — removing an address is the person's own choice on the customer page
customerRelationshipRouter.delete("/:id/addresses/:addressId", guarded(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin", "member")) return;
  await removeAddress(tenantDb(req), await mine(req), req.params.addressId!);
  res.status(204).end();
}));

// AI-ACTION: sales:add-customer-note
customerRelationshipRouter.post("/:id/notes", guarded(async (req, res) => {
  if (!(await requireCapability(req, res, "sales:add-customer-note"))) return;
  const parsed = Note.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  res.status(201).json(await addNote(tenantDb(req), await mine(req), parsed.data, who(req)));
}));
// AI-ACTION: sales:complete-follow-up
customerRelationshipRouter.patch("/:id/notes/:noteId", guarded(async (req, res) => {
  if (!(await requireCapability(req, res, "sales:complete-follow-up"))) return;
  const parsed = z.object({ done: z.boolean() }).safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  res.json(await setFollowUpDone(tenantDb(req), await mine(req), req.params.noteId!, parsed.data.done));
}));
