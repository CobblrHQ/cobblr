// Nonconformance reports: what was wrong, what happens to it, why it happened
// and what changes so it does not happen again.
//
// The decision (disposition) reaches other modules only through their own
// actions: rework adds a step to the job (builds:add-step), scrap counts at a
// step (builds:log-step-count) or leaves stock (inventory:adjust-stock), and a
// return to the vendor leaves stock. The decision is written first, not done;
// then the other module acts; then it is marked done. If the other module
// refuses, the decision is taken back and the hold with it.

import { ActionRefusal, platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { Hold, Ncr, QualityDB } from "./db.js";
import { ALL_ACTS, announceReleased, REWORK_ACTS, releaseHoldIn } from "./holds.js";
import { DISPOSITION_WORDS, ncrNumber, type Disposition } from "./rules.js";
import { BUILD, PART, askModule, type Subject } from "./subject.js";

type Db = Kysely<QualityDB>;
type Log = (p: Parameters<ReturnType<typeof platform>["activity"]["log"]>[0]) => Promise<void>;
const ref = (id: string) => ({ module: "quality", entityType: "ncr", entityId: id });

export interface NcrInput {
  title: string;
  description?: string | null;
  source?: "inspection" | "customer_return" | "manual";
  step?: string | null;
  lot?: string | null;
  qty?: number | null;
}

export async function openNcrIn(trx: Db, log: Log, orgId: string, userId: string | null, s: Subject | null, n: NcrInput): Promise<Ncr> {
  const row = await trx
    .insertInto("quality_ncrs")
    .values({ title: n.title.slice(0, 300), description: n.description ?? null, source: n.source ?? "manual", subject_kind: s?.kind ?? null, subject_id: s?.id ?? null, subject_title: s?.title ?? null, step: n.step ?? null, lot: n.lot ?? null, qty: n.qty == null ? null : String(n.qty), opened_by: userId })
    .returningAll()
    .executeTakeFirstOrThrow();
  await log({ orgId, userId, action: "ncr_created", ref: ref(row.id), diff: { name: ncrNumber(row.number), title: row.title, subject: row.subject_title } });
  return row;
}

export const ncrOpened = (orgId: string, n: Ncr) =>
  platform().events.emit("quality.ncr.opened", { orgId, ncrId: n.id, number: ncrNumber(n.number), title: n.title, subjectKind: n.subject_kind, subjectId: n.subject_id, subjectTitle: n.subject_title });

export interface Decision {
  disposition: Disposition;
  qty?: number | null;
  /** The step the scrap is counted at, or what the rework step is called. */
  step?: string | null;
  /** Rework: which job of the build it is on, when several are open. */
  job?: string | null;
  note?: string | null;
}

export async function disposeNcr(db: Db, orgId: string, userId: string | null, id: string, d: Decision): Promise<{ ncr: Ncr; said: string }> {
  const seen = await db.selectFrom("quality_ncrs").selectAll().where("id", "=", id).executeTakeFirst();
  if (!seen) throw new ActionRefusal("That report is not here any more.");
  const qty = d.qty ?? (seen.qty === null ? null : Number(seen.qty));
  const step = d.step ?? seen.step;
  const leavesStock = seen.subject_kind === PART && (d.disposition === "scrap" || d.disposition === "return_to_vendor");
  const scrapsJob = seen.subject_kind === BUILD && d.disposition === "scrap";
  // An order holds other records' goods: scrapping "the order" would let it ship
  // with nothing written off.
  if (d.disposition === "scrap" && !leavesStock && !scrapsJob) throw new ActionRefusal("Only a part or a job can be scrapped. Open a report on the part or the job that is bad.");
  if (d.disposition === "return_to_vendor" && !leavesStock) throw new ActionRefusal("Only a part can go back to its vendor. Open a report on the part.");
  if ((leavesStock || scrapsJob) && !qty) throw new ActionRefusal(`Say how many to ${d.disposition === "scrap" ? "scrap" : "send back"}.`);
  if (scrapsJob && !step) throw new ActionRefusal("Say which step the scrap is counted at.");

  // 1. The decision and the hold, together.
  const { ncr, released, changed } = await platform().activity.transaction(orgId, db, async (t, log) => {
    const trx = t as Db;
    const row = await trx.selectFrom("quality_ncrs").selectAll().where("id", "=", id).forUpdate().executeTakeFirstOrThrow();
    // Cut off before the other module acted: the same decision finishes it.
    const again = row.status === "dispositioned" && !row.disposition_done && row.disposition === d.disposition;
    if (row.status !== "open" && !again) throw new ActionRefusal(row.status === "closed" ? `${ncrNumber(row.number)} is closed.` : `${ncrNumber(row.number)} is already decided: ${DISPOSITION_WORDS[row.disposition!].toLowerCase()}.`);
    const ncr = await trx
      .updateTable("quality_ncrs")
      .set({ status: "dispositioned", disposition: d.disposition, disposition_note: d.note ?? null, disposition_done: false, qty: qty === null ? null : String(qty), step, disposed_by: userId, disposed_at: new Date(), updated_at: new Date() })
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirstOrThrow();
    const holds = await trx.selectFrom("quality_holds").selectAll().where("ncr_id", "=", id).where("status", "=", "held").execute();
    const released: Hold[] = [];
    if (d.disposition === "rework") {
      await trx.updateTable("quality_holds").set({ acts: REWORK_ACTS, updated_at: new Date() }).where("ncr_id", "=", id).where("status", "=", "held").execute();
    } else {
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
  try {
    if (d.disposition === "rework" && ncr.subject_kind === BUILD) {
      const called = `Rework: ${d.step ?? ncr.title}`.slice(0, 200);
      // Rework belongs to the job. A released recipe is never changed for it.
      const added = await askModule(orgId, userId, "builds:add-step", { kind: BUILD, id: ncr.subject_id! }, { name: called, description: [name, d.note].filter(Boolean).join(". "), rework: true, ...(d.job ? { job: d.job } : {}) });
      const on = (added.data as { job_no?: unknown } | undefined)?.job_no;
      said = `${name}: rework. Added the step ${called}${typeof on === "string" ? ` to ${on}` : ""}; the hold stays until it passes inspection.`;
    } else if (scrapsJob) {
      await askModule(orgId, userId, "builds:log-step-count", { kind: BUILD, id: ncr.subject_id! }, { step: step!, kind: "scrap", quantity: qty!, reason: `${name}: ${ncr.title}` });
      said = `${name}: scrapped ${qty} at ${step}.`;
    } else if (leavesStock) {
      const verb = d.disposition === "scrap" ? "scrapped" : "returned to the vendor";
      await askModule(orgId, userId, "inventory:adjust-stock", { kind: PART, id: ncr.subject_id! }, { partId: ncr.subject_id!, delta: -qty!, reason: `${name}: ${verb}`, sourceKind: "quality:ncr", sourceId: ncr.id, once: true, ...(ncr.lot ? { lot: ncr.lot } : { exact: true }) });
      said = `${name}: ${qty} ${verb}, and off the count.`;
    }
  } catch (e) {
    await platform().activity.transaction(orgId, db, async (t, log) => {
      const trx = t as Db;
      await trx.updateTable("quality_ncrs").set({ status: "open", disposition: null, disposition_note: null, disposed_by: null, disposed_at: null, updated_at: new Date() }).where("id", "=", id).execute();
      if (changed.length) await trx.updateTable("quality_holds").set({ status: "held", acts: ALL_ACTS, released_by: null, released_at: null, release_note: null, updated_at: new Date() }).where("id", "in", changed).execute();
      await log({ orgId, userId, action: "ncr_updated", ref: ref(id), diff: { name, status: "open" }, before: ncr });
    });
    throw e;
  }

  // 3. Done.
  const done = await db.updateTable("quality_ncrs").set({ disposition_done: true, updated_at: new Date() }).where("id", "=", id).returningAll().executeTakeFirstOrThrow();
  await announceReleased(orgId, released);
  await platform().events.emit("quality.ncr.dispositioned", { orgId, ncrId: id, number: name, disposition: d.disposition, qty, subjectKind: ncr.subject_kind, subjectId: ncr.subject_id, subjectTitle: ncr.subject_title });
  return { ncr: done, said };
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
    return row;
  });
  await platform().events.emit("quality.ncr.closed", { orgId, ncrId: id, number: ncrNumber(row.number), cause: row.cause, subjectKind: row.subject_kind, subjectId: row.subject_id });
  return row;
}
