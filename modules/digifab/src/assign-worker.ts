// Cross-machine queue — the assignment worker. A job that targets a POOL is
// created unassigned (no connection, no device); this worker drips queued pool
// jobs onto FREE member devices as printers come idle, then hands each off to
// the normal send + poll path. Coordinate-not-control at fleet scale: it only
// picks which manager+printer gets the file.
//
// Self-pacing: a pass that leaves jobs queued re-enqueues a tick in 15s, so a
// printer that frees up pulls the next job within a tick; an empty queue stops
// the loop. `kickAssign` fires an immediate pass on job-create.

import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "./db.js";
import { buildDriverById, occupiesDevice, sendJob, markJobTerminal, NOT_OCCUPYING_STATUSES } from "./jobs-core.js";
import { mintRunJobs, runStatuses } from "./runs-core.js";
import { enqueuePoll } from "./poll-worker.js";
import { classify } from "./state.js";
import { machineHoldRefusal } from "./core/holds.js";
import { machineProblemRefusal } from "./machine-problem-gate.js";
import { planForRefusal } from "./pool-send-plan.js";
import { noteFarmActive } from "./farm-active.js";
import { familyManagedDevices, familyMaterialRefusal, familyPrinting } from "./core/families.js";
import { lentDeviceRefs } from "./lent-machines.js";
import type { RemoteDevice } from "./drivers/types.js";

export const ASSIGN_QUEUE = "digifab.assign";
const ASSIGN_INTERVAL_MS = 15_000;

let registered = false;

export function registerAssignWorker(): void {
  if (registered) return;
  registered = true;
  platform().queue.registerWorker(ASSIGN_QUEUE, async (job) => {
    const db = (await platform().tenants.getDb(job.orgId)) as Kysely<DigifabDB>;
    const stillQueued = await assignPoolJobs(db, job.orgId);
    if (stillQueued > 0) {
      await platform().queue.enqueue({
        orgId: job.orgId,
        queue: ASSIGN_QUEUE,
        payload: {},
        runAt: new Date(Date.now() + ASSIGN_INTERVAL_MS),
      });
    }
  });
}

/** Fire an immediate assignment pass for an org (on pool-job create). */
export async function kickAssign(orgId: string): Promise<void> {
  noteFarmActive(orgId);
  await platform().queue.enqueue({ orgId, queue: ASSIGN_QUEUE, payload: {}, runAt: new Date() });
}

/** One assignment pass: drip queued pool jobs onto free member devices.
 *  Returns how many remain queued (so the worker knows whether to re-tick). */
export async function assignPoolJobs(db: Kysely<DigifabDB>, orgId: string): Promise<number> {
  // Production runs mint their queued pool jobs first (up to the over-dispatch
  // ceiling), so the same pass that frees a printer can hand it the next plate.
  try {
    await mintRunJobs(db, orgId);
  } catch {
    /* minting must never stall the drip for already-queued jobs */
  }
  const queued = await db
    .selectFrom("digifab_jobs")
    .selectAll()
    .where("status", "=", "queued")
    .where("target_pool", "is not", null)
    .orderBy("priority", "desc")
    .orderBy("created_at", "asc")
    .execute();
  if (!queued.length) return 0;

  // Devices already busy with an assigned Cobblr job. Which statuses count is
  // occupiesDevice()'s call, NOT a list written out here: this was
  // `["sent", "printing"]`, which missed `assigning` — the status a job carries
  // while it is mid-sendJob — so two overlapping passes each saw a printer being
  // loaded as free and sent it a second plate.
  const active = await db
    .selectFrom("digifab_jobs")
    .select(["connection_id", "target_device", "status"])
    .where("status", "not in", [...NOT_OCCUPYING_STATUSES])
    .execute();
  const busy = new Set(
    active
      .filter((a) => a.connection_id && a.target_device && occupiesDevice(a.status))
      .map((a) => `${a.connection_id}:${a.target_device}`),
  );

  // F-1: devices awaiting a human bed-clear ack — NEVER assign onto an occupied
  // bed. (classify() already excludes manager-reported complete/paused; this
  // catches the case where the manager has returned to idle but the part is
  // still on the bed.) A human clears the row via POST …/ready.
  const attention = new Set(
    (await db.selectFrom("digifab_device_attention").select(["connection_id", "remote_device_id"]).execute()).map(
      (a) => `${a.connection_id}:${a.remote_device_id}`,
    ),
  );
  // Single-owner: printers an external detector owns aren't Cobblr's to drive.
  const owned = await familyManagedDevices(db);
  // A printer lent out is away: it takes no plate until it is back.
  const lent = await lentDeviceRefs(db, orgId);

  // F-3: surface an assignment send-failure instead of swallowing it.
  // A send that failed may still have left the job mid-`assigning`/`sent` on a
  // real machine (an upload that half-landed), so it goes through the same gate
  // rather than writing a bare status. needsBedClear decides from the job's
  // PRIOR status, so a job that never left the queue costs nothing.
  const failJob = async (id: string, msg: string) => {
    const prev = await db
      .selectFrom("digifab_jobs")
      .select(["id", "status", "connection_id", "target_device"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (!prev) return;
    await markJobTerminal(db, prev, "failed", { error: msg.slice(0, 300) });
  };

  // Cache listDevices per connection for the pass (null = unreachable).
  const deviceCache = new Map<string, RemoteDevice[] | null>();
  async function devicesFor(connId: string): Promise<RemoteDevice[]> {
    if (deviceCache.has(connId)) return deviceCache.get(connId) ?? [];
    let devs: RemoteDevice[] | null = null;
    try {
      const drv = await buildDriverById(db, orgId, connId);
      devs = drv ? await drv.listDevices() : null;
    } catch {
      devs = null;
    }
    deviceCache.set(connId, devs);
    return devs ?? [];
  }

  // A paused run's minted-but-unsent jobs stay queued without dispatching
  // (in-flight plates finish normally — the PFM pause semantics).
  const runStates = await runStatuses(db, [...new Set(queued.map((j) => j.run_id).filter((x): x is string => !!x))]);

  const materialCandidates = queued.some(j => familyMaterialRefusal(j, []) !== null) ? (await familyPrinting()?.candidates(orgId, db)) ?? [] : [];
  let stillQueued = 0;
  for (const job of queued) {
    if (!job.target_pool) continue;
    if (job.run_id && runStates.get(job.run_id) !== "active") continue;
    const members = await db
      .selectFrom("digifab_pool_members")
      .select(["connection_id", "remote_device_id", "loaded_material"])
      .where("pool_id", "=", job.target_pool)
      .execute();

    // "resolved" = this job either got SENT or got marked FAILED this pass —
    // either way it's off the queue. Only a job that found NO free device stays
    // queued and re-ticks. (Pre-F-3 this conflated a swallowed send-failure with
    // a successful assignment.)
    let resolved = false;
    let materialBlock: string | null = null;
    for (const m of members) {
      const key = `${m.connection_id}:${m.remote_device_id}`;
      if (busy.has(key) || attention.has(key) || owned.has(key) || lent.has(key)) continue; // F-1: skip occupied/uncleared; single-owner: skip detector-owned
      if (await machineHoldRefusal(db, m.connection_id, m.remote_device_id)) continue; // a cell's job holds this machine
      // The pool never starts work on a machine that is down, or for a job that is stopped: nobody was there to say they know.
      if (await machineProblemRefusal(db, orgId, { connection_id: m.connection_id, target_device: m.remote_device_id, linked_build_id: job.linked_build_id }, "pool assignment")) continue;
      const dev = (await devicesFor(m.connection_id)).find((d) => d.id === m.remote_device_id);
      if (!dev || !dev.enabled || classify(dev.state ?? "") !== "idle") continue;

      const refusal = job.file_id ? null : familyMaterialRefusal(job, materialCandidates.find(c => c.device.connection_id === m.connection_id && c.device.remote_device_id === m.remote_device_id)?.loaded ?? []);
      if (refusal) { materialBlock = refusal; continue; }
      const driver = await buildDriverById(db, orgId, m.connection_id);
      if (await driver?.jobReviewRequired?.()) continue;

      // Assign: stamp the connection + device, then send through the shared path.
      // Status-guarded CLAIM — two overlapping passes (a slow tick overrunning the
      // next, or kickAssign racing the 15s re-tick) both read the same `queued`
      // job; only the pass that flips queued→assigning owns it. The loser skips,
      // so one job can never be physically sent to two printers.
      const claim = await db
        .updateTable("digifab_jobs")
        .set({ connection_id: m.connection_id, target_device: m.remote_device_id, status: "assigning", error: null, updated_at: new Date() })
        .where("id", "=", job.id)
        .where("status", "=", "queued")
        // The DEVICE must still be free at the instant of the claim, checked in
        // the same statement. `busy` and `attention` above are per-pass in-memory
        // snapshots, so two overlapping passes (kickAssign on create racing the
        // 15s re-tick) each read a printer as free and dispatched DIFFERENT jobs
        // to it — the status guard only stopped one JOB reaching two printers,
        // never two jobs reaching one bed. Postgres evaluates these against the
        // committed row, so the loser's UPDATE simply matches nothing.
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom("digifab_jobs as o")
                .select("o.id")
                .where("o.connection_id", "=", m.connection_id)
                .where("o.target_device", "=", m.remote_device_id)
                .where("o.status", "not in", [...NOT_OCCUPYING_STATUSES]),
            ),
          ),
        )
        // F-1, same instant: never claim onto a bed still awaiting a human ack.
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom("digifab_device_attention as a")
                .select("a.connection_id")
                .where("a.connection_id", "=", m.connection_id)
                .where("a.remote_device_id", "=", m.remote_device_id),
            ),
          ),
        )
        .executeTakeFirst();
      if (Number(claim.numUpdatedRows ?? 0n) === 0) {
        // Two different reasons, two different answers: the JOB was taken by
        // another pass (done with it), or the DEVICE was taken between the
        // snapshot and the claim (try this job's next member).
        const still = await db
          .selectFrom("digifab_jobs")
          .select("status")
          .where("id", "=", job.id)
          .executeTakeFirst();
        if (still?.status !== "queued") {
          resolved = true; // another pass owns the job
          break;
        }
        continue; // the device went busy under us — next member
      }
      // The job rides through sendJob as `assigning` (not terminal, so sendJob
      // accepts it; not `queued`, so no concurrent pass can re-claim it). sendJob
      // flips it to sent/awaiting-assignment; a failure path marks it failed.
      // F-3: a send that returns {ok:false} OR throws must be surfaced on the job
      // (status:failed + error), NOT silently treated as "assigned" — and a throw
      // must not reject the whole pass and stall every other queued job.
      try {
        const r = await sendJob(db, orgId, job.id);
        if (r.ok) {
          if (r.shouldPoll) await enqueuePoll(orgId, job.id);
          busy.add(key);
        } else if (r.code === "material_not_ready") {
          await db.updateTable("digifab_jobs").set({ status: "queued", connection_id: null, target_device: null, error: r.message, updated_at: new Date() }).where("id", "=", job.id).where("status", "=", "assigning").execute();
          materialBlock = r.message;
          continue;
        } else if (r.code === "start_unknown") {
          // Sent, no answer: the printer may be printing it. The job stays on this printer and its bed stays Printing until a person says which.
          busy.add(key);
        } else if (r.code === "bed_not_clear") {
          // The start gate (bed-state.ts) found this bed occupied or waiting to be cleared: the job goes back to the queue for the next member.
          await db.updateTable("digifab_jobs").set({ status: "queued", connection_id: null, target_device: null, updated_at: new Date() }).where("id", "=", job.id).where("status", "=", "assigning").execute();
          continue;
        } else if (planForRefusal(r.code) === "try_next") {
          // Nothing reached the printer and the job is good (a printer held by a cell, lent, claimed by another send): back to the pool.
          await db.updateTable("digifab_jobs").set({ status: "queued", connection_id: null, target_device: null, updated_at: new Date() }).where("id", "=", job.id).where("status", "=", "assigning").execute();
          continue;
        } else {
          await failJob(job.id, `pool assignment send failed: ${r.code}`);
        }
      } catch (e) {
        await failJob(job.id, `pool assignment send error: ${(e as Error).message}`);
      }
      resolved = true;
      break;
    }
    if (!resolved) {
      stillQueued++;
      if (materialBlock) await db.updateTable("digifab_jobs").set({ error: materialBlock }).where("id", "=", job.id).where("status", "=", "queued").execute();
    }
  }
  return stillQueued;
}
