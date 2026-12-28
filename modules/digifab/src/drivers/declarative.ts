// Declarative HTTP driver engine — turns a DriverManifest (data) into a
// live MachineDriver. The only code that ships; new REST machine managers are
// installed as manifests, no deploy. Covers OctoPrint / Duet / Moonraker /
// PrusaLink / CNCjs — the request/response-shaped majority. (MQTT / weird
// auth → the edge-adapter form instead.)

import type {
  CommandResult,
  ConnectionResult,
  ControlDef,
  DeviceJob,
  DeviceTemps,
  DeviceVersions,
  ManagerConfig,
  MachineDriver,
  JobState,
  JobStatus,
  PlacementResolution,
  RemoteDevice,
  SubmitArgs,
  SubmitResult,
  UploadResult,
} from "./types.js";
import { refusedCommand, unansweredCommand } from "./types.js";
import { answerOfStatus, commandFailed } from "../start-outcome.js";

// Known control ids → their UI shape. A manifest command whose name matches gets
// the right label/grouping; any OTHER command shows as a generic action button
// (custom abilities — a purge macro, a relay — are just commands).
const KNOWN_CONTROLS: Record<string, ControlDef> = {
  pause: { id: "pause", label: "Pause", kind: "action", group: "print" },
  resume: { id: "resume", label: "Resume", kind: "action", group: "print" },
  cancel: { id: "cancel", label: "Stop", kind: "action", group: "print", destructive: true },
  stop: { id: "stop", label: "Stop", kind: "action", group: "print", destructive: true },
  home: { id: "home", label: "Home all", kind: "action", group: "motion" },
  light_on: { id: "light_on", label: "Light on", kind: "action", group: "accessory" },
  light_off: { id: "light_off", label: "Light off", kind: "action", group: "accessory" },
};
import type { DriverManifest } from "./manifest.js";
import { DriverSaid } from "../job-truth.js";
import { oldStatus, statusFromModel, stoppedInWords } from "./rrf-object-model.js";
import { machineFetch } from "./machine-fetch.js";
import { frameFromAddress } from "../camera-frame.js";
import { REQUEST_TIMEOUT_MS, uploadTimeoutMs } from "./timeouts.js";

const VERSION_KEYS = ["firmware", "software", "controller", "model"] as const;

// Where each manager's camera is, kept between fleet polls (a driver is built
// per request): a camera moves when someone reconfigures it, not every few
// seconds. A manager that did not answer is asked again sooner.
const CAMERA_FOUND_MS = 10 * 60_000;
const CAMERA_MISSING_MS = 2 * 60_000;
const cameraAddresses = new Map<string, { at: number; url: string | null }>();
const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)$/i;

/** How long a command waits for the state its `first` asks for: a print pauses when the moves already queued are done. */
const FIRST_LIMIT_MS = 25_000;
/** Duets whose last print was cut short, by address, until they print again. A board says it once, and whoever reads it
 *  first (a command, or the job's status) may not be the one who needs it. */
const cutShort = new Set<string>();
type CommandFirst = NonNullable<NonNullable<DriverManifest["commands"]>[string]["first"]>;

const JOB_STATES = new Set<JobState>([
  "idle",
  "queued", "printing", "paused", "completed", "failed", "cancelled", "awaiting-assignment", "unknown",
]);

export class DeclarativeDriver implements MachineDriver {
  private base: string;
  // Live-control of a running print. Defined ONLY when the manifest carries the
  // matching command, so a manager without it stays cleanly "unsupported" (the
  // API 501s on a missing method) instead of failing at call time. A manifest
  // adds pause/resume/cancel by declaring `commands.{pause,resume,cancel}`.
  pauseJob?: (jobId: string) => Promise<void>;
  resumeJob?: (jobId: string) => Promise<void>;
  cancelJob?: (jobId: string) => Promise<void>;
  /** Defined only when the manifest says where the camera is. */
  getCameraFrame?: () => Promise<Buffer | null>;
  constructor(protected manifest: DriverManifest, protected cfg: ManagerConfig) {
    this.base = cfg.baseUrl.replace(/\/+$/, "");
    const cmds = this.manifest.commands ?? {};
    if (cmds.pause) this.pauseJob = (jobId) => this.runJobCommand("pause", jobId);
    if (cmds.resume) this.resumeJob = (jobId) => this.runJobCommand("resume", jobId);
    if (cmds.cancel) this.cancelJob = (jobId) => this.runJobCommand("cancel", jobId);
    if (this.manifest.camera?.length) this.getCameraFrame = () => this.cameraFrame();
  }

  /** Run a job-control command (pause/resume/cancel) from the manifest. The job's
   *  ref is exposed as {jobId} + {fileId} so a manager that needs it in the path/
   *  body can template it; static commands ignore them. Throws on a non-ok manager
   *  response so the API surfaces the failure rather than a silent no-op. */
  private async runJobCommand(name: string, jobId: string): Promise<void> {
    const r = await this.runCommand(name, { jobId, fileId: jobId });
    if (!r.ok) throw new Error(r.detail ?? `${name} not accepted by the manager`);
  }

  // ── helpers ──────────────────────────────────────────────────────────
  private authHeaders(): Record<string, string> {
    const a = this.manifest.auth;
    if (!a) return {};
    const v = a.from === "apiKey" ? this.cfg.apiKey : a.from === "username" ? this.cfg.username : this.cfg.password;
    return v ? { [a.header]: `${a.prefix ?? ""}${String(v)}` } : {};
  }

  /** Substitute {fileId}/{jobId}/… in a path from the call vars. */
  protected path(template: string, vars: Record<string, string> = {}): string {
    return this.base + template.replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(vars[k] ?? ""));
  }

  /** Substitute {var} in the string values of a submit body (deep). Lets a
   *  manifest put `{filename}` into a JSON command body (Duet's M32, etc.). */
  private fillBody(body: Record<string, unknown>, vars: Record<string, string>): Record<string, unknown> {
    const sub = (v: unknown): unknown =>
      typeof v === "string"
        ? v.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? "")
        : Array.isArray(v)
          ? v.map(sub)
          : v && typeof v === "object"
            ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, sub(val)]))
            : v;
    return sub(body) as Record<string, unknown>;
  }

  /** Evaluate an extract expr against a response + vars. */
  private extract(expr: string, data: unknown, vars: Record<string, string> = {}): string {
    if (expr.startsWith("='") && expr.endsWith("'")) return expr.slice(2, -1);
    if (expr.startsWith("={") && expr.endsWith("}")) return vars[expr.slice(2, -1)] ?? "";
    if (expr.startsWith("$.")) {
      let cur: unknown = data;
      for (const key of expr.slice(2).split(".")) {
        if (cur && typeof cur === "object") cur = (cur as Record<string, unknown>)[key];
        else return "";
      }
      return cur == null ? "" : String(cur);
    }
    return expr;
  }

  protected async req(method: string, path: string, init: RequestInit = {}, timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<Response> {
    return machineFetch(path, {
      ...init,
      method,
      headers: { ...(init.headers as Record<string, string>), ...this.authHeaders() },
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  /** The same report from the board's object model, or null when this read is
   *  not an `rr_status` one or the board has no model (2.x). */
  private async fromObjectModel(method: string, path: string): Promise<Record<string, unknown> | null> {
    if (this.manifest.objectModel !== "rrf" || method !== "GET" || !path.startsWith(`${this.base}/rr_status?`)) return null;
    return statusFromModel((q) => this.req("GET", this.base + q));
  }

  private async json(method: string, path: string, init?: RequestInit, timeoutMs?: number): Promise<unknown> {
    const model = await this.fromObjectModel(method, path);
    if (model) return model;
    if (this.manifest.objectModel === "rrf" && path.startsWith(`${this.base}/rr_status?`)) {
      const res = await this.req(method, path, init, timeoutMs);
      if (!res.ok) throw new Error(`The connected machine answered ${res.status}. Check its connection in Connections.`);
      return oldStatus(await res.json().catch(() => null));
    }
    const res = await this.req(method, path, init, timeoutMs);
    if (!res.ok) throw new Error(`The connected machine answered ${res.status}. Check its connection in Connections.`);
    return res.status === 204 ? null : res.json().catch(() => null);
  }

  // ── MachineDriver ───────────────────────────────────────────────────────
  async testConnection(): Promise<ConnectionResult> {
    const capabilities = { routing: !!this.manifest.routing };
    try {
      if (this.manifest.test.method !== "GET" || this.manifest.listDevices.method !== "GET") return { ok: false, detail: "This driver has no read-only machine test.", capabilities };
      const url = this.path(this.manifest.test.path);
      if (await this.fromObjectModel("GET", url)) return { ok: true, capabilities };
      const res = await this.req("GET", url);
      if (res.status === 401 || res.status === 403) return { ok: false, detail: "The machine refused the stored key.", capabilities };
      if (!res.ok) return { ok: false, detail: `The address answered, but not as this kind of machine (HTTP ${res.status}).`, capabilities };
      const statusProbe = this.manifest.status;
      if (statusProbe?.parse === "text" && statusProbe.method === "GET" && !statusProbe.path.includes("{")) {
        const state = (await this.getJobStatus("")).state;
        return { ok: state !== "unknown", detail: state === "unknown" ? "The address answered, but it is another kind of machine." : undefined, capabilities };
      }
      const m = this.manifest.listDevices;
      const status = await this.req("GET", this.path(m.path));
      if (status.status === 401 || status.status === 403) return { ok: false, detail: "The machine refused the stored key.", capabilities };
      if (!status.ok) return { ok: false, detail: "The address answered, but not as this kind of machine.", capabilities };
      const data: unknown = await status.json().catch(() => null);
      if (!data || typeof data !== "object") return { ok: false, detail: "The address answered, but it is another kind of machine.", capabilities };
      const rows = m.result === "single" ? [data] : m.arrayPath ? this.deref(data, m.arrayPath) : data;
      if (!Array.isArray(rows) || !rows.length || !m.map.state) return { ok: false, detail: "The address answered, but gave no state for this kind of machine.", capabilities };
      const states = rows.map(d => this.deviceState(m.map.state, d));
      if (states.every(state => !state)) return { ok: false, detail: "The address answered, but it is another kind of machine.", capabilities };
      if (states.every(state => !state || /^(unknown|offline|disconnected)$/i.test(state))) return { ok: false, detail: "No answer from the machine at this address.", capabilities };
      if (!states.some(state => /^(idle|operational|ready|standby|printing|running|paused|busy|complete|completed|error|fault|shutdown|halted)$/i.test(state ?? ""))) return { ok: false, detail: "The address answered, but it is another kind of machine.", capabilities };
      return { ok: true, capabilities };
    } catch {
      return { ok: false, detail: "No answer at the machine address, or its state could not be read.", capabilities };
    }
  }

  async listDevices(): Promise<RemoteDevice[]> {
    const m = this.manifest.listDevices;
    const data = await this.json(m.method, this.path(m.path));
    const rows: unknown[] = m.result === "single" ? [data] : ((m.arrayPath ? this.deref(data, m.arrayPath) : data) as unknown[]) ?? [];
    const list = Array.isArray(rows) ? rows : [];
    // A manager-wide camera belongs to its one device; on a farm of several it would be pinned on all of them.
    const camera = list.length === 1 && this.manifest.camera?.length ? !!(await this.cameraAddress()) : false;
    return list.map((d) => {
      const state = this.deviceState(m.map.state, d);
      return {
        ...(camera ? { camera_available: true } : {}),
        id: this.extract(m.map.id, d),
        name: this.extract(m.map.name, d) || "device",
        enabled: m.map.enabled ? this.extract(m.map.enabled, d) !== "false" : true,
        state,
        tags: [],
        temps: this.deviceTemps(m.map.temps, d),
        // A finished print's last fraction stays on many managers; only a print under way has progress.
        // Managers spell the state their own way (PrusaLink's PRINTING), so the word is compared without case.
        job: /^(printing|paused)$/i.test(state ?? "") ? this.deviceJob(m.map, d) : null,
      };
    });
  }

  /** What the one device on this manager runs, from the manifest's `versions`
   *  probes. A manager listing several devices reads none: a manager-wide
   *  answer would be pinned on every one of them. A probe that does not answer
   *  leaves its fields to the next probe, or unread. */
  async readVersions(): Promise<Array<DeviceVersions & { deviceId: string }>> {
    const probes = this.manifest.versions;
    if (!probes?.length) return [];
    const devices = await this.listDevices();
    if (devices.length !== 1) return [];
    const out: DeviceVersions = {};
    for (const probe of probes) {
      const keys = VERSION_KEYS.filter((k) => probe.map[k] && !out[k]);
      if (!keys.length) continue;
      const res = await this.req(probe.method, this.path(probe.path)).catch(() => null);
      if (!res?.ok) continue;
      const body = probe.format === "text" ? await res.text() : await res.json().catch(() => null);
      for (const k of keys) {
        const expr = probe.map[k]!;
        const value = probe.format === "text" && !expr.startsWith("='") ? new RegExp(expr, "m").exec(String(body))?.[1] ?? "" : this.extract(expr, body);
        const clean = value.trim().slice(0, 120);
        if (clean && !/[\x00-\x1f]/.test(clean)) out[k] = clean;
      }
    }
    return Object.keys(out).length ? [{ deviceId: devices[0]!.id, ...out }] : [];
  }

  /** Where this manager's camera is, from the manifest's `camera` read: a
   *  snapshot over a stream, resolved against the manager, or null when it has
   *  none or did not answer. */
  async cameraAddress(): Promise<string | null> {
    const probes = this.manifest.camera;
    if (!probes?.length) return null;
    const key = `${this.manifest.id} ${this.base}`;
    const kept = cameraAddresses.get(key);
    if (kept && Date.now() - kept.at < (kept.url ? CAMERA_FOUND_MS : CAMERA_MISSING_MS)) return kept.url;
    let url: string | null = null;
    for (const probe of probes) {
      const data = await this.json(probe.method, this.path(probe.path)).catch(() => null);
      if (data == null) continue;
      const rows = probe.arrayPath ? this.deref(data, probe.arrayPath) : [data];
      const row = (Array.isArray(rows) ? rows : []).find((r) => !probe.enabled || this.extract(probe.enabled, r) !== "false");
      const raw = row == null ? "" : (probe.snapshot && this.extract(probe.snapshot, row)) || (probe.stream && this.extract(probe.stream, row)) || "";
      url = raw.trim() ? this.resolveCamera(raw.trim(), probe.relativeTo) : null;
      if (url) break;
    }
    cameraAddresses.set(key, { at: Date.now(), url });
    return url;
  }

  private resolveCamera(raw: string, relativeTo: "base" | "host"): string | null {
    let base: URL;
    try { base = new URL(this.base); } catch { return null; }
    const root = relativeTo === "host" ? `${base.protocol}//${base.hostname}/` : `${base.origin}${base.pathname.replace(/\/*$/, "/")}`;
    let url: URL;
    try { url = new URL(raw, root); } catch { return null; }
    if (!/^https?:$/.test(url.protocol)) return null;
    if (LOOPBACK.test(url.hostname)) url.hostname = base.hostname;
    return url.toString();
  }

  /** One frame from the manager's camera. The manager's key goes along only to the manager itself. */
  private async cameraFrame(): Promise<Buffer | null> {
    const url = await this.cameraAddress();
    if (!url) return null;
    const own = new URL(url).origin === new URL(this.base).origin;
    return (await frameFromAddress(url, 6000, own ? this.authHeaders() : {}))?.bytes ?? null;
  }

  /** A number the response carries at `expr`, or null when it is absent or not a number. */
  private number(expr: string | undefined, d: unknown): number | null {
    if (!expr) return null;
    const raw = this.extract(expr, d);
    if (raw === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  private deviceTemps(spec: DriverManifest["listDevices"]["map"]["temps"], d: unknown): DeviceTemps | null {
    if (!spec) return null;
    const out: DeviceTemps = {};
    for (const key of ["nozzle", "bed", "chamber"] as const) {
      const h = spec[key];
      const actual = this.number(h?.actual, d);
      if (h && actual !== null) {
        const target = this.number(h.target, d);
        out[key] = target === null ? { actual } : { actual, target };
      }
    }
    return Object.keys(out).length ? out : null;
  }

  private deviceJob(map: DriverManifest["listDevices"]["map"], d: unknown): DeviceJob | null {
    const p = this.number(map.progress, d);
    const left = this.number(map.remainingSec, d);
    if (p === null && left === null) return null;
    const fraction = p === null ? undefined : (map.progressScale ?? (p > 1 ? 100 : 1)) === 100 ? p / 100 : p;
    return { ...(fraction === undefined ? {} : { fractionPrinted: Math.max(0, Math.min(1, fraction)) }), ...(left === null ? {} : { timeLeftSec: left }) };
  }

  private deviceState(spec: DriverManifest["listDevices"]["map"]["state"], d: unknown): string | null {
    if (!spec) return null;
    if (typeof spec === "string") return this.extract(spec, d);
    const over = spec.over && spec.over.map[this.extract(spec.over.from, d)];
    if (over) return over;
    const word = this.extract(spec.from, d);
    return spec.map[word] ?? word;
  }

  private deref(data: unknown, dotPath: string): unknown {
    let cur: unknown = data;
    for (const key of dotPath.replace(/^\$\./, "").split(".")) {
      if (cur && typeof cur === "object") cur = (cur as Record<string, unknown>)[key];
      else return undefined;
    }
    return cur;
  }

  async setDeviceEnabled(): Promise<void> {
    // Most declarative managers don't expose this; a no-op keeps the
    // machine-state sync best-effort rather than erroring.
  }

  async uploadFile(file: Uint8Array, filename: string): Promise<UploadResult> {
    const m = this.manifest.upload;
    if (!m) throw new Error("this driver has no upload step (actuator-only manifest)");
    const url = this.path(m.path, { filename });
    let data: unknown;
    if (m.body === "raw") {
      // The file bytes ARE the request body (Duet rr_upload, PrusaLink PUT).
      // Filename rides in the path via {filename}.
      data = await this.json(m.method, url, {
        headers: { "content-type": m.contentType ?? "application/octet-stream" },
        body: file,
      }, uploadTimeoutMs(file.length));
    } else {
      const form = new FormData();
      form.append(m.fileField, new Blob([file]), filename);
      data = await this.json(m.method, url, { body: form }, uploadTimeoutMs(file.length));
    }
    return { fileId: this.extract(m.result.fileId, data, { filename }) || filename, filename };
  }

  async resolvePlacement(): Promise<PlacementResolution> {
    // Declarative drivers place via submit; no separate routing preview.
    return { kind: "none", matchedName: null, deviceIds: [] };
  }

  async submitJob(args: SubmitArgs): Promise<SubmitResult> {
    const m = this.manifest.submit;
    if (!m) throw new Error("this driver has no submit step (actuator-only manifest)");
    // For raw-upload managers the "fileId" IS the filename, so expose both.
    const vars = { fileId: args.fileId, filename: args.fileId, deviceId: args.deviceId ?? "", tag: args.tag ?? "" };
    if (this.manifest.reply) await this.replied().catch(() => ""); // an answer to something older
    const data = await this.json(m.method, this.path(m.path, vars), {
      headers: m.body ? { "content-type": "application/json" } : {},
      body: m.body ? JSON.stringify(this.fillBody(m.body, vars)) : undefined,
    });
    const refused = await this.refusal();
    if (refused) throw new DriverSaid(422, refused);
    const jobId = this.extract(m.result.jobId, data, vars) || null;
    const queued = m.result.queued ? this.extract(m.result.queued, data, vars) === "true" : !!jobId;
    return { jobId, deviceId: args.deviceId ?? null, queued, status: queued ? "queued" : "awaiting-assignment" };
  }

  async getJobStatus(jobId: string): Promise<JobStatus> {
    const m = this.manifest.status;
    if (!m) throw new Error("this driver has no status step (actuator-only manifest)");
    const url = this.path(m.path, { jobId });
    let upstream: string;
    let progressStr: string | null = null;
    let message: string | null = null;
    let fileName: string | null = null;
    let raw: unknown;
    let over: string | undefined;
    if (m.parse === "text") {
      // Plain-text status (GRBL `<Idle|MPos:..>` etc.): `from`/`progress` are
      // REGEXES; use the first capture group against the raw body.
      const res = await this.req(m.method, url);
      const text = res.ok ? await res.text() : "";
      raw = text;
      upstream = matchGroup(m.result.state.from, text);
      if (m.result.progress) progressStr = matchGroup(m.result.progress, text);
      if (m.result.message) message = matchGroup(m.result.message, text) || null;
    } else {
      const data = await this.json(m.method, url);
      raw = data;
      upstream = this.extract(m.result.state.from, data, { jobId });
      if (m.result.progress) progressStr = this.extract(m.result.progress, data, { jobId });
      if (m.result.message) message = this.extract(m.result.message, data, { jobId }) || null;
      if (m.result.file) fileName = this.extract(m.result.file, data, { jobId }) || null;
      if (this.manifest.objectModel === "rrf") {
        if (upstream !== "I") cutShort.delete(this.base);
        else if (!progressStr) await this.replied().catch(() => "");
        if (cutShort.has(this.base)) progressStr = "0";
      }
      const o = m.result.state.over;
      over = o && o.map[this.extract(o.from, data, { jobId })];
      if (over && o?.message) message = this.extract(o.message, data, { jobId }) || message;
    }
    const mapped = over ?? m.result.state.map[upstream] ?? "unknown";
    const state = (JOB_STATES.has(mapped as JobState) ? mapped : "unknown") as JobState;
    let progress: number | null = null;
    if (progressStr != null && progressStr !== "") {
      const p = Number(progressStr);
      const scale = m.result.progressScale;
      if (Number.isFinite(p)) progress = scale === 100 ? p / 100 : scale === 1 ? p : p > 1 ? p / 100 : p;
    }
    return { jobId, state, progress, message, fileName, deviceId: null, raw };
  }

  // ── ActuatorDriver (the command-and-forget shape) ────────────────────────
  /** Fire a parameterized command from the manifest's `commands[name]`:
   *  `{param}` placeholders in the path + body string-values are filled from
   *  the command's params (the wire's per-entity args). No file, no job. */
  async runCommand(command: string, params: Record<string, unknown>): Promise<CommandResult> {
    const c = this.manifest.commands?.[command];
    if (!c) return { ok: false, noAnswer: false, detail: `unknown command "${command}"` };
    const vars: Record<string, string> = {};
    for (const [k, v] of Object.entries(params)) vars[k] = v == null ? "" : String(v);
    try {
      if (c.resolve) {
        const data = await this.json(c.resolve.method, this.path(c.resolve.path, vars));
        for (const [k, expr] of Object.entries(c.resolve.vars)) {
          const v = this.extract(expr, data, vars);
          if (!v) return { ok: false, noAnswer: false, detail: `the manager reported no ${k} to ${command}` };
          vars[k] = v;
        }
      }
    } catch (e) {
      return refusedCommand((e as Error).message);
    }
    const url = this.path(c.path, vars);
    try {
      if (c.first) {
        const stopped = await this.bringTo(c.first, vars);
        if (stopped) return stopped;
      }
      if (this.manifest.reply) await this.replied().catch(() => ""); // an answer to something older
      const res = await this.req(c.method, url, {
        headers: c.body ? { "content-type": "application/json" } : {},
        body: c.body ? JSON.stringify(this.fillBody(c.body, vars)) : undefined,
      });
      if (!res.ok) return answerOfStatus(res.status) === "unknown" ? unansweredCommand(`status ${res.status}`) : refusedCommand(`status ${res.status}`);
      const refused = await this.refusal();
      return refused ? refusedCommand(refused) : { ok: true, ref: `${c.method} ${url}` };
    } catch (e) {
      return commandFailed(e);
    }
  }

  private async replied(): Promise<string> {
    const res = await this.req("GET", this.path(this.manifest.reply!.path));
    const said = res.ok ? (await res.text()).trim() : "";
    if (this.manifest.objectModel === "rrf" && stoppedInWords(said)) cutShort.add(this.base);
    return said;
  }

  /** Why the manager refused the command just sent, or null. One that works says nothing, or only when it is over (a long
   *  move), so silence is not waited for long. */
  private async refusal(): Promise<string | null> {
    if (!this.manifest.reply) return null;
    for (let i = 0; i < 5; i++) {
      const said = await this.replied().catch(() => "");
      const why = new RegExp(this.manifest.reply.error, "m").exec(said)?.[1];
      if (why) return why.trim().slice(0, 240);
      if (said) return null;
      await new Promise((r) => setTimeout(r, 150));
    }
    return null;
  }

  /** Carry out a command's `first`. Null when the command can go; else what to answer instead of sending it. */
  private async bringTo(first: CommandFirst, vars: Record<string, string>): Promise<CommandResult | null> {
    const state = async () => this.extract(first.state.from, await this.json(first.state.method, this.path(first.state.path, vars)));
    let now = await state();
    if (!first.when.includes(now)) return null;
    const res = await this.req(first.method, this.path(first.path, vars));
    if (!res.ok) return answerOfStatus(res.status) === "unknown" ? unansweredCommand(`status ${res.status}`) : refusedCommand(`status ${res.status}`);
    for (const end = Date.now() + FIRST_LIMIT_MS; !first.until.includes(now); now = await state()) {
      if (Date.now() > end) return refusedCommand(first.otherwise); // the command itself was never sent
      await new Promise((r) => setTimeout(r, 400));
    }
    return null;
  }

  // The controls a declarative manager exposes ARE its manifest commands — so a
  // manifest declaring pause/resume/cancel gets those, and a custom command
  // (a purge macro, a relay) auto-appears. runControl runs the command.
  listControls(): ControlDef[] {
    const cmds = this.manifest.commands ?? {};
    return Object.keys(cmds).map((id) => KNOWN_CONTROLS[id] ?? { id, label: id.replace(/_/g, " "), kind: "action" as const, group: "accessory" as const });
  }

  async runControl(_deviceId: string, id: string, params: Record<string, unknown>): Promise<CommandResult> {
    return this.runCommand(id, params);
  }
}

/** First capture group of `pattern` against `text`, or "" if no match. */
function matchGroup(pattern: string, text: string): string {
  try {
    const m = new RegExp(pattern).exec(text);
    return m?.[1] ?? "";
  } catch {
    return "";
  }
}
