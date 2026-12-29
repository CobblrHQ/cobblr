import { keepEvent, deliverKeptEvents } from "@cobblr/platform-contract/event-outbox";
// Certificates of conformance: what a shop says to its customer about what it
// sent, with the inspections that back it.
//
// A certificate never says more than the records do. It cites only inspections
// that passed (or were accepted as is under a report, and says so), it is
// refused while anything on the order is on hold, and nothing on it changes
// after it is signed: a wrong one is voided and another is issued.

import { ActionRefusal, DrawnPdf, platform, wholeBlock, type ResolvedEntity } from "@cobblr/platform-contract";
import { byName } from "@cobblr/platform-contract/name-order";
import { sql, type Kysely } from "kysely";
import { z } from "zod";
import { certificatePdf } from "./certificate-pdf.js";
import type { Certificate, CertificateLine, CertificateTemplate, Inspection, QualityDB } from "./db.js";
import { certificateNumber, inspectionNumber, makersFor, ncrNumber, type JudgedReading } from "./rules.js";
import { BUILD, PART, readSubject } from "./subject.js";

type Db = Kysely<QualityDB>;
export const ORDER = "sales:order";
const filesOf = (orderId: string) => {
  const [module, type] = ORDER.split(":") as [string, string];
  return { source_module: module, source_type: type, source_id: orderId };
};

export const DEFAULT_STATEMENT = "We certify that the items listed here were made and inspected to the requirements of the order, and that they conform to them.";

const template = {
  name: z.string().trim().min(1, "Give the template a name.").max(200),
  title: z.string().trim().min(1).max(200).optional(),
  customer: z.string().trim().max(200).nullable().optional(),
  spec: z.string().trim().max(500).nullable().optional(),
  statement: z.string().trim().min(1, "Write what you certify.").max(5_000),
  signer_title: z.string().trim().max(200).nullable().optional(),
  show_results: z.boolean().optional(),
  needs_inspection: z.boolean().optional(),
  active: z.boolean().optional(),
  metadata: z.record(z.unknown()).optional(),
};
export const TemplateCreate = z.object(template);
export const TemplateUpdate = z.object(template).partial();

/** One reading as a customer reads it: "Film thickness: 2.4, 2.6 mils (2 to 3.5)". */
function readingText(i: Inspection, r: JudgedReading): string {
  const c = i.characteristics.find((x) => x.key === r.key);
  const said = r.values ? `${r.values.join(", ")}${c?.unit ? ` ${c.unit}` : ""}` : typeof r.value === "boolean" ? (r.value ? "pass" : "fail") : String(r.value ?? "");
  const limits = c?.type !== "measure" ? "" : c.min !== undefined && c.max !== undefined ? ` (${c.min} to ${c.max})` : c.min !== undefined ? ` (at least ${c.min})` : ` (at most ${c.max})`;
  return `${c?.name ?? r.key}${i.sample_size > 1 ? `, piece ${r.piece}` : ""}: ${said}${limits}`;
}

/** The newest result of each plan on each lot of the subjects, when it may be
 *  cited: a pass, or a fail somebody accepted as is. An older pass never stands
 *  in for a newer fail. */
async function evidence(db: Db, subjects: { kind: string; id: string }[]): Promise<CertificateLine["results"]> {
  if (!subjects.length) return [];
  const rows = await db
    .selectFrom("quality_inspections")
    .selectAll()
    .where((eb) => eb.or(subjects.map((s) => eb.and([eb("subject_kind", "=", s.kind), eb("subject_id", "=", s.id)]))))
    .orderBy("number", "desc")
    .execute();
  const latest = new Map<string, Inspection>();
  for (const r of rows) {
    const key = [r.subject_id, r.plan_id ?? r.plan_name, r.lot ?? ""].join("|");
    if (!latest.has(key)) latest.set(key, r);
  }
  const ncrIds = [...latest.values()].flatMap((r) => (r.result === "fail" && r.ncr_id ? [r.ncr_id] : []));
  // A report decided in parts is accepted when every part of it is decided and some of it was used as it is.
  const reports = ncrIds.length ? await db.selectFrom("quality_ncrs").select(["id", "number", "disposition", "disposition_done", "split_from"]).where((eb) => eb.or([eb("id", "in", ncrIds), eb("split_from", "in", ncrIds)])).orderBy("number").execute() : [];
  const accepted = new Map<string, string>();
  for (const id of ncrIds) {
    const parts = reports.filter((n) => n.id === id || n.split_from === id);
    const used = parts.find((n) => n.disposition === "use_as_is");
    if (used && parts.every((n) => n.disposition_done)) accepted.set(id, ncrNumber(used.number));
  }
  return [...latest.values()]
    .filter((r) => r.result === "pass" || (r.ncr_id && accepted.has(r.ncr_id)))
    .sort((a, b) => a.number - b.number)
    .map((r) => ({
      inspection_id: r.id,
      number: inspectionNumber(r.number),
      plan: r.plan_name,
      date: r.created_at.toISOString(),
      lot: r.lot,
      summary: r.results.map((x) => readingText(r, x)),
      accepted_under: r.result === "fail" ? accepted.get(r.ncr_id!)! : null,
    }));
}

export interface CertificateDraft {
  order: { id: string; title: string; customer: string | null; po_number: string | null; shipment: string | null };
  lines: CertificateLine[];
  templates: CertificateTemplate[];
  /** Why it can't be issued now, in words; null when it can. */
  stopped: string | null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** The customer's own order number, wherever the workspace keeps it. */
function poOf(fields: Record<string, unknown>): string | null {
  const md = (fields.metadata ?? {}) as Record<string, unknown>;
  for (const k of ["po_number", "customer_po", "purchase_order", "po"]) if (str(md[k])) return str(md[k]);
  return null;
}

/** Templates for this customer first, then the ones for anybody. */
async function templatesFor(db: Db, customer: string | null): Promise<CertificateTemplate[]> {
  const rows = await db.selectFrom("quality_certificate_templates").selectAll().where("active", "=", true).orderBy(byName("name")).execute();
  const mine = rows.filter((t) => t.customer && t.customer.toLowerCase() === customer?.toLowerCase());
  return [...mine, ...rows.filter((t) => !t.customer)];
}

/** What a certificate for this order would say now: each line not certified yet,
 *  with the inspections of the part and of the jobs that made it. */
export async function certificateDraft(db: Db, orgId: string, orderId: string): Promise<CertificateDraft> {
  const order = await readSubject(orgId, ORDER, orderId);
  const { items } = await platform().entities.list(orgId, "sales:order_item", { filter: { order_id: order.id }, limit: 200 });
  const jobs = await jobsFor(orgId, order.id);
  const parts = items.flatMap((i) => (str(i.fields?.part_id) ? [str(i.fields?.part_id)!] : []));

  const refs = [{ kind: ORDER, id: order.id }, ...[...new Set(parts)].map((id) => ({ kind: PART, id })), ...[...new Set(jobs.map((j) => j.build_id))].map((id) => ({ kind: BUILD, id }))];
  const stop = wholeBlock(await platform().blocks.on(orgId, { act: "ship", refs, db }));

  const issued = await db.selectFrom("quality_certificates").select("lines").where("order_id", "=", order.id).where("voided_at", "is", null).execute();
  const already = new Map<string, number>();
  for (const l of issued.flatMap((c) => c.lines)) already.set(l.item_id, (already.get(l.item_id) ?? 0) + l.qty);

  const lines: CertificateLine[] = [];
  for (const i of sorted(items)) {
    const f = (i.fields ?? {}) as Record<string, unknown>;
    const sent = Number(f.qty_fulfilled) || 0;
    const qty = (sent > 0 ? sent : Number(f.qty) || 0) - (already.get(i.id) ?? 0);
    if (qty <= 0) continue;
    const partId = str(f.part_id);
    const makers = makersFor(jobs, partId);
    const results = await evidence(db, [...(partId ? [{ kind: PART, id: partId }] : []), ...makers.map((j) => ({ kind: BUILD, id: j.build_id }))]);
    lines.push({ item_id: i.id, description: i.title, qty, lots: [...new Set(results.flatMap((r) => (r.lot ? [r.lot] : [])))], results });
  }
  const customer = str(order.fields.customer_name);
  return {
    order: { id: order.id, title: order.title, customer, po_number: poOf(order.fields), shipment: str(order.fields.tracking_number) },
    lines,
    templates: await templatesFor(db, customer),
    stopped: stop ? `${stop.sentence} Nothing on hold can be certified.` : lines.length ? null : items.length ? "Everything on this order has a certificate. Void one to issue it again." : "This order has nothing on it to certify.",
  };
}

const addedAt = (i: ResolvedEntity) => new Date(i.fields?.created_at as string | Date).getTime() || 0;
const sorted = (items: ResolvedEntity[]) => [...items].sort((a, b) => addedAt(a) - addedAt(b) || a.id.localeCompare(b.id));

interface Job {
  build_id: string;
  output_part_id: string | null;
}

/** The jobs planned for this order, through builds' own action. A workspace
 *  without builds has none; builds that cannot answer stops the certificate,
 *  since a job on hold could be among what it did not say. */
async function jobsFor(orgId: string, orderId: string): Promise<Job[]> {
  const r = (await platform().actions.invoke("builds:work-orders-for", {
    orgId,
    userId: null,
    scope: "workspace",
    event: { name: null, payload: {}, actor: { user_id: null, display_name: null, auth_method: "session" }, timestamp: new Date().toISOString(), trigger_type: "user-invoked" },
    args: { source_kind: ORDER, source_id: orderId },
  })) as { ok?: boolean; code?: string; items?: Job[] } | null;
  if (r?.code === "module_not_enabled") return [];
  if (r?.ok !== true || !Array.isArray(r.items)) throw new ActionRefusal("The jobs for this order could not be read. Try again.");
  return r.items;
}

export interface IssueInput {
  template?: string | null;
  po_number?: string | null;
  shipment?: string | null;
  spec?: string | null;
}

export async function issueCertificate(db: Db, orgId: string, userId: string | null, orderId: string, input: IssueInput): Promise<Filed> {
  if (!userId) throw new ActionRefusal("A certificate is signed by a person. Sign in to issue it.");
  const org = await platform().orgs.get(orgId);
  const signer = (await platform().accounts.displayNames(orgId, [userId]))[userId];
  if (!signer) throw new ActionRefusal("Add your name to your account first: it is the signature.");

  const cert = await platform().activity.transaction(orgId, db, async (t, log) => {
    const trx = t as Db;
    // Two presses at once would each certify the same pieces.
    await sql`select pg_advisory_xact_lock(hashtext(${`quality.certificate:${orderId}`}))`.execute(trx);
    const draft = await certificateDraft(trx, orgId, orderId);
    if (draft.stopped) throw new ActionRefusal(draft.stopped);
    const tpl = pickTemplate(draft.templates, input.template ?? null);
    const bare = draft.lines.find((l) => !l.results.length);
    if (bare && (tpl?.needs_inspection ?? true)) throw new ActionRefusal(`${bare.description} has no passed inspection to certify. Record one, or use a template that does not need inspections.`);
    const row = await trx
      .insertInto("quality_certificates")
      .values({
        order_id: draft.order.id,
        order_title: draft.order.title,
        shop_name: org?.name ?? "Workshop",
        customer: draft.order.customer,
        po_number: input.po_number ?? draft.order.po_number,
        shipment: input.shipment ?? draft.order.shipment,
        template_id: tpl?.id ?? null,
        title: tpl?.title ?? "Certificate of Conformance",
        spec: input.spec ?? tpl?.spec ?? null,
        statement: tpl?.statement ?? DEFAULT_STATEMENT,
        lines: JSON.stringify(draft.lines),
        show_results: tpl?.show_results ?? true,
        signed_by: userId,
        signed_name: signer,
        signer_title: tpl?.signer_title ?? null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await log({ orgId, userId, action: "certificate_created", ref: { module: "quality", entityType: "certificate", entityId: row.id }, diff: { name: certificateNumber(row.number), order: row.order_title, customer: row.customer } });
    await keepEvent(trx, `quality:certificate:${row.id}`, "quality.certificate.issued", { orgId, certificateId: row.id, number: certificateNumber(row.number), orderId: row.order_id, customer: row.customer });
    return row;
  });

  const { cert: filed, notAttached } = await fileCertificate(db, orgId, cert);
  await deliverKeptEvents(orgId, db, [`quality:certificate:${cert.id}`]);
  return { cert: filed, notAttached };
}

/** A certificate, and why its PDF is not with the order when it is not. */
export interface Filed { cert: Certificate; notAttached: string | null }

/** The PDF kept with the order's files, so it goes wherever they do. The
 *  certificate stands without it and its PDF is drawn on ask, so a PDF that is
 *  not kept never undoes a signature; it is said, never left out in silence. */
export async function fileCertificate(db: Db, orgId: string, c: Certificate): Promise<Filed> {
  try {
    const stored = await platform().files.write(orgId, new DrawnPdf({ source_module: "quality", source_type: "certificate", source_id: c.id }, () => certificatePdf(c, orgId)), { filename: `${certificateNumber(c.number)}.pdf` });
    if (!stored) return { cert: c, notAttached: "Files is not available here, so the PDF was not attached to the order." };
    await platform().files.attach(orgId, { fileId: stored.fileId, ...filesOf(c.order_id), role: "certificate" });
    const cert = await db.updateTable("quality_certificates").set({ file_id: stored.fileId, updated_at: new Date() }).where("id", "=", c.id).returningAll().executeTakeFirstOrThrow();
    return { cert, notAttached: null };
  } catch (e) {
    console.warn(`[quality] ${certificateNumber(c.number)} was issued but its PDF was not filed with the order:`, e);
    return { cert: c, notAttached: "The PDF could not be saved, so it was not attached to the order." };
  }
}

function pickTemplate(all: CertificateTemplate[], said: string | null): CertificateTemplate | null {
  if (!said) return all[0] ?? null;
  const hits = all.filter((t) => t.id === said || t.name.toLowerCase() === said.toLowerCase());
  if (hits.length === 1) return hits[0]!;
  throw new ActionRefusal(hits.length ? `Two templates are called ${said}. Rename one.` : `No certificate template called ${said} is for this customer.${all.length ? ` There is ${all.map((t) => t.name).join(", ")}.` : ""}`);
}

export async function voidCertificate(db: Db, orgId: string, userId: string | null, id: string, reason: string): Promise<Certificate> {
  const row = await platform().activity.transaction(orgId, db, async (t, log) => {
    const trx = t as Db;
    const row = await trx.updateTable("quality_certificates").set({ voided_at: new Date(), voided_by: userId, void_reason: reason, updated_at: new Date() }).where("id", "=", id).where("voided_at", "is", null).returningAll().executeTakeFirst();
    if (!row) return null;
    await log({ orgId, userId, action: "certificate_voided", ref: { module: "quality", entityType: "certificate", entityId: id }, diff: { name: certificateNumber(row.number), reason } });
    await keepEvent(trx, `quality:certificate:${row.id}`, "quality.certificate.voided", { orgId, certificateId: id, number: certificateNumber(row.number), orderId: row.order_id, reason });
    return row;
  });
  if (!row) throw new ActionRefusal("That certificate is already void, or is not here any more.");
  // The filed copy still says it conforms: it leaves the order's files.
  if (row.file_id) {
    const attached = await platform().files.listAttachments(orgId, filesOf(row.order_id));
    for (const a of attached ?? []) if (a.fileId === row.file_id) await platform().files.detach(orgId, a.id);
  }
  await deliverKeptEvents(orgId, db, [`quality:certificate:${id}`]);
  return row;
}
