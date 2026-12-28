// Entity-kind resolvers: search, views, labels and an assistant read this
// module's records through platform().entities without knowing its tables.

import { groupListRows } from "@cobblr/platform-contract/grouped-list";
import { platform, registerRowHistoryWriter, textSearchWhere, type EntityListQuery, type ResolvedEntity } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { Certificate, CertificateTemplate, Hold, Inspection, Ncr, Plan, QualityDB } from "../db.js";
import { certificateNumber, DISPOSITION_WORDS, holdNumber, inspectionNumber, ncrNumber } from "../rules.js";
import { CERTIFICATE_SEARCH, HOLD_SEARCH, INSPECTION_SEARCH, NCR_SEARCH, PLAN_SEARCH, TEMPLATE_SEARCH } from "../search-columns.js";

const num = (v: string | number | null) => (v === null ? null : Number(v));

const plan = (r: Plan): ResolvedEntity => ({
  kind: "quality:plan", id: r.id, title: r.name, subtitle: r.subject_title ?? undefined, detailUrl: `/quality/plans/${r.id}`,
  fields: { name: r.name, description: r.description, subject_kind: r.subject_kind, subject_id: r.subject_id, subject_title: r.subject_title, step: r.step, sampling: r.sampling, characteristics: r.characteristics, active: r.active, metadata: r.metadata },
});
const inspection = (r: Inspection): ResolvedEntity => ({
  kind: "quality:inspection", id: r.id, title: `${inspectionNumber(r.number)} ${r.plan_name}`, subtitle: `${r.result === "pass" ? "Passed" : "Failed"}: ${r.subject_title}`, detailUrl: `/quality/inspections/${r.id}`,
  fields: { name: inspectionNumber(r.number), result: r.result, plan_name: r.plan_name, subject_title: r.subject_title, step: r.step, lot: r.lot, failed_pieces: r.failed_pieces, sample_size: r.sample_size, reinspection: r.reinspection, inspected_at: r.created_at, metadata: r.metadata },
});
const hold = (r: Hold): ResolvedEntity => ({
  kind: "quality:hold", id: r.id, title: `${holdNumber(r.number)} ${r.subject_title}`, subtitle: r.status === "held" ? "On hold" : "Released", detailUrl: `/quality/holds/${r.id}`,
  fields: { name: holdNumber(r.number), reason: r.reason, status: r.status, subject_title: r.subject_title, qty: num(r.qty), lot: r.lot, placed_at: r.created_at, released_at: r.released_at, metadata: r.metadata },
});
const ncr = (r: Ncr): ResolvedEntity => ({
  kind: "quality:ncr", id: r.id, title: `${ncrNumber(r.number)} ${r.title}`, subtitle: r.disposition ? DISPOSITION_WORDS[r.disposition] : "Undecided", detailUrl: `/quality/ncrs/${r.id}`,
  fields: { name: ncrNumber(r.number), title: r.title, description: r.description, status: r.status, source: r.source, disposition: r.disposition, subject_title: r.subject_title, lot: r.lot, qty: num(r.qty), cause: r.cause, corrective_action: r.corrective_action, opened_at: r.created_at, closed_at: r.closed_at, metadata: r.metadata },
});

const certificate = (r: Certificate): ResolvedEntity => ({
  kind: "quality:certificate", id: r.id, title: `${certificateNumber(r.number)} ${r.customer ?? r.order_title}`, subtitle: r.voided_at ? "Void" : (r.spec ?? undefined), detailUrl: `/quality/certificates/${r.id}`,
  fields: { name: certificateNumber(r.number), customer: r.customer, order_title: r.order_title, po_number: r.po_number, shipment: r.shipment, spec: r.spec, signed_name: r.signed_name, issued_at: r.created_at, voided_at: r.voided_at, void_reason: r.void_reason, metadata: r.metadata },
});
const template = (r: CertificateTemplate): ResolvedEntity => ({
  kind: "quality:certificate-template", id: r.id, title: r.name, subtitle: r.customer ?? undefined, detailUrl: `/quality/templates/${r.id}`,
  fields: { name: r.name, title: r.title, customer: r.customer, spec: r.spec, statement: r.statement, signer_title: r.signer_title, show_results: r.show_results, needs_inspection: r.needs_inspection, active: r.active, metadata: r.metadata },
});

const KINDS = {
  "quality:plan": { table: "quality_plans", to: plan, search: PLAN_SEARCH, filters: ["subject_kind", "subject_id"] },
  "quality:inspection": { table: "quality_inspections", to: inspection, search: INSPECTION_SEARCH, filters: ["result", "subject_kind", "subject_id", "lot"] },
  "quality:hold": { table: "quality_holds", to: hold, search: HOLD_SEARCH, filters: ["status", "subject_kind", "subject_id", "lot"] },
  "quality:ncr": { table: "quality_ncrs", to: ncr, search: NCR_SEARCH, filters: ["status", "source", "disposition", "subject_kind", "subject_id", "lot"] },
  "quality:certificate": { table: "quality_certificates", to: certificate, search: CERTIFICATE_SEARCH, filters: ["order_id", "customer"] },
  "quality:certificate-template": { table: "quality_certificate_templates", to: template, search: TEMPLATE_SEARCH, filters: ["customer"] },
} as const;

let registered = false;

export function registerQualityResolvers(): void {
  if (registered) return;
  registered = true;
  registerRowHistoryWriter("quality:plan", "quality_plans");
  registerRowHistoryWriter("quality:ncr", "quality_ncrs");
  registerRowHistoryWriter("quality:certificate-template", "quality_certificate_templates");
  platform().entities.registerResolver("quality:plan", one("quality:plan"));
  platform().entities.registerListResolver("quality:plan", (orgId, query) => many("quality:plan", orgId, query, query.q));
  platform().entities.registerResolver("quality:inspection", one("quality:inspection"));
  platform().entities.registerListResolver("quality:inspection", (orgId, query) => many("quality:inspection", orgId, query, query.q));
  platform().entities.registerResolver("quality:hold", one("quality:hold"));
  platform().entities.registerListResolver("quality:hold", (orgId, query) => many("quality:hold", orgId, query, query.q));
  platform().entities.registerResolver("quality:ncr", one("quality:ncr"));
  platform().entities.registerListResolver("quality:ncr", (orgId, query) => many("quality:ncr", orgId, query, query.q));
  platform().entities.registerResolver("quality:certificate", one("quality:certificate"));
  platform().entities.registerListResolver("quality:certificate", (orgId, query) => many("quality:certificate", orgId, query, query.q));
  platform().entities.registerResolver("quality:certificate-template", one("quality:certificate-template"));
  platform().entities.registerListResolver("quality:certificate-template", (orgId, query) => many("quality:certificate-template", orgId, query, query.q));
}

const open = async (orgId: string) => (await platform().tenants.getDb(orgId)) as Kysely<QualityDB>;

// One table per kind and the same read for each: kysely's types follow one
// literal table, so every one is read as the plans table and mapped by kind.
const reader = (kind: keyof typeof KINDS) => {
  const k = KINDS[kind];
  return { ...k, table: k.table as "quality_plans", to: k.to as unknown as (r: Plan) => ResolvedEntity, search: k.search as typeof PLAN_SEARCH };
};

function one(kind: keyof typeof KINDS) {
  const k = reader(kind);
  return async (orgId: string, id: string): Promise<ResolvedEntity | null> => {
    const row = await (await open(orgId)).selectFrom(k.table).selectAll().where("id", "=", id).executeTakeFirst();
    return row ? k.to(row) : null;
  };
}

async function many(kind: keyof typeof KINDS, orgId: string, query: EntityListQuery, words: string | undefined): Promise<{ items: ResolvedEntity[] }> {
  const k = reader(kind);
  const db = await open(orgId);
  let q = db.selectFrom(k.table).selectAll();
  for (const f of k.filters) {
    const v = query.filter?.[f];
    if (typeof v === "string") q = q.where(f as "subject_kind", "=", v);
  }
  if (words?.trim()) q = q.where((eb) => textSearchWhere(eb, words, { ...k.search, unreadable: query.unreadable })!);
  q = q.orderBy("created_at", "desc").orderBy("id");
  const rows = (await groupListRows(db, q, query)) ?? (await q.limit(Math.min(query.limit ?? 50, 500)).offset(query.offset ?? 0).execute());
  return { items: rows.map(k.to) };
}
