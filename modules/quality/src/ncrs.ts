import { keepEvent, deliverKeptEvents } from "@cobblr/platform-contract/event-outbox";
import { withQualityDisposition } from "@cobblr/platform-contract/quality-disposition";
// Nonconformance reports: what was wrong, what happens to it, why it happened
// and what changes so it does not happen again.
//
import { ActionRefusal, isActionRefusal, platform } from "@cobblr/platform-contract";
import { fieldCurrency } from "@cobblr/platform-contract/money";
import { sql, type Kysely } from "kysely";
import type { Hold, Ncr, QualityDB } from "./db.js";
import { tellStockCosts } from "./stock-cost.js";
import { ALL_ACTS, announceReleased, REWORK_ACTS, releaseHoldIn } from "./holds.js";
import { DISPOSITION_WORDS, ncrNumber, type Disposition } from "./rules.js";
import { BUILD, PART, askModule, text, type Subject } from "./subject.js";

type Db = Kysely<QualityDB>;
type Log = (p: Parameters<ReturnType<typeof platform>["activity"]["log"]>[0]) => Promise<void>;
const ref = (id: string) => ({ module: "quality", entityType: "ncr", entityId: id });

export function reportForReader(ncr: Ncr): Omit<Ncr, "stock_cost" | "covered_qty"> {
  const { stock_cost: _cost, covered_qty: _covered, ...report } = ncr;
  return report;
}

export interface NcrInput {
  title: string;
  description?: string | null;
  source?: "inspection" | "customer_return" | "manual";
  step?: string | null;
  lot?: string | null;
  qty?: number | null;
  split_from?: string | null;
}

export async function openNcrIn(trx: Db, log: Log, orgId: string, userId: string | null, s: Subject | null, n: NcrInput): Promise<Ncr> {
  const row = await trx
    .insertInto("quality_ncrs")
    .values({ title: n.title.slice(0, 300), description: n.description ?? null, source: n.source ?? "manual", subject_kind: s?.kind ?? null, subject_id: s?.id ?? null, subject_title: s?.title ?? null, step: n.step ?? null, lot: n.lot ?? null, qty: n.qty == null ? null : String(n.qty), split_from: n.split_from ?? null, opened_by: userId })
    .returningAll()
    .executeTakeFirstOrThrow();
  await log({ orgId, userId, action: "ncr_created", ref: ref(row.id), diff: { name: ncrNumber(row.number), title: row.title, subject: row.subject_title } });
  await keepEvent(trx, `quality:ncr:${row.id}`, "quality.ncr.opened", { orgId, ncrId: row.id, number: ncrNumber(row.number), title: row.title, subjectKind: row.subject_kind, subjectId: row.subject_id, subjectTitle: row.subject_title });
  return row;
}

export const ncrOpened = async (orgId: string, _n: Ncr, db?: unknown) =>
  deliverKeptEvents(orgId, db ?? await platform().tenants.getDb(orgId), [`quality:ncr:${_n.id}`]);

export interface Decision {
  disposition: Disposition;
  qty?: number | null;
  /** The step the scrap is counted at, or what the rework step is called. */
  step?: string | null;
  /** The job on the floor the bad pieces are on, by its number, when more than one is open. */
  job?: string | null;
  note?: string | null;
}

export async function disposeNcr(db: Db, orgId: string, userId: string | null, id: string, d: Decision): Promise<{ ncr: Ncr; said: string }> {
  return platform().exclusive.serial(`quality:disposition:${orgId}:${id}`, () => disposeSavedNcr(db, orgId, userId, id, d));
}

async function disposeSavedNcr(db: Db, orgId: string, userId: string | null, id: string, d: Decision): Promise<{ ncr: Ncr; said: string }> {
  const seen = await db.selectFrom("quality_ncrs").selectAll().where("id", "=", id).executeTakeFirst();
  if (!seen) throw new ActionRefusal("That report is not here any more.");
  if (seen.status === "dispositioned" && seen.disposition === d.disposition && seen.disposition_done) return { ncr: seen, said: `${ncrNumber(seen.number)}: already completed.` };
  if (seen.status === "dispositioned" && !seen.disposition_done) d = { disposition: seen.disposition!, qty: seen.qty === null ? null : Number(seen.qty), step: seen.step, job: seen.job_id, note: seen.disposition_note };
  const covers = numeric(seen.status === "open" ? seen.qty : seen.covered_qty);
  const qty = d.qty ?? numeric(seen.qty);
  if (seen.status === "open" && (d.disposition === "use_as_is" || d.disposition === "rework") && d.qty && covers !== null && d.qty < covers) {
    throw new ActionRefusal(`${ncrNumber(seen.number)} covers ${covers}, and ${DISPOSITION_WORDS[d.disposition].toLowerCase()} is decided for all of them. Scrap or send back the bad ones first; the rest stay on hold, on a report of their own.`);
  }
  let step = d.step ?? seen.step;
  const leavesStock = seen.subject_kind === PART && (d.disposition === "scrap" || d.disposition === "return_to_vendor");
  const scrapsJob = seen.subject_kind === BUILD && d.disposition === "scrap";
  // An order holds other records' goods: scrapping "the order" would let it ship
  // with nothing written off.
  if (d.disposition === "scrap" && !leavesStock && !scrapsJob) throw new ActionRefusal("Only a part or a job can be scrapped. Open a report on the part or the job that is bad.");
  if (d.disposition === "return_to_vendor" && !leavesStock) throw new ActionRefusal("Only a part can go back to its vendor. Open a report on the part.");
  if ((leavesStock || scrapsJob) && !qty) throw new ActionRefusal(`Say how many to ${d.disposition === "scrap" ? "scrap" : "send back"}.`);
  if (scrapsJob && !step) throw new ActionRefusal("Say which step the scrap is counted at.");

  // Which job the bad pieces are on, asked before anything is saved: a build can have several open, for different customers.
  let job = { id: seen.job_id, no: seen.job_no };
  if (seen.status === "open") {
    const on = { kind: BUILD, id: seen.subject_id! };
    const named = d.job ? { job: d.job } : {};
    const resolved = scrapsJob ? await askModule(orgId, userId, "builds:log-step-count", on, { resolve_disposition: true, step, kind: "scrap", quantity: qty, ...named })
      : d.disposition === "rework" && seen.subject_kind === BUILD ? await askModule(orgId, userId, "builds:add-step", on, { resolve_disposition: true, name: "Rework", ...named }) : {};
    job = { id: text(resolved.job), no: text(resolved.job_no) };
    if (scrapsJob) {
      if (typeof resolved.step !== "string") throw new ActionRefusal("The affected job operation could not be identified.");
      step = resolved.step;
    }
  }

  let stockCost = seen.stock_cost;
  if (leavesStock && seen.status === "open") {
    const [part] = await platform().entities.lookupMany(orgId, [{ kind: PART, id: seen.subject_id! }]);
    const fields = part?.fields as Record<string, unknown> | undefined;
    const cost = fields?.cost;
    stockCost = cost != null && cost !== "" && Number.isFinite(Number(cost)) && Number(cost) >= 0
      ? { qty: qty!, unitCost: Number(cost), currency: fieldCurrency(fields?.metadata, "cost", await platform().money.currency(orgId)), on: await platform().accounts.dayFor(null) }
      : null;
  }

  // Save the decision before acting, so interruption retries the same quantity.
  const { ncr, released, changed } = await platform().activity.transaction(orgId, db, async (t, log) => {
    const trx = t as Db;
    const row = await trx.selectFrom("quality_ncrs").selectAll().where("id", "=", id).forUpdate().executeTakeFirstOrThrow();
    // Cut off before the other module acted: the same decision finishes it.
    const again = row.status === "dispositioned" && !row.disposition_done && row.disposition === d.disposition;
    if (row.status !== "open" && !again) throw new ActionRefusal(row.status === "closed" ? `${ncrNumber(row.number)} is closed.` : `${ncrNumber(row.number)} is already decided: ${DISPOSITION_WORDS[row.disposition!].toLowerCase()}.`);
    const ncr = await trx
      .updateTable("quality_ncrs")
      .set({ stock_cost: leavesStock ? stockCost : null, status: "dispositioned", disposition: d.disposition, disposition_note: d.note ?? null, disposition_done: false, qty: qty === null ? null : String(qty), covered_qty: covers === null ? null : String(covers), step, job_id: job.id, job_no: job.no, disposed_by: userId, disposed_at: new Date(), updated_at: new Date() })
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirstOrThrow();
    const holds = await trx.selectFrom("quality_holds").selectAll().where("ncr_id", "=", id).where("status", "=", "held").execute();
    const released: Hold[] = [];
    if (d.disposition === "rework") {
      await trx.updateTable("quality_holds").set({ acts: REWORK_ACTS, updated_at: new Date() }).where("ncr_id", "=", id).where("status", "=", "held").execute();
    } else if (!leavesStock && !scrapsJob) {
      for (const h of holds) {
        const r = await releaseHoldIn(trx, log, orgId, userId, h.id, `${ncrNumber(row.number)}: ${DISPOSITION_WORDS[d.disposition].toLowerCase()}`);
        if (r) released.push(r);
      }
    }
    await log({ orgId, userId, action: "ncr_dispositioned", ref: ref(id), diff: { name: ncrNumber(row.number), disposition: DISPOSITION_WORDS[d.disposition], ...(qty ? { qty } : {}), ...(d.note ? { note: d.note } : {}) } });
    return { ncr, released, changed: holds.map((h) => h.id) };
  });

  // 2. What it means for the job or the shelf.
  const name = ncrNumber(ncr.number);
  let said = `${name}: ${DISPOSITION_WORDS[d.disposition].toLowerCase()}.`;
  await withQualityDisposition({ orgId, subjectId: ncr.subject_id!, source: { kind: "quality:ncr", id: ncr.id }, qty: qty ?? 0, holds: leavesStock || scrapsJob ? changed : [] }, async () => {
    if (d.disposition === "rework" && ncr.subject_kind === BUILD) {
      const called = `Rework: ${d.step ?? ncr.title}`.slice(0, 200);
      const answer = await askModule(orgId, userId, "builds:add-step", { kind: BUILD, id: ncr.subject_id! }, { name: called, description: [name, d.note].filter(Boolean).join(". "), ...(ncr.job_id ? { job: ncr.job_id } : {}) });
      said = `${name}: rework. ${answer.summary ?? `Added the step ${called}.`} The hold stays until it passes inspection.`;
    } else if (scrapsJob) {
      const answer = await askModule(orgId, userId, "builds:log-step-count", { kind: BUILD, id: ncr.subject_id! }, { disposition: true, request_key: `quality:ncr:${ncr.id}`, step: step!, kind: "scrap", quantity: qty!, reason: `${name}: ${ncr.title}` });
      said = `${name}: ${typeof answer.summary === "string" ? answer.summary : `Scrapped ${qty}.`}`;
    } else if (leavesStock) {
      const verb = d.disposition === "scrap" ? "scrapped" : "returned to the vendor";
      await askModule(orgId, userId, "inventory:adjust-stock", { kind: PART, id: ncr.subject_id! }, { partId: ncr.subject_id!, delta: -qty!, reason: `${name}: ${verb}`, sourceKind: "quality:ncr", sourceId: ncr.id, once: true, exact: true, ...(ncr.lot ? { lot: ncr.lot } : {}) });
      said = `${name}: ${qty} ${verb}, and off the count.`;
    }
  }).catch(async (err: unknown) => {
    // Refused means nothing left the shelf or the job, so the report is open to
    // decide again: kept, a mistyped quantity would be retried for ever. A crash
    // may have been counted, so there the decision stays and is finished as it is.
    if ((leavesStock || scrapsJob || d.disposition === "rework") && isActionRefusal(err)) await reopenRefused(db, orgId, userId, ncr, err.message);
    throw err;
  });

  // Scrapping 4 of a failed 100 says nothing about the other 96: they keep their hold, on a report of their own.
  const rest = !(leavesStock || scrapsJob) ? 0 : covers !== null ? Math.max(0, covers - qty!) : !changed.length ? 0 : leavesStock ? await stillThere(orgId, ncr) : null;
  let next: Ncr | null = null;
  const done = await platform().activity.transaction(orgId, db, async (t, log) => {
    const trx = t as Db;
    if (rest !== 0) {
      next = await openNcrIn(trx, log, orgId, userId, { kind: ncr.subject_kind!, id: ncr.subject_id!, title: ncr.subject_title ?? "", fields: {} }, {
        title: ncr.title, description: `${rest === null ? "The rest" : `The other ${rest}`} from ${name}, where ${qty} ${d.disposition === "scrap" ? "were scrapped" : "went back to the vendor"}.${ncr.description ? `\n\n${ncr.description}` : ""}`,
        source: ncr.source, step: seen.step, lot: ncr.lot, qty: rest, split_from: ncr.split_from ?? ncr.id,
      });
      for (const holdId of changed) {
        await trx.updateTable("quality_holds").set({ ncr_id: next.id, ...(rest === null ? {} : { qty: sql<string | null>`case when qty is null then null else ${String(rest)}::numeric end` }), updated_at: new Date() }).where("id", "=", holdId).where("status", "=", "held").execute();
      }
      said += ` ${rest === null ? "The rest" : `The other ${rest}`} ${changed.length ? "stay on hold, on" : "are on"} ${ncrNumber(next.number)}, until somebody decides about them.`;
    } else if (leavesStock || scrapsJob) {
      for (const holdId of changed) {
        const r = await releaseHoldIn(trx, log, orgId, userId, holdId, `${name}: ${DISPOSITION_WORDS[d.disposition]}`);
        if (r) released.push(r);
      }
    }
    if (leavesStock && d.disposition === "scrap") {
      if (ncr.stock_cost) {
        const costs = JSON.stringify([ncr.stock_cost]);
        await trx.insertInto("quality_stock_cost_outbox").values({ ncr_id: id, costs: sql`${costs}::jsonb`, last_error: null })
          .onConflict((c) => c.column("ncr_id").doUpdateSet({ costs: sql`quality_stock_cost_outbox.costs || ${costs}::jsonb`, seq: sql`quality_stock_cost_outbox.seq + 1`, completed: sql`'[]'::jsonb`, attempts: 0, next_attempt_at: sql`now() + interval '1 minute'` })).execute();
      } else {
        await log({ orgId, userId, action: "ncr_cost_unknown", ref: ref(id), diff: { name, reason: "No stock cost was known at the decision; no scrap value was posted." } });
      }
    }
    await keepEvent(trx, `quality:ncr:${id}`, "quality.ncr.dispositioned", { orgId, ncrId: id, number: name, disposition: d.disposition, qty, subjectKind: ncr.subject_kind, subjectId: ncr.subject_id, subjectTitle: ncr.subject_title });
    return trx.updateTable("quality_ncrs").set({ disposition_done: true, updated_at: new Date() }).where("id", "=", id).returningAll().executeTakeFirstOrThrow();
  });
  await tellStockCosts(db, orgId, id);
  await announceReleased(orgId, released, db);
  if (next) await ncrOpened(orgId, next, db);
  await deliverKeptEvents(orgId, db, [`quality:ncr:${id}`]);
  return { ncr: done, said };
}

const numeric = (v: string | null): number | null => (v === null ? null : Number(v));

/** What is left of the stock a report without a count held: its lot, or all of the part. Null when nobody can say. */
async function stillThere(orgId: string, ncr: Ncr): Promise<number | null> {
  const [part] = await platform().entities.lookupMany(orgId, [{ kind: PART, id: ncr.subject_id! }]);
  const fields = part?.fields as { on_hand?: unknown; metadata?: { batches?: Array<{ lot?: string; qty?: unknown }> } } | undefined;
  const all = Number(fields?.on_hand);
  if (fields?.on_hand == null || !Number.isFinite(all)) return null;
  if (!ncr.lot || all <= 0) return Math.max(0, all);
  const lots = fields.metadata?.batches;
  return Array.isArray(lots) ? lots.filter((b) => b.lot === ncr.lot).reduce((n, b) => n + (Number(b.qty) || 0), 0) : null;
}

async function reopenRefused(db: Db, orgId: string, userId: string | null, ncr: Ncr, why: string): Promise<void> {
  await platform().activity.transaction(orgId, db, async (t, log) => {
    const open = await (t as Db).updateTable("quality_ncrs")
      .set({ status: "open", disposition: null, disposition_note: null, disposed_by: null, disposed_at: null, job_id: null, job_no: null, qty: ncr.covered_qty, covered_qty: null, updated_at: new Date() })
      .where("id", "=", ncr.id).where("status", "=", "dispositioned").where("disposition_done", "=", false)
      .returning("id").executeTakeFirst();
    if (open && ncr.disposition === "rework") await (t as Db).updateTable("quality_holds").set({ acts: ALL_ACTS, updated_at: new Date() }).where("ncr_id", "=", ncr.id).where("status", "=", "held").execute();
    if (open) await log({ orgId, userId, action: "ncr_decision_refused", ref: ref(ncr.id), diff: { name: ncrNumber(ncr.number), reason: why } });
  });
}

export async function closeNcr(db: Db, orgId: string, userId: string | null, id: string, c: { cause?: string | null; corrective_action?: string | null }): Promise<Ncr> {
  const row = await platform().activity.transaction(orgId, db, async (t, log) => {
    const trx = t as Db;
    const before = await trx.selectFrom("quality_ncrs").selectAll().where("id", "=", id).forUpdate().executeTakeFirst();
    if (!before) throw new ActionRefusal("That report is not here any more.");
    const name = ncrNumber(before.number);
    if (before.status === "closed") throw new ActionRefusal(`${name} is already closed.`);
    if (before.status === "open" || !before.disposition_done) throw new ActionRefusal(`Decide what happens to the parts on ${name} before closing it.`);
    const held = await trx.selectFrom("quality_holds").select("number").where("ncr_id", "=", id).where("status", "=", "held").executeTakeFirst();
    if (held) throw new ActionRefusal(`${name} is being reworked. Record an inspection that passes, then close it.`);
    const cause = c.cause ?? before.cause;
    if (!cause) throw new ActionRefusal("Say what caused it.");
    const row = await trx.updateTable("quality_ncrs").set({ status: "closed", cause, corrective_action: c.corrective_action ?? before.corrective_action, closed_by: userId, closed_at: new Date(), updated_at: new Date() }).where("id", "=", id).returningAll().executeTakeFirstOrThrow();
    await log({ orgId, userId, action: "ncr_closed", ref: ref(id), diff: { name, cause, corrective_action: row.corrective_action } });
    await keepEvent(trx, `quality:ncr:${id}`, "quality.ncr.closed", { orgId, ncrId: id, number: ncrNumber(row.number), cause: row.cause, subjectKind: row.subject_kind, subjectId: row.subject_id });
    return row;
  });
  await deliverKeptEvents(orgId, db, [`quality:ncr:${id}`]);
  return row;
}
