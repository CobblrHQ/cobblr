import { outsideHoldFor } from "./families/printers/detectors/outside-watcher-read.js";
import { eventTransaction, keepEvent, deliverKeptEvents } from "@cobblr/platform-contract/event-outbox";
import { noticeTiming, ObservationWatch } from "./notice-timing.js";
import { lentPrinterRefusal } from "./lent-machines.js";
import { machineProblemRefusal, type StartKnowing } from "./machine-problem-gate.js";
import { bedReports, claimBedForStart, recordPrintEnded, withdrawStart, bedFoundFull, clearedSinceLastEnd } from "./bed-state.js";
import { CHECK_PRINTER_NOTE, refusalOf, refusedStart } from "./start-outcome.js";
import { autoClearWhereEnabled } from "./bed-clear-procedure.js";
import {verifyLargePrint} from "./large-format/service.js";
import { authorizeCutterStart, requireCutterStation } from "./cutter-station.js";
import { verifyCutterPlan } from "./cutter-plans.js";
// Shared job logic — building a driver from a stored connection, and
// polling a job's status. No express dependency, so both the HTTP route
// and the core-queue poll worker use the same code.

import { followsPrinter, otherPrintOn, SAY_HOW_IT_ENDED, statusFromPrinter } from "./follow-by-printer.js";
import { followOtherPrint } from "./observed-end.js";
import { interpretReport, plainDriverError, unreachablePlan, POLL_MS, BedNotClear } from "./job-truth.js";
import { persistResinStart } from "./resin-start.js";
import { enqueuePoll } from "./poll-worker.js";
import { extractPlateMetadata } from "./library/extract-metadata.js";
import { readJobFilamentSources } from "./read-job-filament-sources.js";
import { requireFilamentSourceSupport, sourceKey, sourceAcknowledgement } from "./job-filament-sources.js";
import { machineOfJob } from "./core/printing.js";
import { priceCompletedJob } from "./print-cost.js";
import { creditPendingOutput } from "./output-credit.js";
import { settleMakeForJob } from "./makes-core.js";
import { ActionRefusal, platform } from "@cobblr/platform-contract";
import { takeBatchStartPermit, type BatchStartPermit } from "./batch-start-permit.js";
import { isEdgeManagerUrl, edgeInstanceOf } from "@cobblr/platform-contract/edge-bridge-client";
import { machineHoldRefusal } from "./core/holds.js";
import type { Kysely, Selectable } from "kysely";
import type { DigifabDB } from "./db.js";
import { submitReviewedJob, ReviewRequired, InterruptedStart } from "./drivers/job-review.js";
import { verifyLaserOutput } from "./laser-layout.js";
import { authorizeLaserStart, stationTokenHash } from "./laser-station.js";
import type { JobApproval } from "./drivers/types.js";
import { resolveDriver } from "./drivers/registry.js";
import type { EdgeRelay } from "./drivers/edge-adapter.js";
import type { CommandResult, MachineDriver, RemoteDevice, SubmitResult } from "./drivers/types.js";
import { isAssignable } from "./state.js";
import { randomUUID } from "node:crypto";
import { notifyPrint, progressBucket } from "./notify.js";
// Call-time only (reprint-on-fail re-queue) — lazy/circular by design; ESM
// resolves it when the retry fires.
import { kickAssign } from "./assign-worker.js";
import { edgeChannelKey } from "@cobblr/platform-contract/edge-channel";
import { checkFamilyJobOutcome, familyMaterialRefusal, familyPreferredDriver, familyPrepareStartFile, familyPrinting, planJobMaterial, planStoppedJobMaterial, requireFamilyPrinting, familyRecordPoll, requireFamilyProcess, requireFamilyStart, type FamilyProcess, type FamilyStart } from "./core/families.js";

/** The manual camera URL set for a device (for the "Live view" link in print
 *  notifications). Null when none or no device. */
async function cameraFor(db: Kysely<DigifabDB>, connectionId: string | null, deviceId: string | null): Promise<string | null> {
  if (!connectionId || !deviceId) return null;
  const row = await db
    .selectFrom("digifab_device_settings")
    .select(["camera_url"])
    .where("connection_id", "=", connectionId)
    .where("remote_device_id", "=", deviceId)
    .executeTakeFirst();
  return row?.camera_url ?? null;
}

/** What a person calls the manager a job runs on ("Shop OctoPrint"), for the
 *  sentences a failure puts on the job. */
export async function managerName(orgId: string, connectionId: string | null): Promise<string> {
  if (!connectionId) return "the printer's manager";
  const c = await platform().devices.connections().get(orgId, connectionId).catch(() => null);
  return nameForPeople(c?.label) || "the printer's manager";
}

/** A connection's label without the account address a cloud one is named after ("Bambu (name@host)" is "Bambu"):
 *  these sentences reach messages that reach a whole workspace (#10065). */
export function nameForPeople(label: string | null | undefined): string {
  return (label ?? "").replace(/\s*\([^()]*@[^()]*\)/g, "").trim();
}

export function completedRunHours(elapsedSec: number | null, sentAt: Date | null, now = new Date()): number {
  if (elapsedSec != null && Number.isFinite(elapsedSec) && elapsedSec >= 0) return elapsedSec / 3600;
  // Managers without a runtime report use time since dispatch, never queue time.
  return sentAt ? Math.max(0, (now.getTime() - sentAt.getTime()) / 3_600_000) || 0 : 0;
}

export const TERMINAL = new Set(["completed", "failed", "cancelled"]);

/** Is a job in this status physically holding its target printer?
 *
 *  DERIVED, never an allowlist. Everything that isn't finished and isn't still
 *  waiting in the queue is on the machine: `assigning` (claimed, mid-sendJob),
 *  `awaiting-assignment` (uploaded, manager hasn't started it), `sent`,
 *  `printing`, `paused` (the part is still on the bed). A status added later
 *  counts as occupying until someone deliberately excludes it, because the two
 *  mistakes don't cost the same: a false "busy" delays a plate by one tick, a
 *  false "free" drops a second plate onto an occupied bed.
 *
 *  The assign worker used to hardcode `["sent", "printing"]`, which omitted
 *  `assigning` — the status set immediately BEFORE the awaited sendJob (a file
 *  upload, so the window is seconds wide on a real manager). Two overlapping
 *  passes (kickAssign on create, the 15s re-tick, pollJob's terminal kick) both
 *  read a mid-send printer as free and dispatched to it. `awaiting-assignment`
 *  and `paused` had the same hole. */
export function occupiesDevice(status: string): boolean {
  return !TERMINAL.has(status) && status !== "queued";
}

/** The same rule as occupiesDevice, as a LIST for SQL — a device is free only
 *  when every job pointing at it is in one of these statuses. Derived from
 *  TERMINAL rather than written out, so a status added to one and not the other
 *  cannot make the SQL and the JS predicate disagree (the exact drift that put
 *  `assigning` outside the old hardcoded `["sent","printing"]`). */
export const NOT_OCCUPYING_STATUSES: readonly string[] = ["queued", ...TERMINAL];

/**
 * Does ending this job leave something on the bed a human must clear?
 *
 * DERIVED from occupiesDevice for the same reason it is: if the job was on the
 * machine, whatever it produced (a finished plate, a failed blob, half a print
 * abandoned mid-layer) is still sitting there. The REASON it ended does not
 * change the physics — which is exactly what the first version of this rule got
 * wrong. It lived inline in pollJob, so it covered prints that finished on
 * their own and missed every other way a job can end: a user cancelling a
 * RUNNING print (the API 409s only if the job is already terminal, so cancel
 * mid-print is a supported, ordinary act) got no bed-clear row at all, and the
 * next queued plate could be dripped straight onto the abandoned one. An
 * aborted print leaves MORE debris than a completed one, so that was the worst
 * case wearing the thinnest guard.
 *
 * A job that never left the queue never touched a bed — hence occupiesDevice
 * on the PRIOR status, not merely "it has a target_device".
 */
export function needsBedClear(prev: {
  status: string;
  connection_id: string | null;
  target_device: string | null;
}): boolean {
  return occupiesDevice(prev.status) && !!prev.connection_id && !!prev.target_device;
}

/** What the fleet UI says on the device card. */
export function bedClearReason(status: string): string {
  if (status === "completed") return "print-completed";
  if (status === "cancelled") return "print-cancelled";
  return "print-failed";
}

/**
 * END A JOB. The only way a digifab job may reach a terminal status.
 *
 * F-1 ATOMIC: the status flip, the bed-clear (needs_attention) row and the
 * Make's Print step status commit TOGETHER. Otherwise an assign pass can observe the device as "no longer
 * printing" in the gap BEFORE the attention row exists and drip the next queued
 * job straight onto the uncleared bed.
 *
 * It is a shared helper rather than a transaction copied into each caller
 * because copying is how the rule got holes: the original lived inline in
 * pollJob, so it protected the one path someone was thinking about and left
 * user-cancel, connection-removal and assignment-failure writing a bare status
 * with no bed-clear row. lint:digifab-terminal-jobs keeps it that way.
 */
export async function markJobTerminal(
  db: Kysely<DigifabDB>,
  prev: { id: string; status: string; connection_id: string | null; target_device: string | null },
  status: "completed" | "failed" | "cancelled",
  extra: Record<string, unknown> = {},
  notice?: Parameters<typeof notifyPrint>[1],
  noticeEntryId: string = randomUUID(),
  event?: { orgId: string; name: string; payload: Record<string, unknown> },
): Promise<boolean> {
  const bedClear = needsBedClear(prev);
  let claimed = false;
  const write = async (trx: Kysely<DigifabDB>) => {
    // A CLAIM, not a write: only a caller that finds the job still live ends
    // it. Two polls landing together at the finish (the worker and a Refresh,
    // or two tabs) both read "printing" and both got here; each then emitted
    // print.completed and each charged the spool (#4031: 120 g for a 40 g
    // print). The loser now learns it lost and emits nothing.
    const r = await trx
      .updateTable("digifab_jobs")
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .set({ status, updated_at: new Date(), start_unknown_at: null, idle_since: null, ...extra } as any)
      .where("id", "=", prev.id)
      .where("status", "not in", [...TERMINAL])
      .executeTakeFirst();
    claimed = Number(r.numUpdatedRows ?? 0) > 0;
    if (!claimed) return;
    if (event) await keepEvent(trx, `digifab:${prev.id}`, event.name, event.payload);
    if (notice) await trx.insertInto("digifab_job_notice_outbox").values({ id: noticeEntryId, job_id: prev.id, notice: JSON.stringify({ ...notice, attempt: notice.attempt ?? noticeEntryId }) as never }).execute();
    // The Make this job prints says so in the same commit: a reader who sees
    // the job done never sees its Make's Print step still running (main went
    // red on exactly that read, 2026-10-14). settleMakeForJob still links the
    // spools afterwards; a batch's step carries no job id and settles there.
    await trx
      .updateTable("digifab_make_steps")
      .set({ status: status === "completed" ? "done" : "failed", error: status === "completed" ? null : status === "cancelled" ? "cancelled at the printer" : "the print failed", updated_at: new Date() })
      .where("job_id", "=", prev.id)
      .where("step", "=", "print")
      .execute();
    if (!bedClear) return;
    // The bed moves to Needs clearing in this same commit (bed-state.ts); an ended-print report about a bed that
    // has already moved past it is kept as history and moves nothing.
    const row = await trx.selectFrom("digifab_jobs").select(["sent_at", "created_at"]).where("id", "=", prev.id).executeTakeFirst();
    await recordPrintEnded(trx, { connectionId: prev.connection_id!, deviceId: prev.target_device! }, {
      printRef: prev.id, printKind: "job", startedAt: row?.sent_at ?? row?.created_at ?? null,
      how: status === "completed" ? "finished" : status === "cancelled" ? "cancelled" : "failed",
    });
  };
  // Callers inside an existing transaction pass it straight in — opening a
  // nested one on a second connection would sit behind the outer transaction's
  // own locks on these rows.
  if ((db as unknown as { isTransaction?: boolean }).isTransaction) await write(db);
  else {
    await db.transaction().execute(write);
    if (event) await deliverKeptEvents(event.orgId, db, [`digifab:${prev.id}`]);
  }
  return claimed;
}

/** The poll pace. The mock is fast for tests and demos; how long an
 *  unreachable manager is tolerated is unreachablePlan's call (job-truth.ts). */
/** A mock connection's pace: every 4 s, or what its URL asks for (`mock://farm?poll_ms=1000`, 250 to
 *  4000 ms), so a test that prints three plates waits seconds, not the demo's rhythm (#5443). */
export function mockPollMs(baseUrl: string | null | undefined): number {
  const m = /[?&]poll_ms=(\d+)/.exec(baseUrl ?? "");
  return Math.min(4_000, Math.max(250, m ? Number(m[1]) : 4_000));
}

export function pollTuning(conn: { type?: string | null; base_url?: string | null } | null): { intervalMs: number; fast: boolean } {
  return conn?.type === "mock" ? { intervalMs: mockPollMs(conn.base_url), fast: true } : { intervalMs: POLL_MS, fast: false };
}

/** Build a live driver from a connection ref (id OR label; decrypts creds). The
 *  connection now lives in core-devices — fetch it via the platform store; the
 *  digifab db is still needed for the installed-driver (digifab_drivers) lookup. */
export async function buildDriverById(
  db: Kysely<DigifabDB>,
  orgId: string,
  connectionRef: string,
): Promise<MachineDriver | null> {
  const conn = await platform().devices.connections().getInternal(orgId, connectionRef);
  if (!conn) return null;
  let creds: Record<string, unknown> = {};
  if (conn.credentials_enc) {
    creds = await platform().integrations.decryptCredentials(orgId, conn.credentials_enc);
  }
  return resolveDriver(
    db,
    conn.type,
    {
      baseUrl: conn.base_url,
      apiKey: (creds.apiKey as string | undefined) ?? null,
      username: (creds.username as string | undefined) ?? null,
      password: (creds.password as string | undefined) ?? null,
      extra: {
        creds,
        rememberDevices: async (devices) => {
          const current = await platform().devices.connections().get(orgId, conn.id);
          const config = { ...(current?.config ?? {}), devices: devices.map((d) => ({ serial: d.serial, name: d.name, model: d.model || null })) };
          await platform().devices.connections().update(orgId, conn.id, { config, creds: { devices } });
        },
      },
    },
    conn.id,
    buildEdgeRelay(orgId, conn.base_url, creds.edge as { driver?: unknown; config?: unknown } | undefined, creds.shared as { owner_org?: unknown } | undefined),
  );
}

/** The driver config to ship down the tunnel for an edge instance. `creds.edge`
 *  is stored FLAT by connections.ts — `{ driver, host, apiKey, … }` — so the
 *  driver's config is every field EXCEPT `driver`. (A bug shipped where this read
 *  a nested `edge.config` that's never written, so `host` was dropped and the
 *  bridge looped "prusalink driver needs host".) Tolerates a nested `{ config }`
 *  too, for forward-compat. */
function edgeDriverConfig(edge: { driver?: unknown; config?: unknown }): Record<string, unknown> {
  if (edge.config && typeof edge.config === "object") return edge.config as Record<string, unknown>;
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(edge as Record<string, unknown>)) {
    // `driver` selects the driver; `bridge` is routing metadata (which bridge
    // serves this connection) — neither is part of the driver's own config.
    if (k !== "driver" && k !== "bridge") rest[k] = v;
  }
  return rest;
}

/** The edge channel key. Multi-bridge: a workspace can run more than one bridge
 *  (separate buildings/VLANs, or LightBurn which must run on the LightBurn PC).
 *  Each named bridge gets its own channel; a connection with no bridge id routes
 *  to the workspace's DEFAULT channel — byte-identical to the single-bridge path,
 *  so existing bridges are untouched. The agent announces the same id via
 *  `?bridge=` on register/poll/respond. */
export { edgeChannelKey };

/** Per-printer Bambu LAN config — `creds.bambu_lan` is a JSON map of
 *  serial → { host, access_code } (the access code is a credential, so it lives
 *  encrypted in creds, not plaintext config). HYBRID: a Bambu connection keeps
 *  its cloud telemetry AND, for any printer with LAN config here, routes
 *  file-push + control through the on-site bridge's `bambu` (LAN) driver. */
/** Run a control, falling back to the cloud driver when the LAN/edge-bridge path
 *  failed. A flaky bridge (or a printer that's off the LAN) shouldn't block a
 *  command the cloud broker can ALSO send — the chamber light, pause/resume/stop,
 *  temps. It only falls back when LAN was the primary (`lanPrimary`); the cloud
 *  driver rejects an id it doesn't know, so a LAN-only control still surfaces its
 *  failure honestly, and the original LAN detail is preserved when cloud can't
 *  help either. `buildCloud` is lazy so the cloud driver is only built on failure.
 *
 *  Why this exists: a prefer_lan printer routed a chamber-light command through a
 *  failing edge bridge and 502'd, even though the live cloud pump could publish it
 *  (2026-07-22). "Prefer LAN" must not mean "never try the working cloud path." */
export async function runControlWithCloudFallback(opts: {
  primary: MachineDriver;
  lanPrimary: boolean;
  buildCloud: () => Promise<MachineDriver | null>;
  deviceId: string;
  id: string;
  params: Record<string, unknown>;
  onFallback?: (lanDetail: string | undefined) => void;
}): Promise<CommandResult> {
  const r = await opts.primary.runControl!(opts.deviceId, opts.id, opts.params);
  if (r.ok || !opts.lanPrimary) return r;
  const cloud = await opts.buildCloud();
  if (!cloud?.runControl || cloud === opts.primary) return r;
  // A command the printer may already have run is sent again only if running it twice is harmless (a relative move is not).
  if (r.noAnswer) {
    const def = (await Promise.resolve(cloud.listControls?.(opts.deviceId)).catch(() => undefined))?.find((c) => c.id === opts.id);
    if (def?.repeatable !== true) return { ...r, detail: `${r.detail ?? "No answer."} The command may have run: check the printer before sending it again.` };
  }
  const cr = await cloud.runControl(opts.deviceId, opts.id, opts.params);
  if (!cr.ok) return r; // cloud can't help either — keep the LAN driver's detail
  opts.onFallback?.(r.detail);
  return cr;
}

/** The cloud→edge tunnel relay closure for a `cobblr-edge://` connection: routes
 *  every edge-adapter call through the agent that dialed out (platform().edge),
 *  so the cloud never fetches a private IP (no SSRF surface). Null for a direct
 *  `http(s)://` bridge URL. Shared by every driver-build path (jobs, fleet,
 *  connection test/listDevices) so the tunnel works end to end, not just for jobs. */
export function buildEdgeRelay(
  orgId: string,
  baseUrl: string,
  edge?: { driver?: unknown; config?: unknown } | null,
  shared?: { owner_org?: unknown; owner_conn_id?: unknown; share_id?: unknown; scope?: unknown } | null,
): EdgeRelay | null {
  if (!isEdgeManagerUrl(baseUrl)) return null;
  const id = edgeInstanceOf(baseUrl) ?? "";

  // SHARED pointer (this connection was redeemed from another workspace's invite).
  // Route through the OWNER's bridge channel, assembling the request from the
  // owner's machine config SERVER-SIDE (their creds never reach this workspace),
  // and enforce the grant LIVE on every call: revoked/expired → blocked; read
  // scope → GET only, so every upload/submit/command/pause (POST) is refused.
  const ownerOrg = typeof shared?.owner_org === "string" ? shared.owner_org : null;
  const ownerConnId = typeof shared?.owner_conn_id === "string" ? shared.owner_conn_id : null;
  const shareId = typeof shared?.share_id === "string" ? shared.share_id : null;
  if (ownerOrg && ownerConnId && shareId) {
    const scope = shared?.scope === "write" ? "write" : "read";
    return async (r) => {
      const method = r.method === "POST" ? "POST" : "GET";
      if (scope === "read" && method !== "GET") {
        return { status: 403, body: { error: { code: "read_only", message: "This shared machine is read-only." } } };
      }
      const odb = (await platform().tenants.getDb(ownerOrg)) as Kysely<DigifabDB>;
      try {
        const grant = await odb
          .selectFrom("digifab_edge_shares")
          .select(["revoked_at", "expires_at"])
          .where("id", "=", shareId)
          .executeTakeFirst();
        if (!grant || grant.revoked_at || (grant.expires_at && new Date(grant.expires_at).getTime() < Date.now())) {
          return { status: 403, body: { error: { code: "revoked", message: "Access to this shared machine was revoked." } } };
        }
        const oc = await platform().devices.connections().getInternal(ownerOrg, ownerConnId);
        if (!oc?.credentials_enc) return { status: 502, body: { error: { code: "unavailable", message: "Shared machine unavailable." } } };
        const ownerCreds = (await platform().integrations.decryptCredentials(ownerOrg, oc.credentials_enc)) as { edge?: { driver?: unknown; config?: unknown } };
        const oe = ownerCreds.edge;
        const instance = id && oe && typeof oe.driver === "string" && oe.driver ? { id, driver: oe.driver, config: edgeDriverConfig(oe) } : undefined;
        const oeBridge = typeof (oe as { bridge?: unknown } | undefined)?.bridge === "string" ? ((oe as { bridge?: string }).bridge as string) : null;
        const res = await platform().edge.send(edgeChannelKey(ownerOrg, oeBridge), { path: r.path, method, body: r.body, ...(instance ? { instance } : {}), ...(r.file ? { bodyFile: r.file } : {}), ...(r.timeoutMs ? {timeoutMs:r.timeoutMs} : {}) });
        void odb.updateTable("digifab_edge_shares").set({ last_used_at: new Date() }).where("id", "=", shareId).execute().catch(() => {});
        return { status: res.status, body: res.body };
      } finally {
        await platform().tenants.releaseIdleDb(ownerOrg);
      }
    };
  }

  // OWNER's own machine: the instance segment + the machine's config (driver +
  // host + key) ride WITH the request so a dynamic-config bridge configures the
  // driver on the fly. Omitted if no config stored (a static bridge routes by path).
  const instance = id && edge && typeof edge.driver === "string" && edge.driver
    ? { id, driver: edge.driver, config: edgeDriverConfig(edge) }
    : undefined;
  // Which bridge serves this connection (null = the workspace default bridge).
  const ownBridge = typeof (edge as { bridge?: unknown } | undefined)?.bridge === "string" ? ((edge as { bridge?: string }).bridge as string) : null;
  const ownKey = edgeChannelKey(orgId, ownBridge);
  return async (r) => {
    const res = await platform().edge.send(ownKey, {
      path: r.path,
      method: r.method === "POST" ? "POST" : "GET",
      body: r.body,
      ...(instance ? { instance } : {}),
      ...(r.file ? { bodyFile: r.file } : {}), ...(r.timeoutMs ? {timeoutMs:r.timeoutMs} : {}),
    });
    return { status: res.status, body: res.body };
  };
}

/** Ask for a poll after an unanswered start. A queue that is down must not turn "nobody knows" into "the send failed": the job list asks again. */
async function pollSoon(orgId: string, jobId: string): Promise<void> {
  try { await enqueuePoll(orgId, jobId); } catch (e) { console.warn(`[digifab] poll of job ${jobId} not scheduled:`, (e as Error).message); }
}

/** Poll one job: getJobStatus → persist → emit on terminal. Returns the
 *  new status + whether it's terminal (so the worker stops re-enqueuing) +
 *  the driver-appropriate re-poll interval. */
export async function pollJob(
  db: Kysely<DigifabDB>,
  orgId: string,
  jobId: string,
): Promise<{ status: string; terminal: boolean; intervalMs: number } | null> {
  const job = await db
    .selectFrom("digifab_jobs")
    .selectAll()
    .where("id", "=", jobId)
    .executeTakeFirst();
  if (!job) return null;
  // A job Cobblr already considers finished is NEVER overwritten by the manager's
  // view. Without this guard a locally-cancelled job (driver has no cancelJob —
  // FDM Monster) was resurrected by its next poll: cancelled → printing → later a
  // spurious print.completed + filament deduction. Local terminal is final.
  if (TERMINAL.has(job.status)) {
    if (job.material_pending) await requireFamilyPrinting().drawCompleted(db, orgId, job);
    return { status: job.status, terminal: true, intervalMs: 0 };
  }
  // A print with no id of its own (a start nobody answered, a manager that named none) is followed by what its printer reads.
  const byPrinter = followsPrinter(job);
  if ((!job.remote_job_id && !byPrinter) || !job.connection_id) return null;
  const conn = await platform().devices.connections().getInternal(orgId, job.connection_id);
  const { intervalMs, fast } = pollTuning(conn ?? null);
  const driver = await buildDriverById(db, orgId, job.connection_id);
  if (!driver) return null;
  if (byPrinter && !usesBedGate(driver)) return null;

  // F-12: a single transient poll error must NOT flip a live print to a
  // permanent `failed` (which fires the failure wires + frees the printer). A
  // dropped packet is not a failed print. Only declare terminal failure after
  // POLL_ERROR_THRESHOLD consecutive errors; a successful poll resets the count.
  let status: string;
  let progress: number | null = null;
  let error: string | null = null;
  let etaSec: number | null = null;
  let elapsedSec: number | null = null;
  let idleSince: Date | null = job.idle_since ?? null;
  let otherFile: string | null = null;
  const manager = await managerName(orgId, job.connection_id);
  try {
    const st = job.remote_job_id ? await driver.getJobStatus(job.remote_job_id) : await statusFromPrinter(driver, job);
    // A start nobody answered is settled by the printer's own word only when it reads printing. Anything else is a person's to say.
    if (job.start_unknown_at && !job.remote_job_id && st.state !== "printing" && st.state !== "paused") {
      await db.updateTable("digifab_jobs").set({ last_polled_at: new Date() }).where("id", "=", jobId).execute();
      return { status: job.status, terminal: false, intervalMs };
    }
    // Another file is running where ours was: ours is no longer on the printer, and nothing the other print does is its own.
    otherFile = otherPrintOn(st, job.remote_job_id);
    if (otherFile) throw new AnotherPrint(otherFile);
    await familyRecordPoll(db, job, st.raw);
    progress = st.progress ?? null;
    etaSec = st.timeRemainingSec ?? null;
    elapsedSec = st.elapsedSec ?? null;
    // What the report means for THIS job (see job-truth.ts): an idle printer
    // is not a finished print unless the job was seen printing and got to the
    // end, and a cancel asked for from Cobblr is final only when the printer
    // confirms it.
    const truth = interpretReport({
      reported: st.state,
      progress,
      prevStatus: job.status,
      cancelRequested: job.cancel_requested_at != null,
      // "Never started" is judged from a print's own status; the printer's word about itself cannot say that.
      sentAt: byPrinter ? null : job.sent_at ?? null,
      now: new Date(),
    });
    status = truth.status;
    error = truth.note;
    if (truth.endUnknown || ("ended" in st && st.ended && !TERMINAL.has(status))) {
      idleSince ??= new Date();
      error = SAY_HOW_IT_ENDED;
    } else if (st.state !== "unknown") idleSince = null;
    if(job.cnc_setup && (status === "paused"||st.state === "unknown") && !job.cancel_requested_at) error=st.message?.trim().slice(0,300)||"Paused at the CNC controller.";
    if (status === "failed" && !error) {
      const said = st.message?.trim();
      error = said ? `${manager} reported: ${said.slice(0, 240)}` : `${manager} reported an error and didn't say which.`;
    }
  } catch (e) {
    if (e instanceof AnotherPrint) return await endJob(db, orgId, job, driver, { status: "cancelled", progress: null, etaSec: null, elapsedSec: null, error: `Another print (${e.file.slice(0, 120)}) is running on this printer, so this one is no longer on it. It is recorded as cancelled.`, intervalMs, otherFile: e.file });
    const errs = (job.poll_errors ?? 0) + 1;
    const now = new Date();
    const since = job.unreachable_since ?? now;
    const plan = unreachablePlan({ since, now, misses: errs, fast });
    error = `${plainDriverError(e, manager, "checking on the print")} ${plan.note}`.slice(0, 300);
    if (!plan.giveUp) {
      // Out of reach is not a failed print: keep the job's status, say so,
      // and ask again later, backing off while it stays out of reach.
      await db
        .updateTable("digifab_jobs")
        .set({ error, poll_errors: errs, unreachable_since: since, last_polled_at: now, updated_at: now })
        .where("id", "=", jobId)
        .execute();
      return { status: job.status, terminal: false, intervalMs: plan.nextPollMs };
    }
    status = "failed";
  }

  // Reprint-on-fail — a failed print with attempts left goes BACK to the queue
  // instead of going terminal (no failed event). The failed print very likely
  // left debris on the bed, so the retry does NOT bypass the F-1 bed-clear gate:
  // the device gets its attention row NOW, and the retry proceeds only once a
  // human clears the bed (pool jobs re-drip via the assign worker's attention
  // check; device-targeted jobs are auto-resent by the fleet `ready` route).
  // Out of attempts → fall through to the terminal path below.
  if (status === "failed") {
    const att = (job.attempts ?? 0) + 1;
    const max = job.cnc_setup ? 1 : job.max_attempts ?? 1;
    if (att < max) {
      const note = `auto-retry ${att}/${max} waiting for bed clear: ${error ?? "failed"}`.slice(0, 300);
      const base = { status: "queued", attempts: att, remote_job_id: null, remote_file_id: null, progress: 0, error: note, poll_errors: 0, unreachable_since: null, idle_since: null, last_polled_at: new Date(), updated_at: new Date() };
      // The requeue names the attempt it read (status, attempts, the printer's job id): of two polls that both saw this failure only the
      // first moves the job, so it is not reset twice and sent to a second printer.
      const requeue = db.updateTable("digifab_jobs")
        .set(job.target_pool ? { ...base, connection_id: null, target_device: null } : base)
        .where("id", "=", jobId).where("status", "=", job.status).where("attempts", "=", job.attempts ?? 0)
        .where("remote_job_id", job.remote_job_id == null ? "is" : "=", job.remote_job_id);
      const moved = Number((await requeue.executeTakeFirst()).numUpdatedRows ?? 0) > 0;
      if (!moved) {
        const now = await db.selectFrom("digifab_jobs").select("status").where("id", "=", jobId).executeTakeFirst();
        return { status: now?.status ?? "queued", terminal: true, intervalMs };
      }
      if (job.connection_id && job.target_device) {
        await recordPrintEnded(db, { connectionId: job.connection_id, deviceId: job.target_device }, { printRef: jobId, printKind: "job", startedAt: job.sent_at ?? job.created_at ?? null, how: "failed" });
      }
      if (job.target_pool) await kickAssign(orgId);
      // NOT terminal, but the send path owns any new poll chain — returning
      // terminal:true here stops THIS chain so a resend can't end up with two
      // self-re-enqueuing pollers on one job (they double manager load and race
      // the milestone notifications).
      return { status: "queued", terminal: true, intervalMs };
    }
  }

  return endJob(db, orgId, job, driver, { status, progress, etaSec, elapsedSec, error, intervalMs, idleSince });
}

/** The printer reports a file that is not this job's. */
class AnotherPrint extends Error { constructor(readonly file: string) { super("another print is running"); } }

export interface JobVerdict {
  status: string;
  progress: number | null;
  etaSec: number | null;
  elapsedSec: number | null;
  error: string | null;
  intervalMs: number;
  idleSince?: Date | null;
  /** Another print is running on this printer now (its file): this job ends without touching the bed, and that print takes it. */
  otherFile?: string | null;
  /** A person said how it ended. The removal switch never runs on their word: they are standing at the printer. */
  saidByPerson?: boolean;
}

const jobObservations = new ObservationWatch();

/** Write what was learnt about a job, and when that ends it do everything an end owes: the bed, the material, the price, the Make,
 *  the build, the messages. A poll, a print found gone, and a person's answer to "how did it end" all come here. */
export async function endJob(db: Kysely<DigifabDB>, orgId: string, job: Selectable<DigifabDB["digifab_jobs"]>, driver: MachineDriver, v: JobVerdict): Promise<{ status: string; terminal: boolean; intervalMs: number }> {
  const { status, progress, etaSec, elapsedSec, error, intervalMs, otherFile } = v;
  const jobId = job.id;
  const terminal = TERMINAL.has(status);
  const observedAt = new Date();
  const lastHeard = job.unreachable_since ? job.sent_at ?? job.created_at ?? null : job.last_polled_at ?? job.sent_at ?? null;
  const observed = jobObservations.observe(`${orgId}:${job.id}`, lastHeard, observedAt, 120_000, !terminal);
  const timing = v.saidByPerson ? noticeTiming(true, lastHeard, observedAt) : job.unreachable_since ? noticeTiming(false, lastHeard, observedAt) : observed;
  const linkedMachineId = status === "completed" ? await machineOfJob(db, job) : job.linked_machine_id;
  // A print that stops reports no progress on its last poll; it keeps how far it
  // got, which is the share of a recipe it used up (#8758).
  const fields = { ...(status === "completed" ? { linked_machine_id: linkedMachineId } : {}), progress: progress ?? (terminal && status !== "completed" ? (job.progress ?? null) : null), error, eta_sec: etaSec != null ? Math.round(etaSec) : null, poll_errors: 0, unreachable_since: null, last_polled_at: new Date(), ...(terminal ? {} : { idle_since: v.idleSince ?? null, start_unknown_at: null }) };
  const cutterJob = terminal && (!!await db.selectFrom("digifab_large_prints").select("job_id").where("job_id", "=", jobId).executeTakeFirst() || !!await db.selectFrom("digifab_cutter_plans").select("id").where("job_id", "=", jobId).executeTakeFirst());
  // A print that stopped draws only what its printer's firmware counted it used (no slicer
  // grams for a print that did not finish): a plan only when the printer counted.
  const materialPlan = !cutterJob && driver.printProcess !== "resin"
    ? (status === "completed" ? await planJobMaterial(db, orgId, job) : terminal ? await planStoppedJobMaterial(db, orgId, job).catch(() => null) : null)
    : null;
  const noticeEntryId = randomUUID();
  const terminalNotice: Parameters<typeof notifyPrint>[1] = {
    kind: status === "completed" ? "completed" : "failed", stopped: status === "cancelled", timing,
    jobId, fileRef: job.file_ref, device: job.target_device, progress, elapsedSec, connectionId: job.connection_id,
    attempt: noticeEntryId,
    gramsUsed: job.material_grams != null ? Number(job.material_grams) : null,
    error: status === "cancelled" ? error ?? "cancelled at the printer" : error,
  };
  if (terminal) {
    // Status flip + bed-clear row, one transaction — see markJobTerminal. A
    // concurrent poll that already ended the job wins; this one emits nothing,
    // so a finish is announced, and a spool charged, exactly once.
    // With another print on the bed, the bed is that print's: this job ends as one that holds none, and the bed follows the printer.
    const claimed = await markJobTerminal(db, (otherFile ? { ...job, status: "queued" } : job) as never, status as "completed" | "failed" | "cancelled", { ...fields, ...(materialPlan ? { material_plan: JSON.stringify(materialPlan), material_pending: materialPlan.draws.length > 0, material_drawn: JSON.stringify([]) } : {}) }, terminalNotice, noticeEntryId, status === "cancelled" ? undefined : { orgId, name: status === "completed" ? "digifab.print.completed" : "digifab.print.failed", payload: { orgId, jobId, connectionId: job.connection_id, linkedMachineId, linkedTaskId: job.linked_task_id, ...(status === "completed" ? { hours: completedRunHours(elapsedSec, job.sent_at) } : {}) } });
    if (!claimed) {
      const now = await db.selectFrom("digifab_jobs").select("status").where("id", "=", jobId).executeTakeFirst();
      return { status: now?.status ?? status, terminal: true, intervalMs };
    }
    // Where the printer's removal switch is on, "clear this bed" runs on its own; where it is off this reads one row and stops.
    if (otherFile && job.connection_id && job.target_device) await followOtherPrint(db, { connectionId: job.connection_id, deviceId: job.target_device }, otherFile);
    else if (!v.saidByPerson && job.connection_id && job.target_device) void autoClearWhereEnabled(db, { connectionId: job.connection_id, deviceId: job.target_device }, () => buildDriverById(db, orgId, job.connection_id!));
  } else {
    const updated=await db
      .updateTable("digifab_jobs")
      .set({ status, ...fields, updated_at: new Date() })
      .where("id", "=", jobId)
      .where("status", "not in", [...TERMINAL])
      // A late reading of a print the job has since left (requeued for another attempt, its printer id cleared) is not this job's.
      .where("remote_job_id", job.remote_job_id == null ? "is" : "=", job.remote_job_id)
      .executeTakeFirst();
    if(Number(updated.numUpdatedRows??0)===0){
      const current=await db.selectFrom("digifab_jobs").select("status").where("id","=",jobId).executeTakeFirst();
      return {status:current?.status??status,terminal:TERMINAL.has(current?.status??status),intervalMs:0};
    }
  }

  // ── Print-lifecycle notifications (the "post updates to Discord" flow) ──
  // A 25/50/75% milestone fires once as it's crossed (the stored progress is the
  // "last seen", so the next poll in the same bucket won't re-notify).
  const gramsUsed = job.material_grams != null ? Number(job.material_grams) : null;
  if (!terminal && status === "printing") {
    const newB = progressBucket(progress);
    if (newB > progressBucket(job.progress != null ? Number(job.progress) : null) && newB >= 1 && newB <= 3) {
      const cam = await cameraFor(db, job.connection_id, job.target_device);
      void notifyPrint(orgId, { kind: "progress", timing, jobId, fileRef: job.file_ref, device: job.target_device, cameraUrl: cam, progress, etaSec, elapsedSec, gramsUsed });
    }
  }

  if (terminal) {
    if (materialPlan?.unfed.length) console.log(`[digifab] job ${jobId}: unloaded slots ${materialPlan.unfed.map(u => `${u.slot} (${u.grams} g)`).join(", ")}; no spool charged for those slots`);
    // (F-1 bed-clear `needs_attention` was already written atomically with the
    // status flip above — see the transaction — so an assign pass can never see
    // the freed bed without the attention row.)
    // The marquee reactivity hook: a default wire can carry
    // print.completed → projects:set-dep-satisfied / mark task done /
    // bump stock, with neither module importing the other.
    if (materialPlan?.draws.length) {
      try { await requireFamilyPrinting().drawCompleted(db, orgId, job); }
      catch (error) { platform().health.notePassFailure("digifab.material-recovery", orgId, error); }
    }
    // Priced from the plan committed with the completion (which spool gave
    // which grams), so a stock change still waiting on recovery never leaves
    // the print unpriced.
    if (materialPlan) {
      await priceCompletedJob(db, orgId, jobId, completedRunHours(elapsedSec, job.sent_at)).catch((err: unknown) =>
        console.error(`[digifab] job ${jobId}: pricing the print failed: ${(err as Error).message}`),
      );
    }
    // A driver-reported `cancelled` (someone stopped it at the printer) is NOT a
    // failure — firing print.failed for it ran failure wires + posted "❌ Print
    // failed" for a deliberate stop. Cancelled emits nothing; completed/failed
    // emit their events as before.
    // The Make this job printed catches up: its Print step's state and the
    // spools it drew from.
    await settleMakeForJob(db, orgId, jobId, status as "completed" | "failed" | "cancelled");
    // A failed print is scrap: nothing it made counts, and its build is
    // reversed. A cancel made nothing and is not scrap; its commit is undone.
    // A completion is judged at the bed-clear verdict; one with no bed to clear
    // (no device on the job) has no verdict coming, so it counts as made now.
    if (status === "failed" && !cutterJob) {
      await recordJobOutcome(db, orgId, jobId, "scrap", "print-failed");
    } else if (status === "cancelled") {
      await reverseBuildIfCommitted(db, orgId, jobId, "print cancelled");
    } else if (!cutterJob && !needsBedClear(job as never)) {
      await recordJobOutcome(db, orgId, jobId, "good", "auto");
    }
    // Discord/in-app update on the terminal outcome.
    const cam = status === "completed" ? await cameraFor(db, job.connection_id, job.target_device) : null;
    await notifyPrint(orgId, {
      kind: status === "completed" ? "completed" : "failed",
      timing, stopped: status === "cancelled", attempt: terminalNotice.attempt, connectionId: job.connection_id,
      jobId,
      fileRef: job.file_ref,
      device: job.target_device,
      cameraUrl: cam,
      progress,
      elapsedSec,
      gramsUsed,
      error: status === "cancelled" ? (error ?? "cancelled at the printer") : error,
    }).then(async () => {
      await db.updateTable("digifab_job_notice_outbox").set({ delivered_at: new Date() }).where("id", "=", noticeEntryId).execute();
    }).catch((error: unknown) => {
      platform().health.notePassFailure("digifab.pending-job-notices", orgId, error);
    });
    // A freed printer should immediately pull the next queued pool job, rather
    // than wait for the worker's next re-tick. Dynamic import avoids a static
    // cycle (assign-worker imports this file).
    void import("./assign-worker.js").then((m) => m.kickAssign(orgId)).catch(() => {});
  }
  return { status, terminal, intervalMs };
}

/** Queue commits the materials. When a just-placed job (status "sent") produces
 *  a build (BoM) and hasn't been consumed yet, fire `digifab.job.build_committed`
 *  ONCE — a seeded builds wire deducts the components from inventory. The output
 *  part is NOT credited here: parts count as made when the plate is judged good
 *  (recordJobOutcome), so a print that fails never adds stock (#4050). The
 *  build_consumed_at guard (set atomically here) makes a re-send / recut
 *  idempotent. Best-effort: a failure never blocks the send. */
async function commitBuildIfLinked(
  db: Kysely<DigifabDB>,
  orgId: string,
  jobId: string,
  job: { linked_build_id: string | null; build_consumed_at: Date | null; build_qty: number | null },
  status: string,
): Promise<void> {
  if (status !== "sent" || !job.linked_build_id || job.build_consumed_at) return;
  // A dangling build id (deleted since job creation, or the builds module is
  // off) must not be SILENTLY stamped consumed — the wire would no-op and the
  // job would forever claim it drew inventory it never touched. Surface it on
  // the job instead and leave build_consumed_at null.
  const build = await platform().entities.lookup(orgId, "builds:build", job.linked_build_id).catch(() => null);
  if (!build) {
    await db
      .updateTable("digifab_jobs")
      .set({ error: "linked build not found: no inventory was consumed", updated_at: new Date() })
      .where("id", "=", jobId)
      .execute();
    return;
  }
  const measuredParts = await measuredSpools(db, orgId, jobId);
  await eventTransaction(orgId, db, async trx => {
    const res = await trx
    .updateTable("digifab_jobs")
    .set({ build_consumed_at: new Date(), build_output_deferred: true })
    .where("id", "=", jobId)
    .where("build_consumed_at", "is", null)
    .executeTakeFirst();
    if (Number(res.numUpdatedRows ?? 0n) === 0) return;
  await keepEvent(trx, `digifab:${jobId}`, "digifab.job.build_committed", {
    orgId,
    jobId,
    buildId: job.linked_build_id,
    qty: job.build_qty != null ? Number(job.build_qty) : 1,
    // A spool the print measures is charged by the print, once, at completion;
    // the recipe's line for the same spool is satisfied by it (#8757).
    measuredParts: measuredParts,
    // builds:build-one consumes the components and leaves the output for
    // digifab.job.build_output, fired by the good verdict.
    outputOnGood: true,
  });
  });
}

/** The spools a print draws by what it measures (the picked spool, or the
 *  spools loaded on its printer when the file says its grams). Before #8757 the
 *  recipe charged its spool at send and the print charged the same spool again
 *  at completion: 50 g printed, 100 g gone. */
async function measuredSpools(db: Kysely<DigifabDB>, orgId: string, jobId: string): Promise<string[]> {
  const job = await db
    .selectFrom("digifab_jobs")
    .select(["id", "file_ref", "material_part_id", "material_grams", "material_grams_by_tool", "filament_source_spools", "linked_machine_id", "connection_id", "target_device"])
    .where("id", "=", jobId)
    .executeTakeFirst();
  if (!job) return [];
  // A workspace that cannot plan a print's material measures nothing here, so the recipe stays the charge.
  const plan = await planJobMaterial(db, orgId, job).catch(() => ({ draws: [] as Array<{ part_id: string }> }));
  return [...new Set(plan.draws.map((d) => d.part_id))];
}

/** The reversal twin of commitBuildIfLinked. A job whose build was committed at
 *  send but that then failed / was cancelled / was scrapped at the bed-clear
 *  verdict never produced its output — emit `digifab.job.build_reversed` ONCE
 *  (a seeded builds wire puts the components back and removes the output credit).
 *  Same null→now atomic flip (`build_reversed_at`) so cancel + scrap + fail can
 *  all call this and only the first reverses. Exported for the cancel route and
 *  the bed-clear verdict route. */
export async function reverseBuildIfCommitted(
  db: Kysely<DigifabDB>,
  orgId: string,
  jobId: string,
  reason: string,
): Promise<boolean> {
  const job = await db
    .selectFrom("digifab_jobs")
    .select(["linked_build_id", "build_qty", "build_consumed_at", "build_reversed_at", "build_output_deferred", "build_output_at", "status", "progress"])
    .where("id", "=", jobId)
    .executeTakeFirst();
  if (!job?.linked_build_id || !job.build_consumed_at || job.build_reversed_at) return false;
  return eventTransaction(orgId, db, trx => keepBuildReversal(trx, orgId, jobId, reason, job));
}

async function keepBuildReversal(trx: Kysely<DigifabDB>, orgId: string, jobId: string, reason: string, job: Pick<Selectable<DigifabDB["digifab_jobs"]>, "linked_build_id" | "build_qty" | "build_consumed_at" | "build_reversed_at" | "build_output_deferred" | "build_output_at" | "status" | "progress">): Promise<boolean> {
    const res = await trx
    .updateTable("digifab_jobs")
    .set({ build_reversed_at: new Date() })
    .where("id", "=", jobId)
    .where("build_reversed_at", "is", null)
    .executeTakeFirst();
    if (Number(res.numUpdatedRows ?? 0n) === 0) return false;
    await keepEvent(trx, `digifab:${jobId}`, "digifab.job.build_reversed", {
    orgId,
    jobId,
    buildId: job.linked_build_id,
    qty: job.build_qty != null ? Number(job.build_qty) : 1,
    reason,
    // Take back an output credit only when one was given: at send on a job
    // committed before #4050, or by a good verdict. A deferred output that was
    // never credited has nothing to take back.
    outputCredited: !job.build_output_deferred || !!job.build_output_at,
    // What the machine never reached: a finished print reached all of it, a
    // stopped one its progress, one that never started none. Only that share
    // of what the recipe used goes back, besides lines marked to come back:
    // melted filament never returns to a spool (#8758).
    unprintedShare: job.status === "completed" ? 0 : 1 - Math.min(1, Math.max(0, Number(job.progress ?? 0) || 0)),
  });
    return true;
}

export type JobOutcome = "good" | "scrap";
export type JobOutcomeSource = "bed-clear" | "print-failed" | "auto";
export type JobOutcomeRecorded = { recorded: true; outcome: JobOutcome; goodQty: number; scrapQty: number } | { recorded: false };

/**
 * THE ONE PLACE A JOB'S OUTCOME IS WRITTEN: how many came off the plate good
 * and how many were scrap. Parts count as made here and nowhere else (#4050):
 * a good count credits the build's output (digifab.job.build_output → the
 * seeded builds:credit-output wire); a whole-plate scrap reverses the build;
 * a partial scrap leaves the components consumed, because they were used and
 * lost. Written once (outcome_at null→now), so a second verdict never counts
 * twice. Emits digifab.job.outcome for every judged job, build or not, which
 * is what a work order's yield reads.
 *
 * `counts` are in builds (the job's build_qty unit). Without them the verdict
 * covers the whole plate.
 */
export async function recordJobOutcome(
  db: Kysely<DigifabDB>,
  orgId: string,
  jobId: string,
  outcome: JobOutcome,
  source: JobOutcomeSource,
  counts?: { good: number; scrap: number },
): Promise<JobOutcomeRecorded> {
  const job = await db
    .selectFrom("digifab_jobs")
    .select(["id", "run_id", "linked_build_id", "build_qty", "build_consumed_at", "build_reversed_at", "build_output_deferred", "outcome_at", "resin_print", "embroidery_run", "linked_task_id", "linked_machine_id", "build_output_at", "status", "progress"])
    .where("id", "=", jobId)
    .executeTakeFirst();
  if (!job) return { recorded: false };
  if (job.embroidery_run) await checkFamilyJobOutcome("embroidery", db, jobId, outcome);
  const whole = Math.max(1, Number(job.build_qty ?? 1) || 1);
  const clean = (n: number) => Math.max(0, Math.floor(Number(n) || 0));
  const good = counts ? clean(counts.good) : outcome === "good" ? whole : 0;
  const scrap = counts ? clean(counts.scrap) : outcome === "good" ? 0 : whole;
  const settled: JobOutcome = good > 0 ? "good" : "scrap";
  if (job.resin_print) await requireFamilyProcess("resin").settle(db, orgId, jobId, settled, null);
  const large = await db.selectFrom("digifab_large_prints").select("consumed_at").where("job_id", "=", jobId).executeTakeFirst();
  if (large && !large.consumed_at) throw new ReviewRequired("Record roll and ink use at this printer before clearing the job.");
  // Already judged: its good output may still be waiting for its credit (a
  // failed wire, a restart); ask again, which builds applies once per job.
  if (job.outcome_at) { await creditPendingOutput(db, orgId, jobId); return { recorded: false }; }

  const claimed = await platform().activity.transaction(orgId, db, async trx => {
    const claim = await trx
    .updateTable("digifab_jobs")
    .set({
      outcome: settled,
      outcome_good_qty: good,
      outcome_scrap_qty: scrap,
      outcome_at: new Date(),
      outcome_source: source,
      updated_at: new Date(),
    })
    .where("id", "=", jobId)
    .where("outcome_at", "is", null)
    .executeTakeFirst();
    if (Number(claim.numUpdatedRows ?? 0n) === 0) return false;
    if (good === 0 && job.linked_build_id && job.build_consumed_at && !job.build_reversed_at) {
      await keepBuildReversal(trx, orgId, jobId, source === "print-failed" ? "print failed" : "print scrapped", job);
    }
  await keepEvent(trx, `digifab:${jobId}`, "digifab.job.outcome", {
    orgId,
    jobId,
    runId: job.run_id,
    buildId: job.linked_build_id,
    outcome: settled,
    goodQty: good,
    scrapQty: scrap,
    source,
  });
    if (source === "bed-clear") {
      await keepEvent(trx, `digifab:${jobId}`, settled === "good" ? "digifab.print.confirmed" : "digifab.print.reversed", {
        orgId, jobId, linkedMachineId: job.linked_machine_id,
        ...(settled === "good" ? { linkedTaskId: job.linked_task_id } : { prints: -1 }),
      });
    }
    return true;
  });
  if (!claimed) return { recorded: false };

  const committed = !!job.linked_build_id && !!job.build_consumed_at && !job.build_reversed_at;
  // The output is stamped credited only when builds confirms it (output-credit.ts).
  if (committed && job.build_output_deferred && good > 0) await creditPendingOutput(db, orgId, jobId);
  await deliverKeptEvents(orgId, db, [`digifab:${jobId}`]);

  return { recorded: true, outcome: settled, goodQty: good, scrapQty: scrap };
}

export type SendJobResult =
  | { ok: true; status: string; remoteJobId: string | null; placement: SubmitResult; uploadedBytes: number; shouldPoll: boolean; filament_sources?: import("@cobblr/platform-contract/filament-sources").FilamentSource[]; filament_source_note?: string; filament_source_warnings?: string[] }
  | { ok: false; code: "not_found" | "already_sent" | "already_sending" | "already_terminal" | "no_connection" | "unknown_device" | "file_missing" | "review_required" | "batch_approval_required" }
  /** The manager refused or could not be reached: the job is failed with this
   *  sentence on it, and the sentence is what the person sees. */
  | { ok: false; code: "send_failed" | "material_not_ready" | "start_unknown"; message: string; shouldPoll?: boolean }
  /** The printer is lent out (record-loans.md): nothing was sent, the job is
   *  untouched, and the sentence says to whom. */
  | { ok: false; code: "printer_lent" | "machine_held" | "machine_problem"; message: string }
  /** The printer's bed is not Clear (bed-state.ts): nothing was sent and the job is untouched. */
  | { ok: false; code: "bed_not_clear"; message: string };

/** Does a print on this driver go on a printer's bed, so the bed's start gate (bed-state.ts) governs it? Lasers, cutters,
 *  CNC, resin and large-format machines keep their own station review and verdict. */
export function usesBedGate(driver: MachineDriver, extra: { reviewRequired?: boolean; cnc?: boolean; cutter?: boolean } = {}): boolean {
  return !extra.reviewRequired && !extra.cnc && !extra.cutter && !driver.laserBackend && !["resin", "large-format"].includes(driver.printProcess ?? "");
}

/** Claim a job for ONE send, in a single conditional UPDATE: the job still
 *  unsent, in one of `statuses`, and not already claimed. Two sends of one job
 *  at once (a double tap, a retry, an assistant and a person, two tabs) both
 *  pass a read-then-check; only one wins this. Returns the claim's token, or
 *  null when another send holds the job. Only the winner talks to the printer. */
export async function claimSend(db: Kysely<DigifabDB>, jobId: string, statuses: readonly string[]): Promise<string | null> {
  const token = randomUUID();
  const r = await db
    .updateTable("digifab_jobs")
    .set({ send_token: token, send_claimed_at: new Date() })
    .where("id", "=", jobId)
    .where("remote_job_id", "is", null)
    .where("status", "in", [...statuses])
    .where("send_token", "is", null)
    .executeTakeFirst();
  return Number(r.numUpdatedRows ?? 0n) > 0 ? token : null;
}

/** Give a claim back when the send stops before the printer was asked anything. */
async function releaseSend(db: Kysely<DigifabDB>, jobId: string, token: string): Promise<void> {
  await db.updateTable("digifab_jobs").set({ send_token: null, send_claimed_at: null }).where("id", "=", jobId).where("send_token", "=", token).execute();
}

const SENDABLE = ["queued", "assigning", "sent", "awaiting-assignment", "printing", "paused"] as const;

async function refuseDrawingStop(orgId: string, job: { id: string; linked_build_id: string | null }): Promise<void> {
  const refs = [{ kind: "digifab:job", id: job.id }, ...(job.linked_build_id ? [{ kind: "builds:build", id: job.linked_build_id }] : [])];
  const stops = await platform().blocks.on(orgId, { act: "start", refs });
  if (stops.length) throw new ActionRefusal(stops.map((s) => s.sentence).join(" "));
}

/** Upload + place a job on its connection's farm. Pure (no express, no poll
 *  enqueue) so the send ROUTE and the assignment WORKER share it — the caller
 *  enqueues the poll when `shouldPoll`. Mirrors the original /jobs/:id/send body.
 *  The job must already carry a connection (an unassigned pool job is assigned
 *  first, then sent). */
export async function sendJob(
  db: Kysely<DigifabDB>,
  orgId: string,
  jobId: string,
  approval?: JobApproval,
  batchPermit?: BatchStartPermit,
  knowing?: StartKnowing,
  beforeSubmit?: () => Promise<void>,
): Promise<SendJobResult> {
  const job = await db.selectFrom("digifab_jobs").selectAll().where("id", "=", jobId).executeTakeFirst();
  if (!job) return { ok: false, code: "not_found" };
  if (job.make_ordinal && !takeBatchStartPermit(batchPermit, job.id)) return { ok: false, code: "batch_approval_required" };
  if (job.embroidery_run) return { ok: false, code: "review_required" };
  if (job.remote_job_id) return { ok: false, code: "already_sent" };
  // A finished/cancelled job can't be quietly re-sent (a cancelled-before-send or
  // assign-failed job has no remote_job_id, so the guard above alone let a
  // terminal job flip straight back to `sent`). Retry is an explicit endpoint.
  if (TERMINAL.has(job.status)) return { ok: false, code: "already_terminal" };
  if (!job.connection_id) return { ok: false, code: "no_connection" };
  await refuseDrawingStop(orgId, job);
  // A printer lent out is away; the job stays as it is for when it is back.
  const lent = await lentPrinterRefusal(db, orgId, job);
  if (lent) return { ok: false, code: "printer_lent", message: lent };
  // A machine a cell's job holds takes no other work (core/holds.ts).
  const held = await machineHoldRefusal(db, job.connection_id, job.target_device);
  if (held) return { ok: false, code: "machine_held", message: held };
  // From here on this send owns the job, or it stops: nothing below this line
  // runs twice for one job at the same time.
  const token = await claimSend(db, jobId, SENDABLE);
  if (!token) return { ok: false, code: "already_sending" };
  let r: SendJobResult = { ok: false, code: "already_sending" };
  try {
    Object.assign(job, await db.selectFrom("digifab_jobs").select(["filament_sources", "filament_sources_acknowledged", "filament_sources_acknowledged_for"]).where("id", "=", jobId).executeTakeFirst());
    const driver = await buildDriverById(db, orgId, job.connection_id);
    if (await driver?.jobReviewRequired?.()) {
      const run = await platform().exclusive.run(`laser-start:${orgId}:${job.connection_id}:${job.target_device}`, async () => { r = await sendClaimed(db, orgId, jobId, job, token, approval, beforeSubmit, { ...knowing }); });
      if (!run.ran) r = { ok: false, code: "already_sending" };
    } else r = await sendClaimed(db, orgId, jobId, job, token, approval, beforeSubmit, { ...knowing });
    return r;
  } catch (error) {
    const message = plainDriverError(error, await managerName(orgId, job.connection_id), "preparing the job").slice(0, 300);
    await db.updateTable("digifab_jobs").set({ error: message, updated_at: new Date() }).where("id", "=", jobId).execute();
    return { ok: false, code: "send_failed", message };
  } finally {
    await releaseSend(db, jobId, token);
  }
}

async function sendClaimed(
  db: Kysely<DigifabDB>,
  orgId: string,
  jobId: string,
  job: Selectable<DigifabDB["digifab_jobs"]>,
  token: string,
  approval?: JobApproval,
  beforeSubmit?: () => Promise<void>,
  knowing: StartKnowing = {},
): Promise<SendJobResult> {
  const connectionId = job.connection_id!;
  const driver = await buildDriverById(db, orgId, connectionId);
  if (!driver) return { ok: false, code: "no_connection" };

  // A job linked to a machine (and not otherwise targeted) routes to that
  // machine's mapped device.
  let deviceId = job.target_device;
  if (!deviceId && !job.target_tag && job.linked_machine_id) {
    const link = await db
      .selectFrom("digifab_device_links")
      .select(["remote_device_id"])
      .where("connection_id", "=", connectionId)
      .where("machine_id", "=", job.linked_machine_id)
      .executeTakeFirst();
    if (link) deviceId = link.remote_device_id;
  }

  // F-6/F-7 — resolve and validate the target against THIS connection's real
  // printer list, on our side, before we upload or submit. A remote device id
  // is only unique within its manager, and not every driver honours the `tag`
  // param (FDM Monster's classic submit ignores it) — so doing it here makes
  // every driver behave identically and stops a stale/cross-connection id from
  // silently landing a print on the wrong machine. listDevices is read-only;
  // if it can't be reached we fall through (submitJob will surface its own
  // error) rather than block a send on a transient list hiccup.
  if (deviceId || job.target_tag) {
    let devices: RemoteDevice[] = [];
    try {
      devices = await driver.listDevices();
    } catch {
      devices = [];
    }
    if (devices.length > 0) {
      if (deviceId && !devices.some((d) => d.id === deviceId)) {
        // F-7: an explicit target that this connection doesn't have — refuse
        // rather than blind-submit a print to whatever id the manager maps it to.
        return { ok: false, code: "unknown_device" };
      }
      if (!deviceId && job.target_tag) {
        // F-6: resolve the tag to a concrete printer ourselves. Prefer an
        // enabled, assignable (idle) one; else any tagged printer (the manager
        // queues it). No match → leave deviceId null so the submit routes/awaits
        // visibly instead of dropping the tag on the floor.
        const tag = job.target_tag;
        const tagged = devices.filter((d) => (d.tags ?? []).includes(tag));
        // A printer whose bed has a print on it, or one waiting to be cleared, is not the one to pick while another can take it.
        const beds = await bedReports(db).catch(() => new Map<string, { state: string }>());
        const bedFree = (d: RemoteDevice) => (beds.get(`${connectionId}:${d.id}`)?.state ?? "clear") === "clear";
        const pick = tagged.find((d) => d.enabled && isAssignable(d.state ?? "") && bedFree(d)) ?? tagged.find((d) => bedFree(d)) ?? tagged.find((d) => d.enabled && isAssignable(d.state ?? "")) ?? tagged[0];
        if (pick) deviceId = pick.id;
      }
    }
  }

  const chosenTarget = { ...job, target_device: deviceId };
  const initialProblem = await machineProblemRefusal(db, orgId, chosenTarget, "prepared this job", knowing);
  if (initialProblem) return { ok: false, code: "machine_problem", message: initialProblem };
  const recheckProblem = async () => {
    const current = await db.selectFrom("digifab_jobs").selectAll().where("id", "=", jobId).executeTakeFirst();
    if (!current) throw new ReviewRequired("This job is no longer available to start.");
    const refusal = await machineProblemRefusal(db, orgId, { ...chosenTarget, linked_build_id: current.linked_build_id }, "started this job", knowing);
    if (refusal) throw new ReviewRequired(refusal);
  };

  // Real bytes when the job references a stored file (via the platform seam —
  // no core-files import); else the placeholder path where file_ref is a routing
  // string. uploadName drives the farm-side filename (+ the mock's routing).
  let fileBytes = new Uint8Array();
  let uploadName = job.file_ref;
  if (job.file_id) {
    const f = await platform().files.read(orgId, job.file_id);
    if (!f) {
      // The stored file was deleted since the job was created. Refuse rather
      // than silently upload a ZERO-BYTE gcode to a real farm.
      await db
        .updateTable("digifab_jobs")
        .set({ error: "the job's stored file no longer exists, re-create the job with a file", updated_at: new Date() })
        .where("id", "=", jobId)
        .execute();
      return { ok: false, code: "file_missing" };
    }
    // A view, not a copy: a print file runs to hundreds of MB.
    fileBytes = new Uint8Array(f.bytes.buffer as ArrayBuffer, f.bytes.byteOffset, f.bytes.byteLength);
    uploadName = f.filename;
  }

  if (driver.filamentSourceKind !== "bambu" && !job.resin_print && driver.printProcess !== "resin" && !driver.laserBackend && !job.laser_layout) {
    const refusal = await checkJobMaterial(db, orgId, job, deviceId, uploadName, fileBytes);
    if (refusal) return { ok: false, code: "material_not_ready", message: refusal };
  }

  // HYBRID Bambu LAN: the cloud can't accept an arbitrary file, but the on-site
  // bridge can push it over the printer's LAN. If this Bambu printer has LAN
  // configured, route the upload + submit through the bridge's `bambu` driver
  // (cloud `driver` is still used above for listDevices/validation).
  let sendDriver = driver;
  if (deviceId) {
    const lan = await familyPreferredDriver(orgId, connectionId, deviceId);
    if (lan) sendDriver = lan;
  }

  const sourceView = await readJobFilamentSources(db, orgId, { ...job, target_device: deviceId }, driver, uploadName, fileBytes);
  const sourceFingerprint = sourceView ? sourceAcknowledgement(sourceView) : null;
  if (sourceView?.problem) return { ok: false, code: "material_not_ready", message: sourceView.problem };
  if (sourceView) {
    try { await requireFilamentSourceSupport(sendDriver, sourceView.sources); }
    catch (error) { return { ok: false, code: "material_not_ready", message: error instanceof Error ? error.message : "This bridge cannot choose AMS trays." }; }
    const spools = sourceView.sources.map(source => {
      const option = sourceView.options.find(option => sourceKey(option.choice) === sourceKey(source));
      return { filament: source.filament, slot: option?.slot ?? null, part_id: option?.spool?.id ?? null };
    });
    const metadata = extractPlateMetadata(uploadName, Buffer.from(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength));
    await db.updateTable("digifab_jobs").set({ filament_sources: JSON.stringify(sourceView.sources), filament_source_spools: JSON.stringify(spools), ...(metadata.filament_g != null ? { material_grams: String(metadata.filament_g) } : {}), ...(metadata.filament_g_by_tool ? { material_grams_by_tool: JSON.stringify(metadata.filament_g_by_tool) } : {}), updated_at: new Date() }).where("id", "=", jobId).execute();
  }

  // A family may set something in the file before it goes (a Bambu printer's purge); what it set is kept on the job.
  let startPurge: Record<string, unknown> | null = null;
  if (deviceId && connectionId && fileBytes.byteLength > 0) {
    const prepared = await familyPrepareStartFile({ db, orgId, connectionId, deviceId, jobId, filename: uploadName, bytes: fileBytes }).catch((e) => { console.warn(`[digifab] job ${jobId}: start file not prepared:`, (e as Error).message); return null; });
    if (prepared) { fileBytes = new Uint8Array(prepared.bytes); startPurge = prepared.record; }
  }

  // A manager that refuses, times out or cannot be reached ends the send
  // here with a sentence on the job. It used to throw out through the route
  // as a raw 500 carrying the manager's URL and JSON body, and the job itself
  // stayed queued with nothing on it saying anything had gone wrong.
  let up: Awaited<ReturnType<MachineDriver["uploadFile"]>>;
  let sub: SubmitResult;
  let doing = "uploading the file";
  let cutter = false;
  let cnc = false;
  let familyStart: FamilyStart | null = null;
  let familyProcess: FamilyProcess | null = null;
  let resinAccepted = false;
  let largeMayHaveStarted = false;
  let resinChecks = 0;
  let gatedDevice: string | null = null;
  try {
    doing = "preparing and starting the job";
    const reviewRequired = await sendDriver.jobReviewRequired?.();
    const kind = reviewRequired ? await sendDriver.jobReviewKind?.() : undefined;
    const plannedCut = await db.selectFrom("digifab_cutter_plans").select("id").where("job_id", "=", jobId).executeTakeFirst();
    if (plannedCut && kind !== "cutter") throw new ReviewRequired("This prepared cut needs its original cutter driver. Restore that connection before Start.");
    const plannedPrint = await db.selectFrom("digifab_large_prints").select("job_id").where("job_id", "=", jobId).executeTakeFirst();
    if (!!plannedPrint !== (sendDriver.printProcess === "large-format")) throw new ReviewRequired("Prepare this document for its original large-format printer.");
    const printReview = approval && (kind === "print" || kind === "cnc") ? await sendDriver.getJobReview?.(approval.fileId) : undefined;
    cnc = kind === "cnc";
    if (cnc && printReview?.project.kind !== "cnc") throw new ReviewRequired("Review this posted program at its CNC station before Start.");
    if (cnc) familyStart = requireFamilyStart("cnc");
    cutter = kind === "cutter";
    const stationPermit = reviewRequired ? cutter ? await authorizeCutterStart(db, orgId, { ...job, target_device: deviceId }, approval) : await authorizeLaserStart(db, orgId, { ...job, target_device: deviceId }, approval, printReview) : undefined;
    if (sendDriver.printProcess === "resin") {
      if (!approval) throw new ReviewRequired("Review this resin print at its station before Start.");
      familyProcess = requireFamilyProcess("resin");
      await familyProcess.reserve(db, orgId, jobId, approval.fileId);
    }
    const layout = job.laser_layout;
    if (layout && approval && sendDriver.getJobReview) {
      try { const review = await sendDriver.getJobReview(approval.fileId); verifyLaserOutput(layout.expected, review); if (review.contentHash !== layout.content_hash) throw new Error("The queued layout file changed. Make a new plan."); } catch (e) { throw new ReviewRequired(e instanceof Error ? e.message : "The generated settings changed."); }
    }
    let cutterMayHaveStarted = false;
    const checkStartAllowed = async () => {
      if (sendDriver.printProcess === "resin" && resinChecks++ > 0) {
        resinAccepted = true;
        await requireFamilyProcess("resin").started(db, jobId);
      }
      await recheckProblem();
      const current = await db.selectFrom("digifab_jobs").select(["cancel_requested_at", "status", "send_claimed_at"]).where("id", "=", jobId).executeTakeFirst();
      const cancelledNow = !!current?.cancel_requested_at && (!current.send_claimed_at || current.cancel_requested_at >= current.send_claimed_at);
      if (!current || cancelledNow || TERMINAL.has(current.status)) throw new ReviewRequired("Stop was requested. Review this job again before Start.");
      if (familyStart && approval && printReview) {
        const station = await db.selectFrom("digifab_stations").select("id").where("token_hash", "=", stationTokenHash(approval.stationToken ?? "")).where("connection_id", "=", connectionId).where("remote_device_id", "=", deviceId!).where("revoked_at", "is", null).executeTakeFirst();
        if (!station) throw new ReviewRequired("This screen's Start permission was revoked. Stop and authorize the machine station again.");
        await familyStart.recheck({ db, orgId, job: { ...job, target_device: deviceId }, approval, review: printReview, stationId: station.id });
      }
      if (sendDriver.printProcess === "large-format" && deviceId) {
        await authorizeLaserStart(db, orgId, { ...job, target_device: deviceId }, approval, printReview);
        await verifyLargePrint(db, orgId, jobId, connectionId, deviceId, largeMayHaveStarted);
        if (!largeMayHaveStarted) {
          await db.updateTable("digifab_large_prints").set({started_at:new Date()}).where("job_id","=",jobId).where("started_at","is",null).execute();
          largeMayHaveStarted=true;
        }
      }
      if (cutter && deviceId) {
        await requireCutterStation(db, connectionId, deviceId, approval?.stationToken);
        await verifyCutterPlan(db, orgId, jobId, connectionId, deviceId, true, cutterMayHaveStarted);
        if (!cutterMayHaveStarted) {
          await db.updateTable("digifab_cutter_plans").set({ started_at: new Date() }).where("job_id", "=", jobId).where("started_at", "is", null).execute();
          cutterMayHaveStarted = true;
        }
      }
      if (sendDriver.printProcess === "resin") {
        await authorizeLaserStart(db, orgId, { ...job, target_device: deviceId }, approval, printReview);
        await requireFamilyProcess("resin").check(db, orgId, jobId);
      }
      // Every other reviewed family (a laser, a reviewed print) asks again
      // whether its station still holds Start, before the machine is told and
      // after it answers: a revoke in between must withdraw it.
      if (reviewRequired && !cnc && !cutter && !["resin", "large-format"].includes(sendDriver.printProcess ?? "")) {
        await authorizeLaserStart(db, orgId, { ...job, target_device: deviceId }, approval, printReview);
      }
    };
    // THE START GATE (bed-state.ts): Clear goes to Printing in the same transaction that claims this start, so two
    // starts racing for one bed cannot both pass. Every door that starts a print lands here, or in assignJob.
    if (deviceId && usesBedGate(sendDriver, { reviewRequired: !!reviewRequired, cnc, cutter })) {
      const outsideHold = !knowing?.userId ? await outsideHoldFor(db, connectionId, deviceId) : null;
      if (outsideHold) return { ok: false, code: "bed_not_clear", message: outsideHold };
      const gate = await claimBedForStart(db, { connectionId, deviceId }, { printRef: jobId, printKind: "job" });
      if (!gate.ok) return { ok: false, code: "bed_not_clear", message: gate.message };
      gatedDevice = deviceId;
    }
    // Between the upload and the start every plain send asks again whether this send still owns the job: a Cancel pressed while
    // the file was going across ends the job, and the printer is never told to start it. A cancel from before this send is the
    // earlier attempt's: Retry leaves its mark on the row, and it must not stop the print a person has just asked for again.
    const stillMine = async () => {
      await beforeSubmit?.();
      await recheckProblem();
      const cur = await db.selectFrom("digifab_jobs").select(["cancel_requested_at", "status", "send_token", "send_claimed_at"]).where("id", "=", jobId).executeTakeFirst();
      const cancelledNow = !!cur?.cancel_requested_at && (!cur.send_claimed_at || cur.cancel_requested_at >= cur.send_claimed_at);
      if (!cur || cur.send_token !== token || cancelledNow || TERMINAL.has(cur.status)) throw new ReviewRequired("This job was cancelled while its file was being sent, so it was not started.");
      if (sourceView) {
        const current = await readJobFilamentSources(db, orgId, { ...job, target_device: deviceId }, driver, uploadName, fileBytes);
        if (!current || current.problem || sourceAcknowledgement(current) !== sourceFingerprint) throw new ReviewRequired(current?.problem || "The loaded filament changed while this file was being sent. Review the sources and Send again.");
      }
    };
    const bedClear = !!deviceId && await clearedSinceLastEnd(db, { connectionId, deviceId });
    ({ up, sub } = await submitReviewedJob(sendDriver, fileBytes, uploadName, { deviceId, tag: job.target_tag, idempotencyKey: token, approval, checkStartAllowed, bedClear, ...(sourceView ? { filament_sources: sourceView.sources } : {}) }, stationPermit, stillMine, async (fileId) => {
      await db.updateTable("digifab_jobs").set({ remote_file_id: fileId, updated_at: new Date() }).where("id", "=", jobId).where("send_token", "=", token).execute();
    }));
  } catch (e) {
    if(e instanceof InterruptedStart){
      await db.updateTable("digifab_jobs").set({remote_file_id:approval?.fileId??null,remote_job_id:e.remoteJobId,status:"sent",sent_at:new Date(),cancel_requested_at:new Date(),send_token:null,send_claimed_at:null,error:e.message,updated_at:new Date()}).where("id","=",jobId).execute();
      return {ok:false,code:"send_failed",message:e.message,shouldPoll:true};
    }
    await familyStart?.release(db, jobId);
    if (sendDriver.printProcess === "resin") {
      if (resinAccepted && approval) {
        const remote = `cobblr-${approval.fileId}.goo`;
        await db.updateTable("digifab_jobs").set({ remote_job_id: remote, sent_at: new Date(), cancel_requested_at: new Date(), updated_at: new Date() }).where("id", "=", jobId).execute();
        await enqueuePoll(orgId, jobId);
      } else await familyProcess?.release(db, jobId);
    }
    if (e instanceof ReviewRequired && !largeMayHaveStarted) {
      await db.updateTable("digifab_jobs").set({ error: e.message, updated_at: new Date() }).where("id", "=", jobId).execute();
      if (gatedDevice) await withdrawStart(db, { connectionId, deviceId: gatedDevice }, jobId, refusedStart(e.message));
      return { ok: false, code: "send_failed", message: e.message };
    }
    const message = plainDriverError(e, await managerName(orgId, connectionId), doing).slice(0, 300);
    const refused = refusalOf(e);
    if (!refused && gatedDevice) {
      // The start was sent and nothing came back: the part may be on the plate. The bed stays Printing and the job waits
      // for a person (or the printer's own report) to say which it was.
      await db.updateTable("digifab_jobs").set({ status: "sent", sent_at: new Date(), start_unknown_at: new Date(), send_token: null, send_claimed_at: null, error: `${message} ${CHECK_PRINTER_NOTE}`.slice(0, 500), updated_at: new Date() }).where("id", "=", jobId).execute();
      // The printer's own word may settle it before anyone looks: the poll follows the printer until it reads printing.
      await pollSoon(orgId, jobId);
      return { ok: false, code: "start_unknown", message: `${message} ${CHECK_PRINTER_NOTE}` };
    }
    await markJobTerminal(db, job, "failed", { error: message });
    // A send the printer refused leaves the bed as it was (a half-landed upload already moved it to Needs clearing).
    if (gatedDevice && refused) await withdrawStart(db, { connectionId, deviceId: gatedDevice }, jobId, refused);
    if (gatedDevice && e instanceof BedNotClear) {
      await bedFoundFull(db, { connectionId, deviceId: gatedDevice });
      return { ok: false, code: "bed_not_clear", message };
    }
    return { ok: false, code: "send_failed", message };
  }
  const status = sub.queued ? "sent" : "awaiting-assignment";
  // Normalize a driver's ""/undefined job id to null, and make the dead end LOUD:
  // a queued job with no remote id can never be polled — it would sit in `sent`
  // forever with nothing on the row saying why. Surface it so the user knows to
  // track it at the manager (manual poll can't help either).
  const remoteJobId = sub.jobId ? String(sub.jobId) : null;
  // On a printer whose bed is ours to gate, a job with no id is followed by what the printer reads (follow-by-printer.ts).
  const followed = sub.queued && !remoteJobId && !!gatedDevice;
  const untrackable = sub.queued && !remoteJobId && !followed;
  const sentFields = {
      ...(sub.interrupted ? {cancel_requested_at: new Date()} : {}),
      remote_file_id: up.fileId,
      remote_job_id: remoteJobId,
      target_device: sub.deviceId ?? deviceId,
      ...(startPurge ? { start_purge: JSON.stringify(startPurge) } : {}),
      status,
      sent_at: new Date(),
      ...(sendDriver.laserBackend || cnc || cutter || ["resin", "large-format"].includes(sendDriver.printProcess ?? "") ? {} : { cancel_requested_at: null }),
      send_token: null,
      send_claimed_at: null,
      // A note from before the send (a stopped send, a retry waiting on the
      // bed) no longer describes the job once it is on a printer.
      error: untrackable ? "the manager accepted the job but returned no job id. Cobblr can't track it to completion" : null,
      poll_errors: 0,
      unreachable_since: null,
      idle_since: null,
      updated_at: new Date(),
    };
  if (sendDriver.printProcess === "resin") {
    await requireFamilyProcess("resin").started(db, jobId);
    if (!deviceId || !await persistResinStart(db, sendDriver, deviceId, jobId, token, sentFields)) {
      if (remoteJobId) await enqueuePoll(orgId, jobId);
      return { ok: false, code: "send_failed", message: "Stop was requested. Waiting for the printer to confirm it stopped." };
    }
  } else if (sendDriver.printProcess === "large-format") {
    if (!deviceId || !await persistResinStart(db, sendDriver, deviceId, jobId, token, sentFields)) {
      if (remoteJobId) await enqueuePoll(orgId, jobId);
      return {ok:false,code:"send_failed",message:"Stop was requested. Waiting for the printer to confirm it stopped."};
    }
  } else {
    // Only the send that still owns the job writes "sent": a Cancel that landed while the printer was answering ended it, and that
    // end is not undone by a late answer.
    const wrote = await db.updateTable("digifab_jobs").set(sentFields).where("id", "=", jobId).where("send_token", "=", token).where("status", "not in", [...TERMINAL]).executeTakeFirst();
    if (Number(wrote.numUpdatedRows ?? 0) === 0) {
      let told = false;
      if (remoteJobId && sendDriver.cancelJob) told = await sendDriver.cancelJob(remoteJobId).then(() => true, () => false);
      const message = told ? "This job was cancelled while it was being sent. The printer had already accepted it, so Cobblr told the printer to stop it." : "This job was cancelled while it was being sent, but the printer had already accepted it. Stop it at the printer.";
      await db.updateTable("digifab_jobs").set({ error: message, updated_at: new Date() }).where("id", "=", jobId).execute();
      return { ok: false, code: "send_failed", message };
    }
  }
  if (cutter) await db.updateTable("digifab_cutter_plans").set({ started_at: new Date() }).where("job_id", "=", jobId).execute();
  // event-loss-ok: The saved job, Make or run drives execution and outcome delivery separately; this is an optional lifecycle notice.
  void platform().events.emit("digifab.job.sent", { orgId, jobId, status });
  await commitBuildIfLinked(db, orgId, jobId, job, status);
  if (sub.queued) {
    const placed = sub.deviceId ?? deviceId;
    const cam = await cameraFor(db, job.connection_id, placed);
    void notifyPrint(orgId, { kind: "started", timing: noticeTiming(true, null, new Date()), jobId, fileRef: job.file_ref, device: placed, cameraUrl: cam, gramsUsed: job.material_grams != null ? Number(job.material_grams) : null });
  }
  return {
    ok: true,
    status,
    remoteJobId,
    placement: sub,
    uploadedBytes: fileBytes.byteLength,
    ...(sourceView ? { filament_sources: sourceView.sources, filament_source_warnings: sourceView.warnings, filament_source_note: sourceView.default_external ? "This print will use the external holder." : sourceView.sources.map(source => `Filament ${source.filament + 1}: ${source.source === "external" ? "external holder" : `AMS ${source.unit + 1}, tray ${source.tray + 1}`}`).join("; ") } : {}),
    shouldPoll: !!(sub.queued && (remoteJobId || followed)),
  };
}

async function checkJobMaterial(
  db: Kysely<DigifabDB>, orgId: string, job: Selectable<DigifabDB["digifab_jobs"]>,
  deviceId: string | null, filename: string, bytes?: Uint8Array,
): Promise<string | null> {
  const machine = await machineOfJob(db, { ...job, target_device: deviceId });
  if (!machine) return null;
  const metadata = bytes ? extractPlateMetadata(filename, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)) : {};
  const requirements = {
    ...job,
    material_type: metadata.material ?? job.material_type,
    material_grams: metadata.filament_g ?? job.material_grams,
    material_grams_by_tool: metadata.filament_g_by_tool ?? job.material_grams_by_tool,
    material_by_tool: metadata.material_by_tool,
    color_by_tool: metadata.color_by_tool,
  };
  if (familyMaterialRefusal(requirements, []) === null) return null;
  const printing = familyPrinting();
  const refusal = printing ? printing.materialRefusal(requirements, await printing.loadedFor(orgId, machine)) : familyMaterialRefusal(requirements, []);
  const fields = {
    material_type: requirements.material_type,
    material_grams: requirements.material_grams == null ? null : String(requirements.material_grams),
    material_grams_by_tool: requirements.material_grams_by_tool,
  };
  Object.assign(job, fields);
  await db.updateTable("digifab_jobs").set({ ...fields, material_grams_by_tool: fields.material_grams_by_tool == null ? null : JSON.stringify(fields.material_grams_by_tool), ...(refusal ? { error: refusal } : {}), updated_at: new Date() }).where("id", "=", job.id).execute();
  return refusal;
}

export type AssignJobResult =
  | { ok: true; status: string; remoteJobId: string | null; placement: SubmitResult; shouldPoll: boolean }
  | { ok: false; code: "not_found" | "batch_approval_required" | "not_awaiting" | "no_connection" | "no_file" | "unknown_device" | "already_sending" }
  | { ok: false; code: "material_not_ready" | "printer_lent" | "machine_held" | "machine_problem" | "bed_not_clear" | "start_unknown"; message: string };

/** F-14 — re-pick a printer for a job stuck in `awaiting-assignment` (its target
 *  matched 0 or many printers). The file is ALREADY on the farm (remote_file_id),
 *  so this just re-submits it to a now-explicit device — no re-upload, no
 *  delete-and-recreate. Validates the device belongs to the connection (F-7).
 *  The send route can't do this: it refuses a job that's already been placed. */
export async function assignJob(
  db: Kysely<DigifabDB>,
  orgId: string,
  jobId: string,
  deviceId: string,
  knowing?: StartKnowing,
): Promise<AssignJobResult> {
  const job = await db.selectFrom("digifab_jobs").selectAll().where("id", "=", jobId).executeTakeFirst();
  if (!job) return { ok: false, code: "not_found" };
  if (job.make_ordinal) return { ok: false, code: "batch_approval_required" };
  if (job.status !== "awaiting-assignment") return { ok: false, code: "not_awaiting" };
  if (!job.connection_id) return { ok: false, code: "no_connection" };
  if (!job.remote_file_id) return { ok: false, code: "no_file" };
  await refuseDrawingStop(orgId, job);
  const lent = await lentPrinterRefusal(db, orgId, { connection_id: job.connection_id, target_device: deviceId });
  if (lent) return { ok: false, code: "printer_lent", message: lent };
  const held = await machineHoldRefusal(db, job.connection_id, deviceId);
  if (held) return { ok: false, code: "machine_held", message: held };
  const problem = await machineProblemRefusal(db, orgId, { connection_id: job.connection_id, target_device: deviceId, linked_build_id: job.linked_build_id }, `placed a job on it (${job.id})`, knowing);
  if (problem) return { ok: false, code: "machine_problem", message: problem };

  const driver = await buildDriverById(db, orgId, job.connection_id);
  if (!driver) return { ok: false, code: "no_connection" };

  // F-7: the chosen device must actually be on this connection.
  let devices: RemoteDevice[] = [];
  try {
    devices = await driver.listDevices();
  } catch {
    devices = [];
  }
  if (devices.length > 0 && !devices.some((d) => d.id === deviceId)) {
    return { ok: false, code: "unknown_device" };
  }

  // The same one-send claim as sendJob: two re-picks of one job at once would
  // otherwise both submit it.
  const token = await claimSend(db, jobId, ["awaiting-assignment"]);
  if (!token) return { ok: false, code: "already_sending" };
  let gated = false;
  let sub: SubmitResult;
  try {
    Object.assign(job, await db.selectFrom("digifab_jobs").select(["filament_sources", "filament_sources_acknowledged", "filament_sources_acknowledged_for"]).where("id", "=", jobId).executeTakeFirst());
    const file = job.file_id ? await platform().files.read(orgId, job.file_id) : null;
    const view = await readJobFilamentSources(db, orgId, { ...job, target_device: deviceId }, driver, file?.filename ?? job.file_ref, file?.bytes ?? new Uint8Array());
    const assignDriver = await familyPreferredDriver(orgId, job.connection_id, deviceId) ?? driver;
    if (view) {
      if (view.problem) { await releaseSend(db, jobId, token); return { ok: false, code: "material_not_ready", message: view.problem }; }
      try { await requireFilamentSourceSupport(assignDriver, view.sources); }
      catch (error) { await releaseSend(db, jobId, token); return { ok: false, code: "material_not_ready", message: error instanceof Error ? error.message : "This bridge cannot choose AMS trays." }; }
      await db.updateTable("digifab_jobs").set({ filament_sources: JSON.stringify(view.sources), filament_source_spools: JSON.stringify(view.sources.map(source => {
        const option = view.options.find(option => sourceKey(option.choice) === sourceKey(source));
        return { filament: source.filament, slot: option?.slot ?? null, part_id: option?.spool?.id ?? null };
      })) }).where("id", "=", jobId).execute();
    }
    if (!view && driver.printProcess !== "resin" && !driver.laserBackend && !job.resin_print && !job.laser_layout) {
      const refusal = await checkJobMaterial(db, orgId, job, deviceId, file?.filename ?? job.file_ref, file?.bytes);
      if (refusal) {
        await releaseSend(db, jobId, token);
        return { ok: false, code: "material_not_ready", message: refusal };
      }
    }
    // The same start gate as sendJob: a print placed on a printer needs its bed Clear.
    if (usesBedGate(driver)) {
      const outsideHold = !knowing?.userId ? await outsideHoldFor(db, job.connection_id, deviceId) : null;
      if (outsideHold) { await releaseSend(db, jobId, token); return { ok: false, code: "bed_not_clear", message: outsideHold }; }
      const gate = await claimBedForStart(db, { connectionId: job.connection_id, deviceId }, { printRef: jobId, printKind: "job" });
      if (!gate.ok) {
        await releaseSend(db, jobId, token);
        return { ok: false, code: "bed_not_clear", message: gate.message };
      }
      gated = true;
    }
    const bedClear = await clearedSinceLastEnd(db, { connectionId: job.connection_id, deviceId });
    const checkStartAllowed = async () => {
      const refusal = await machineProblemRefusal(db, orgId, { ...job, target_device: deviceId }, "started the assigned job", knowing);
      if (refusal) throw new ReviewRequired(refusal);
    };
    await checkStartAllowed();
    sub = await assignDriver.submitJob({ fileId: job.remote_file_id, deviceId, idempotencyKey: token, bedClear, checkStartAllowed, ...(view ? { filament_sources: view.sources } : {}) });
  } catch (e) {
    const refused = refusalOf(e);
    if (gated && !refused) {
      const message = `${plainDriverError(e, await managerName(orgId, job.connection_id), "starting the print").slice(0, 300)} ${CHECK_PRINTER_NOTE}`;
      await db.updateTable("digifab_jobs").set({ target_device: deviceId, target_tag: null, sent_at: new Date(), start_unknown_at: new Date(), send_token: null, send_claimed_at: null, error: message.slice(0, 500), updated_at: new Date() }).where("id", "=", jobId).execute();
      await pollSoon(orgId, jobId);
      return { ok: false, code: "start_unknown", message };
    }
    await releaseSend(db, jobId, token);
    if (gated && refused) await withdrawStart(db, { connectionId: job.connection_id, deviceId }, jobId, refused);
    if (gated && e instanceof BedNotClear) {
      await bedFoundFull(db, { connectionId: job.connection_id, deviceId });
      return { ok: false, code: "bed_not_clear", message: e.message };
    }
    throw e;
  }
  const status = sub.queued ? "sent" : "awaiting-assignment";
  const remoteJobId = sub.jobId ? String(sub.jobId) : null; // ""/undefined → null (see sendJob)
  await db
    .updateTable("digifab_jobs")
    .set({
      remote_job_id: remoteJobId,
      target_device: sub.deviceId ?? deviceId,
      target_tag: null, // a specific printer was chosen — drop the ambiguous tag
      status,
      send_token: null,
      send_claimed_at: null,
      sent_at: new Date(),
      error: sub.queued && !remoteJobId && !gated ? "the manager accepted the job but returned no job id. Cobblr can't track it to completion" : null,
      poll_errors: 0,
      unreachable_since: null,
      idle_since: null,
      updated_at: new Date(),
    })
    .where("id", "=", jobId)
    .execute();
  // event-loss-ok: The saved job, Make or run drives execution and outcome delivery separately; this is an optional lifecycle notice.
  void platform().events.emit("digifab.job.sent", { orgId, jobId, status });
  await commitBuildIfLinked(db, orgId, jobId, job, status);
  if (sub.queued) {
    const placed = sub.deviceId ?? deviceId;
    const cam = await cameraFor(db, job.connection_id, placed);
    void notifyPrint(orgId, { kind: "started", timing: noticeTiming(true, null, new Date()), jobId, fileRef: job.file_ref, device: placed, cameraUrl: cam, gramsUsed: job.material_grams != null ? Number(job.material_grams) : null });
  }
  return { ok: true, status, remoteJobId, placement: sub, shouldPoll: !!(sub.queued && (remoteJobId || gated)) };
}
