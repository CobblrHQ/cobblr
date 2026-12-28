// FDM Monster driver (v2 API). Confirmed against a live FDM Monster v2:
// auth is login (username+password → JWT) or x-api-key; the collection is
// /api/v2/printer/; routing (the author's PR) lives at /api/v2/routing/. Upload +
// place a file, then poll /api/v2/print-jobs.
//
// Read-only calls (testConnection, listDevices, resolvePlacement) are
// verified live. submitJob / getJobStatus are wired to the v2 routing +
// print-jobs endpoints and confirmed when a real send is authorized
// (the bits still worth re-checking with a real job are marked VERIFY).

import { requestSignal, uploadSignal } from "./timeouts.js";
import type {
  ConnectionResult,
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
import { machineFetch } from "./machine-fetch.js";

const EP = {
  login: "/api/v2/auth/login",
  printers: "/api/v2/printer/",
  printer: (id: string) => `/api/v2/printer/${id}`,
  upload: "/api/v2/file-storage/upload",
  printJob: (id: string) => `/api/v2/print-jobs/${id}`,
  routingResolve: (fileId: string) => `/api/v2/routing/resolve/${fileId}`,
  routingQueue: (fileId: string) => `/api/v2/routing/queue/${fileId}`,
  queueFromFile: (deviceId: string) => `/api/v2/print-queue/${deviceId}/from-file`,
  spec: "/api-docs/swagger.json",
};

function pick<T = unknown>(obj: unknown, ...keys: string[]): T | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  for (const k of keys) {
    const v = (obj as Record<string, unknown>)[k];
    if (v !== undefined && v !== null) return v as T;
  }
  return undefined;
}

function toJobState(raw: unknown): JobState {
  const s = String(pick(raw, "status", "state", "jobState") ?? "").toLowerCase();
  if (/print|running|operational|started/.test(s)) return "printing";
  if (/done|complete|success|finished/.test(s)) return "completed";
  if (/cancel|abort/.test(s)) return "cancelled";
  if (/fail|error/.test(s)) return "failed";
  if (/pause/.test(s)) return "paused";
  if (/pending|queue|scheduled|unknown/.test(s)) return "queued";
  return s ? "unknown" : "queued";
}

/** A printer FDMM manages, as a Cobblr import target — the underlying controller
 *  URL + key + the matching Cobblr driver key. */
export interface ImportTarget {
  id: string;
  name: string;
  url: string | null;
  apiKey: string | null;
  driverType: string;
}

/** Map an FDMM printer's type/protocol to a Cobblr driver key. FDMM speaks the
 *  same protocols as us except RRF; default to octoprint (its historical
 *  default) when the field is absent or unrecognised. */
function mapFdmmType(t: unknown): string {
  const s = String(t ?? "").toLowerCase();
  if (s.includes("klipper") || s.includes("moonraker")) return "klipper-moonraker";
  if (s.includes("prusa")) return "prusalink";
  if (s.includes("fluidnc") || s.includes("grbl")) return "fluidnc";
  return "octoprint";
}

export class FdmMonsterDriver implements MachineDriver {
  private base: string;
  private cfg: ManagerConfig;
  private token: string | null = null;
  private routing: boolean | null = null;
  // Discovered from the spec at probe time — the routing endpoints have
  // been named both /routing/ and /print-file-routing/ across PR revisions.
  private routingResolvePath: ((id: string) => string) | null = null;
  private routingQueuePath: ((id: string) => string) | null = null;

  constructor(cfg: ManagerConfig) {
    this.base = cfg.baseUrl.replace(/\/+$/, "");
    this.cfg = cfg;
  }

  private async login(): Promise<void> {
    if (!this.cfg.username || !this.cfg.password) return;
    const res = await machineFetch(this.base + EP.login, {
      signal: requestSignal(),
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: this.cfg.username, password: this.cfg.password }),
    });
    if (!res.ok) throw new Error(`The printer connection login answered ${res.status}. Check it in Connections.`);
    const body = (await res.json()) as Record<string, unknown>;
    this.token = String(pick(body, "token", "access_token", "accessToken") ?? "");
    if (!this.token) throw new Error("login succeeded but returned no token");
  }

  private authHeaders(): Record<string, string> {
    // FDM Monster v2 is Bearer auth for both the login JWT and an
    // `fdmm_api_*` API key — the key goes in Authorization: Bearer too
    // (NOT x-api-key, which is a separate legacy server header).
    const bearer = this.token ?? this.cfg.apiKey;
    return bearer ? { Authorization: `Bearer ${bearer}` } : {};
  }

  /** Authed fetch with one re-login retry on 401. Re-checks the SSRF guard at
   *  FETCH time (its siblings — declarative + edge-adapter — already do): the
   *  create-time check alone leaves an unbounded TOCTOU window where the
   *  connection's DNS can be re-pointed at internal infrastructure. */
  private async req(path: string, init: RequestInit = {}, retry = true): Promise<Response> {
    if (!this.token && this.cfg.username && this.cfg.password) await this.login();
    const res = await machineFetch(this.base + path, {
      ...init,
      signal: init.body instanceof FormData ? uploadSignal() : requestSignal(),
      headers: { ...(init.headers as Record<string, string>), ...this.authHeaders() },
    });
    if (res.status === 401 && retry && this.cfg.username && this.cfg.password) {
      this.token = null;
      await this.login();
      return this.req(path, init, false);
    }
    return res;
  }

  private async json(path: string, init?: RequestInit): Promise<unknown> {
    const res = await this.req(path, init);
    if (!res.ok) {
      throw new Error(`FDM Monster answered ${res.status}. Check its connection in Connections.`);
    }
    return res.status === 204 ? null : res.json().catch(() => null);
  }

  async testConnection(): Promise<ConnectionResult> {
    try {
      await this.json(EP.printers);
      return { ok: false, detail: "The manager answered, but no machine answered this test. Test the machine connection instead.", capabilities: { routing: await this.probeRouting() } };
    } catch (e) {
      return { ok: false, detail: (e as Error).message, capabilities: { routing: false } };
    }
  }

  /** Routing capability = the v2 routing endpoints exist in the OpenAPI
   *  spec (the spec is unauthenticated). More reliable than poking a
   *  resolve route, which 404s for an unknown file either way. */
  private async probeRouting(): Promise<boolean> {
    if (this.routing !== null) return this.routing;
    try {
      const res = await machineFetch(this.base + EP.spec, { signal: requestSignal() });
      const spec = (await res.json()) as { paths?: Record<string, unknown> };
      const paths = Object.keys(spec.paths ?? {});
      // Matches both /api/v2/routing/resolve/{id} and
      // /api/v2/print-file-routing/resolve/{id}.
      const resolveP = paths.find((p) => /routing\/resolve\//.test(p));
      const queueP = paths.find((p) => /routing\/queue\//.test(p));
      if (resolveP && queueP) {
        const rBase = resolveP.replace(/\{[^}]+\}.*$/, "");
        const qBase = queueP.replace(/\{[^}]+\}.*$/, "");
        this.routingResolvePath = (id) => rBase + id;
        this.routingQueuePath = (id) => qBase + id;
        this.routing = true;
      } else {
        this.routing = false;
      }
    } catch {
      this.routing = false;
    }
    return this.routing;
  }

  async listDevices(): Promise<RemoteDevice[]> {
    const data = await this.json(EP.printers);
    const arr = Array.isArray(data) ? data : (pick<unknown[]>(data, "printers", "items") ?? []);
    return (arr as unknown[]).map((p) => ({
      id: String(pick(p, "id", "_id") ?? ""),
      name: String(pick(p, "name", "printerName") ?? "unnamed"),
      enabled: Boolean(pick(p, "enabled") ?? true),
      state: (pick<string>(p, "printerState", "state") ?? null) as string | null,
      tags: (pick<string[]>(p, "tags") ?? []) as string[],
    }));
  }

  /** Migration source: each FDMM printer's underlying controller URL + key +
   *  protocol, so Cobblr can recreate it as a DIRECT connection of the matching
   *  driver type (FDMM speaks the same protocols as us bar RRF — so a printer
   *  may be OctoPrint, Klipper/Moonraker, PrusaLink, …, not just OctoPrint). */
  async listImportTargets(): Promise<ImportTarget[]> {
    const data = await this.json(EP.printers);
    const arr = Array.isArray(data) ? data : (pick<unknown[]>(data, "printers", "items") ?? []);
    return (arr as unknown[]).map((p) => ({
      id: String(pick(p, "id", "_id") ?? ""),
      name: String(pick(p, "name", "printerName") ?? "unnamed"),
      url: (pick<string>(p, "printerURL", "printerUrl", "url") ?? null) as string | null,
      apiKey: (pick<string>(p, "apiKey", "apikey") ?? null) as string | null,
      driverType: mapFdmmType(pick(p, "printerType", "service", "type", "managerType")),
    }));
  }

  async setDeviceEnabled(deviceId: string, enabled: boolean): Promise<void> {
    // VERIFY against a real toggle. FDM Monster v2 also has a
    // /api/v2/batch/toggle-enabled; the per-printer PATCH is the simplest.
    await this.json(EP.printer(deviceId), {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
  }

  async uploadFile(file: Uint8Array, filename: string): Promise<UploadResult> {
    const form = new FormData();
    form.append("files", new Blob([file]), filename); // VERIFY field name ("files"/"file")
    const data = await this.json(EP.upload, { method: "POST", body: form });
    const fileId = String(pick(data, "fileStorageId", "id", "_id", "storageId") ?? filename);
    return { fileId, filename };
  }

  async resolvePlacement(fileId: string): Promise<PlacementResolution> {
    if (!(await this.probeRouting()) || !this.routingResolvePath) return { kind: "none", matchedName: null, deviceIds: [] };
    const data = await this.json(this.routingResolvePath(fileId));
    return {
      kind: (pick<string>(data, "kind") ?? "none") as PlacementResolution["kind"],
      matchedName: (pick<string>(data, "matchedName") ?? null) as string | null,
      deviceIds: ((pick<unknown[]>(data, "deviceIds") ?? []) as unknown[]).map(String),
    };
  }

  async submitJob(args: SubmitArgs): Promise<SubmitResult> {
    // Routed path (the author's PR): hand the file to FDM Monster routing.
    if ((await this.probeRouting()) && this.routingQueuePath && !args.deviceId) {
      const data = await this.json(this.routingQueuePath(args.fileId), { method: "POST" });
      const deviceId = pick<unknown>(data, "deviceId");
      const queued = Boolean(pick(data, "queued") ?? deviceId != null);
      return {
        jobId: (pick<string>(data, "jobId", "id") ?? null) as string | null,
        deviceId: deviceId != null ? String(deviceId) : null,
        queued,
        status: queued ? "queued" : "awaiting-assignment",
      };
    }
    // Explicit printer → v2 print-queue from-file. VERIFY body + response.
    const data = await this.json(EP.queueFromFile(String(args.deviceId)), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fileStorageId: args.fileId }),
    });
    return {
      jobId: String(pick(data, "id", "jobId", "_id") ?? ""),
      deviceId: args.deviceId ?? null,
      queued: true,
      status: "queued",
    };
  }

  async getJobStatus(jobId: string): Promise<JobStatus> {
    const data = await this.json(EP.printJob(jobId));
    const prog = pick<number>(data, "progress", "completion");
    return {
      jobId,
      state: toJobState(data),
      progress: prog != null ? (prog > 1 ? prog / 100 : prog) : null,
      deviceId: (pick<string>(data, "deviceId") ?? null) as string | null,
      message: (pick<string>(data, "statusReason", "errorMessage", "error", "message") ?? null) as string | null,
      raw: data,
    };
  }
}

export const fdmMonsterFactory = (cfg: ManagerConfig) => new FdmMonsterDriver(cfg);
