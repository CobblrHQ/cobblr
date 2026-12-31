// The bed state of a printer: one shared record of whether its bed can take the next print, and the one
// gate every start goes through.
//
//   Printing -> Needs clearing -> Clear -> Printing
//
// States only move forward round that circle. A report that would move one backwards, or that was about a
// print the bed has already moved past (a finish heard after a person marked the bed Clear), is kept in
// digifab_bed_history and moves nothing.
//
// A digifab_device_attention row with a print-* reason IS how Needs clearing looks: this table carries its
// detail (how the print ended, the sub-status), never a second verdict. A printer with no row is Clear.
import { isPlatformSet, platform } from "@cobblr/platform-contract/platform-runtime";
import type { ExplainedLine } from "@cobblr/platform-contract/story";
import { randomUUID } from "node:crypto";
import { sql, type Kysely } from "kysely";
import { refusalOf, refusedStart, type RefusedStart } from "./start-outcome.js";
import type { DigifabDB } from "./db.js";
import { closeOpenObservedPrints } from "./observed-open.js";

type Db = Kysely<DigifabDB>;

export type BedState = "printing" | "needs_clearing" | "clear";
export type EndedHow = "finished" | "failed" | "cancelled";
export type ConfirmedBy = "person" | "camera" | "person_via_assistant";
export interface BedKey { connectionId: string; deviceId: string }

export const ATTENTION_REASON: Record<EndedHow, string> = { finished: "print-completed", failed: "print-failed", cancelled: "print-cancelled" };
const HOW_OF_REASON: Record<string, EndedHow> = { "print-completed": "finished", "print-failed": "failed", "print-cancelled": "cancelled" };

/** PURE. A printer's attention row says Needs clearing only when it is about a print; a failure-suspected flag on a
 *  print still running does not. A "needs_clearing" row whose attention row has gone was cleared by a family's own verdict. */
export function effectiveState(rowState: BedState | null, attentionReason: string | null): BedState {
  if (attentionReason && attentionReason in HOW_OF_REASON) return "needs_clearing";
  return rowState === "printing" ? "printing" : "clear";
}

/** How long after a print ends a printer can still be read as printing it (a cached answer). A print first read printing later
 *  than this is another one, running: the old one is off the plate, whatever the bed record still says (#10065). */
export const STALE_READING_MS = 10 * 60_000;

export type BedEvent =
  | { kind: "start"; printRef: string }
  /** `supersede`: the printer itself reads printing a different print than the one on record, so the bed follows it. */
  | { kind: "observed_start"; printRef: string; supersede?: boolean; at?: Date }
  | { kind: "print_ended"; printRef: string | null; startedAt: Date | null }
  | { kind: "mark_clear" }
  | { kind: "withdraw_start"; printRef: string };

export interface BedNow { state: BedState; print_ref: string | null; last_clear_at: Date | null; state_since: Date | null }
export interface BedDecision { applied: boolean; next: BedState; why: string }

/** PURE. What one report does to a bed. The only place the forward-only rule lives. */
export function decideBed(cur: BedNow, ev: BedEvent): BedDecision {
  /** Is this another print than the one the bed waits to be cleared of, seen too long after its end to be a stale reading of it? */
  const another = (ref: string | null, seen: Date | null) =>
    cur.state === "needs_clearing" && !!ref && ref !== cur.print_ref && !!seen && !!cur.state_since && seen.getTime() - new Date(cur.state_since).getTime() >= STALE_READING_MS;
  const keep = (why: string): BedDecision => ({ applied: false, next: cur.state, why });
  switch (ev.kind) {
    case "start":
      return cur.state === "clear" ? { applied: true, next: "printing", why: "the bed was clear" } : keep(cur.state === "printing" ? "another print is on the bed" : "the bed needs clearing");
    case "observed_start":
      if (ev.supersede) return { applied: true, next: "printing", why: "the printer began another print than the one on record" };
      if (another(ev.printRef, ev.at ?? null)) return { applied: true, next: "printing", why: "the printer is running another print, so the last one is off the bed" };
      return cur.state === "clear" ? { applied: true, next: "printing", why: "a print started that Cobblr did not start" } : keep(cur.state === "printing" ? "a print is already on the bed" : "the bed needs clearing");
    case "print_ended": {
      if (cur.state === "needs_clearing" && ev.printRef && ev.printRef !== cur.print_ref && ev.startedAt && cur.state_since && ev.startedAt.getTime() > new Date(cur.state_since).getTime()) return { applied: true, next: "needs_clearing", why: "a later print has ended, so the bed reports that one" };
      if (cur.state === "needs_clearing") return keep("the bed already needs clearing");
      if (cur.state === "printing") {
        if (cur.print_ref && ev.printRef && cur.print_ref !== ev.printRef) return keep("a different print is on the bed");
        return { applied: true, next: "needs_clearing", why: "the print ended" };
      }
      if (ev.startedAt && (!cur.last_clear_at || ev.startedAt.getTime() > cur.last_clear_at.getTime())) return { applied: true, next: "needs_clearing", why: "a print ended that the bed never saw start" };
      return keep("the print started before the bed was last marked clear");
    }
    case "mark_clear":
      return cur.state === "needs_clearing" ? { applied: true, next: "clear", why: "the bed was cleared" } : keep(cur.state === "clear" ? "the bed is already clear" : "a print is on the bed");
    case "withdraw_start":
      return cur.state === "printing" && cur.print_ref === ev.printRef ? { applied: true, next: "clear", why: "the start never reached the printer" } : keep("that start is not what is on the bed");
  }
}

export interface BedRowView {
  state: BedState;
  print_ref: string | null;
  print_kind: "job" | "observed" | null;
  ended_how: EndedHow | null;
  sub_status: string | null;
  confirmed_by: ConfirmedBy | null;
  confirmed_by_user: string | null;
  confirmed_via: string | null;
  picture_urls: string[];
  last_clear_at: Date | null;
  person_confirmed_at: Date | null;
  state_since: Date;
}

async function inTx<T>(db: Db, work: (trx: Db) => Promise<T>): Promise<T> {
  if ((db as unknown as { isTransaction?: boolean }).isTransaction) return work(db);
  return db.transaction().execute(work);
}

const json = (v: unknown) => JSON.stringify(v) as never;

async function note(trx: Db, key: BedKey, e: { event: string; applied: boolean; from: BedState | null; to: BedState | null; printRef?: string | null; actor?: string | null; detail?: Record<string, unknown> }): Promise<void> {
  const context = isPlatformSet() ? platform().activity?.context?.() : null;
  const persist = async (line?: ExplainedLine): Promise<void> => {
    const detail = { ...e.detail, ...(line ? { because: line.because, chain_id: line.chainId } : {}) };
    if (line && !e.applied) {
      const last = await trx.selectFrom("digifab_bed_history").selectAll().where("connection_id", "=", key.connectionId).where("remote_device_id", "=", key.deviceId)
        .orderBy("at", "desc").limit(1).executeTakeFirst();
      if (last && !last.applied && last.event === e.event && last.print_ref === (e.printRef ?? null) && last.from_state === e.from && last.to_state === e.to) {
        const old = (last.detail ?? {}) as { because?: { rule?: string; times?: number } };
        if (old.because?.rule === line.because.rule) {
          await trx.updateTable("digifab_bed_history")
            .set({ at: new Date(), detail: json({ ...detail, because: { ...line.because, times: (old.because.times ?? 1) + 1, lastAt: new Date().toISOString() } }) })
            .where("id", "=", last.id).execute();
          return;
        }
      }
    }
    await trx.insertInto("digifab_bed_history").values({
      connection_id: key.connectionId, remote_device_id: key.deviceId, event: e.event, applied: e.applied,
      from_state: e.from, to_state: e.to, print_ref: e.printRef ?? null, actor: e.actor ?? null, detail: json(detail),
    }).execute();
  };
  if (!context?.orgId) return persist();
  const why = typeof e.detail?.why === "string" ? e.detail.why
    : e.event === "camera_unsure" ? "The camera could not confidently establish a clear bed, so the bed remains unchanged."
    : e.event === "start" ? "A clear bed was claimed for this print before sending; another start cannot claim it."
    : e.event === "start_withdrawn" ? "The start was withdrawn before a print took the bed."
    : e.event === "sub_status" ? "The printer reported a new stage of the current print."
    : "The saved bed-state rule accepted this observation.";
  // This history belongs to the bed transaction; the explanation queue can outlive it.
  await persist({ orgId: context.orgId, chainId: context.chainId ?? randomUUID(), ref: { module: "digifab", entityType: "bed", entityId: `${key.connectionId}:${key.deviceId}` },
    said: e.applied ? "The printer's bed state changed." : "The printer's bed was left as it was.",
    because: { rule: why, saw: { before: { state: e.from }, after: { state: e.to } }, leftAlone: !e.applied, subject: `bed:${e.event}`,
      ledTo: [e.applied ? "The recorded decision was applied." : "This work was left waiting or held back."] },
  });
}

/** The printer's row, locked for this transaction, with the attention row folded in. Creates the row on first sight
 *  (Needs clearing when an attention row says so, else Clear) and repairs a row a family's own verdict left behind. */
async function lockBed(trx: Db, key: BedKey): Promise<BedRowView> {
  const att = await trx.selectFrom("digifab_device_attention").select(["reason", "job_id", "created_at"]).where("connection_id", "=", key.connectionId).where("remote_device_id", "=", key.deviceId).executeTakeFirst();
  const initial = effectiveState(null, att?.reason ?? null);
  await trx.insertInto("digifab_bed_state")
    .values({ connection_id: key.connectionId, remote_device_id: key.deviceId, state: initial, ended_how: att ? HOW_OF_REASON[att.reason] ?? null : null, print_ref: initial === "needs_clearing" ? att?.job_id ?? null : null, print_kind: initial === "needs_clearing" && att?.job_id ? "job" : null, state_since: initial === "needs_clearing" ? att?.created_at ?? new Date() : new Date() })
    .onConflict((oc) => oc.columns(["connection_id", "remote_device_id"]).doNothing()).execute();
  const row = await trx.selectFrom("digifab_bed_state").selectAll().where("connection_id", "=", key.connectionId).where("remote_device_id", "=", key.deviceId).forUpdate().executeTakeFirstOrThrow();
  const eff = effectiveState(row.state, att?.reason ?? null);
  let view: BedRowView = { ...row, picture_urls: row.picture_urls ?? [] } as BedRowView;
  // Older boot initializers dated inherited attention at boot, rather than when that print ended.
  if (eff === "needs_clearing" && row.state === eff && att?.created_at &&
      (!row.print_ref || (row.print_kind === "job" && row.print_ref === att.job_id)) &&
      row.ended_how === HOW_OF_REASON[att.reason] && new Date(att.created_at).getTime() < new Date(row.state_since).getTime()) {
    await trx.updateTable("digifab_bed_state").set({ state_since: att.created_at }).where("connection_id", "=", key.connectionId).where("remote_device_id", "=", key.deviceId).execute();
    view = { ...view, state_since: att.created_at };
  }
  if (eff !== row.state) {
    const now = new Date();
    const patch = eff === "needs_clearing"
      ? { state: eff, ended_how: HOW_OF_REASON[att!.reason] ?? null, print_ref: att!.job_id ?? row.print_ref, print_kind: att!.job_id ? "job" as const : row.print_kind, state_since: att!.created_at, updated_at: now }
      : { state: eff, last_clear_at: now, state_since: now, updated_at: now };
    await trx.updateTable("digifab_bed_state").set(patch).where("connection_id", "=", key.connectionId).where("remote_device_id", "=", key.deviceId).execute();
    await note(trx, key, { event: "reconcile", applied: true, from: row.state, to: eff, detail: { why: eff === "clear" ? "its attention row was cleared by a machine's own verdict" : "an attention row says a print left the bed occupied" } });
    view = { ...view, ...patch } as BedRowView;
  }
  return view;
}

const nowOf = () => new Date();

export type StartClaim = { ok: true } | { ok: false; state: BedState; message: string };

export function bedRefusal(state: BedState): string {
  return state === "printing" ? "Another print is on this printer's bed." : "This printer's bed needs clearing before the next print. Clear it, then start.";
}

/** THE START GATE. Clear goes to Printing in the same transaction that claims the start, so of two starts racing
 *  for one bed exactly one passes. Every door that starts a print on a printer asks this and nothing else. */
export async function claimBedForStart(db: Db, key: BedKey, start: { printRef: string; printKind: "job" | "observed"; actor?: string | null }): Promise<StartClaim> {
  return inTx(db, async (trx) => {
    const cur = await lockBed(trx, key);
    const d = decideBed(cur, { kind: "start", printRef: start.printRef });
    if (!d.applied) {
      await note(trx, key, { event: "start_refused", applied: false, from: cur.state, to: cur.state, printRef: start.printRef, actor: start.actor, detail: { why: d.why } });
      return { ok: false as const, state: cur.state, message: bedRefusal(cur.state) };
    }
    const claimed = await trx.updateTable("digifab_bed_state")
      .set({ state: "printing", print_ref: start.printRef, print_kind: start.printKind, ended_how: null, sub_status: null, confirmed_by: null, confirmed_by_user: null, confirmed_via: null, picture_urls: json([]), state_since: nowOf(), updated_at: nowOf() })
      .where("connection_id", "=", key.connectionId).where("remote_device_id", "=", key.deviceId).where("state", "=", cur.state)
      .executeTakeFirst();
    if (Number(claimed.numUpdatedRows ?? 0) === 0) return { ok: false as const, state: cur.state, message: bedRefusal("printing") };
    await note(trx, key, { event: "start", applied: true, from: "clear", to: "printing", printRef: start.printRef, actor: start.actor });
    return { ok: true as const };
  });
}

/** The printer REFUSED the start (the proof is a RefusedStart; a timeout or a dropped answer is not one, the part may be on the
 *  plate): the bed is as it was. The one step back, and only for the very start that claimed the bed. */
export async function withdrawStart(db: Db, key: BedKey, printRef: string, _refused: RefusedStart): Promise<boolean> {
  return inTx(db, async (trx) => {
    const cur = await lockBed(trx, key);
    const d = decideBed(cur, { kind: "withdraw_start", printRef });
    if (!d.applied) return false;
    await trx.updateTable("digifab_bed_state").set({ state: "clear", print_ref: null, print_kind: null, state_since: nowOf(), updated_at: nowOf() })
      .where("connection_id", "=", key.connectionId).where("remote_device_id", "=", key.deviceId).execute();
    await note(trx, key, { event: "start_withdrawn", applied: true, from: "printing", to: "clear", printRef });
    return true;
  });
}

/** A print Cobblr did not start began on the printer (from its screen, the slicer). It goes through the same states. */
export async function observedPrintStarted(db: Db, key: BedKey, observedId: string, opts: { supersede?: boolean; at?: Date } = {}): Promise<BedDecision> {
  return inTx(db, async (trx) => {
    const cur = await lockBed(trx, key);
    const d = decideBed(cur, { kind: "observed_start", printRef: observedId, supersede: opts.supersede, at: opts.at ?? new Date() });
    if (d.applied) {
      // The last print's "clear the bed" goes with it; its own record and its unjudged parts stay.
      await trx.deleteFrom("digifab_device_attention").where("connection_id", "=", key.connectionId).where("remote_device_id", "=", key.deviceId).where("reason", "in", Object.values(ATTENTION_REASON)).execute();
      await trx.updateTable("digifab_bed_state")
        .set({ state: "printing", print_ref: observedId, print_kind: "observed", ended_how: null, sub_status: null, confirmed_by: null, confirmed_by_user: null, confirmed_via: null, picture_urls: json([]), state_since: nowOf(), updated_at: nowOf() })
        .where("connection_id", "=", key.connectionId).where("remote_device_id", "=", key.deviceId).execute();
    }
    await note(trx, key, { event: "observed_start", applied: d.applied, from: cur.state, to: d.next, printRef: observedId, detail: { why: d.why } });
    return d;
  });
}

export interface PrintEnded { printRef: string; printKind: "job" | "observed"; startedAt: Date | null; how: EndedHow; note?: string | null; endedAt?: Date | null }

/** A print ended, however it ended (finished, failed, cancelled). Applies only to the print that is on the bed; a late or
 *  out-of-order report is kept as history and moves nothing. */
export async function recordPrintEnded(db: Db, key: BedKey, ended: PrintEnded): Promise<BedDecision> {
  return inTx(db, async (trx) => {
    const cur = await lockBed(trx, key);
    const d = decideBed(cur, { kind: "print_ended", printRef: ended.printRef, startedAt: ended.startedAt });
    const jobId = ended.printKind === "job" ? ended.printRef : null;
    if (d.applied) {
      const at = ended.endedAt ?? nowOf();
      await trx.updateTable("digifab_bed_state")
        .set({ state: "needs_clearing", print_ref: ended.printRef, print_kind: ended.printKind, ended_how: ended.how, sub_status: ended.note ?? null, confirmed_by: null, confirmed_by_user: null, confirmed_via: null, picture_urls: json([]), state_since: at, updated_at: nowOf() })
        .where("connection_id", "=", key.connectionId).where("remote_device_id", "=", key.deviceId).execute();
      await upsertAttention(trx, key, jobId, ended.how);
    }
    await note(trx, key, { event: "print_ended", applied: d.applied, from: cur.state, to: d.next, printRef: ended.printRef, detail: { how: ended.how, why: d.why } });
    return d;
  });
}

async function upsertAttention(trx: Db, key: BedKey, jobId: string | null, how: EndedHow): Promise<void> {
  await trx.insertInto("digifab_device_attention")
    .values({ connection_id: key.connectionId, remote_device_id: key.deviceId, job_id: jobId, reason: ATTENTION_REASON[how] })
    .onConflict((oc) => oc.columns(["connection_id", "remote_device_id"]).doUpdateSet({ job_id: jobId, reason: ATTENTION_REASON[how], created_at: new Date() }))
    .execute();
}

/** The printer itself still shows a finished print that nobody has said is off the bed (Cobblr never saw it end). The bed
 *  reads Needs clearing, so a person has a Clear to press. */
export async function bedFoundFull(db: Db, key: BedKey): Promise<void> {
  const ref = randomUUID();
  await observedPrintStarted(db, key, ref);
  await recordPrintEnded(db, key, { printRef: ref, printKind: "observed", startedAt: null, how: "finished" });
}

/** Free text on a bed that needs clearing: "cooling", "removing", "camera unsure". Kept on the record, never a state of its own. */
export async function setBedSubStatus(db: Db, key: BedKey, text: string | null, actor?: string | null): Promise<void> {
  await inTx(db, async (trx) => {
    const cur = await lockBed(trx, key);
    if (cur.state !== "needs_clearing") return;
    await trx.updateTable("digifab_bed_state").set({ sub_status: text, updated_at: nowOf() }).where("connection_id", "=", key.connectionId).where("remote_device_id", "=", key.deviceId).execute();
    await note(trx, key, { event: "sub_status", applied: true, from: cur.state, to: cur.state, printRef: cur.print_ref, actor, detail: { text } });
  });
}

export interface ClearConfirmation {
  by: ConfirmedBy;
  userId?: string | null;
  /** Which assistant connection carried a person's words, when `by` is person_via_assistant. */
  via?: string | null;
  /** The wall screen a person said it at, one the owner allowed to. Nobody is signed in there, so it stands where `userId` would. */
  screen?: string | null;
  pictures?: string[];
  /** The camera watched the removal. Required for `camera`; a picture alone is not a watched removal. */
  removalWatched?: boolean;
}

export type ClearResult =
  | { ok: true; applied: boolean; state: BedState; printRef: string | null; printKind: "job" | "observed" | null }
  | { ok: false; code: "camera_unsure" | "print_just_started" | "bed_printing" | "person_required" | "printer_still_printing" | "printer_no_answer"; message: string; state: BedState };

/** The bed is Clear. A person, a person through an assistant connection, or the camera after a removal it watched; a camera
 *  that did not watch one is "camera unsure" and the bed still needs a person. Recorded parts never reach here. */
export async function confirmBedClear(db: Db, key: BedKey, c: ClearConfirmation): Promise<ClearResult> {
  return inTx(db, async (trx) => {
    const cur = await lockBed(trx, key);
    if (c.by !== "camera" && !c.userId && !(c.by === "person" && c.screen)) return { ok: false as const, code: "person_required" as const, message: "A person has to say the bed is clear.", state: cur.state };
    if (c.by === "camera" && c.removalWatched !== true) {
      if (cur.state === "needs_clearing") {
        await trx.updateTable("digifab_bed_state").set({ sub_status: "camera unsure", picture_urls: json(c.pictures ?? cur.picture_urls), updated_at: nowOf() }).where("connection_id", "=", key.connectionId).where("remote_device_id", "=", key.deviceId).execute();
      }
      await note(trx, key, { event: "camera_unsure", applied: false, from: cur.state, to: cur.state, printRef: cur.print_ref, actor: "camera", detail: { pictures: c.pictures ?? [] } });
      return { ok: false as const, code: "camera_unsure" as const, message: "The camera did not watch a removal, so it is not sure. A person needs to look.", state: cur.state };
    }
    const d = decideBed(cur, { kind: "mark_clear" });
    if (!d.applied && cur.state === "printing") return { ok: false as const, code: "bed_printing" as const, message: "A print is on this bed.", state: cur.state };
    // A person's word counts even where the bed already read clear: a printer never recorded reads so without anyone looking.
    if (c.by !== "camera") {
      await trx.updateTable("digifab_bed_state").set({ person_confirmed_at: nowOf() }).where("connection_id", "=", key.connectionId).where("remote_device_id", "=", key.deviceId).execute();
    }
    if (d.applied) {
      const at = nowOf();
      await trx.updateTable("digifab_bed_state")
        .set({ state: "clear", sub_status: null, confirmed_by: c.by, confirmed_by_user: c.userId ?? null, confirmed_via: c.via ?? c.screen ?? null, picture_urls: json(c.pictures ?? []), last_clear_at: at, state_since: at, updated_at: at })
        .where("connection_id", "=", key.connectionId).where("remote_device_id", "=", key.deviceId).execute();
      await trx.deleteFrom("digifab_device_attention").where("connection_id", "=", key.connectionId).where("remote_device_id", "=", key.deviceId).execute();
    }
    await note(trx, key, { event: c.by === "camera" ? "camera_clear" : "mark_clear", applied: d.applied, from: cur.state, to: d.next, printRef: cur.print_ref, actor: c.by === "camera" ? "camera" : c.userId ?? null, detail: { by: c.by, via: c.via ?? c.screen ?? null, pictures: c.pictures ?? [], why: d.why } });
    return { ok: true as const, applied: d.applied, state: d.next, printRef: cur.print_ref, printKind: cur.print_kind };
  });
}

/** Everything the floor, the API and the assistant read about one bed. */
export interface BedReport extends BedRowView { removal_enabled: boolean }

export function bedReportOf(row: Partial<BedRowView> | undefined, attentionReason: string | null, removalEnabled: boolean): BedReport {
  const state = effectiveState(row?.state ?? null, attentionReason);
  return {
    state,
    print_ref: row?.print_ref ?? null, print_kind: row?.print_kind ?? null,
    ended_how: state === "needs_clearing" ? row?.ended_how ?? HOW_OF_REASON[attentionReason ?? ""] ?? null : null,
    sub_status: state === "needs_clearing" ? row?.sub_status ?? null : null,
    confirmed_by: state === "clear" ? row?.confirmed_by ?? null : null,
    confirmed_by_user: state === "clear" ? row?.confirmed_by_user ?? null : null,
    confirmed_via: state === "clear" ? row?.confirmed_via ?? null : null,
    picture_urls: row?.picture_urls ?? [], last_clear_at: row?.last_clear_at ?? null, person_confirmed_at: row?.person_confirmed_at ?? null, state_since: row?.state_since ?? new Date(0),
    removal_enabled: removalEnabled,
  };
}

/** Every bed on the floor, keyed `connection:device`, one read for the whole page. */
export async function bedReports(db: Db): Promise<Map<string, BedReport>> {
  const [rows, attention, settings] = await Promise.all([
    db.selectFrom("digifab_bed_state").selectAll().execute(),
    db.selectFrom("digifab_device_attention").select(["connection_id", "remote_device_id", "reason"]).execute(),
    db.selectFrom("digifab_device_settings").select(["connection_id", "remote_device_id", "bed_removal_enabled"]).where("bed_removal_enabled", "=", true).execute(),
  ]);
  const out = new Map<string, BedReport>();
  const att = new Map(attention.map((a) => [`${a.connection_id}:${a.remote_device_id}`, a.reason]));
  const on = new Set(settings.map((s) => `${s.connection_id}:${s.remote_device_id}`));
  const keys = new Set([...rows.map((r) => `${r.connection_id}:${r.remote_device_id}`), ...att.keys(), ...on]);
  const byKey = new Map(rows.map((r) => [`${r.connection_id}:${r.remote_device_id}`, r]));
  for (const k of keys) out.set(k, bedReportOf(byKey.get(k) as Partial<BedRowView> | undefined, att.get(k) ?? null, on.has(k)));
  return out;
}

export async function readBed(db: Db, key: BedKey): Promise<BedReport> {
  return (await bedReports(db)).get(`${key.connectionId}:${key.deviceId}`) ?? bedReportOf(undefined, null, false);
}

export async function bedHistory(db: Db, key: BedKey, limit = 50) {
  return db.selectFrom("digifab_bed_history").selectAll().where("connection_id", "=", key.connectionId).where("remote_device_id", "=", key.deviceId).orderBy("at", "desc").limit(limit).execute();
}

/** The per-printer removal switch. Off until a person in the app turns it on. */
export async function removalEnabled(db: Db, key: BedKey): Promise<boolean> {
  const r = await db.selectFrom("digifab_device_settings").select("bed_removal_enabled").where("connection_id", "=", key.connectionId).where("remote_device_id", "=", key.deviceId).executeTakeFirst();
  return r?.bed_removal_enabled === true;
}

export async function setRemovalSwitch(db: Db, key: BedKey, enabled: boolean, userId: string | null): Promise<void> {
  const at = new Date();
  await db.insertInto("digifab_device_settings")
    .values({ connection_id: key.connectionId, remote_device_id: key.deviceId, camera_url: null, hour_rate: null, hour_rate_currency: null, grid_x: null, grid_y: null, sort_order: null, bed_removal_enabled: enabled, bed_removal_enabled_by: enabled ? userId : null, bed_removal_enabled_at: enabled ? at : null })
    .onConflict((oc) => oc.columns(["connection_id", "remote_device_id"]).doUpdateSet({ bed_removal_enabled: enabled, bed_removal_enabled_by: enabled ? userId : null, bed_removal_enabled_at: enabled ? at : null, updated_at: at }))
    .execute();
  await note(db, key, { event: enabled ? "removal_switch_on" : "removal_switch_off", applied: true, from: null, to: null, actor: userId });
}

export type CardStart<T> = { ok: true; result: T } | { ok: false; code: "bed_not_clear"; message: string } | { ok: false; code: "start_failed"; result: T } | { ok: false; code: "start_unknown"; result: T | null };

/** A start of a file already on the printer's card (no Cobblr job): the print is recorded as an observed print the moment the bed
 *  is claimed, so the pump's watch of it and its end reach the same bed state as any other print. A start the printer refused
 *  leaves the bed as it was. `run` is the one call that moves the machine. */
export async function startCardPrintThroughGate<T extends { ok: boolean }>(db: Db, key: BedKey, file: string, run: () => Promise<T>, actor?: string | null): Promise<CardStart<T>> {
  const started = { id: randomUUID() };
  const gate = await claimBedForStart(db, key, { printRef: started.id, printKind: "observed", actor });
  if (!gate.ok) return { ok: false, code: "bed_not_clear", message: gate.message };
  // The bed was clear, so a print still open here ended without a report. It is closed only now: a refused start leaves the record as it was.
  try {
    // Another reader may record an open print for this printer between the close and the insert (one open print per printer,
    // migration 0131). This start is the one the bed is claimed for, so that row is closed too and the insert tried again.
    let recorded = false;
    for (let attempt = 0; attempt < 3 && !recorded; attempt++) {
      const at = new Date();
      await closeOpenObservedPrints(db, key.connectionId, key.deviceId, "finished", at);
      const row = await db
        .insertInto("digifab_observed_prints")
        .values({ id: started.id, connection_id: key.connectionId, serial: key.deviceId, file_ref: file, status: "printing", started_at: at, ended_at: null })
        .onConflict((oc) => oc.columns(["connection_id", "serial"]).where("status", "=", sql.lit("printing")).where("ended_at", "is", null).doNothing())
        .returning("id")
        .executeTakeFirst();
      recorded = row !== undefined;
    }
    if (!recorded) throw new Error("the print could not be recorded");
  } catch (e) {
    await withdrawStart(db, key, started.id, refusedStart("the print could not be recorded, so it was not started"));
    throw e;
  }
  let result: T;
  try {
    result = await run();
  } catch (e) {
    const refused = refusalOf(e);
    if (!refused) return { ok: false, code: "start_unknown", result: null };
    await withdrawStart(db, key, started.id, refused);
    await db.deleteFrom("digifab_observed_prints").where("id", "=", started.id).execute();
    throw e;
  }
  if (!result.ok) {
    const said = result as { ok: boolean; noAnswer?: boolean; bedNotClear?: boolean };
    if (said.noAnswer) return { ok: false, code: "start_unknown", result };
    await withdrawStart(db, key, started.id, refusedStart("the printer refused the start"));
    await db.deleteFrom("digifab_observed_prints").where("id", "=", started.id).execute();
    if (said.bedNotClear) await bedFoundFull(db, key);
    return { ok: false, code: "start_failed", result };
  }
  return { ok: true, result };
}

/** Has a person cleared this bed since the last print ended on it? "Cleared at some time" is not that: a bed cleared last month says
 *  nothing about a print that finished since. The start-from-card guard for a finished print still on the plate reads this. */
export async function clearedSinceLastEnd(db: Db, key: BedKey): Promise<boolean> {
  const bed = await readBed(db, key);
  if (!bed.last_clear_at) return false;
  const cleared = new Date(bed.last_clear_at);
  const lastObserved = await db.selectFrom("digifab_observed_prints").select("ended_at").where("connection_id", "=", key.connectionId).where("serial", "=", key.deviceId).where("ended_at", "is not", null).orderBy("ended_at", "desc").limit(1).executeTakeFirst();
  const lastJob = await db.selectFrom("digifab_jobs").select("updated_at").where("connection_id", "=", key.connectionId).where("target_device", "=", key.deviceId).where("status", "in", ["completed", "failed", "cancelled"]).orderBy("updated_at", "desc").limit(1).executeTakeFirst();
  const ends = [lastObserved?.ended_at, lastJob?.updated_at].filter((d): d is Date => !!d).map((d) => new Date(d).getTime());
  return ends.every((t) => cleared.getTime() > t);
}
