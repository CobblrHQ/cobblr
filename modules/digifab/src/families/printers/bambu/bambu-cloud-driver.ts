// Cloud-Bambu MachineDriver — the live side of a "Bambu Lab" connection in
// CLOUD mode. A connection is an ACCOUNT: listDevices returns EVERY printer on
// the account (each linkable to a machine, the same model as FDM Monster).
// Cloud SUBMIT is blocked by design: Bambu's Authorization Control gates remote
// print-initiation behind their signed clients, so uploads/submits raise a clear
// capability error. The one exception is a
// printer whose reported firmware is before the lock (bambu-lock.ts): it may be sent
// a start for a file already on its card (printFile, "Print a file from the card"). Live telemetry
// (temps/progress) and light/pause/stop come from the hosted MQTT pump; the LAN
// edge-bridge adds full control + camera (per-printer hybrid).
//
// All creds arrive via ManagerConfig.extra.creds (the encrypted blob):
// { region, mode, token, mqttUser, account_email, devices: [{serial, accessCode, name, model}] }.

import type {
  MachineDriver, ManagerConfig, ConnectionResult, RemoteDevice,
  UploadResult, SubmitArgs, PrintFileOptions, SubmitResult, JobStatus, JobState, PlacementResolution,
  ControlDef, CommandResult,
} from "../../../drivers/types.js";
import { BambuCloud, BambuCloudError, type BambuRegion, BAMBU_REGIONS } from "./bambu-cloud.js";
import { publishBambu, bambuLiveFacts, expectBambuAnswer } from "./bambu-pump.js";
import { nextSequence } from "./bambu-report.js";
import { sendAndHear } from "./bambu-hear.js";
import { CONTROL_BLOCKED, cloudStartGate } from "./bambu-lock.js";
import { startFromCard, type BambuTransport } from "./bambu-start-from-card.js";
import { lockedFirmwareRefusal, sendCloudCommand, type CloudCommand } from "./bambu-cloud-commands.js";

/** Live controls a cloud Bambu exposes over MQTT. The printer's Authorization
 *  Control may still reject them (a printer-side decision); declaring them lets
 *  the UI offer them — a `send` succeeds, "obeyed" is up to the printer. */
const BAMBU_CONTROLS: ControlDef[] = [
  { id: "pause", repeatable: true, label: "Pause", kind: "action", group: "print" },
  { id: "resume", repeatable: true, label: "Resume", kind: "action", group: "print" },
  { id: "stop", repeatable: true, label: "Stop", kind: "action", group: "print", destructive: true },
  { id: "light", repeatable: true, label: "Chamber light", kind: "toggle", group: "accessory" },
  { id: "home", repeatable: true, label: "Home all", kind: "action", group: "motion" },
  { id: "jog", label: "Move", kind: "jog", group: "motion", axes: ["x", "y", "z"], steps: [1, 10, 50] },
  { id: "nozzle_temp", repeatable: true, label: "Nozzle", kind: "number", group: "temperature", unit: "°C", min: 0, max: 300 },
  { id: "bed_temp", repeatable: true, label: "Bed", kind: "number", group: "temperature", unit: "°C", min: 0, max: 120 },
];

const NO_CLOUD_UPLOAD =
  "Cobblr cannot upload a file to this printer over the Bambu cloud. Put the file on the printer's card, then use Print a file from the card.";

/** Rendered as a file-name field with a Start button; it runs through printFile (the fleet's /print route), not /control. */
const START_FROM_CARD: ControlDef = { id: "start_from_card", label: "Print a file from the card", kind: "action", group: "print", input: "card-file" };

// Called through, not copied: the pump and this module import each other.
const PUMP_TRANSPORT: BambuTransport = {
  publish: (conn, serial, payload) => publishBambu(conn, serial, payload),
  live: (conn, serial) => bambuLiveFacts(conn, serial),
  expect: (conn, serial, command, sequence) => expectBambuAnswer(conn, serial, command, sequence),
};

const MOVES_OR_HEATS: ReadonlySet<string> = new Set(["home", "jog", "nozzle_temp", "bed_temp"]);

/** Bambu cloud print_status → our JobState / device state. */
export function mapCloudPrintStatus(status: string | undefined, online: boolean, cancelled = false): string {
  if (!online) return "offline";
  switch (String(status ?? "").toUpperCase()) {
    case "RUNNING": return "printing";
    case "PREPARE":
    case "SLICING": return "printing";
    case "PAUSE": return "paused";
    case "SUCCESS":
    case "FINISH": return "completed";
    case "FAILED": return cancelled ? "cancelled" : "failed";
    case "IDLE": return "operational";
    default: return "operational";
  }
}

function coerceRegion(v: unknown): BambuRegion {
  const s = String(v ?? "");
  return (BAMBU_REGIONS as readonly string[]).includes(s) ? (s as BambuRegion) : "North America";
}

/** What a failed account listing means, in words a person can act on. */
export function explainBambuListFailure(e: unknown, what = "printer list"): string {
  if (e instanceof BambuCloudError) {
    if (e.cloudflare) return "Bambu's website blocked the request. Try again later";
    if (e.status === 401 || e.status === 403) return "Bambu says the sign-in has expired. Sign in again";
    if (e.status === 429) return "Bambu is limiting requests right now. Try again later";
    if (e.network) return "Couldn't reach Bambu's cloud (network problem or timeout). Try again shortly";
    if (e.status) return `Bambu's cloud answered with an error (${e.status}). Try again later`;
  }
  return `Couldn't read the ${what} from Bambu: ${(e as Error)?.message ?? "unknown error"}`;
}

interface StoredDevice { serial: string; name?: string; model?: string }

export class BambuCloudDriver implements MachineDriver {
  readonly filamentSourceKind = "bambu" as const;
  private region: BambuRegion;
  private token: string;
  private stored: StoredDevice[];
  private storedFull: Array<{ serial: string; accessCode: string; name: string; model: string }>;
  private remember?: NonNullable<NonNullable<ManagerConfig["extra"]>["rememberDevices"]>;
  private cloud: BambuCloud;

  constructor(cfg: ManagerConfig, private connId = "", private transport: BambuTransport = PUMP_TRANSPORT) {
    const c = (cfg.extra?.creds ?? {}) as Record<string, unknown>;
    this.region = coerceRegion(c.region);
    this.token = String(c.token ?? "");
    this.stored = Array.isArray(c.devices)
      ? (c.devices as Record<string, unknown>[]).map((d) => ({ serial: String(d.serial ?? ""), name: typeof d.name === "string" ? d.name : undefined, model: typeof d.model === "string" ? d.model : undefined })).filter((d) => d.serial)
      : [];
    this.storedFull = Array.isArray(c.devices)
      ? (c.devices as Record<string, unknown>[]).map((d) => ({ serial: String(d.serial ?? ""), accessCode: String(d.accessCode ?? ""), name: String(d.name ?? d.serial ?? ""), model: String(d.model ?? "") })).filter((d) => d.serial)
      : [];
    this.remember = cfg.extra?.rememberDevices;
    this.cloud = new BambuCloud(this.region);
  }

  async testConnection(): Promise<ConnectionResult> {
    if (!this.token) return { ok: false, detail: "no cloud token stored", capabilities: { routing: false } };
    try {
      await this.cloud.listDevices(this.token);
      return { ok: false, detail: "The Bambu account accepted the key, but no machine answered this test. Test its live bridge connection instead.", capabilities: { routing: false } };
    } catch (e) {
      const cf = e instanceof BambuCloudError && e.cloudflare;
      return { ok: false, detail: cf ? "Blocked by Bambu's Cloudflare protection" : (e as Error).message, capabilities: { routing: false } };
    }
  }

  /** Every printer on the account, with live cloud state. A printer the cloud
   *  returns that we do not hold is added and kept on the connection. One the
   *  cloud no longer returns stays in the list, marked as not heard from. A
   *  failed listing THROWS a plain-words reason: the fleet then serves its last
   *  list as out of contact, never as a fresh fetch. */
  async listDevices(): Promise<RemoteDevice[]> {
    if (!this.token) throw new Error("This connection has no Bambu sign-in stored. Sign in again");
    let cloudDevices;
    try {
      cloudDevices = await this.cloud.listDevices(this.token);
    } catch (e) {
      throw new Error(explainBambuListFailure(e));
    }
    const seen = new Set(cloudDevices.map((d) => d.dev_id));
    const known = new Set(this.stored.map((d) => d.serial));
    const added = cloudDevices.filter((d) => !known.has(d.dev_id));
    if (added.length && this.remember) {
      const accessCodes = new Map(this.storedFull.map((d) => [d.serial, d.accessCode]));
      const all = [
        ...this.stored.map((d) => ({ serial: d.serial, accessCode: accessCodes.get(d.serial) ?? "", name: d.name ?? d.serial, model: d.model ?? "" })),
        ...added.map((d) => ({ serial: d.dev_id, accessCode: d.access_code ?? "", name: d.name, model: d.model ?? "" })),
      ];
      try {
        await this.remember(all);
        this.stored = [...this.stored, ...added.map((d) => ({ serial: d.dev_id, name: d.name, model: d.model }))];
        this.storedFull = all;
      } catch (e) {
        console.warn("[digifab] bambu cloud — could not store new printers:", (e as Error).message);
      }
    }
    const live: RemoteDevice[] = cloudDevices.map((d) => ({
      id: d.dev_id,
      name: d.name,
      enabled: true,
      state: mapCloudPrintStatus(d.print_status, d.online, this.cancelled(d.dev_id)),
      tags: [],
    }));
    const gone: RemoteDevice[] = this.stored
      .filter((d) => !seen.has(d.serial))
      .map((d) => ({ id: d.serial, name: d.name ?? d.serial, enabled: true, state: "unknown", state_why: "Bambu's list for this account no longer has this printer. Check it is still bound to the account in the Bambu app, or remove it here.", stage: "Not in Bambu's list", tags: [] }));
    return [...live, ...gone];
  }

  async setDeviceEnabled(): Promise<void> {
    // No remote enable/disable over cloud; no-op keeps state-sync best-effort.
  }

  async getJobStatus(jobId: string): Promise<JobStatus> {
    // jobId is the device serial (links carry remote_device_id = serial).
    // A cloud error or a printer the cloud cannot see is a MISSED poll, not an
    // "unknown" report: thrown, it counts toward giving the job up, where
    // "unknown" kept the job printing forever with nothing on it saying why.
    const devices = await this.cloud.listDevices(this.token);
    const me = devices.find((d) => d.dev_id === jobId);
    if (!me) throw new Error("the printer is no longer on this Bambu account");
    if (!me.online) throw new Error("the printer is offline in Bambu's cloud");
    const s = mapCloudPrintStatus(me.print_status, me.online, this.cancelled(jobId));
    const state = (["printing", "paused", "completed", "failed", "cancelled"].includes(s) ? s : "unknown") as JobState;
    return { jobId, state, deviceId: jobId };
  }

  // ── control (blocked in cloud mode) ──────────────────────────────────────
  async uploadFile(): Promise<UploadResult> { throw new Error(CONTROL_BLOCKED); }
  /** A start by file id needs an upload, which the cloud path does not do. A
   *  printer that is after the lock gets the lock's reason; one before it is
   *  told to use the file already on its card. */
  async submitJob(args: SubmitArgs): Promise<SubmitResult> {
    const serial = args.deviceId ?? "";
    const gate = serial ? cloudStartGate(this.modelOf(serial), this.transport.live(this.connId, serial)?.firmware) : null;
    throw new Error(gate?.allowed ? NO_CLOUD_UPLOAD : (gate?.message ?? CONTROL_BLOCKED));
  }

  /** Only the printer's own report tells a cancelled print from a broken one. */
  private cancelled(serial: string): boolean {
    return this.transport.live(this.connId, serial)?.cancelled === true;
  }

  /** The model this account lists for a printer, "" when it does not say. */
  modelOf(serial: string): string {
    return this.storedFull.find((d) => d.serial === serial)?.model ?? this.stored.find((d) => d.serial === serial)?.model ?? "";
  }

  /** Start a file already on the printer's card. Refuses (never publishes) for a
   *  printer on or after the lock, an unknown firmware, or a busy printer. */
  async printFile(deviceId: string, file: string, opts: PrintFileOptions = {}): Promise<CommandResult> {
    const name = this.storedFull.find((d) => d.serial === deviceId)?.name ?? this.stored.find((d) => d.serial === deviceId)?.name;
    return startFromCard(this.transport, { connId: this.connId, serial: deviceId, model: this.modelOf(deviceId), file, plate: opts.plate ?? 1, name, filament_sources: opts.filament_sources, bedClear: opts.bedClear === true });
  }
  /** A heater, filament or AMS command over the cloud (bambu-cloud-commands.ts). Refuses, sending
   *  nothing, for an out-of-range value, a printer with no live stream and one that is printing. */
  async sendCloudCommand(deviceId: string, command: CloudCommand): Promise<CommandResult> {
    const name = this.storedFull.find((d) => d.serial === deviceId)?.name ?? this.stored.find((d) => d.serial === deviceId)?.name;
    return sendCloudCommand(this.transport, { connId: this.connId, serial: deviceId, model: this.modelOf(deviceId), name, command });
  }
  /** Why this printer's firmware takes no heating over the cloud, or null. */
  firmwareRefusal(deviceId: string, name: string): string | null {
    return lockedFirmwareRefusal(this.modelOf(deviceId), this.transport.live(this.connId, deviceId)?.firmware ?? null, name);
  }
  async resolvePlacement(): Promise<PlacementResolution> {
    return { kind: "none", matchedName: null, deviceIds: [] };
  }

  // Live control over the cloud MQTT the pump holds. STARTING a print is still
  // blocked for most printers (file upload is gated) — but pause/resume/stop/jog/light/temps are
  // simple commands the app sends on the same broker, so we offer them.
  listControls(): ControlDef[] {
    return [...BAMBU_CONTROLS, START_FROM_CARD];
  }

  async runControl(deviceId: string, id: string, params: Record<string, unknown>): Promise<CommandResult> {
    const seq = nextSequence();
    const gcode = (g: string) => ({ print: { sequence_id: seq, command: "gcode_line", param: `${g}\n` } });
    let payload: Record<string, unknown> | null = null;
    switch (id) {
      case "pause": payload = { print: { sequence_id: seq, command: "pause" } }; break;
      case "resume": payload = { print: { sequence_id: seq, command: "resume" } }; break;
      case "stop": payload = { print: { sequence_id: seq, command: "stop" } }; break;
      case "light": payload = { system: { sequence_id: seq, command: "ledctrl", led_node: "chamber_light", led_mode: params.on ? "on" : "off" } }; break;
      case "home": payload = gcode("G28"); break;
      case "jog": {
        const axis = String(params.axis ?? "z").toUpperCase();
        const dist = Number(params.dist) || 0;
        payload = gcode(`G91\nG1 ${axis}${dist} F3000\nG90`);
        break;
      }
      case "nozzle_temp": payload = gcode(`M104 S${Math.round(Number(params.value) || 0)}`); break;
      case "bed_temp": payload = gcode(`M140 S${Math.round(Number(params.value) || 0)}`); break;
      default: return { ok: false, noAnswer: false, detail: `unknown control "${id}"` };
    }
    if (MOVES_OR_HEATS.has(id)) {
      const locked = lockedFirmwareRefusal(this.modelOf(deviceId), this.transport.live(this.connId, deviceId)?.firmware ?? null);
      if (locked) return { ok: false, noAnswer: false, detail: locked };
    }
    const heard = await sendAndHear(this.transport, { connId: this.connId, serial: deviceId }, payload, { guarded: id !== "light" });
    return heard.ok ? { ok: true, ref: id } : heard;
  }
}
