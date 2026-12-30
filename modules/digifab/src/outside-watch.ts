// One watcher for every brand, for prints Cobblr did not start (from the printer's screen, a slicer, its own card).
// A printer read as printing with no Cobblr job on it and no print on record: record one, and its bed is Printing. A recorded
// print on a printer now read as idle, finished or in error: it ended, and its bed needs clearing. Nothing here moves a printer.
// It is what keeps a bed from reading Clear under a finished part: the queue sends only to a bed that is Clear.
import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import type { DigifabDB } from "./db.js";
import { STALE_READING_MS, observedPrintStarted, readBed } from "./bed-state.js";
import { noteObservedEnd } from "./observed-end.js";
import { closeOpenObservedPrints, openObservedPrint } from "./observed-open.js";
import { buildDriverById, occupiesDevice, usesBedGate } from "./jobs-core.js";
import { classify } from "./state.js";

export const OUTSIDE_WATCH_PASS = "digifab.outside-prints";
const EVERY_MS = 2 * 60_000;
/** A print Cobblr recorded itself (a card start) is not read as ended before the printer has had this long to show it. */
export const START_GRACE_MS = STALE_READING_MS;
/** A print ends only when the printer has read as not printing at two readings this far apart: one stale or in-between reading
 *  (heating before the first layer, a pause for a filament change that reads idle, a cached answer) must not end it. */
export const IDLE_CONFIRM_MS = 90_000;
const LIST_TIMEOUT_MS = 10_000;

export interface OutsideWatched { id: string; state?: string | null }
export interface OutsideWatchResult { started: number; ended: number }

/** Fold one reading of a connection's printers into the observed prints and their beds. Pure of any brand: it reads only the
 *  state each printer reports, so every driver that says printing and idle is covered. */
export async function noteOutsideTransitions(db: Kysely<DigifabDB>, orgId: string, connId: string, devices: OutsideWatched[], now = new Date()): Promise<OutsideWatchResult> {
  const out: OutsideWatchResult = { started: 0, ended: 0 };
  if (!devices.length) return out;
  const open = await db.selectFrom("digifab_observed_prints").select(["id", "serial", "started_at", "created_at", "idle_seen_at"]).where("connection_id", "=", connId).where("status", "=", "printing").where("ended_at", "is", null).execute();
  const jobs = await db.selectFrom("digifab_jobs").select(["target_device", "status"]).where("connection_id", "=", connId).execute();
  const jobOn = new Set(jobs.filter((j) => j.target_device && occupiesDevice(j.status)).map((j) => j.target_device as string));
  for (const d of devices) {
    const kind = classify(d.state ?? "");
    const rows = open.filter((o) => o.serial === d.id);
    if (kind !== "idle" && kind !== "complete" && kind !== "error") {
      for (const o of rows) if (o.idle_seen_at) await db.updateTable("digifab_observed_prints").set({ idle_seen_at: null }).where("id", "=", o.id).execute();
    }
    if (kind === "printing") {
      if (jobOn.has(d.id)) continue;
      // An open print the printer has since read idle, finished or failed for as long as an end takes to confirm is over: this is another print, with its own record.
      const over = rows.some((o) => o.idle_seen_at && now.getTime() - new Date(o.idle_seen_at).getTime() >= IDLE_CONFIRM_MS);
      if (rows.length && !over) {
        // Started soon after the last one ended, so it could not take the bed then: it has gone on printing, so it does now.
        const key = { connectionId: connId, deviceId: d.id };
        if ((await readBed(db, key)).state === "needs_clearing") {
          const at = (r: (typeof rows)[number]) => new Date(r.started_at ?? r.created_at).getTime();
          await observedPrintStarted(db, key, [...rows].sort((a, b) => at(b) - at(a))[0]!.id, { at: now });
        }
        continue;
      }
      if (over) out.ended += await closeOpenObservedPrints(db, connId, d.id, "finished", now);
      const print = await openObservedPrint(db, { connectionId: connId, deviceId: d.id }, null, now);
      await observedPrintStarted(db, { connectionId: connId, deviceId: d.id }, print.id, { supersede: over, at: now });
      if (print.opened) out.started++;
      continue;
    }
    if (kind !== "idle" && kind !== "complete" && kind !== "error") continue; // offline, paused or unreadable: it has not ended
    for (const o of rows) {
      const since = o.started_at ?? o.created_at;
      if (since && now.getTime() - new Date(since).getTime() < START_GRACE_MS) continue;
      if (!o.idle_seen_at) { await db.updateTable("digifab_observed_prints").set({ idle_seen_at: now }).where("id", "=", o.id).execute(); continue; }
      if (now.getTime() - new Date(o.idle_seen_at).getTime() < IDLE_CONFIRM_MS) continue;
      const how = kind === "error" ? "failed" : "finished";
      const closed = await db.updateTable("digifab_observed_prints").set({ status: how === "failed" ? "failed" : "completed", ended_at: now }).where("id", "=", o.id).where("ended_at", "is", null).executeTakeFirst();
      if (Number(closed.numUpdatedRows ?? 0) === 0) continue;
      // Never auto-cleared from here: the end is the watcher's inference, and a bed it got wrong must not be cleared under a print.
      await noteObservedEnd(db, orgId, connId, d.id, o.id, o.started_at ?? null, how, { autoClear: false });
      out.ended++;
    }
  }
  return out;
}

/** Read every printer connection of one workspace and fold what it says. A connection that does not answer is left as it was. */
export async function watchOutsidePrints(db: Kysely<DigifabDB>, orgId: string): Promise<OutsideWatchResult> {
  const total: OutsideWatchResult = { started: 0, ended: 0 };
  for (const c of await platform().devices.connections().list(orgId)) {
    if (c.enabled === false) continue;
    try {
      const driver = await buildDriverById(db, orgId, c.id);
      if (!driver || !usesBedGate(driver)) continue;
      // A manager or bridge that does not answer is an everyday state the floor already shows, and it has not ended its print.
      const devices = await Promise.race([driver.listDevices(), new Promise<never>((_, no) => setTimeout(() => no(new Error("listDevices timed out")), LIST_TIMEOUT_MS).unref())]).catch(() => null);
      if (!devices) continue;
      const r = await noteOutsideTransitions(db, orgId, c.id, devices.filter((d) => d.enabled !== false && (!d.station_kind || d.station_kind === "print")));
      total.started += r.started;
      total.ended += r.ended;
    } catch (err) {
      platform().health.notePassFailure(OUTSIDE_WATCH_PASS, `${orgId} ${c.id}`, err);
    }
  }
  return total;
}

let registered = false;
/** Workspaces this process has seen a machine connection in: the only ones an ordinary round opens. */
const withConnections = new Set<string>();
let round = 0;

export function registerOutsideWatch(): void {
  if (registered) return;
  registered = true;
  // SAYS-WHY: bed-state.ts note explains observed starts and ends in the existing bed history; idle samples only debounce the already recorded print.
  platform().sweeps.register({
    name: OUTSIDE_WATCH_PASS,
    everyMs: EVERY_MS,
    firstAfterMs: 90_000,
    module: "digifab",
    // The first round and every tenth look at every workspace, so one that connected its first printer since is found within 20 min.
    candidates: async (orgIds) => {
      round += 1;
      if (round === 1 || round % 10 === 0) return null;
      const inScope = new Set(orgIds);
      return [...withConnections].filter((o) => inScope.has(o));
    },
    visit: async ({ orgId, db }) => {
      if ((await platform().devices.connections().list(orgId)).some((c) => c.enabled !== false)) withConnections.add(orgId);
      else withConnections.delete(orgId);
      const r = await watchOutsidePrints(db as Kysely<DigifabDB>, orgId);
      if (r.started || r.ended) console.log(`[digifab] outside prints org ${orgId}: ${r.started} started, ${r.ended} ended`);
    },
  });
}
