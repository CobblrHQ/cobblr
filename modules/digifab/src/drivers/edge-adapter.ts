// Edge-adapter driver — the escape hatch for managers the declarative
// HTTP engine can't express (MQTT, handshake auth, binary). The user runs
// a tiny bridge at the edge; digifab speaks a FIXED webhook contract to it
// and the bridge translates to the real machine. Pure coordinate-not-
// control: digifab only ever HTTPs to the bridge.
//
// The connection's base_url IS the bridge URL. Contract the bridge serves:
//   GET  {base}/devices            → [ { id, name, state, enabled? } ]
//   POST {base}/upload  (multipart "file") → { fileId }
//   POST {base}/submit  { fileId, target? } → { jobId, queued? }
//   GET  {base}/status/{jobId}     → { state, progress? }
//   POST {base}/command { command, params } → { ok, ref? }   (actuator; optional)
//   GET/POST {base}/arm/{deviceId}/… → a robot arm, through familyRequest
//        (families/arms/edge-arm.ts); optional
//
// `edge_adapter` is a BUILT-IN driver key (always available); no install
// needed — just create a connection pointing base_url at your bridge.

import { familyStationKinds } from "../core/families.js";
import { createHash, randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LaserSetupSchema, LaserCommissionSchema, type LaserSetup, type LaserCommission } from "@cobblr/platform-contract/laser-setup";
import { EdgeUnsupported } from "@cobblr/platform-contract";
import { BedNotClear, DriverSaid, sentenceIn } from "../job-truth.js";
import { ReviewRequired, InterruptedStart } from "./job-review.js";
import type {
  CommandResult,
  ControlDef,
  DeviceVersions,
  ConnectionResult,
  ManagerConfig,
  MachineDriver,
  DeviceTemps,
  DeviceJob,
  JobReview,
  JobState,
  JobStatus,
  PlacementResolution,
  RemoteDevice,
  RemoteFile,
  RemoteFileInfo,
  SubmitArgs,
  PrintFileOptions,
  SubmitResult,
  UploadResult,
} from "./types.js";
import { CORE_STATION_KINDS } from "./types.js";
import { machineFetch } from "./machine-fetch.js";
import { edgeInstanceOf } from "@cobblr/platform-contract/edge-bridge-client";
import { bridgeSaidNo, commandFailed } from "../start-outcome.js";
import { classify } from "../state.js";
import { requireFilamentSourceSupport } from "../job-filament-sources.js";
import { uploadTimeoutMs } from "./timeouts.js";

/** A relay transport — when present, the driver routes its edge-adapter calls
 *  through it (the cloud→edge tunnel) instead of dialing the bridge directly.
 *  Supplied by the caller (which holds platform().edge + the orgId), so this
 *  pure driver stays platform-free. Returns the agent's { status, body }. */
/** A start waits at the bridge for the printer to show the job. */
const START_TIMEOUT_MS = 60_000;

const refusal = (status: number, body: unknown, sentence: string): DriverSaid =>
  (body as { code?: unknown } | null)?.code === "bed_not_clear" ? new BedNotClear(sentence) : new DriverSaid(status, sentence);

export type EdgeRelay = (req: { method: string; path: string; body?: unknown; timeoutMs?: number; file?: { path: string; sha256: string; size: number } }) => Promise<{ status: number; body: unknown }>;

const JOB_STATES = new Set<JobState>([
  "idle", "queued", "printing", "paused", "completed", "failed", "cancelled", "awaiting-assignment", "unknown",
]);

function coerceState(raw: unknown): JobState {
  const s = String(raw ?? "").toLowerCase();
  if (JOB_STATES.has(s as JobState)) return s as JobState;
  if (/print|run|start/.test(s)) return "printing";
  if (/done|complete|finish|success/.test(s)) return "completed";
  if (/cancel|abort/.test(s)) return "cancelled";
  if (/fail|error/.test(s)) return "failed";
  if (/pause/.test(s)) return "paused";
  if (/queue|pending|schedul/.test(s)) return "queued";
  return "unknown";
}

/** Coerce a bridge's free-form temps JSON into DeviceTemps. Display-only; drops
 *  anything malformed rather than throwing. */
/** A bridge device's `versions` block: the strings it gave, each a version's
 *  own words (no control characters, bounded), or null when it gave none. */
function coerceVersions(raw: unknown): DeviceVersions | null {
  if (!raw || typeof raw !== "object") return null;
  const out: DeviceVersions = {};
  for (const k of ["firmware", "software", "controller", "model"] as const) {
    const v = (raw as Record<string, unknown>)[k];
    if (typeof v === "string" && v.trim() && !/[\x00-\x1f]/.test(v)) out[k] = v.trim().slice(0, 120);
  }
  return Object.keys(out).length ? out : null;
}

function coerceTemps(raw: unknown): DeviceTemps | null {
  if (!raw || typeof raw !== "object") return null;
  const pair = (v: unknown): { actual: number; target?: number } | null => {
    if (!v || typeof v !== "object") return null;
    const o = v as { actual?: unknown; target?: unknown };
    if (typeof o.actual !== "number" || !Number.isFinite(o.actual)) return null;
    return typeof o.target === "number" && Number.isFinite(o.target)
      ? { actual: o.actual, target: o.target }
      : { actual: o.actual };
  };
  const r = raw as Record<string, unknown>;
  const out: DeviceTemps = {};
  const nozzle = pair(r.nozzle); if (nozzle) out.nozzle = nozzle;
  const bed = pair(r.bed); if (bed) out.bed = bed;
  const chamber = pair(r.chamber); if (chamber) out.chamber = chamber;
  if (Array.isArray(r.tools)) {
    const tools: NonNullable<DeviceTemps["tools"]> = [];
    for (const raw of r.tools.slice(0, 32)) {
      if (!raw || typeof raw !== "object") continue;
      const t = raw as Record<string, unknown>;
      const temperature = pair(t);
      if (typeof t.id !== "string" || !t.id || !temperature) continue;
      const f = t.filament && typeof t.filament === "object" ? t.filament as Record<string, unknown> : {};
      const filament = {
        ...(typeof f.material === "string" && f.material ? { material: f.material.slice(0, 120) } : {}),
        ...(typeof f.vendor === "string" && f.vendor ? { vendor: f.vendor.slice(0, 120) } : {}),
        ...(typeof f.color === "string" && /^#[0-9a-f]{6}$/i.test(f.color) ? { color: f.color } : {}),
      };
      tools.push({ id: t.id.slice(0, 120), ...temperature, ...(Object.keys(filament).length ? { filament } : {}) });
    }
    if (tools.length) out.tools = tools;
  }
  return out.nozzle || out.bed || out.chamber || out.tools ? out : null;
}

function coerceJob(raw: unknown): DeviceJob | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const out: DeviceJob = {
    ...(num(r.fractionPrinted) != null ? { fractionPrinted: num(r.fractionPrinted) } : {}),
    ...(num(r.currentLayer) != null ? { currentLayer: num(r.currentLayer) } : {}),
    ...(num(r.timeLeftSec) != null ? { timeLeftSec: num(r.timeLeftSec) } : {}),
    ...(num(r.durationSec) != null ? { durationSec: num(r.durationSec) } : {}),
  };
  return Object.keys(out).length ? out : null;
}

/** What a bridge's answer says about the PRINTER (#9877). The bridge answers for every machine it
 *  fronts, so "the bridge answered" is not "the printer answered": a device whose state the bridge
 *  could not read (null or unknown) is a printer that did not respond, switched off or elsewhere. */
export function bridgeVerdict(devices: ReadonlyArray<{ state?: unknown }>, host: string): ConnectionResult {
  const where = host ? ` at ${host}` : "";
  if (devices.length === 0) return { ok: false, detail: `the bridge answered, but it lists no printer${where}`, capabilities: { routing: false } };
  // A bridge lists the printers it is set up for, switched off or not: "offline" is a printer that did not answer.
  const unread = devices.every((d) => d.state == null || d.state === "" || d.state === "unknown" || classify(String(d.state)) === "offline");
  if (unread) return { ok: false, detail: `the bridge answered, but the printer${where} did not: it could not read its state`, capabilities: { routing: false } };
  return { ok: true, capabilities: { routing: false } };
}

export class EdgeAdapterDriver implements MachineDriver {
  readonly filamentSourceKind?: "bambu";
  readonly benchInstrument?:boolean;
  readonly laserBackend: MachineDriver["laserBackend"];
  readonly printProcess: MachineDriver["printProcess"];
  cancelJob?: (jobId: string) => Promise<void>;
  pauseJob?: (jobId: string) => Promise<void>;
  resumeJob?: (jobId: string) => Promise<void>;
  private knownReviewRequired: boolean;
  private knownPrintReview: boolean;
  private knownCncReview: boolean;
  private readonly cncReviewIsJobId: boolean;
  private knownCutterReview: boolean;
  private base: string;
  private token: string | null;
  private relay: EdgeRelay | null;
  /** Tunnel mode only: the instance segment ("/voron") parsed from a
   *  `cobblr-edge://<instanceId>` base_url. ONE bridge fronts MANY machines, each
   *  a named instance; the relay carries one channel per workspace, so requests
   *  must say WHICH instance — we prefix the edge-adapter path with it. Empty for
   *  a bare `cobblr-edge://` (single-instance bridge picks its only one). */
  private tunnelPrefix: string;
  /** The printer's own address from the connection's settings, for saying which one did not answer. */
  private readonly printerHost: string;
  constructor(cfg: ManagerConfig, relay?: EdgeRelay | null) {
    const edge = cfg.extra?.creds?.edge as Record<string, unknown> | undefined;
    const config = (edge?.config ?? {}) as Record<string, unknown>;
    this.filamentSourceKind = edge?.driver === "bambu" ? "bambu" : undefined;
    this.printerHost = [edge?.host, edge?.address, config.host, config.address, config.url, config.baseUrl].find((v): v is string => typeof v === "string" && v.length > 0) ?? "";
    this.benchInstrument = edge?.driver ? ["scpi","riden","esphome-bench","sigrok"].includes(String(edge.driver)) : undefined;
    this.laserBackend = edge?.driver === "gcode-laser" ? "gcode" : edge?.driver === "ruida" ? "ruida" : edge?.driver === "galvo" ? "galvo" : undefined;
    this.knownCutterReview = edge?.driver === "cutter";
    this.printProcess = edge?.driver === "sdcp" ? "resin" : edge?.driver === "ipp" ? "large-format" : edge?.driver === "snapmaker" || edge?.driver === "moonraker" && edge.profile === "snapmaker-u1" ? "fdm" : undefined;
    this.knownPrintReview = edge?.driver === "ipp" || edge?.driver === "sdcp" || edge?.driver === "snapmaker" || edge?.driver === "moonraker" && edge.profile === "snapmaker-u1";
    this.cncReviewIsJobId = edge?.driver === "cnc";
    this.knownCncReview = this.cncReviewIsJobId;
    this.knownReviewRequired = edge?.driver === "lightburn" || this.knownPrintReview || this.knownCutterReview || this.knownCncReview || this.laserBackend != null;
    if (this.knownPrintReview || this.knownCncReview) {
      const control = async (id: string) => {
        const result = await this.runControl("", id, {});
        if (!result.ok) throw new Error(result.detail || "The printer did not accept the control.");
      };
      this.cancelJob = async jobId => {
        try { const result = await this.runControl("", "stop", this.printProcess === "large-format" ? {jobId} : {}); if (!result.ok) throw new Error(result.detail || "The printer did not accept Stop."); }
        catch (error) { if ((await this.getJobStatus(jobId).catch(() => null))?.state !== "idle") throw error; }
      };
      this.pauseJob = () => control("pause");
      this.resumeJob = () => control("resume");
    }
    this.base = cfg.baseUrl.replace(/\/+$/, "");
    // Optional shared-secret: sent as a Bearer if the connection stored an apiKey.
    this.token = cfg.apiKey ?? null;
    this.relay = relay ?? null;
    const instance = edgeInstanceOf(this.base);
    this.tunnelPrefix = instance ? `/${instance}` : "";
  }

  /** One call on the bridge contract for a family's own routes (a robot
   *  arm's /arm/…): the family parses the answer and holds its own rules
   *  (families/arms/edge-arm.ts). */
  async familyRequest(method: "GET" | "POST", path: string, opts: { body?: unknown; timeoutMs?: number } = {}): Promise<unknown> {
    return this.req(method, path, opts);
  }

  async productionRequest(operation: string, args: Record<string, unknown>): Promise<unknown> {
    return this.req("POST", "/production", { body: { operation, args }, timeoutMs: 30_000 });
  }

  async identifyBench():Promise<{identity:string;profile:string}>{
    const result=await this.req("GET","/bench/identify");
    const { z }=await import("zod");
    return z.object({identity:z.string().min(1).max(512),profile:z.enum(["psu","dmm","rigol-ds1000z","riden","sigrok"])}).parse(result);
  }
  async captureBench(input:import("../bench-model.js").CaptureInput):Promise<import("../bench-model.js").BenchReport>{
    const {BenchReportSchema,CaptureRequest}=await import("../bench-model.js");
    return BenchReportSchema.parse(await this.req("POST","/bench/capture",{body:CaptureRequest.parse(input),timeoutMs:30000}));
  }
  async readBench():Promise<import("../bench-model.js").BenchReport>{
    const {BenchReportSchema}=await import("../bench-model.js");
    return BenchReportSchema.parse(await this.req("GET","/bench",{timeoutMs:30000}));
  }

  async getLaserSetup():Promise<LaserSetup>{
    if(!this.laserBackend)throw new Error("Choose a direct bridge laser for station setup.");
    return LaserSetupSchema.parse(await this.req("GET","/laser/setup"));
  }
  async homeLaser(checkMotionAllowed?:()=>Promise<void>):Promise<LaserSetup>{
    return this.setupMotion("/laser/home",{},checkMotionAllowed);
  }
  async commissionLaser(configuration:LaserCommission,checkMotionAllowed?:()=>Promise<void>):Promise<LaserSetup>{
    return this.setupMotion("/laser/commission",LaserCommissionSchema.parse(configuration),checkMotionAllowed);
  }
  private async setupMotion(path:string,body:unknown,checkMotionAllowed?:()=>Promise<void>):Promise<LaserSetup>{
    if(!this.laserBackend||!checkMotionAllowed)throw new Error("Use this laser's authorized station for setup.");
    await checkMotionAllowed();
    try{
      const report=LaserSetupSchema.parse(await this.req("POST",path,{body,timeoutMs:65000}));
      await checkMotionAllowed();return report;
    }catch(error){await this.req("POST","/control",{body:{id:"stop",params:{}}}).catch(()=>{});throw error;}
  }
  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return this.token ? { ...extra, authorization: `Bearer ${this.token}` } : extra;
  }

  /** The live controls the bridge's driver declares (pause/resume/stop + …).
   *  Best-effort — [] if the bridge/driver has none. */
  async listControls(): Promise<ControlDef[]> {
    try {
      const data = (await this.req("GET", "/controls")) as ControlDef[];
      return Array.isArray(data) ? data : [];
    } catch (error) {
      if (!this.unsupported(error)) throw error;
      return [];
    }
  }

  /** Run a declared control through the bridge. */
  async runControl(_deviceId: string, id: string, params: Record<string, unknown>): Promise<CommandResult> {
    if (this.laserBackend && !["frame", "pause", "resume", "stop"].includes(id)) return { ok: false, noAnswer: false, detail: "Choose a direct laser control." };
    const cutter = await this.jobReviewRequired() && await this.jobReviewKind() === "cutter";
    if (cutter && !["frame", "pause", "resume", "stop", "confirm-idle"].includes(id)) return { ok: false, noAnswer: false, detail: "Choose a cutter station control." };
    if (!this.laserBackend && !cutter && !(this.knownCncReview && ["stop", "cancel", "pause", "resume", "frame"].includes(id)) && await this.jobReviewRequired() && !(await this.jobReviewKind() === "print" && ["stop", "pause", "resume"].includes(id))) return { ok: false, noAnswer: false, detail: "Approve Start at the machine's station." };
    const { checkMotionAllowed, ...wireParams } = params;
    const motionGated = (this.laserBackend || cutter) && ["frame", "confirm-idle"].includes(id) || this.knownCncReview && id === "frame";
    const check = motionGated && typeof checkMotionAllowed === "function" ? checkMotionAllowed as () => Promise<void> : undefined;
    if (motionGated && !check) return { ok: false, noAnswer: false, detail: "Frame the reviewed queued job at this laser." };
    try {
      await check?.();
      let r: { ok?: boolean; ref?: string; detail?: string; noAnswer?: boolean };
      try {
        r = await this.req("POST", "/control", { body: { id, params: wireParams }, ...(this.laserBackend === "galvo" && id === "frame" ? {timeoutMs:65000} : {}) }) as typeof r;
        await check?.();
      } catch (e) {
        if (check) await this.req("POST", "/control", { body: { id: "stop", params: {} } }).catch(() => {});
        throw e;
      }
      return r?.ok ? { ok: true, ref: r.ref ?? id } : bridgeSaidNo(r, "control not accepted");
    } catch (e) {
      return commandFailed(e);
    }
  }

  /** Start a file already on the machine's storage (no re-upload), via the bridge. */
  async printFile(_deviceId: string, name: string, opts: PrintFileOptions = {}): Promise<CommandResult> {
    if (await this.jobReviewRequired()) return { ok: false, noAnswer: false, detail: "Approve at the laser's station." };
    try {
      await requireFilamentSourceSupport(this, opts.filament_sources ?? []);
      const body = { name, ...(opts.filament_sources ? { filament_sources: opts.filament_sources } : {}), ...(opts.bedClear ? { bed_clear: true } : {}) };
      const r = (await this.req("POST", "/print", { body, timeoutMs: START_TIMEOUT_MS })) as { ok?: boolean; ref?: string; detail?: string; noAnswer?: boolean; code?: string };
      return r?.ok ? { ok: true, ref: r.ref } : bridgeSaidNo(r, "print not accepted");
    } catch (e) {
      return commandFailed(e);
    }
  }

  /** The gcode files already on the machine's storage, via the bridge. Best-
   *  effort — [] if the driver doesn't list files. Cobblr caches this. */
  async listFiles(): Promise<RemoteFile[]> {
    try {
      const data = (await this.req("GET", "/files")) as RemoteFile[];
      return Array.isArray(data) ? data : [];
    } catch (error) {
      if (!this.unsupported(error)) throw error;
      return [];
    }
  }

  /** Slicer metadata for one on-disk file (name goes in the path — the bridge
   *  router doesn't pass query strings). Best-effort → null. */
  async fileInfo(_deviceId: string, name: string): Promise<RemoteFileInfo | null> {
    try {
      const data = (await this.req("GET", `/fileinfo/${encodeURIComponent(name)}`)) as RemoteFileInfo | null;
      return data && typeof data === "object" ? data : null;
    } catch (error) {
      if (!this.unsupported(error)) throw error;
      return null;
    }
  }

  /** Grab one JPEG camera frame (the bridge returns it base64 over the JSON
   *  contract). Best-effort — null if the driver/printer has no camera. */
  async getCameraFrame(): Promise<Buffer | null> {
    try {
      const data = (await this.req("GET", "/camera")) as { jpeg_b64?: string };
      return data?.jpeg_b64 ? Buffer.from(data.jpeg_b64, "base64") : null;
    } catch (error) {
      if (!this.unsupported(error)) throw error;
      return null;
    }
  }

  /** Local failure model on the bridge (grabs its own frame + runs ONNX). Null
   *  when the bridge has no model loaded (501/unsupported) or can't grab a frame,
   *  so the caller falls back to the vision-AI path. */
  async detectFailure(): Promise<{ probability: number } | null> {
    try {
      const data = (await this.req("GET", "/detect")) as { probability?: number } | null;
      return data && typeof data.probability === "number" ? { probability: data.probability } : null;
    } catch (error) {
      if (!this.unsupported(error)) throw error;
      return null;
    }
  }

  private unsupported(error: unknown): boolean {
    return error instanceof DriverSaid && [404, 501].includes(error.status);
  }

  /** One transport for every contract call. Tunnel mode routes through the relay
   *  (the body is JSON; an upload rides as { filename, data_b64 }); direct mode
   *  dials the bridge (an upload is multipart). */
  private async req(method: string, path: string, opts: { body?: unknown; timeoutMs?: number; file?: { bytes: Uint8Array; filename: string } } = {}): Promise<unknown> {
    if (this.relay) {
      const body = opts.file
        ? { filename: opts.file.filename, data_b64: Buffer.from(opts.file.bytes).toString("base64") }
        : opts.body;
      // Prefix the instance so one bridge (one workspace channel) routes the call
      // to the right machine: "/voron" + "/devices" → "/voron/devices".
      const r = await this.relay({ method, path: this.tunnelPrefix + path, body, ...(opts.timeoutMs ? {timeoutMs:opts.timeoutMs} : {}) });
      if (r.status >= 400) {
        // The bridge says why in a sentence (an allowlist refusal, a service
        // that did not answer). Keep its words; a 403 from the bridge is not a
        // refused key.
        const said = sentenceIn(r.body);
        throw refusal(r.status, r.body, said || `The bridge refused this request (HTTP ${r.status}).`);
      }
      return r.body ?? null;
    }
    let fetchBody: FormData | string | undefined;
    const headers = this.headers();
    if (opts.file) {
      const form = new FormData();
      form.append("file", new Blob([opts.file.bytes]), opts.file.filename);
      fetchBody = form;
    } else if (opts.body !== undefined) {
      fetchBody = JSON.stringify(opts.body);
      headers["content-type"] = "application/json";
    }
    const res = await machineFetch(this.base + path, { method, headers, body: fetchBody, signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw refusal(res.status, body, sentenceIn(body) || `The bridge refused the request (HTTP ${res.status}).`);
    }
    return res.status === 204 ? null : res.json().catch(() => null);
  }

  async testConnection(): Promise<ConnectionResult> {
    try {
      const probe = randomUUID();
      const answer = await this.req("GET", `/devices?probe=${encodeURIComponent(probe)}`) as {
        probe?: unknown; observed_at?: unknown; devices?: unknown; failure?: unknown;
      } | null;
      const unverified: ConnectionResult = { ok: false, detail: "No fresh machine answer for this test. The bridge must support a live device probe; a saved state is not a test.", capabilities: { routing: false } };
      if (answer?.probe !== probe) return unverified;
      const failure = answer.failure;
      if (failure === "no_answer") return { ok: false, detail: `No answer at ${this.printerHost || "the machine address"}.`, capabilities: { routing: false } };
      if (failure === "wrong_key") return { ok: false, detail: "The machine refused the stored key.", capabilities: { routing: false } };
      if (failure === "wrong_kind") return { ok: false, detail: "The address answered, but it is another kind of machine.", capabilities: { routing: false } };
      if (typeof answer.observed_at !== "number" || !Number.isFinite(answer.observed_at) || !Array.isArray(answer.devices)) return unverified;
      return bridgeVerdict(answer.devices, this.printerHost);
    } catch (e) {
      const detail = e instanceof DriverSaid
        ? e.status === 401 ? "The bridge refused the stored key." : e.status === 403 ? "The bridge refused access; the machine was not tested." : `The bridge answered but could not complete this test (HTTP ${e.status}).`
        : `No answer at ${this.printerHost || "the machine address"}.`;
      return { ok: false, detail, capabilities: { routing: false } };
    }
  }

  async listDevices(): Promise<RemoteDevice[]> {
    const data = (await this.req("GET", "/devices")) as Array<Record<string, unknown>>;
    return (Array.isArray(data) ? data : []).map((d) => ({
      id: String(d.id ?? ""),
      name: String(d.name ?? "device"),
      ...(typeof d.serial === "string" ? { serial: d.serial } : {}),
      enabled: d.enabled !== false,
      station_kind: typeof d.station_kind === "string" && ((CORE_STATION_KINDS as readonly string[]).includes(d.station_kind) || familyStationKinds().has(d.station_kind)) ? d.station_kind : undefined,
      camera_available: d.camera_available === true,
      state: (d.state as string | undefined) ?? null,
      state_why: typeof d.why === "string" ? d.why.slice(0, 300) : null,
      tags: [],
      temps: coerceTemps(d.temps),
      job: coerceJob(d.job),
      stage: typeof d.stage === "string" && d.stage ? d.stage : null,
      raw: d.raw && typeof d.raw === "object" ? (d.raw as Record<string, unknown>) : null,
      versions: coerceVersions(d.versions),
    }));
  }

  /** What each device runs, as the bridge reports it on the device list. A
   *  bridge too old to report leaves every device unread. */
  async readVersions(): Promise<Array<DeviceVersions & { deviceId: string }>> {
    return (await this.listDevices()).flatMap((d) => (d.versions ? [{ deviceId: d.id, ...d.versions }] : []));
  }

  async setDeviceEnabled(): Promise<void> {
    // Optional in the contract; no-op keeps state-sync best-effort.
  }

  async supportsAmsSlots(): Promise<boolean> {
    try {
      const data = await this.req("GET", "/capabilities") as { capabilities?: unknown; "ams-slots"?: unknown };
      return data?.["ams-slots"] === true || Array.isArray(data?.capabilities) && data.capabilities.includes("ams-slots");
    } catch { return false; }
  }

  async jobReviewRequired(): Promise<boolean> {
    if (this.knownReviewRequired) return true;
    try {
      const data = await this.req("GET", "/capabilities") as { jobReview?: boolean; jobReviewKind?: unknown };
      if (data?.jobReviewKind === "print") this.knownPrintReview = true;
      if (data?.jobReviewKind === "cnc") this.knownCncReview = true;
      if (data?.jobReviewKind === "cutter") this.knownCutterReview = true;
      return this.knownReviewRequired || data?.jobReview === true;
    } catch (e) {
      const unsupported = e instanceof DriverSaid ? [404, 501].includes(e.status) : e instanceof Error && /adapter GET \/capabilities → (?:404|501)(?::|$)/.test(e.message);
      if (unsupported) {
        const devices = await this.listDevices();
        return this.knownReviewRequired || devices.some(device => device.id === "lightburn" || device.name === "LightBurn");
      }
      throw e;
    }
  }

  async jobReviewKind(): Promise<"laser" | "print" | "cnc" | "cutter"> {
    if (this.knownCncReview) return "cnc";
    if (this.knownCutterReview) return "cutter";
    if (this.knownPrintReview) return "print";
    if (this.knownReviewRequired) return "laser";
    const data = await this.req("GET", "/capabilities") as { jobReviewKind?: unknown };
    return data?.jobReviewKind === "cnc" ? "cnc" : data?.jobReviewKind === "cutter" ? "cutter" : data?.jobReviewKind === "print" ? "print" : "laser";
  }

  async prepareJob(file: Uint8Array, filename: string): Promise<JobReview> {
    return await this.upload("/prepare", file, filename) as JobReview;
  }

  async getJobReview(fileId: string): Promise<JobReview> {
    return await this.req("GET", `/review/${encodeURIComponent(fileId)}`) as JobReview;
  }

  async uploadFile(file: Uint8Array, filename: string): Promise<UploadResult> {
    const data = await this.upload("/upload", file, filename) as { fileId?: string };
    return { fileId: data?.fileId ?? filename, filename };
  }

  private async upload(path: string, file: Uint8Array, filename: string): Promise<unknown> {
    if (this.relay) {
      // Through a bridge the file goes on its blob channel, never inside the
      // relay's JSON (a database row, capped at 20 MB, where a real 3MF did not
      // fit). A bridge too old for files gets it the old way.
      const spool = join(tmpdir(), `cobblr-upload-${randomUUID()}`);
      try {
        await writeFile(spool, file);
        const r = await this.relay({
          method: "POST",
          path: this.tunnelPrefix + path,
          body: { filename },
          file: { path: spool, sha256: createHash("sha256").update(file).digest("hex"), size: file.length },
          timeoutMs: uploadTimeoutMs(file.length),
        });
        if (r.status >= 400) {
          const said = sentenceIn(r.body);
          throw said ? new DriverSaid(r.status, said) : new Error(`adapter POST ${this.tunnelPrefix}/upload → ${r.status} (tunnel)`);
        }
        return r.body;
      } catch (e) {
        if (!(e instanceof EdgeUnsupported)) throw e;
      } finally {
        await unlink(spool).catch(() => {});
      }
    }
    return this.req("POST", path, { file: { bytes: file, filename }, timeoutMs: uploadTimeoutMs(file.length) });
  }

  async resolvePlacement(): Promise<PlacementResolution> {
    return { kind: "none", matchedName: null, deviceIds: [] };
  }

  async submitJob(args: SubmitArgs): Promise<SubmitResult> {
    await requireFilamentSourceSupport(this, args.filament_sources ?? []);
    if (await this.jobReviewRequired() && !args.approval) throw new ReviewRequired("Approve at the laser's station.");
    const cutter = await this.jobReviewRequired() && await this.jobReviewKind() === "cutter";
    if ((this.laserBackend || this.knownCncReview || cutter || ["resin", "large-format"].includes(this.printProcess ?? "")) && !args.checkStartAllowed) throw new ReviewRequired("Approve at the machine's station.");
    const check = args.checkStartAllowed;
    await check?.();
    let data: { jobId?: string; queued?: boolean } | undefined;
    try {
      data = await this.req("POST", "/submit", {
        timeoutMs: START_TIMEOUT_MS,
        body: { ...(args.filament_sources ? { filament_sources: args.filament_sources } : {}), ...(args.approval ? { approval: args.approval } : {}), fileId: args.fileId, target: args.deviceId ?? args.tag ?? null, ...(args.idempotencyKey ? { idempotencyKey: args.idempotencyKey } : {}), ...(args.bedClear ? { bed_clear: true } : {}) },
      }) as typeof data;
      await check?.();
    } catch (e) {
      if (this.laserBackend || this.knownCncReview || cutter || ["resin", "large-format"].includes(this.printProcess ?? "")) await this.req("POST", "/control", { body: { id: "stop", params: {} } }).catch(() => {});
      const ambiguous = !(e instanceof DriverSaid) || e.status === 408 || e.status >= 500;
      const interruptedJobId=data?.jobId??(this.cncReviewIsJobId&&ambiguous?args.fileId:undefined);
      if(this.knownCncReview && interruptedJobId) throw new InterruptedStart(e instanceof Error?e.message:"The station withdrew Start. Check the CNC controller.",interruptedJobId);
      if ((cutter || this.printProcess === "large-format") && data?.jobId) return { jobId: data.jobId, deviceId: args.deviceId ?? null, queued: true, status: "queued", interrupted: true };
      throw e;
    }
    const jobId = data?.jobId ?? null;
    const queued = data?.queued ?? !!jobId;
    return { jobId, deviceId: args.deviceId ?? null, queued, status: queued ? "queued" : "awaiting-assignment" };
  }

  async getJobStatus(jobId: string): Promise<JobStatus> {
    const data = (await this.req("GET", `/status/${encodeURIComponent(jobId)}`)) as { state?: unknown; progress?: unknown; elapsedSec?: unknown; message?: unknown; toolSeconds?: unknown };
    const p = Number(data?.progress);
    return {
      jobId,
      state: coerceState(data?.state),
      progress: Number.isFinite(p) ? (p > 1 ? p / 100 : p) : null,
      deviceId: null,
      elapsedSec: Number.isFinite(data.elapsedSec) ? Number(data.elapsedSec) : null,
      message: typeof data.message === "string" ? data.message : undefined,
      raw: data,
    };
  }

  // The ACTUATOR verb — POST the command + params to the bridge's /command and
  // map its ack. Fire-and-forget: no file, no job to poll. A bridge that only
  // fabricates answers /command with 501, which `json()` raises and we return as
  // a soft failure (mirrors the declarative driver — never throws to the action
  // handler, which only reads `ok`). This is what makes an `edge_adapter`
  // connection a valid target of the digifab:run-command action.
  async runCommand(command: string, params: Record<string, unknown>): Promise<CommandResult> {
    if (command === "kiln_start" || command === "kiln_stop") return { ok: false, noAnswer: false, detail: "Use the authorized kiln station." };

    if (await this.jobReviewRequired()) return { ok: false, noAnswer: false, detail: "Approve at the laser's station." };
    try {
      const data = (await this.req("POST", "/command", {
        body: { command, params },
      })) as { ok?: unknown; ref?: unknown; detail?: unknown; noAnswer?: unknown } | null;
      if (data && data.ok === false) {
        return bridgeSaidNo(data, "adapter reported failure");
      }
      return { ok: true, ref: data?.ref != null ? String(data.ref) : undefined };
    } catch (e) {
      return commandFailed(e);
    }
  }
}
