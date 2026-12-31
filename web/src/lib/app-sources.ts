// What an app is handed when it reads a declared source (the floor, print
// history, activity, attention): one typed shape per source, made here from
// what the route answers, so a Tier A block and a Tier B `cobblr.floor()` see
// the same thing. A shape keeps what an app needs and leaves out what it must
// not carry (a camera address, a cloud thumbnail link, a row's raw diff).
//
// A refusal is a sentence too: a viewer who cannot read a source is told so,
// never shown an empty block.

import type { AppSourceListing } from "@cobblr/platform-contract/app-sources";
import type { PrinterPictureReason } from "@cobblr/platform-contract/printer-picture";

export type { AppSourceListing };

// ── The floor ────────────────────────────────────────────────────────────────

export type FloorState = "printing" | "paused" | "idle" | "complete" | "offline" | "error" | "unknown";
export type BedState = "clear" | "not_clear" | "unknown";
export interface FloorTemp { actual: number; target: number | null }

/** One printer as it is now. Every value is the last reading: `out_of_contact` says when it is not live. */
export interface FloorPrinter {
  /** The connection (the manager or account) and the printer's id on it: together they name a printer, and `cobblr.cameraFrame(printer)` reads them. */
  connection_id: string;
  connection: string;
  device_id: string;
  name: string;
  state: FloorState;
  /** The state as the machine said it ("Running", "Operational"). */
  state_text: string;
  /** The machine record this printer is linked to: what an action that needs the machine takes (`entityKind: machine.kind, entityId: machine.id`). Null when it is linked to none. */
  machine: { kind: string; id: string; name: string; image_path: string | null } | null;
  /** The file it is on, when it is on one, whoever started it. */
  file: string | null;
  /** When the print on it began, when that is known. */
  started_at: string | null;
  /** The print on it was started outside Cobblr: a slicer, the maker's app, its own screen. */
  started_outside: boolean;
  /** The layer it is on and how many there are, when it prints and says so. */
  layer: number | null;
  total_layers: number | null;
  /** 0 to 100, or null when it is not printing or does not say. */
  progress: number | null;
  time_left_min: number | null;
  stage: string | null;
  nozzle: FloorTemp | null;
  bed: FloorTemp | null;
  chamber: FloorTemp | null;
  /** Whether the bed is clear for the next print: "not_clear" after a finished print waits for its verdict, "unknown" when the machine does not say. */
  bed_state: BedState;
  /** The spool loaded in each slot, as Cobblr's records have it. */
  spools: Array<{ slot: string; kind: string; id: string; name: string; material: string | null; color: string | null; grams_left: number | null }>;
  /** Whether Cobblr can show a picture of this printer, by any route. */
  camera: boolean;
  /** The last picture kept of it, and why there is none when `camera` is false. `cobblr.cameraFrame(printer, { details: true })` reads it. */
  picture: { taken_at: string | null; reason: PrinterPictureReason | null };
  next_job: { id: string; name: string; pooled: boolean } | null;
  /** Print tasks in projects planned on this printer, the one to do first at the top. */
  planned: Array<{ task_id: string; title: string; ready: boolean; waiting_on: string[] }>;
  out_of_contact: { last_contact: string | null; error: string | null } | null;
  lent_to: string | null;
  pool: string | null;
}
export interface FloorConnection { id: string; label: string; type: string; error: string | null; fetched_at: string | null }
export interface FloorRead { printers: FloorPrinter[]; connections: FloorConnection[] }

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : {});
const arr = (v: unknown): Raw[] => (Array.isArray(v) ? v.map(obj) : []);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

const STATES: readonly FloorState[] = ["printing", "paused", "idle", "complete", "offline", "error", "unknown"];

function temp(v: unknown): FloorTemp | null {
  const t = obj(v);
  const actual = num(t.actual);
  return actual === null ? null : { actual, target: num(t.target) };
}

function bedStateOf(d: Raw, state: FloorState): BedState {
  const said = str(d.bed_state);
  if (said === "clear" || said === "not_clear" || said === "unknown") return said;
  if (typeof d.bed_clear === "boolean") return d.bed_clear ? "clear" : "not_clear";
  if (d.needs_attention) return "not_clear";
  return state === "idle" ? "clear" : "unknown";
}

/** Whether there is a picture to ask for, by any route the server has: the
 *  camera it reads itself, a relayed one, one found behind the bridge, or the
 *  last picture the watch took. */
function pictureOf(d: Raw): { camera: boolean; picture: FloorPrinter["picture"] } {
  const finding = obj(d.camera_finding);
  const taken_at = str(obj(d.camera_watch).last_picture_at);
  const detector = d.managed_by_detector === true;
  const reads = d.lan_camera === true || d.snapshot_relay === true || !!str(d.camera_url) || (!detector && finding.state === "found");
  if (reads || taken_at) return { camera: true, picture: { taken_at, reason: null } };
  // The server says nothing about cameras to someone who may not see them.
  const told = "lan_camera" in d || "camera_finding" in d;
  const reason: PrinterPictureReason = !told ? "no_access" : detector ? "detector" : finding.needs_setup === true ? "needs_setup" : "no_camera";
  return { camera: false, picture: { taken_at: null, reason } };
}

export function shapeFloor(body: unknown): FloorRead {
  const printers: FloorPrinter[] = [];
  const connections: FloorConnection[] = [];
  for (const c of arr(obj(body).connections)) {
    const connection_id = str(c.connection_id) ?? "";
    const label = str(c.label) ?? "";
    connections.push({ id: connection_id, label, type: str(c.type) ?? "", error: str(c.error), fetched_at: str(c.fetched_at) });
    for (const d of arr(c.devices)) {
      const klass = str(d.klass);
      const state = (STATES as readonly string[]).includes(klass ?? "") ? (klass as FloorState) : "unknown";
      const live = obj(d.live);
      const job = obj(d.active_job);
      const jobProgress = num(job.progress);
      const progress = num(live.progress) ?? (jobProgress === null ? null : Math.round(jobProgress * 100));
      const eta = num(job.eta_sec);
      const next = obj(d.next_job);
      const temps = obj(d.temps);
      const lost = obj(d.out_of_contact);
      const machine = obj(d.linked_machine);
      const outside = obj(d.outside_print);
      const busy = state === "printing" || state === "paused";
      printers.push({
        connection_id,
        connection: label,
        device_id: str(d.id) ?? "",
        name: str(machine.name) ?? str(d.name) ?? "",
        state,
        state_text: str(d.state) ?? "",
        machine: str(machine.id) && str(machine.kind) ? { kind: String(machine.kind), id: String(machine.id), name: str(machine.name) ?? "", image_path: str(machine.image_path) } : null,
        file: str(job.file_ref) ?? str(outside.file),
        started_at: str(job.started_at) ?? str(outside.started_at),
        started_outside: !str(job.id) && !!str(outside.id),
        layer: busy ? num(live.layer_num) ?? num(outside.layer_num) : null,
        total_layers: busy ? num(live.total_layers) ?? num(outside.total_layers) : null,
        progress: busy ? progress ?? num(outside.progress) : null,
        time_left_min: num(live.remaining_min) ?? (eta === null ? null : Math.ceil(eta / 60)) ?? num(outside.remaining_min),
        stage: str(d.stage),
        nozzle: temp(temps.nozzle),
        bed: temp(temps.bed),
        chamber: temp(temps.chamber),
        bed_state: bedStateOf(d, state),
        spools: arr(d.spools).flatMap((s) => (str(s.slot) && str(s.id) ? [{ slot: String(s.slot), kind: str(s.kind) ?? "", id: String(s.id), name: str(s.name) ?? "", material: str(s.material), color: str(s.color), grams_left: num(s.grams_left) }] : [])),
        ...pictureOf(d),
        next_job: str(next.id) ? { id: String(next.id), name: str(next.file_ref) ?? "", pooled: next.pooled === true } : null,
        planned: arr(d.planned).flatMap((p) => (str(p.task_id) && str(p.title) ? [{ task_id: String(p.task_id), title: String(p.title), ready: p.ready !== false, waiting_on: Array.isArray(p.waiting_on) ? p.waiting_on.filter((w): w is string => typeof w === "string") : [] }] : [])),
        out_of_contact: d.out_of_contact ? { last_contact: str(lost.last_contact), error: str(lost.error) } : null,
        lent_to: str(d.lent),
        pool: str(d.pool_name),
      });
    }
  }
  return { printers, connections };
}

// ── Print history ────────────────────────────────────────────────────────────

export interface HistoryPrint {
  id: string;
  name: string;
  detail: string | null;
  printer: string;
  connection_id: string | null;
  device_id: string | null;
  status: string;
  /** The bed-clear verdict: "good", "scrap", or null while there is none. */
  outcome: "good" | "scrap" | null;
  filament_g: number | null;
  cost: number | null;
  cost_currency: string | null;
  at: string;
  duration_s: number;
}
export interface HistoryPrinterRow {
  name: string; connection_id: string | null; device_id: string | null;
  total: number; completed: number; failed: number; good: number; scrapped: number; success: number | null; filament_g: number;
}
export interface HistoryRead {
  days: number;
  summary: { total: number; completed: number; good: number; scrapped: number; failed: number; success: number | null; filament_g: number; hours: number; cost: number | null; currency: string | null };
  printers: HistoryPrinterRow[];
  prints: HistoryPrint[];
}

/** A printer the caller names: a `{connection_id, device_id}` (what cobblr.floor() returns), or a device id or name. */
export type PrinterRef = { connection_id?: string | null; device_id?: string | null; name?: string | null } | string | null | undefined;

function printerMatches(row: { connection_id: string | null; device_id: string | null; name: string }, ref: PrinterRef): boolean {
  if (!ref) return true;
  if (typeof ref === "string") return row.device_id === ref || row.name === ref;
  if (ref.device_id) return row.device_id === ref.device_id && (!ref.connection_id || row.connection_id === ref.connection_id);
  return !!ref.name && row.name === ref.name;
}

export function shapeHistory(body: unknown, opts: { printer?: PrinterRef } = {}): HistoryRead {
  const b = obj(body);
  const s = obj(b.summary);
  const n = (v: unknown) => num(v) ?? 0;
  const printers = arr(b.by_device).map((p): HistoryPrinterRow => ({
    name: str(p.name) ?? "", connection_id: str(p.connection_id), device_id: str(p.device_id),
    total: n(p.total), completed: n(p.completed), failed: n(p.failed), good: n(p.good), scrapped: n(p.scrapped), success: num(p.success), filament_g: n(p.filament_g),
  }));
  const prints = arr(b.recent).map((r): HistoryPrint => ({
    id: str(r.id) ?? "", name: str(r.file_ref) ?? "", detail: str(r.sub_label), printer: str(r.device) ?? "",
    connection_id: str(r.connection_id), device_id: str(r.device_id), status: str(r.status) ?? "",
    outcome: r.outcome === "good" || r.outcome === "scrap" ? r.outcome : null,
    filament_g: num(r.filament_g), cost: num(r.cost), cost_currency: str(r.cost_currency), at: str(r.at) ?? "", duration_s: n(r.duration_s),
  }));
  return {
    days: n(b.days),
    summary: { total: n(s.total), completed: n(s.completed), good: n(s.good), scrapped: n(s.scrapped), failed: n(s.failed), success: num(s.success), filament_g: n(s.filament_g), hours: n(s.hours), cost: num(s.cost), currency: str(b.currency) },
    printers: printers.filter((p) => printerMatches(p, opts.printer)),
    prints: prints.filter((p) => printerMatches({ connection_id: p.connection_id, device_id: p.device_id, name: p.printer }, opts.printer)),
  };
}

// ── Activity and attention ───────────────────────────────────────────────────

export interface ActivityItem {
  id: number;
  when: string;
  /** What happened, in words ("Sam started Benchy on Larry"). */
  summary: string;
  by: string | null;
  module: string | null;
  kind: string;
  record: { kind: string; id: string; title: string } | null;
}
export interface ActivityRead { items: ActivityItem[]; next_before: number | null }

export function shapeActivity(body: unknown): ActivityRead {
  const b = obj(body);
  const items = arr(b.items)
    .filter((r) => r.hidden !== true)
    .map((r): ActivityItem => {
      const actor = obj(r.actor);
      const moduleName = str(r.module_name);
      const type = str(r.entity_type) ?? "";
      const title = str(r.entity_title);
      const kind = str(r.entity_kind) ?? (moduleName ? `${moduleName}:${type}` : type);
      return {
        id: num(r.id) ?? 0,
        when: str(r.occurred_at) ?? "",
        summary: str(r.summary) ?? [str(r.action)?.replace(/_/g, " "), title].filter(Boolean).join(" "),
        by: str(actor.display_name) ?? (r.auth_method === "system" ? "the system" : null),
        module: moduleName,
        kind,
        record: title && str(r.entity_id) ? { kind, id: String(r.entity_id), title } : null,
      };
    });
  return { items, next_before: num(b.next_before) };
}

export interface AttentionItem {
  kind: string;
  what: string;
  count: number;
  examples: Array<{ title: string; detail: string | null; record: { kind: string; id: string } | null }>;
}
export interface AttentionRead { items: AttentionItem[] }

export function shapeAttention(body: unknown): AttentionRead {
  const items = arr(obj(body).items).map((r): AttentionItem => {
    const entries = arr(r.entries);
    const examples = entries.length
      ? entries.map((e) => {
          const rec = obj(e.record);
          const named = str(rec.name);
          return { title: named ?? str(e.title) ?? "", detail: named ? str(e.title) : null, record: str(rec.kind) && str(rec.id) ? { kind: String(rec.kind), id: String(rec.id) } : null };
        })
      : (Array.isArray(r.sample) ? r.sample : []).filter((s): s is string => typeof s === "string").map((title) => ({ title, detail: null, record: null }));
    return { kind: str(r.kind) ?? "", what: str(r.label) ?? "", count: num(r.count) ?? 0, examples: examples.slice(0, 8) };
  });
  return { items };
}

/** The shaper a source's block names (`block.renderer`), or none: a source nobody shaped passes through as the route answered. */
export function shapeSource(renderer: string | undefined, body: unknown, args: Record<string, unknown> = {}): unknown {
  switch (renderer) {
    case "farm": return shapeFloor(body);
    case "history": return shapeHistory(body, { printer: args.printer as PrinterRef });
    case "activity": return shapeActivity(body);
    case "attention": return shapeAttention(body);
    default: return body;
  }
}

// ── Refusals ─────────────────────────────────────────────────────────────────

export type SourceRefusalKind = "no-access" | "not-on" | "unavailable";
export interface SourceRefusal { kind: SourceRefusalKind; message: string }

/** What to tell a viewer whose read of a source failed. `label` names it ("Printer farm"); `body` is the route's own answer. */
export function sourceRefusal(label: string, status: number, body: unknown): SourceRefusal {
  const err = obj(obj(body).error);
  const said = str(err.message);
  const code = str(err.code);
  if (code === "module_not_enabled" || code === "part_not_enabled") return { kind: "not-on", message: said ?? `${label} is not turned on in this workspace.` };
  if (status === 401 || status === 403) return { kind: "no-access", message: `You do not have access to ${label.toLowerCase()} here.${said ? ` ${said}` : ""}` };
  return { kind: "unavailable", message: said ?? `${label} could not be read just now.` };
}
