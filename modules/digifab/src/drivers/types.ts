import type { LaserSetup, LaserCommission } from "@cobblr/platform-contract/laser-setup";
// MachineDriver — the common interface every print-farm backend implements.
// Pure TypeScript (no platform deps) so it unit-tests in isolation. A
// MachineDriver shape, made routing-aware for FDM Monster's print-file
// routing (fdm-monster/fdm-monster#5303): submitJob is "place this file"
// (resolve → queue, or explicit printer) rather than "submit to printer N".

/** The station kinds the shared core serves. A bridge's device list keeps any
 *  of these, and any kind a registered family declares (core/families.ts). */
export const CORE_STATION_KINDS = ["laser", "print", "cnc", "cutter", "production-test"] as const;
export type CoreStationKind = (typeof CORE_STATION_KINDS)[number];

export interface RemoteDevice {
  serial?: string | null;
  /** A core kind, or one a family declares (core/families.ts). */
  station_kind?: CoreStationKind | (string & {});
  camera_available?: boolean;
  /** The id inside the farm system (stored locally as remote_device_id). */
  id: string;
  name: string;
  enabled: boolean;
  /** Free-form upstream state ("operational", "printing", "offline", …). */
  state?: string | null;
  /** When the state is unknown: why, and what to do. The floor fills in what a driver leaves out (state.ts). */
  state_why?: string | null;
  /** Printer tags/groups (FDM Monster tags) — used for tag routing. */
  tags?: string[];
  /** Live temperatures the manager reports, if any (°C). Cockpit display only. */
  temps?: DeviceTemps | null;
  /** Current job sub-stage label (preheating/leveling/calibrating…), when the
   *  manager reports one. Cockpit display only — answers "why isn't it printing
   *  yet". */
  stage?: string | null;
  /** Live job progress, when this device is mid-print. Cockpit display only. */
  job?: DeviceJob | null;
  /** A webcam/MJPEG/HLS stream URL the MANAGER serves for this device, if it
   *  exposes one. Cobblr only embeds the URL — it never proxies the video
   *  (coordinate-not-control). A user can also set one manually per device. */
  camera_url?: string | null;
  /** OPTIONAL — the full raw status report, when the driver can provide it (the
   *  Bambu LAN driver attaches its MQTT report). Lets the cloud ingest LAN
   *  telemetry as the source of truth for LAN-only / prefer-LAN modes. */
  raw?: Record<string, unknown> | null;
  /** OPTIONAL — what the device runs, when its driver can read it (an edge
   *  bridge reports it on each device). */
  versions?: DeviceVersions | null;
}

export function deviceSerial(device: RemoteDevice): string | null {
  for (const value of [device.serial, device.raw?.serial, device.raw?.dev_id]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

/** What one device reports it runs: its firmware, the software or manager on
 *  it, the firmware family, and its model. Each is the device's own words. */
export interface DeviceVersions {
  firmware?: string;
  software?: string;
  controller?: string;
  model?: string;
}

/** Live job progress while a device is printing — cockpit display only. */
export interface DeviceJob {
  /** 0..1 fraction printed. */
  fractionPrinted?: number;
  currentLayer?: number;
  /** Estimated seconds remaining. */
  timeLeftSec?: number;
  /** Seconds elapsed so far. */
  durationSec?: number;
}

/** Live temperatures (°C). `actual` is the reading; `target` the setpoint. */
export interface DeviceTemps {
  nozzle?: { actual: number; target?: number } | null;
  bed?: { actual: number; target?: number } | null;
  chamber?: { actual: number; target?: number } | null;
  tools?: { id: string; actual: number; target?: number; filament?: { material?: string; vendor?: string; color?: string } }[];
}

export type JobState =
  | "idle"
  | "queued"
  | "printing"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled"
  | "awaiting-assignment" // routed to a tag/ambiguous — needs a manual printer pick
  | "unknown";

export interface JobStatus {
  jobId: string;
  state: JobState;
  /** 0..1 when known. */
  progress?: number | null;
  deviceId?: string | null;
  /** Seconds remaining / elapsed, when the manager reports them (OctoPrint's
   *  printTimeLeft / printTime). Surfaced in print-update notifications. */
  timeRemainingSec?: number | null;
  elapsedSec?: number | null;
  /** The printer's own words about an error or a stop ("Thermal runaway"),
   *  when the manager gives them. Carried onto the job, so a failure says why. */
  message?: string | null;
  /** The file the printer says it is printing, when its manager tells (a manifest's `status.result.file`). A job whose file is
   *  not the one running is no longer on the printer (follow-by-printer.ts). */
  fileName?: string | null;
  /** The raw upstream payload, for debugging / fields we don't model. */
  raw?: unknown;
}

/** Where a file resolves, from FDM Monster's print-file-routing/resolve. */
export type PlacementKind = "printer" | "tag" | "none" | "ambiguous";
export interface PlacementResolution {
  kind: PlacementKind;
  /** The matched printer or tag name, if any. */
  matchedName: string | null;
  /** The printer ids the target resolves to (1 for a printer, N for a tag). */
  deviceIds: string[];
}

export interface UploadResult {
  fileId: string;
  filename: string;
}

export interface SubmitResult {
  interrupted?: boolean;
  /** The farm's job id, when a job was actually queued on a printer. */
  jobId: string | null;
  /** The printer it landed on (null when awaiting manual assignment). */
  deviceId: string | null;
  /** True when queued on exactly one printer; false when awaiting a pick. */
  queued: boolean;
  status: "queued" | "awaiting-assignment";
}

/** What the connected server can do — probed at testConnection. */
export interface ManagerCapabilities {
  /** Has the print-file-routing API (resolve/queue) — the author's PR / newer FDMM. */
  routing: boolean;
}

export interface ConnectionResult {
  ok: boolean;
  detail?: string;
  capabilities: ManagerCapabilities;
}

/** Args for placing a file. Exactly one of printer/tag is the target;
 *  omit both to let the server route by the file's own fdmm_target. */
export interface JobReview {
  fileId: string;
  contentHash: string;
  projectHash: string;
  transport: "rest" | "udp" | "compiled";
  project: Record<string, unknown>;
  layers: Record<string, unknown>[];
  cuts: Record<string, unknown>[];
  materialLibrary: Record<string, unknown>;
}
export type JobApproval = Pick<JobReview, "fileId" | "projectHash"> & { stationToken?: string; sheetId?: string; cnc?: import("@cobblr/platform-contract/cnc").CncApproval; cutterChecks?: import("zod").infer<typeof import("../cutter-checks.js").CutterChecksSchema> };

export interface PrintFileOptions { bedClear?: boolean; plate?: number; filament_sources?: import("@cobblr/platform-contract/filament-sources").FilamentSource[] }

export interface SubmitArgs {
  filament_sources?: import("@cobblr/platform-contract/filament-sources").FilamentSource[];
  checkStartAllowed?: () => Promise<void>;
  approval?: JobApproval;
  fileId: string;
  /** Explicit printer id → classic submit (the direct path). */
  deviceId?: string | null;
  /** A tag name → routed to the tag's printer set (may await assignment). */
  tag?: string | null;
  /** The send's claim: the same key for a retry of the same send, so a manager
   *  (or a bridge) that remembers keys starts it once. Most managers ignore it;
   *  Cobblr's own claim is what guarantees one send. */
  idempotencyKey?: string;
  /** A person has cleared the bed since the last print ended on it. A bridge that
   *  sees a finished print still showing starts nothing without it. */
  bedClear?: boolean;
}

export interface MachineDriver {
  readonly filamentSourceKind?: "bambu";
  supportsAmsSlots?(): Promise<boolean>;
  productionRequest?(operation: string, args: Record<string, unknown>): Promise<unknown>;
  readonly benchInstrument?:boolean;
  identifyBench?():Promise<{identity:string;profile:string}>;
  captureBench?(input:import("../bench-model.js").CaptureInput):Promise<import("../bench-model.js").BenchReport>;
  readBench?():Promise<import("../bench-model.js").BenchReport>;
  readonly printProcess?: "fdm" | "resin" | "large-format";
  jobReviewKind?(): Promise<"laser" | "print" | "cnc" | "cutter">;
  laserBackend?: "gcode" | "ruida" | "galvo";
  getLaserSetup?(): Promise<LaserSetup>;
  homeLaser?(checkMotionAllowed?: () => Promise<void>): Promise<LaserSetup>;
  commissionLaser?(configuration: LaserCommission, checkMotionAllowed?: () => Promise<void>): Promise<LaserSetup>;
  jobReviewRequired?(): Promise<boolean>;
  prepareJob?(file: Uint8Array, filename: string): Promise<JobReview>;
  getJobReview?(fileId: string): Promise<JobReview>;
  /** Liveness + capability probe. Read-only. */
  testConnection(): Promise<ConnectionResult>;
  /** Pull the printer list (for the one-time machine↔printer mapping). Read-only. */
  listDevices(): Promise<RemoteDevice[]>;
  /** OPTIONAL — what each device runs, read on a slow cadence (an hour), never
   *  on the fleet's poll. Read-only. A driver that cannot ask leaves it out and
   *  its machines' versions are typed by a person. */
  readVersions?(): Promise<Array<DeviceVersions & { deviceId: string }>>;
  /** Enable/disable a printer (outbound state sync). */
  setDeviceEnabled(deviceId: string, enabled: boolean): Promise<void>;
  /** Upload a sliced file; returns the farm's file id. */
  uploadFile(file: Uint8Array, filename: string): Promise<UploadResult>;
  /** Preview where an uploaded file would route (routing API). Read-only. */
  resolvePlacement(fileId: string): Promise<PlacementResolution>;
  /** Place a file: explicit printer (classic) or routed (queue). */
  submitJob(args: SubmitArgs): Promise<SubmitResult>;
  /** Poll a job's status. Read-only. */
  getJobStatus(jobId: string): Promise<JobStatus>;
  /** OPTIONAL — ask the manager to ABORT a running job (F-4). Best-effort: a
   *  driver that can't stop a print leaves this undefined, and cancel is then
   *  local-only (the print keeps running — stop it at the machine). */
  cancelJob?(jobId: string): Promise<void>;
  /** OPTIONAL — pause a running job at the manager (cockpit live-control). A
   *  driver that can't pause leaves these undefined; the API returns 501. */
  pauseJob?(jobId: string): Promise<void>;
  /** OPTIONAL — resume a paused job at the manager. */
  resumeJob?(jobId: string): Promise<void>;
  /** OPTIONAL — the ACTUATOR shape: fire a parameterized command-and-forget
   *  (open a valve for N seconds, call a service, flip a relay). No file, no
   *  long-lived job — fire and ack. Drivers that only fabricate (file → job)
   *  leave this undefined; a wire reaches it through the digifab:run-command
   *  action. See docs/BACKLOG.md "Outbound device COMMANDS". */
  runCommand?(command: string, params: Record<string, unknown>): Promise<CommandResult>;
  /** OPTIONAL — declare the live CONTROLS this driver supports for a device
   *  (pause/resume/stop/home/jog/light/temps + custom). The UI renders exactly
   *  these — only what the printer can do — and runs them via runControl.
   *  Drivers that can't control a device leave this undefined / return []. */
  listControls?(deviceId: string): ControlDef[] | Promise<ControlDef[]>;
  /** OPTIONAL — execute a declared control. `params` matches the ControlDef
   *  kind: action {}, toggle {on:boolean}, jog {axis,dist}, number {value}. */
  runControl?(deviceId: string, id: string, params: Record<string, unknown>): Promise<CommandResult>;
  /** OPTIONAL — grab one JPEG camera frame (e.g. Bambu LAN chamber camera over
   *  the bridge). A refreshing still, not a stream. Undefined → no camera. */
  getCameraFrame?(): Promise<Buffer | null>;
  /** OPTIONAL — run the LOCAL print-failure model against a fresh camera frame,
   *  ON the bridge, so the frame never leaves the machine's LAN and there's no
   *  per-inference token cost. Returns a failure probability in [0,1], or null
   *  when no model is loaded / no frame. The vision-AI fallback is used when a
   *  driver leaves this undefined. */
  detectFailure?(deviceId: string): Promise<{ probability: number } | null>;
  /** OPTIONAL — list the gcode files already on the machine's storage (the
   *  printer's SD/USB), so the UI can show what's there without re-uploading.
   *  Read-only; Cobblr caches it (it changes rarely). Undefined → no file list. */
  listFiles?(deviceId: string): Promise<RemoteFile[]>;
  /** OPTIONAL — start a file ALREADY on the machine's storage (no re-upload),
   *  e.g. one returned by listFiles. Undefined → not supported. */
  printFile?(deviceId: string, name: string, opts?: PrintFileOptions): Promise<CommandResult>;
  /** OPTIONAL — "clear this bed": the printer's own procedure (cooling, the removal moves and
   *  the camera check sit behind it). It MOVES the machine, so Cobblr calls it only where the
   *  printer's removal switch is on. It answers `clear` (with `removalWatched` true only when the
   *  camera watched the parts come off), `unsure` (a person must look) or `failed`. Undefined → this
   *  printer has no removal procedure and the bed waits for a person. */
  clearBed?(deviceId: string, opts: ClearBedRequest): Promise<ClearBedResult>;
  /** OPTIONAL — slicer metadata for one on-disk file (print-time/filament/layers),
   *  for the file list. Undefined → not supported. */
  fileInfo?(deviceId: string, name: string): Promise<RemoteFileInfo | null>;
}

export interface ClearBedRequest {
  /** The print that left the bed occupied, when known. */
  printRef: string | null;
}

export interface ClearBedResult {
  result: "clear" | "unsure" | "failed";
  /** True only when the camera watched the removal itself. A picture of an empty plate alone is not a watched removal. */
  removalWatched: boolean;
  /** Free text for the bed's sub-status ("cooling", "removing", "camera unsure"). */
  subStatus?: string;
  /** Links to the pictures (before and after). */
  pictures?: string[];
  /** Per part, when the procedure knows them. A plate with no part list reports none. */
  parts?: { name: string; outcome: "removed" | "still_there" | "unknown" }[];
}

/** A file already on a machine's own storage (display-only). */
export interface RemoteFile {
  name: string;
  size?: number; // bytes
  modified?: string; // ISO-8601 when the machine reports it
}

/** Slicer metadata for one on-disk file — print-time + filament estimate. */
export interface RemoteFileInfo {
  name: string;
  size?: number;
  printTimeSec?: number;
  filamentMm?: number;
  height?: number;
  layerHeight?: number;
  numLayers?: number;
  generatedBy?: string;
  /** The slicer's embedded preview as a data URI, when the gcode carries one. */
  thumbnail?: string;
}

/** What came of a command: done (`ok`), refused, or unknown. A failure MUST say which of the last two it is: `noAnswer: true` is a
 *  command that was sent and nothing came back (a timeout, a dropped answer), so it may have happened; `noAnswer: false` means the
 *  printer, or Cobblr before sending, said no. There is no way to write a failure without choosing: refusedCommand,
 *  unansweredCommand and commandFailed (start-outcome.ts) are the three ways to make one. */
export type CommandResult =
  | { ok: true; /** Optional upstream reference / ack id. */ ref?: string; detail?: string; noAnswer?: undefined }
  | { ok: false; noAnswer: boolean; /** The reason, in words. */ detail?: string; ref?: string; /** The printer reads its own bed as not clear. */ bedNotClear?: boolean };

/** The printer, or Cobblr before sending, said no: nothing happened. */
export const refusedCommand = (detail?: string): CommandResult => ({ ok: false, noAnswer: false, ...(detail ? { detail } : {}) });
/** The command was sent and nothing came back: it may have happened. */
export const unansweredCommand = (detail?: string): CommandResult => ({ ok: false, noAnswer: true, ...(detail ? { detail } : {}) });

/** A live control a printer supports, declared by its driver. The UI renders by
 *  `kind` and shows only declared controls. Generic across managers; custom
 *  abilities (a chamber light, a purge macro) are just controls with their own id. */
export interface ControlDef {
  /** "pause" | "resume" | "stop" | "home" | "light" | "jog" | "nozzle_temp" | … or a custom id. */
  id: string;
  label: string;
  kind: "action" | "toggle" | "jog" | "number";
  /** UI grouping. */
  group?: "print" | "motion" | "temperature" | "accessory";
  /** Confirm before running (e.g. stop). */
  destructive?: boolean;
  /** Running it twice is the same as running it once (pause, a light, a heater setting). Absent means no: a relative move is
   *  never sent a second time on a guess that the first did not arrive. */
  repeatable?: boolean;
  /** An action that also needs a typed value: "card-file" is the name of a file on the printer's card, sent as params.file. */
  input?: "card-file";
  /** jog: which axes + the step options (mm). */
  axes?: string[];
  steps?: number[];
  /** number: unit + bounds for the input. */
  unit?: string;
  min?: number;
  max?: number;
}

/** Config a driver is constructed from (creds decrypted by the caller).
 *  FDM Monster v2 authenticates by login (username+password → JWT) or an
 *  x-api-key; supply whichever the connection stored. */
export interface ManagerConfig {
  baseUrl: string;
  apiKey?: string | null;
  username?: string | null;
  password?: string | null;
  /** Driver-specific config + creds that don't fit the standard fields above
   *  (e.g. the Bambu driver's region/serial/mode + cloud token/access code).
   *  `config` is the connection's public config jsonb; `creds` is the decrypted
   *  credential blob. Generic — the builder stays driver-agnostic. */
  extra?: {
    config?: Record<string, unknown>;
    creds?: Record<string, unknown>;
    /** Lets a driver that discovers printers on an account keep them on the
     *  connection, so they appear without re-adding it. */
    rememberDevices?: (devices: Array<{ serial: string; accessCode: string; name: string; model: string }>) => Promise<void>;
  };
}

export type MachineDriverFactory = (cfg: ManagerConfig) => MachineDriver;

/** A heater, filament or AMS command a cloud Bambu driver may be sent (families/printers/bambu/bambu-cloud-commands.ts decides whether it is). */
export type CloudCommand =
  | { kind: "nozzle_temp"; value: number }
  | { kind: "bed_temp"; value: number }
  /** `from`: what the filament still in the nozzle was heated to, when it was another one. */
  | { kind: "load_filament"; tray?: number; temperature?: number; from?: number }
  | { kind: "unload_filament"; temperature?: number }
  | { kind: "filament_answer"; answer: "done" | "retry" }
  /** The external spool holder's own setting: what the printer says is on it. */
  | { kind: "set_filament"; material: string; color: string; range: [number, number] };
