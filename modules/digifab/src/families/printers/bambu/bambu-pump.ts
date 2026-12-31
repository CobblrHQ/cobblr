// The live Bambu cloud pump. A "Bambu Lab" connection in CLOUD mode is an
// account; its status over plain HTTP is slow + coarse. Bambu also exposes a
// per-printer MQTT stream on its cloud broker (the same one the official app
// uses), which pushes temps / progress / state in real time. This worker holds
// ONE MQTT connection per Bambu account and writes each report into
// digifab_bambu_status; the fleet reads it (fresh) and overlays it on the card.
//
// Shape: a reconcile loop (every RECONCILE_MS) enumerates every org with digifab
// enabled, finds its cloud Bambu connections, and ensures an MQTT client per
// connection — opening new ones, closing ones whose connection was removed. Each
// client subscribes to `device/<serial>/report`, asks for a full `pushall` on
// connect, then merges the deltas Bambu streams and writes the latest snapshot.
//
// Monitor-only here: the pump itself only subscribes and asks for the pushall and
// get_version snapshots; commands are published by the driver through publishBambu. Cross-tenant pool discipline: the message
// handler writes through the cached tenant pool; a closed client releases it.

// sweep-pools: deferred-release ok — polls only orgs with live Bambu
// connections (a handful); the 15s deferred pool close in tenant.ts covers it.
import { recordObservedTransition } from "./observed-prints.js";
import { failureReasonOf } from "./failure-reason.js";
import mqtt, { type MqttClient } from "mqtt";
import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import type { DigifabDB } from "../../../db.js";
import { bambuMqttHost, BAMBU_REGIONS, usernameFromToken, BambuCloud, BambuCloudError, type BambuRegion } from "./bambu-cloud.js";
import { mapCloudPrintStatus, explainBambuListFailure } from "./bambu-cloud-driver.js";
import { putBambuStatus, type BambuLiveStatus } from "./bambu-status-store.js";
import { evaluatePrintRules } from "../print-rules.js";
import { ensureCameraFeed } from "../camera/camera-feed.js";
import { firmwareFromVersionReport } from "./bambu-lock.js";
import { noteFilamentReport } from "../filament-change-run.js";
import { followPrinterFilament, followSettled, sendWaitingQuestions } from "../filament-follow.js";
import { readTrays } from "./tray-reading.js";
import { noteBambuPrintEnded } from "../print-draw.js";
import { CANCELLED_ERROR, hasNoChamberSensor, lockRefused, mergeReport } from "./bambu-report.js";
import type { BambuAnswer, BambuLiveFacts } from "./bambu-start-from-card.js";

// What each printer's trays read the last time this process looked, and when it last heard from it: the follow
// writes only when a tray reads differently, and a difference counts as "just now" only while this process has been
// listening. The first report after a restart or a gap says what is there, not when it came to be there.
const traySeen = new Map<string, { signature: string; at: number }>();
const LISTENING_MS = 5 * 60_000;
/** The printers and workspaces with something still to settle or send. */
const traysWaiting = new Map<string, { orgId: string; connId: string; serial: string }>();
const askWaiting = new Set<string>();

/** The printer keeps its own Loaded filament (#9953): when its trays read differently from the last report, the
 *  change is taken down, and acted on once it has stood still. Best effort, never breaks telemetry. */
export async function followTraysIfChanged(db: Kysely<DigifabDB>, orgId: string, connId: string, serial: string, report: Record<string, unknown>, now: Date = new Date()): Promise<void> {
  const signature = JSON.stringify(readTrays(report));
  if (signature === "[]") return;
  const key = `${connId}:${serial}`;
  const seen = traySeen.get(key);
  if (seen?.signature === signature) { seen.at = now.getTime(); return; }
  const live = !!seen && now.getTime() - seen.at < LISTENING_MS;
  try {
    // Looked at once after a restart even with nothing new: a change may have been left waiting.
    const waits = await followPrinterFilament(db, connId, serial, report, live, now);
    if (waits || !seen) traysWaiting.set(key, { orgId, connId, serial });
    traySeen.set(key, { signature, at: now.getTime() });
  } catch (e) {
    console.warn(`[digifab] following ${serial}'s trays failed:`, (e as Error).message);
  }
}

/** Act on what has settled and send what is due, on a clock of its own: a printer at rest sends no further change
 *  to do it on, and a question held for one went out hours later, at the next restart. */
export async function settleTrays(now: Date = new Date()): Promise<void> {
  for (const [key, w] of [...traysWaiting]) {
    try {
      const db = (await platform().tenants.getDb(w.orgId)) as Kysely<DigifabDB>;
      if (!(await followSettled(db, w.orgId, w.connId, w.serial, now))) traysWaiting.delete(key);
      askWaiting.add(w.orgId);
    } catch (e) {
      console.warn(`[digifab] settling ${w.serial}'s trays failed:`, (e as Error).message);
    }
  }
  for (const orgId of [...askWaiting]) {
    try {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<DigifabDB>;
      if (!(await sendWaitingQuestions(db, orgId, now)).waits) askWaiting.delete(orgId);
    } catch (e) {
      console.warn(`[digifab] asking about ${orgId}'s slots failed:`, (e as Error).message);
    }
  }
}

/** The print name from a Bambu report — the friendly subtask name, else the
 *  gcode filename (path + extension stripped). Used as both {{model}} and the
 *  print-session key for cadence resets. */
function modelOf(raw: Record<string, unknown>): string | null {
  if (typeof raw.subtask_name === "string" && raw.subtask_name.trim()) return raw.subtask_name.trim();
  if (typeof raw.gcode_file === "string" && raw.gcode_file.trim()) {
    return raw.gcode_file.replace(/^.*[\\/]/, "").replace(/\.(gcode|3mf)(\.\w+)?$/i, "").trim() || null;
  }
  return null;
}

/** Capture finish readings before telemetry advances its saved baseline. */
async function fireRulesFor(
  db: Kysely<DigifabDB>,
  orgId: string,
  connId: string,
  serial: string,
  status: BambuLiveStatus,
  prevState: string | null,
  model: string | null,
  report?: Record<string, unknown>,
  lastKnownAt?: Date | null,
): Promise<void> {
  // A printer printing, started at its screen or in Bambu Studio or from Cobblr: its camera feed runs.
  if (status.state === "printing") await ensureCameraFeed(db, orgId, connId, serial).catch(() => false);
  const link = await db
    .selectFrom("digifab_device_links")
    .select(["remote_device_name", "machine_label"])
    .where("connection_id", "=", connId)
    .where("remote_device_id", "=", serial)
    .executeTakeFirst();
  const deviceName = link?.machine_label || link?.remote_device_name || serial;
  await evaluatePrintRules(db, orgId, connId, serial, {
    deviceName,
    lastKnownAt,
    state: status.state,
    prevState,
    percent: status.progress,
    layer: status.layer_num,
    total_layers: status.total_layers,
    remaining_min: status.remaining_min,
    model,
    nozzle: status.temps.nozzle?.actual ?? null,
    bed: status.temps.bed?.actual ?? null,
    jobKey: model,
    reason: status.state === "failed" ? failureReasonOf(report) : null,
  });
}
import { addressFromNet, rememberReportedAddress } from "./reported-address.js";
import { buildBambuLanDriver, parseBambuLan, bambuLanMode } from "./bambu-lan.js";

const RECONCILE_MS = 60_000;
const SETTLE_TICK_MS = 15_000;
const LAN_POLL_MS = 15_000; // LAN telemetry (prefer-LAN / LAN-only printers)
const BOOT_DELAY_MS = 30_000;

interface PumpClient {
  client: MqttClient;
  orgId: string;
  region: string;
  serials: Set<string>;
  // Bambu streams partial reports; keep the merged `print` object per printer so
  // a delta that only carries `mc_percent` doesn't wipe the temps.
  accum: Map<string, Record<string, unknown>>;
  // Per-serial last mapped state + the in-flight print, so we can record an
  // OBSERVED print (printing → completed/failed) into history. Reset per session;
  // a print that finishes while the pump is down is missed (best-effort).
  lastState: Map<string, string>;
  printStart: Map<string, { file: string | null; at: Date }>;
  token: string;
  // Firmware per printer, from the get_version answer (an `info` message, not a `print` one).
  firmware: Map<string, string>;
  // Commands whose answer somebody is waiting for, and how many status reports each printer has sent.
  answers: Map<string, BambuAnswer | null>;
  reports: Map<string, number>;
}

// Keyed by connection id (a globally-unique uuid → tenant-safe).
const clients = new Map<string, PumpClient>();
let intervalHandle: ReturnType<typeof setInterval> | null = null;
let lanHandle: ReturnType<typeof setInterval> | null = null;
let settleHandle: ReturnType<typeof setInterval> | null = null;

// The workspaces worth watching: the ones that had a Bambu connection the
// last time anyone looked. The reconcile (60 s) and the LAN poll (15 s)
// iterate THIS set, never every workspace with digifab enabled: on a rig
// with 21 such workspaces and no printers anywhere, that was 21 tenant
// pools opened every 15 s to read an empty table (#3034). The set is filled
// by one discovery pass on the kernel's tenant walk (prompt after boot,
// then rarely) and by core-devices' connection.changed event the moment a
// connection is created or edited; a workspace whose connections are gone
// leaves the set at the next reconcile.
const watched = new Set<string>();
export const BAMBU_DISCOVER_PASS = "digifab.bambu-discover";
const DISCOVER_MS = 6 * 60 * 60 * 1000;

/** The workspaces the pump currently watches (tests). */
export function watchedBambuWorkspaces(): string[] {
  return [...watched];
}

/** Does this workspace have an enabled Bambu connection? Read through the
 *  store on the walk's open pool; the answer keeps or drops the workspace. */
async function discover(orgId: string): Promise<{ bambu: number }> {
  const conns = (await platform().devices.connections().list(orgId)).filter((c) => c.type === "bambu" && c.enabled);
  if (conns.length) watched.add(orgId);
  else watched.delete(orgId);
  return { bambu: conns.length };
}

export function startBambuPump(): void {
  if (intervalHandle) return;
  // SAYS-WHY: Discovery only keeps the process-local watch set; slot, print and message decisions are explained by their following rules.
  platform().sweeps.register({
    name: BAMBU_DISCOVER_PASS,
    everyMs: DISCOVER_MS,
    firstAfterMs: BOOT_DELAY_MS,
    module: "digifab",
    visit: ({ orgId }) => discover(orgId),
  });
  // SAYS-WHY: Discovery only keeps the process-local watch set; slot, print and message decisions are explained by their following rules.
  platform().events.on("core-devices.connection.changed", "digifab", async (payload: unknown) => {
    const p = payload as { orgId?: string; type?: string };
    if (p.orgId && p.type === "bambu") watched.add(p.orgId);
  });
  // SINGLE-PROCESS-SAFE: each api holds its OWN MQTT subscriptions and its own
  // LAN reads — telemetry has to be watched per process, and the status write
  // is last-writer-wins on the same numbers. What must NOT double is the
  // side effect further down: evaluatePrintRules claims each fire slot with a
  // compare-and-set (print-rules.ts claimFire), so two pumps watching one
  // printer still post once. That was found the hard way — a workspace's
  // printer posted its progress to Discord twice, every time (2026-08-29).
  intervalHandle = setInterval(safeReconcile, RECONCILE_MS);
  settleHandle = setInterval(() => void settleTrays().catch(() => {}), SETTLE_TICK_MS);
  lanHandle = setInterval(() => void pollLanTelemetry().catch(() => {}), LAN_POLL_MS);
  console.log(`[digifab] bambu cloud pump started — reconcile every ${RECONCILE_MS / 1000}s, LAN poll every ${LAN_POLL_MS / 1000}s, over the workspaces the discovery pass found`);
}

/** One reconcile and one LAN poll, now, over the watch-list (tests). */
export async function runBambuPumpTickForTests(): Promise<void> {
  await reconcile();
  await pollLanTelemetry();
  await settleTrays();
}

export function stopBambuPump(): void {
  if (intervalHandle) clearInterval(intervalHandle);
  if (lanHandle) clearInterval(lanHandle);
  if (settleHandle) clearInterval(settleHandle);
  settleHandle = null;
  traySeen.clear();
  traysWaiting.clear();
  askWaiting.clear();
  intervalHandle = null;
  lanHandle = null;
  watched.clear();
  for (const [connId] of clients) closeClient(connId);
}

/** Publish a command to a Bambu over the cloud MQTT connection the pump already
 *  holds — the SAME broker + request topic the official app uses. Returns false
 *  if there's no live client for that connection. The printer may still reject it
 *  (Bambu "Authorization Control" is a printer-side decision we can't see from the
 *  publish) — so a `true` here means "sent", not "obeyed". */
/** Publish a raw Bambu MQTT payload to a printer's request topic via the live
 *  cloud connection the pump holds (the broker the app uses). Returns false if no
 *  live client for that printer. The low-level seam the cloud driver's runControl
 *  builds on. */
export function publishBambu(connId: string, serial: string, payload: Record<string, unknown>): boolean {
  const pc = clients.get(connId);
  // A client that has lost its broker keeps what it is given and sends it when it is back: a Home or a start held for minutes
  // would then reach a printer that is printing by then. Not connected is "nothing was sent".
  if (!pc || !pc.serials.has(serial) || !pc.client.connected) return false;
  try {
    pc.client.publish(`device/${serial}/request`, JSON.stringify(payload));
    return true;
  } catch (e) {
    console.warn(`[digifab] bambu publish failed (${serial}):`, (e as Error).message);
    return false;
  }
}

/** What the pump last heard from one printer: its firmware (from the get_version
 *  answer) and its print state. Null when this process holds no stream for it. */
export function bambuLiveFacts(connId: string, serial: string): BambuLiveFacts | null {
  const pc = clients.get(connId);
  if (!pc || !pc.serials.has(serial) || !pc.client.connected) return null;
  const merged = pc.accum.get(serial) ?? {};
  return {
    firmware: pc.firmware.get(serial) ?? null,
    gcodeState: typeof merged.gcode_state === "string" ? merged.gcode_state : null,
    subtask: typeof merged.subtask_name === "string" ? merged.subtask_name : null,
    locked: lockRefused(merged),
    cancelled: Number(merged.print_error) === CANCELLED_ERROR,
    reports: pc.reports.get(serial) ?? 0,
  };
}

/** Hold a place for the printer's answer to one command (it echoes it on the report topic). */
export function expectBambuAnswer(connId: string, serial: string, command: string, sequence: string): () => BambuAnswer | null {
  const answers = clients.get(connId)?.answers;
  const key = `${serial}:${command}:${sequence}`;
  answers?.set(key, null);
  if (answers && answers.size > 100) answers.delete(answers.keys().next().value!);
  return () => answers?.get(key) ?? null;
}

/** Named-command convenience (the experimental cloud-test endpoint). */
export function sendBambuCommand(connId: string, serial: string, command: string): boolean {
  const seq = String(Date.now() % 100000);
  let payload: Record<string, unknown> | null = null;
  switch (command) {
    case "pause": payload = { print: { sequence_id: seq, command: "pause" } }; break;
    case "resume": payload = { print: { sequence_id: seq, command: "resume" } }; break;
    case "stop": payload = { print: { sequence_id: seq, command: "stop" } }; break;
    case "light_on": payload = { system: { sequence_id: seq, command: "ledctrl", led_node: "chamber_light", led_mode: "on" } }; break;
    case "light_off": payload = { system: { sequence_id: seq, command: "ledctrl", led_node: "chamber_light", led_mode: "off" } }; break;
    case "nudge": payload = { print: { sequence_id: seq, command: "gcode_line", param: "G91\nG1 Z3 F600\nG90\n" } }; break;
    default: return false;
  }
  const ok = publishBambu(connId, serial, payload);
  if (ok) console.log(`[digifab] bambu cloud command '${command}' → ${serial} (sent)`);
  return ok;
}

async function safeReconcile(): Promise<void> {
  try {
    await reconcile();
  } catch (err) {
    console.error("[digifab] bambu pump reconcile failed:", (err as Error).message);
  }
}

interface CloudCreds {
  token?: string;
  mqttUser?: string;
  region?: string;
  mode?: string;
  devices?: { serial?: string }[];
}

async function reconcile(): Promise<void> {
  // The watch-list, never every workspace with digifab enabled (#3034).
  const watchedOrgs = [...watched].map((id) => ({ id }));
  const wanted = new Set<string>();
  const store = platform().devices.connections();
  for (const org of watchedOrgs) {
    let conns;
    try {
      const all = (await store.list(org.id)).filter((c) => c.type === "bambu" && c.enabled);
      if (all.length === 0) {
        // Its Bambu connections are gone: stop watching, and let the pool go.
        watched.delete(org.id);
        void platform().tenants.releaseIdleDb(org.id).catch(() => {});
        continue;
      }
      conns = all.filter((c) => (c.config as { mode?: string }).mode === "cloud");
    } catch {
      continue;
    }
    for (const c of conns) {
      wanted.add(c.id);
      if (clients.has(c.id)) continue; // already streaming
      try {
        const internal = await store.getInternal(org.id, c.id);
        if (!internal?.credentials_enc) continue;
        const creds = (await platform().integrations.decryptCredentials(org.id, internal.credentials_enc)) as CloudCreds;
        const token = String(creds.token ?? "");
        // The stored mqttUser can be blank (login-time resolveUsername failed);
        // the username is also encoded in the JWT, so derive it as a fallback.
        const user = String(creds.mqttUser ?? "") || usernameFromToken(token) || "";
        const serials = (creds.devices ?? []).map((d) => String(d.serial ?? "")).filter(Boolean);
        if (!token || !user || serials.length === 0) {
          console.warn(`[digifab] bambu pump — skip ${c.id}: token=${!!token} user=${!!user} printers=${serials.length}`);
          continue;
        }
        console.log(`[digifab] bambu pump — opening MQTT for ${c.id} (${serials.length} printer(s))`);
        openClient(c.id, org.id, String(creds.region ?? "North America"), user, token, serials);
      } catch (err) {
        console.warn(`[digifab] bambu pump — could not open ${c.id}:`, (err as Error).message);
      }
    }
  }

  // Close clients whose connection was removed / disabled / switched off cloud.
  for (const [connId, pc] of clients) {
    if (!wanted.has(connId)) {
      closeClient(connId);
      void platform().tenants.releaseIdleDb(pc.orgId);
    }
  }
}

// LAN telemetry — for printers in prefer_lan / lan_only mode, pull their full
// report over the on-site bridge and write it as the live status. For lan_only
// it's the source of truth (cloud may be off at the printer); for prefer_lan
// it's the LAN-first source (cloud, if connected, is the fallback). Same report
// payload as cloud, so the fleet/detail render identically.
async function pollLanTelemetry(): Promise<void> {
  // The watch-list, never every workspace with digifab enabled (#3034).
  const watchedOrgs = [...watched].map((id) => ({ id }));
  const store = platform().devices.connections();
  for (const org of watchedOrgs) {
    let touched = false;
    try {
      const conns = (await store.list(org.id)).filter((c) => c.type === "bambu" && c.enabled);
      for (const c of conns) {
        const internal = await store.getInternal(org.id, c.id);
        if (!internal?.credentials_enc) continue;
        const creds = await platform().integrations.decryptCredentials(org.id, internal.credentials_enc);
        for (const [serial, lan] of Object.entries(parseBambuLan(creds))) {
          if (bambuLanMode(lan) === "cloud" || !lan.host || !lan.access_code) continue;
          try {
            const devices = await buildBambuLanDriver(org.id, serial, lan).listDevices();
            const raw = devices[0]?.raw;
            if (raw && typeof raw === "object" && Object.keys(raw).length) {
              await platform().activity.chain(() => platform().activity.decision("A fresh local printer report supplies the observed state; saved spool and update rules decide what follows.", async () => {
                const db = (await platform().tenants.getDb(org.id)) as Kysely<DigifabDB>;
                touched = true;
                const status = deriveStatus(raw as Record<string, unknown>, serial);
                // prev state before we overwrite it — for the started/done transitions.
                const prevRow = await db.selectFrom("digifab_bambu_status").select(["state", "updated_at"]).where("connection_id", "=", c.id).where("serial", "=", serial).executeTakeFirst().catch(() => undefined);
                await fireRulesFor(db, org.id, c.id, serial, status, prevRow?.state ?? null, modelOf(raw as Record<string, unknown>), raw as Record<string, unknown>, prevRow?.updated_at);
                await putBambuStatus(db, c.id, serial, status);
                await db.updateTable("digifab_bambu_status").set({ report: JSON.stringify(raw) as unknown as Record<string, unknown> }).where("connection_id", "=", c.id).where("serial", "=", serial).execute().catch(() => {});
                await followTraysIfChanged(db, org.id, c.id, serial, raw as Record<string, unknown>);
                await noteFilamentReport(org.id, db, c.id, serial, raw as Record<string, unknown>);
                if ((status.state === "completed" || status.state === "failed" || status.state === "cancelled") && (prevRow?.state === "printing" || prevRow?.state === "paused")) {
                  // A cancelled print used filament up to where it stopped, as a failed one did.
                  await noteBambuPrintEnded(db, org.id, c.id, serial, { outcome: status.state === "completed" ? "completed" : "failed", report: raw as Record<string, unknown>, file: modelOf(raw as Record<string, unknown>), startedAt: null })
                    .catch((e) => console.warn(`[digifab] print draw failed (${serial}):`, (e as Error).message));
                }
              }, org.id));
            }
          } catch {
            /* LAN unreachable (bridge offline / printer off) — keep the existing status */
          }
        }
      }
    } catch {
      /* skip this org this tick */
    } finally {
      if (touched) await platform().tenants.releaseIdleDb(org.id).catch(() => {});
    }
  }
}

function openClient(connId: string, orgId: string, region: string, user: string, token: string, serials: string[]): void {
  const r = (BAMBU_REGIONS as readonly string[]).includes(region) ? (region as BambuRegion) : "Other";
  const url = `mqtts://${bambuMqttHost(r)}:8883`;
  // Bambu's broker presents a cert Node doesn't chain to a public root; the
  // official app + pybambu skip verification here too. We only ever subscribe.
  const client = mqtt.connect(url, {
    username: user,
    password: token,
    rejectUnauthorized: false,
    reconnectPeriod: 30_000,
    connectTimeout: 15_000,
    clientId: `cobblr_${connId.slice(0, 8)}_${Date.now().toString(36)}`,
    protocolVersion: 4,
  });
  const pc: PumpClient = { client, orgId, region, serials: new Set(serials), accum: new Map(), lastState: new Map(), printStart: new Map(), token, firmware: new Map(), answers: new Map(), reports: new Map() };
  clients.set(connId, pc);

  client.on("connect", () => {
    console.log(`[digifab] bambu pump — MQTT connected ${connId}, subscribing ${serials.length} printer(s)`);
    for (const serial of serials) {
      client.subscribe(`device/${serial}/report`, { qos: 0 });
      // Ask for a full snapshot now; subsequent messages are deltas.
      client.publish(`device/${serial}/request`, JSON.stringify({ pushing: { sequence_id: "0", command: "pushall" } }));
      // And what firmware it runs: whether a cloud start is possible depends on it.
      client.publish(`device/${serial}/request`, JSON.stringify({ info: { sequence_id: "0", command: "get_version" } }));
    }
    // Capture EVERYTHING from the cloud history (model name, cover, weight, time)
    // — store every task raw, keyed by task id.
    void dumpAndStoreCloudTasks(connId, orgId, region, token).catch((e) =>
      console.warn(`[digifab] bambu cloud-tasks dump failed (${connId}):`, (e as Error).message),
    );
  });

  client.on("message", (topic, payload) => {
    const serial = /^device\/(.+)\/report$/.exec(topic)?.[1];
    if (!serial) return;
    void handleReport(connId, orgId, serial, payload).catch((e) =>
      console.warn(`[digifab] bambu pump — report write failed (${serial}):`, (e as Error).message),
    );
  });

  client.on("error", (err) => console.warn(`[digifab] bambu pump — mqtt error (${connId}):`, err.message));
}

/** Drop the live stream for a connection so the next reconcile reopens it with
 *  the credentials now stored (a fresh sign-in). */
export function dropBambuStream(connId: string): void {
  closeClient(connId);
}

function closeClient(connId: string): void {
  const pc = clients.get(connId);
  if (!pc) return;
  try {
    pc.client.end(true);
  } catch {
    /* already gone */
  }
  clients.delete(connId);
}

/** Merge a (possibly partial) report into the printer's accumulator and persist
 *  the latest derived status. */
async function handleReport(connId: string, orgId: string, serial: string, payload: Buffer): Promise<void> {
  return platform().activity.chain(() => platform().activity.decision("The printer’s live report supplies the observed state; saved bed, spool and update rules decide what follows.", () => handleReportInChain(connId, orgId, serial, payload), orgId));
}

async function handleReportInChain(connId: string, orgId: string, serial: string, payload: Buffer): Promise<void> {
  const pc = clients.get(connId);
  if (!pc) return;
  let msg: { print?: Record<string, unknown>; system?: Record<string, unknown> };
  try {
    msg = JSON.parse(payload.toString("utf8"));
  } catch {
    return;
  }
  const info = (msg as { info?: Record<string, unknown> }).info;
  if (info && typeof info === "object" && info.command === "get_version") {
    const fw = firmwareFromVersionReport(info);
    if (fw) pc.firmware.set(serial, fw);
  }
  for (const body of [msg.print, msg.system]) {
    const key = `${serial}:${String(body?.command)}:${String(body?.sequence_id)}`;
    if (body?.result !== undefined && pc.answers.has(key)) pc.answers.set(key, { result: String(body.result), reason: String(body.reason ?? "") });
  }
  const merged = mergeReport(pc.accum.get(serial), msg.print);
  if (!merged) return;
  pc.accum.set(serial, merged);
  pc.reports.set(serial, (pc.reports.get(serial) ?? 0) + 1);

  const status = deriveStatus(merged, serial);
  const db = (await platform().tenants.getDb(orgId)) as Kysely<DigifabDB>;

  // What state did we last see this printer in? `pc.lastState` only knows what
  // THIS process has seen, so after a restart it is empty and every printer
  // looks brand new — an ongoing print then reads as one that just started, and
  // the observed-print recorder below opens a duplicate row for it. The LAN
  // path already reads the previous state back from the database before
  // overwriting it; the cloud path did not, which is why a promote and a canary
  // roll each announced "Print started" mid-print (2026-08-29).
  //
  // Read BEFORE putBambuStatus, which overwrites the row with the new state.
  let lastKnownAt: Date | null = null;
  let prevState = pc.lastState.get(serial);
  if (prevState === undefined) {
    const row = await db
      .selectFrom("digifab_bambu_status")
      .select(["state", "updated_at"])
      .where("connection_id", "=", connId)
      .where("serial", "=", serial)
      .executeTakeFirst()
      .catch(() => undefined);
    if (row?.state) prevState = row.state;
    lastKnownAt = row?.updated_at ?? null;
  }

  const file = (typeof merged.subtask_name === "string" && merged.subtask_name) || (typeof merged.gcode_file === "string" ? (merged.gcode_file as string) : null);
  await fireRulesFor(db, orgId, connId, serial, status, prevState ?? null, file, merged, lastKnownAt);
  await putBambuStatus(db, connId, serial, status);
  // The address the printer reports for itself (full report only; the last one seen is kept by `accum`): its camera needs it.
  const ip = addressFromNet(merged.net);
  if (ip) await rememberReportedAddress(db, connId, serial, ip).catch(() => {});
  // Store the full live report (raw). The network block (name, hardware address) is not kept.
  const { net: _net, ...kept } = merged;
  await db.updateTable("digifab_bambu_status").set({ report: JSON.stringify(kept) as unknown as Record<string, unknown> }).where("connection_id", "=", connId).where("serial", "=", serial).execute().catch(() => {});

  // Record an OBSERVED print on the printing → completed/failed transition, so a
  // print started from Bambu Studio (cloud Bambu is monitor-only) still lands in
  // history. Only when we actually saw it printing first — so the first report
  // after connect (an already-idle/finished printer) doesn't log a phantom.
  const newState = status.state ?? "";
  const prev = prevState;
  const startEpoch = Number(merged.gcode_start_time);
  const seen = await recordObservedTransition(db, orgId, connId, serial, {
    prev, newState, file, start: pc.printStart.get(serial),
    gcodeStartedAt: Number.isFinite(startEpoch) && startEpoch > 0 ? new Date(startEpoch * 1000) : null,
  });
  if (seen === "started") pc.printStart.set(serial, { file, at: new Date() });
  else if (seen === "ended") {
    const start = pc.printStart.get(serial);
    pc.printStart.delete(serial);
    // Whoever started it, the spools loaded on this printer pay for it, once (#9953).
    await noteBambuPrintEnded(db, orgId, connId, serial, {
      outcome: newState === "completed" ? "completed" : "failed", report: merged, file: start?.file ?? file, startedAt: start?.at ?? null,
      refreshTasks: () => dumpAndStoreCloudTasks(connId, orgId, pc.region, pc.token),
    }).catch((e) => console.warn(`[digifab] print draw failed (${serial}):`, (e as Error).message));
  }
  await followTraysIfChanged(db, orgId, connId, serial, merged);
  if (newState) pc.lastState.set(serial, newState);
  // Last, and slow while it hears a command's answer: the reports after this one are read meanwhile.
  await noteFilamentReport(orgId, db, connId, serial, merged);
}

/** Fetch the cloud print-history, dump it to the logs (so we can see every field),
 *  and store every task raw (keyed by task id) — the model name, cover, weight,
 *  time live here, not in the MQTT report. */
const HISTORY_ERROR = "error: print history: ";

/** Say on the connection why the print history could not be read, or clear that
 *  note once it can. Written only when it changes: the pump asks on every
 *  reconnect. An empty answer is a quiet success, not a note. */
async function noteHistoryState(orgId: string, connId: string, message: string | null): Promise<void> {
  const store = platform().devices.connections();
  const conn = await store.get(orgId, connId);
  if (!conn) return;
  const had = typeof conn.last_sync_status === "string" && conn.last_sync_status.startsWith(HISTORY_ERROR);
  if (message === null) {
    if (had) await store.setProbe(orgId, connId, conn.capabilities, "ok");
    return;
  }
  const status = HISTORY_ERROR + message;
  if (conn.last_sync_status !== status) await store.setProbe(orgId, connId, conn.capabilities, status);
}

export async function dumpAndStoreCloudTasks(connId: string, orgId: string, region: string, token: string, cloud?: BambuCloud): Promise<void> {
  const r = (BAMBU_REGIONS as readonly string[]).includes(region) ? (region as BambuRegion) : "Other";
  let raw: unknown;
  try {
    raw = await (cloud ?? new BambuCloud(r)).rawTasks(token, 50);
    if (!raw || typeof raw !== "object" || !Array.isArray((raw as { hits?: unknown }).hits)) throw new Error("Bambu answered the print history in a shape Cobblr does not know");
  } catch (e) {
    const message = e instanceof Error && !(e instanceof BambuCloudError) ? e.message : explainBambuListFailure(e, "print history");
    await noteHistoryState(orgId, connId, message).catch(() => {});
    throw new Error(message);
  }
  const hits = (raw as { hits: Record<string, unknown>[] }).hits;
  await noteHistoryState(orgId, connId, null).catch(() => {});
  if (hits.length === 0) return;
  const db = (await platform().tenants.getDb(orgId)) as Kysely<DigifabDB>;
  let stored = 0;
  for (const t of hits) {
    const taskId = String(t.id ?? t.designId ?? "");
    if (!taskId) continue;
    const rawVal = JSON.stringify(t) as unknown as Record<string, unknown>;
    await db
      .insertInto("digifab_bambu_tasks")
      .values({ connection_id: connId, task_id: taskId, raw: rawVal })
      .onConflict((oc) => oc.columns(["connection_id", "task_id"]).doUpdateSet({ raw: rawVal, captured_at: new Date() }))
      .execute()
      .then(() => { stored++; })
      .catch((e) => console.warn(`[digifab] task store failed (${taskId}):`, (e as Error).message));
  }
  console.log(`[bambu-dump] stored ${stored} cloud tasks for ${connId}`);
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Bambu `print` report → our normalized live status. */
export function deriveStatus(p: Record<string, unknown>, serial = ""): BambuLiveStatus {
  const nozzleActual = num(p.nozzle_temper);
  const bedActual = num(p.bed_temper);
  const chamberActual = hasNoChamberSensor(serial) ? null : num(p.chamber_temper);
  // A print being prepared has printed nothing: a 100 % there is the last job's.
  const leftOver = (p.gcode_state === "PREPARE" || p.gcode_state === "SLICING") && num(p.mc_percent) === 100;
  return {
    state: typeof p.gcode_state === "string" ? mapCloudPrintStatus(p.gcode_state, true, Number(p.print_error) === CANCELLED_ERROR) : null,
    stage: null,
    temps: {
      nozzle: nozzleActual != null ? { actual: nozzleActual, target: num(p.nozzle_target_temper) ?? undefined } : null,
      bed: bedActual != null ? { actual: bedActual, target: num(p.bed_target_temper) ?? undefined } : null,
      chamber: chamberActual != null ? { actual: chamberActual } : null,
    },
    progress: leftOver ? null : num(p.mc_percent),
    remaining_min: num(p.mc_remaining_time),
    layer_num: num(p.layer_num),
    total_layers: num(p.total_layer_num),
  };
}
