// AI print-failure detection — the "is this print turning into spaghetti?" watch.
//
// The watch is the FIRST READER of the camera feed (./camera/camera-feed.ts): the feed takes one picture per
// printer while it prints, whoever started the print, and hands it here when this reader is due. This file
// scores that picture, folds the score, and pauses and alerts when it crosses the threshold.
//
// SHAPE (own model, no per-inference token cost by default):
//   • Detection runs behind a REGISTRY of detector packages (./detectors/*),
//     picked by the workspace's `backend` setting:
//       - EDGE     — the LOCAL model on the machine's bridge (driver.detectFailure);
//                    the frame never leaves the LAN and there's no token cost.
//       - LLM      — the workspace's configured vision AI (core-ai classify-image);
//                    the zero-model fallback (bills tokens on a paid provider).
//       - DETECTOR — a self-hosted external service (Obico ML API, PrintGuard, a
//                    generic LAN box) the operator points at a base URL; declared
//                    by a per-folder manifest, nothing hardcoded here.
//     `auto` = edge if the bridge offers it, else llm.
//   • The feed hands a picture every `sample_interval_sec` while the device prints; each is scored, folded into an
//     exponentially-weighted score, and when it crosses `threshold` (and
//     auto_pause is on) PAUSES the job, flags the printer for attention, and
//     emits `digifab.print.failure_suspected` (→ the notification channels).
//
// Coordinate-not-control holds: we only ASK the manager to pause and read a
// frame; the model + the pause both live where the hardware is.

import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import type { DigifabDB } from "../../db.js";
import { buildDriverById, runControlWithCloudFallback } from "../../jobs-core.js";
import { bambuLanDriverFor } from "./bambu/bambu-lan.js";
import { getSnapshot } from "../../snapshot-store.js";
import type { MachineDriver } from "../../drivers/types.js";
import { resolveDetector, runDetector } from "./detectors/registry.js";
import { ownedDeviceRefs } from "./detectors/owned.js";
import type { DetectorContext } from "./detectors/types.js";
import { inspectPlan, readThrough } from "./detectors/inspect-plan.js";
import { currentPicture, ensureCameraFeed, type CameraReader, type Picture } from "./camera/camera-feed.js";
import { printerWatchSwitches, watchState } from "./camera/camera-watch.js";
// The vision constants + classify-image parse moved to the `llm` detector
// package; re-export for back-compat (older imports referenced them here).
export { FAILURE_LABELS, FAILURE_PROMPT, parseFailureProbability } from "./detectors/vision.js";

export const FAILURE_READER_ID = "failure-watch";

// EWM smoothing: a single bad frame shouldn't trip the alarm, but a genuine
// failure should cross within a few samples. 0.4 → ~3 consistent bad frames to
// climb from 0 past a 0.6 threshold.
const EWM_ALPHA = 0.4;

// ── pure helpers (unit-tested) ───────────────────────────────────────────────
export function ewmUpdate(prev: number, p: number, alpha = EWM_ALPHA): number {
  const x = Math.max(0, Math.min(1, p));
  return Math.round((alpha * x + (1 - alpha) * prev) * 1000) / 1000;
}
export function crossed(score: number, threshold: number): boolean {
  return score >= threshold;
}

// ── config ───────────────────────────────────────────────────────────────────
export type FailureBackend = "auto" | "edge" | "llm" | "detector";
export interface FailureConfig {
  enabled: boolean;
  threshold: number;
  sample_interval_sec: number;
  auto_pause: boolean;
  backend: FailureBackend;
  /** When backend='detector', the digifab_detectors row to use. */
  detector_id: string | null;
  /** What a printer with no switch of its own gets. Null: the workspace never chose, so it is asked (#9891). */
  camera_watch_default: boolean | null;
}
const DEFAULT_CONFIG: FailureConfig = { enabled: false, threshold: 0.6, sample_interval_sec: 30, auto_pause: true, backend: "auto", detector_id: null, camera_watch_default: null };
const BACKENDS: FailureBackend[] = ["auto", "edge", "llm", "detector"];

export async function readFailureConfig(db: Kysely<DigifabDB>): Promise<FailureConfig> {
  const row = await db.selectFrom("digifab_failure_config").selectAll().where("id", "=", true).executeTakeFirst();
  if (!row) return { ...DEFAULT_CONFIG };
  return {
    enabled: !!row.enabled,
    threshold: Number(row.threshold),
    sample_interval_sec: Number(row.sample_interval_sec),
    auto_pause: !!row.auto_pause,
    backend: (BACKENDS.includes(row.backend as FailureBackend) ? row.backend : "auto") as FailureBackend,
    detector_id: row.detector_id ?? null,
    camera_watch_default: row.camera_watch_default ?? null,
  };
}

// ── frame + detection ────────────────────────────────────────────────────────
/** The LAN/edge driver for on-machine ops (camera + local model), else null. */
async function edgeDriverFor(db: Kysely<DigifabDB>, orgId: string, connId: string, deviceId: string): Promise<MachineDriver | null> {
  const lan = await bambuLanDriverFor(orgId, connId, deviceId);
  return lan ?? (await buildDriverById(db, orgId, connId));
}

/** One live frame for the vision path: the LAN camera (over the bridge), else
 *  the most recent relayed snapshot. */
async function grabFrame(db: Kysely<DigifabDB>, driver: MachineDriver | null, connId: string, deviceId: string): Promise<Buffer | null> {
  // The picture the camera feed just took serves this reading: the printer's camera is asked once, not once per reader.
  const shared = currentPicture(connId, deviceId, 30_000);
  if (shared) return shared;
  if (driver?.getCameraFrame) {
    try {
      const f = await driver.getCameraFrame();
      if (f && f.length > 0) return f;
    } catch {
      /* fall through to the snapshot */
    }
  }
  return getSnapshot(db, connId, deviceId);
}

/** The device's configured camera URL (for a url-mode external frame-scorer that
 *  fetches the frame itself). */
export async function cameraUrlFor(db: Kysely<DigifabDB>, connId: string, deviceId: string): Promise<string | null> {
  const row = await db
    .selectFrom("digifab_device_settings")
    .select("camera_url")
    .where("connection_id", "=", connId)
    .where("remote_device_id", "=", deviceId)
    .executeTakeFirst();
  return row?.camera_url ?? null;
}

/** Load a configured external detector (decrypts its token, resolves the mapped
 *  camera id). Null when the row is missing/disabled or the package isn't wired. */
async function loadDetectorCtx(
  db: Kysely<DigifabDB>,
  orgId: string,
  connId: string,
  deviceId: string,
  detectorId: string,
  base: Omit<DetectorContext, "connection" | "cameraId">,
): Promise<{ pkg: ReturnType<typeof resolveDetector>; ctx: DetectorContext } | null> {
  const row = await db
    .selectFrom("digifab_detectors")
    .select(["key", "base_url", "credentials_enc", "config"])
    .where("id", "=", detectorId)
    .where("enabled", "=", true)
    .executeTakeFirst();
  if (!row) return null;
  const pkg = resolveDetector(row.key);
  if (!pkg) return null;
  let apiKey: string | null = null;
  if (row.credentials_enc) {
    try {
      const creds = await platform().integrations.decryptCredentials(orgId, row.credentials_enc);
      apiKey = (creds.apiKey as string | undefined) ?? null;
    } catch {
      /* undecryptable creds → treat as no auth */
    }
  }
  const map = ((row.config as { camera_map?: Record<string, string> })?.camera_map) ?? {};
  const cameraId = map[`${connId}:${deviceId}`] ?? null;
  return { pkg, ctx: { ...base, connection: { baseUrl: row.base_url, apiKey }, cameraId } };
}

export interface DetectResult { probability: number; source: "edge" | "llm" | "detector"; }

/** Sample once, via the backend the workspace configured. The two built-in
 *  backends (edge/llm) and the external services are all detector PACKAGES
 *  resolved from the registry — nothing about a specific service is hardcoded
 *  here. Null when the chosen backend could produce no reading. */
/** What an in-process detector needs to take one reading of one printer: its
 *  edge driver and a way to grab a frame. The failure watch and the
 *  `inspect.print` built-ins build it the same way. */
export async function detectorBaseContext(
  db: Kysely<DigifabDB>,
  orgId: string,
  connId: string,
  deviceId: string,
): Promise<Omit<DetectorContext, "connection" | "cameraId">> {
  const driver = await edgeDriverFor(db, orgId, connId, deviceId);
  return {
    orgId,
    connId,
    deviceId,
    driver,
    grabFrame: () => grabFrame(db, driver, connId, deviceId),
    cameraUrl: null, // filled lazily only when a url-mode detector needs it
  };
}

export async function detectOnce(
  db: Kysely<DigifabDB>,
  orgId: string,
  connId: string,
  deviceId: string,
  cfg: FailureConfig,
): Promise<DetectResult | null> {
  // External detector — the whole reading comes from the configured service.
  if (cfg.backend === "detector") {
    if (!cfg.detector_id) return null;
    // Moved to an adapter connection: asked through inspect.print, pinned
    // to that connection. A detector not moved yet keeps its own path.
    const moved = await db
      .selectFrom("digifab_detectors")
      .select(["service_connection_id"])
      .where("id", "=", cfg.detector_id)
      .where("enabled", "=", true)
      .executeTakeFirst();
    if (moved?.service_connection_id) {
      return readThrough(orgId, connId, deviceId, [{ via: { credentialId: moved.service_connection_id }, source: "detector" }], {
        invoke: (req) => platform().services.invoke(req),
        output: async (org, jobId) => (await platform().services.job(org, jobId))?.output ?? null,
      });
    }
    const base = await detectorBaseContext(db, orgId, connId, deviceId);
    base.cameraUrl = await cameraUrlFor(db, connId, deviceId);
    const loaded = await loadDetectorCtx(db, orgId, connId, deviceId, cfg.detector_id, base);
    if (!loaded?.pkg) return null;
    try {
      const r = await runDetector(loaded.pkg, loaded.ctx);
      return r ? { probability: r.probability, source: "detector" } : null;
    } catch {
      return null; // service unreachable / bad response → no reading
    }
  }

  // The bridge's model, the workspace's AI, and any inspection service the
  // workspace connected, asked through inspect.print in the order the setting
  // says (detectors/inspect-plan.ts).
  let first: { source: string; credential_id?: string } | null = null;
  if (cfg.backend === "auto") {
    first = await platform()
      .services.chainFor(orgId, null, "inspect.print")
      .then((c) => c.steps[0] ?? null)
      .catch(() => null);
  }
  return readThrough(orgId, connId, deviceId, inspectPlan(cfg.backend, first), {
    invoke: (req) => platform().services.invoke(req),
    output: async (org, jobId) => (await platform().services.job(org, jobId))?.output ?? null,
  });
}

// ── watch state ──────────────────────────────────────────────────────────────
/** What the watch does about a failing print, so a test can stand its own printer in for the real one. */
export interface FailureActions {
  /** Ask the printer to pause this print. Throws when it cannot be reached. */
  pause(db: Kysely<DigifabDB>, picture: Picture): Promise<void>;
  /** Score one picture: the probability and who read it, or null for no reading. */
  detect(db: Kysely<DigifabDB>, picture: Picture, cfg: FailureConfig): Promise<DetectResult | null>;
}

/** Pause a print: Cobblr's own job through its manager, or any print (one nobody started from Cobblr)
 *  through the printer's own pause control. */
async function pausePrint(db: Kysely<DigifabDB>, picture: Picture): Promise<void> {
  const { orgId, connId, deviceId, cobblrJobId } = picture;
  if (cobblrJobId) {
    const job = await db.selectFrom("digifab_jobs").select(["remote_job_id"]).where("id", "=", cobblrJobId).executeTakeFirst();
    const driver = await buildDriverById(db, orgId, connId);
    if (driver?.pauseJob && job?.remote_job_id) return void (await driver.pauseJob(job.remote_job_id));
  }
  const lan = await bambuLanDriverFor(orgId, connId, deviceId).catch(() => null);
  const primary = lan ?? (await buildDriverById(db, orgId, connId));
  if (!primary?.runControl) throw new Error("this printer has no pause control");
  const r = await runControlWithCloudFallback({ primary, lanPrimary: !!lan, buildCloud: () => buildDriverById(db, orgId, connId), deviceId, id: "pause", params: {} });
  if (!r.ok) throw new Error(r.detail || "the printer did not accept Pause");
}

const productionActions: FailureActions = {
  pause: pausePrint,
  detect: (db, picture, cfg) => detectOnce(db, picture.orgId, picture.connId, picture.deviceId, cfg),
};

/** Score one picture of a printing printer, fold it into the print's score, and trip once per print. The
 *  watch's whole decision, for a print Cobblr started and for one nobody did. */
export async function watchPicture(db: Kysely<DigifabDB>, picture: Picture, actions: FailureActions = productionActions): Promise<void> {
  const { orgId, connId, deviceId } = picture;
  const cfg = await readFailureConfig(db);
  if (!cfg.enabled) return;
  const prev = await db.selectFrom("digifab_failure_watch").selectAll().where("connection_id", "=", connId).where("device_id", "=", deviceId).executeTakeFirst();

  // A new print resets the score and the flags.
  const sameJob = prev?.job_key === picture.printKey;
  let score = sameJob ? Number(prev!.score) : 0;
  let samples = sameJob ? Number(prev!.samples) : 0;
  let pausedAt = sameJob ? prev!.paused_at : null;
  let trippedAt = sameJob ? prev!.tripped_at ?? null : null;
  let pauseFailedAt = sameJob ? prev!.pause_failed_at ?? null : null;
  // Nothing left to do once the alert is out and the pause (if it is wanted) arrived.
  if (trippedAt && (pausedAt || !cfg.auto_pause)) return;

  const res = await actions.detect(db, picture, cfg);
  const now = new Date();
  if (res) {
    score = ewmUpdate(score, res.probability);
    samples += 1;
  }

  // The alert depends on the score alone: auto-pause decides only whether a pause is also sent.
  const justTripped = !trippedAt && !!res && crossed(score, cfg.threshold);
  if (justTripped) trippedAt = now;
  // A pause that did not arrive is asked again on the next picture; the job is "paused" only when the printer was paused.
  let pausedNow = false;
  if (trippedAt && cfg.auto_pause && !pausedAt) {
    try {
      await actions.pause(db, picture);
      pausedAt = now;
      pauseFailedAt = null;
      pausedNow = true;
    } catch {
      pauseFailedAt = now;
    }
  }
  if (justTripped || pausedNow) {
    const job = picture.cobblrJobId ? await db.selectFrom("digifab_jobs").select(["id", "file_ref"]).where("id", "=", picture.cobblrJobId).executeTakeFirst() : null;
    if (job && pausedAt) await db.updateTable("digifab_jobs").set({ status: "paused", updated_at: now }).where("id", "=", job.id).execute();
    if (justTripped) {
      const note = failureNote(score, cfg.auto_pause, !!pausedAt);
      await db
        .insertInto("digifab_device_attention")
        .values({ connection_id: connId, remote_device_id: deviceId, job_id: job?.id ?? null, reason: "failure-suspected", note })
        .onConflict((oc) => oc.columns(["connection_id", "remote_device_id"]).doNothing())
        .execute();
      void platform().events.emit("digifab.print.failure_suspected", {
        orgId,
        connectionId: connId,
        deviceId,
        jobId: job?.id ?? null,
        fileRef: job?.file_ref ?? picture.print.file,
        score,
        source: res!.source,
        paused: !!pausedAt,
        pauseFailed: cfg.auto_pause && !pausedAt,
        note,
      });
    }
  }

  const row = { job_key: picture.printKey, score, samples, last_probability: res?.probability ?? null, last_source: res?.source ?? null, paused_at: pausedAt, tripped_at: trippedAt, pause_failed_at: pauseFailedAt, last_sample_at: now, watch_at: now, updated_at: now };
  await db
    .insertInto("digifab_failure_watch")
    .values({ connection_id: connId, device_id: deviceId, ...row })
    .onConflict((oc) => oc.columns(["connection_id", "device_id"]).doUpdateSet(row))
    .execute();
}

/** The sentence on the alert: what the score was, and what Cobblr did or could not do about it. */
export function failureNote(score: number, autoPause: boolean, paused: boolean): string {
  const s = `AI failure score ${score.toFixed(2)}.`;
  if (paused) return `${s} Cobblr paused the print.`;
  return autoPause ? `${s} Cobblr could not pause it: go to the printer.` : `${s} Auto-pause is off, so Cobblr did not pause it.`;
}

/** The failure watch as a reader of the camera feed. */
export function failureReader(actions: FailureActions = productionActions): CameraReader {
  return {
    id: FAILURE_READER_ID,
    async wantsEvery(db, _orgId, connId, deviceId) {
      const cfg = await readFailureConfig(db);
      if (!cfg.enabled) return null;
      // Single-owner: a printer an external detector owns is watched by it, and Cobblr must not also pull its camera.
      const owned = (await ownedDeviceRefs(db)).has(`${connId}:${deviceId}`);
      const camera = await db.selectFrom("digifab_printer_cameras").select("state").where("connection_id", "=", connId).where("device_id", "=", deviceId).executeTakeFirst();
      const switches = await printerWatchSwitches(db);
      const watched = watchState({ cfg, printerSwitch: switches.get(`${connId}:${deviceId}`) ?? null, camera: camera ? { state: camera.state as "found" | "none" | "unknown" } : null, ownedByDetector: owned });
      if (!watched.watching || owned) return null;
      // Once it has tripped on this print there is nothing more to look for.
      const feed = await db.selectFrom("digifab_camera_feed").select("print_key").where("connection_id", "=", connId).where("device_id", "=", deviceId).executeTakeFirst();
      const w = await db.selectFrom("digifab_failure_watch").select(["job_key", "paused_at", "tripped_at"]).where("connection_id", "=", connId).where("device_id", "=", deviceId).executeTakeFirst();
      if (w?.tripped_at && (w.paused_at || !cfg.auto_pause) && feed?.print_key && w.job_key === feed.print_key) return null;
      return cfg.sample_interval_sec;
    },
    accept: (db, picture) => watchPicture(db, picture, actions),
    async stateChanged(db, change) {
      // The print ended: the loop is over, the last verdict stays on the card until the next print.
      if (!change.print.printing) {
        await db.updateTable("digifab_failure_watch").set({ watch_at: null, updated_at: new Date() }).where("connection_id", "=", change.connId).where("device_id", "=", change.deviceId).execute();
      }
    },
  };
}

/** A printer is printing: make sure its camera feed is running (the feed itself decides who wants pictures). */
export async function ensureFailureWatch(db: Kysely<DigifabDB>, orgId: string, connId: string, deviceId: string): Promise<void> {
  await ensureCameraFeed(db, orgId, connId, deviceId);
}

