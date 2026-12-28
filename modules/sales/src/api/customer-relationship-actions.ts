// The assistant's doors to a customer's relationship: a contact, an address, a note with a follow-up, and
// marking the follow-up done. Each is the same write as its route, through customer-relationship.ts.

import { platform, requireActionEntity } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import { arrivedEverywhere } from "@cobblr/platform-contract/day";
import { buildReport, isOnTimeBy, isReportKind, loadReportOrders, reportText, REPORT_KINDS } from "../reports.js";
import { addAddress, addContact, addNote, CustomerRefused, setFollowUpDone, takeBackAddition, type CustomerAddition } from "../customer-relationship.js";
import type { SalesDB } from "../db.js";

const str = (v: unknown) => (typeof v === "string" ? v : null);
const refused = (e: unknown) => {
  if (e instanceof CustomerRefused) return { ok: false, error: e.message, code: e.code };
  throw e;
};

const ROWS_SAID = 200;
const REPORT_SENT_EVENT = "sales.report.sent";

/** The Undo of an add: the row it made and the primary or default it took over. */
function takeBack(what: CustomerAddition, result: unknown, entity: { kind: string; id: string } | null | undefined) {
  const r = result as Record<string, unknown> | null;
  const id = r?.[`${what}_id`];
  if (r?.ok !== true || typeof id !== "string" || !entity) return null;
  return { action_id: "sales:undo-customer-add", args: { what, id, ...(typeof r.displaced_id === "string" ? { displaced_id: r.displaced_id } : {}) }, entity_kind: entity.kind, entity_id: entity.id };
}

export function registerCustomerRelationshipActions(): void {
  // The assistant's read of a weekly report. It never reads part costs (it does not know the asker's role), so margin is the page's.
  platform().actions.registerHandler("sales.run-report", async (ctx) => {
    const a = (ctx.args ?? {}) as Record<string, unknown>;
    if (!isReportKind(a.report)) return { ok: false, error: `Say which report: ${REPORT_KINDS.join(", ")}.` };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<SalesDB>;
    const today = arrivedEverywhere(new Date());
    const orders = await loadReportOrders(db, await platform().money.currency(ctx.orgId), "sales", undefined, { kind: a.report, today });
    const report = buildReport(a.report, orders, today, isOnTimeBy(a.by) ? a.by : "month");
    return { ok: true, title: report.title, about: report.about, columns: report.columns.map((c) => c.label), rows: report.rows.slice(0, ROWS_SAID), row_count: report.rows.length, totals: report.totals, note: [report.rows.length > ROWS_SAID ? `Showing ${ROWS_SAID} of ${report.rows.length}; the Reports page has the whole list and a CSV.` : null, report.note].filter(Boolean).join(" ") || null };
  });
  // A report sent as a notice. The person picks when by scheduling this action in Wires; nothing is scheduled until they do.
  platform().actions.registerHandler("sales.send-report", async (ctx) => {
    const a = (ctx.args ?? {}) as Record<string, unknown>;
    if (!isReportKind(a.report)) return { ok: false, error: `Say which report: ${REPORT_KINDS.join(", ")}.` };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<SalesDB>;
    const today = arrivedEverywhere(new Date());
    const orders = await loadReportOrders(db, await platform().money.currency(ctx.orgId), "sales", undefined, { kind: a.report, today });
    const report = buildReport(a.report, orders, today, isOnTimeBy(a.by) ? a.by : "month");
    const who = ctx.userId ? [ctx.userId] : await platform().notifications.audienceFor(ctx.orgId, REPORT_SENT_EVENT);
    for (const userId of who) {
      // dispatch-per-row-ok: one notice per person; userId only varies the address.
      await platform().notifications.dispatch({
        orgId: ctx.orgId, userId, eventType: REPORT_SENT_EVENT, module: "sales", message: reportText(report),
        no_link_reason: "A report has no page of its own: it opens from the Reports button on Sales.",
      });
    }
    return { ok: true, title: report.title, row_count: report.rows.length, sent_to: who.length };
  });
  platform().actions.registerHandler("sales.add-customer-contact", async (ctx) => {
    const customer = requireActionEntity(ctx);
    const a = (ctx.args ?? {}) as Record<string, unknown>;
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<SalesDB>;
    try {
      const primary = await db.selectFrom("sales_customer_contacts").select("id").where("customer_id", "=", customer.id).where("is_primary", "=", true).executeTakeFirst();
      const row = await addContact(db, customer.id, { name: str(a.name) ?? undefined, role: str(a.role), email: str(a.email), phone: str(a.phone), is_primary: a.is_primary === true });
      return { ok: true, contact_id: row.id, displaced_id: row.is_primary ? primary?.id ?? null : null };
    } catch (e) { return refused(e); }
  });
  platform().actions.registerHandler("sales.add-customer-address", async (ctx) => {
    const customer = requireActionEntity(ctx);
    const a = (ctx.args ?? {}) as Record<string, unknown>;
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<SalesDB>;
    const kind = a.kind === "billing" || a.kind === "shipping" || a.kind === "other" ? a.kind : undefined;
    try {
      const before = await db.selectFrom("sales_customer_addresses").select("id").where("customer_id", "=", customer.id).where("kind", "=", kind ?? "shipping").where("is_default", "=", true).executeTakeFirst();
      const row = await addAddress(db, customer.id, { kind, label: str(a.label), address: str(a.address) ?? undefined, is_default: a.is_default === true });
      return { ok: true, address_id: row.id, displaced_id: row.is_default ? before?.id ?? null : null };
    } catch (e) { return refused(e); }
  });
  platform().actions.registerHandler("sales.add-customer-note", async (ctx) => {
    const customer = requireActionEntity(ctx);
    const a = (ctx.args ?? {}) as Record<string, unknown>;
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<SalesDB>;
    const kind = a.kind === "call" || a.kind === "visit" || a.kind === "complaint" || a.kind === "note" ? a.kind : undefined;
    try {
      const row = await addNote(db, customer.id, { kind, body: str(a.body) ?? undefined, follow_up_on: str(a.follow_up_on) }, { id: ctx.userId, name: ctx.userId ? (await platform().accounts.displayNames(ctx.orgId, [ctx.userId]))[ctx.userId] ?? null : null });
      return { ok: true, note_id: row.id };
    } catch (e) { return refused(e); }
  });
  platform().actions.registerHandler("sales.complete-follow-up", async (ctx) => {
    const customer = requireActionEntity(ctx);
    const a = (ctx.args ?? {}) as Record<string, unknown>;
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<SalesDB>;
    const done = a.done !== false && a.done !== "false";
    const noteId = String(a.note_id ?? "");
    try {
      const was = await db.selectFrom("sales_customer_notes").select("follow_up_done_at").where("id", "=", noteId).where("customer_id", "=", customer.id).where("follow_up_on", "is not", null).executeTakeFirst();
      // Already so: nothing is written, so there is nothing for an Undo to reverse.
      if (was && !!was.follow_up_done_at === done) return { ok: true, note_id: noteId, done, changed: false };
      const row = await setFollowUpDone(db, customer.id, noteId, done);
      return { ok: true, note_id: row.id, done, changed: true };
    } catch (e) { return refused(e); }
  });
  platform().actions.registerHandler("sales.undo-customer-add", async (ctx) => {
    const customer = requireActionEntity(ctx);
    const a = (ctx.args ?? {}) as Record<string, unknown>;
    const what = a.what === "contact" || a.what === "address" || a.what === "note" ? (a.what as CustomerAddition) : null;
    if (!what) return { ok: false, error: "Say what to take back: contact, address or note." };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<SalesDB>;
    try {
      await takeBackAddition(db, customer.id, what, String(a.id ?? ""), str(a.displaced_id));
      return { ok: true };
    } catch (e) { return refused(e); }
  });

  platform().actions.registerUndo("sales.add-customer-contact", (result, ctx) => takeBack("contact", result, ctx.entity));
  platform().actions.registerUndo("sales.add-customer-address", (result, ctx) => takeBack("address", result, ctx.entity));
  platform().actions.registerUndo("sales.add-customer-note", (result, ctx) => takeBack("note", result, ctx.entity));
  platform().actions.registerUndo("sales.complete-follow-up", (result, ctx) => {
    const r = result as { ok?: unknown; changed?: unknown; note_id?: unknown; done?: unknown } | null;
    if (r?.ok !== true || r.changed !== true || typeof r.note_id !== "string" || !ctx.entity) return null;
    return { action_id: "sales:complete-follow-up", args: { note_id: r.note_id, done: !r.done }, entity_kind: ctx.entity.kind, entity_id: ctx.entity.id };
  });
}
