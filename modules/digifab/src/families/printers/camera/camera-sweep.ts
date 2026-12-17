// The camera sweep: a printer that joins the farm has its camera found, and any printer seen printing gets
// its feed, whoever started the print (#9891).
//
// A feed started only by Cobblr's own poll of a job would never see a print begun at the printer's screen or
// in a slicer; this pass looks at every printer's own state, which is the one place all of those show.
import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import type { DigifabDB } from "../../../db.js";
import { frameFromAddress } from "../../../camera-frame.js";
import { buildDriverById } from "../../../jobs-core.js";
import { fetchDevicesCached } from "../../../api/fleet-device-cache.js";
import type { RemoteDevice } from "../../../drivers/types.js";
import { bambuLanAccessFor } from "../bambu/bambu-lan.js";
import { ensureCameraFeed } from "./camera-feed.js";
import { feedState } from "./feed-wiring.js";
import { findCamera, recordCameraFinding, type CameraFacts } from "./find-camera.js";

export const CAMERA_SWEEP_PASS = "digifab.camera-sweep";
const EVERY_MS = 60_000;
/** A printer with no camera, or one not yet seen, is looked at again after this. */
const RECHECK_MS = 60 * 60_000;

/** Workspaces this process has seen with printers; the sweep visits these, and all of them now and then. */
const known = new Set<string>();
let round = 0;
export function noteCameraOrg(orgId: string): void {
  known.add(orgId);
  try { platform().sweeps.soon(CAMERA_SWEEP_PASS, orgId); } catch { /* a sweep not registered here (a test) */ }
}

const NOT_A_PRINTER = new Set(["laser", "cnc", "cutter", "production-test"]);
export const isPrinterDevice = (d: Pick<RemoteDevice, "station_kind"> & { raw?: unknown }) => !NOT_A_PRINTER.has(String(d.station_kind ?? "print")) && !(d.raw as { bench?: unknown } | null | undefined)?.bench;

type Conn = { id: string; type: string; config?: unknown };

/** Find one printer's camera from what its driver and connection say, and keep what was found. */
export async function findAndRecordCamera(db: Kysely<DigifabDB>, orgId: string, c: Conn, d: RemoteDevice, typedAddress: string | null) {
  const driverKey = typeof (c.config as { driver?: unknown } | null)?.driver === "string" ? String((c.config as { driver: string }).driver) : null;
  const facts: CameraFacts = {
    connectionType: c.type, driverKey, deviceId: d.id,
    bambuLan: c.type === "bambu" ? !!(await bambuLanAccessFor(orgId, c.id, d.id).catch(() => null)) : false,
    typedAddress, reportedAddress: d.camera_url ?? null, bridgeCamera: d.camera_available === true, addressReachable: null,
  };
  const finding = await findCamera(facts, { frameFromAddress: (u) => frameFromAddress(u) });
  await recordCameraFinding(db, c.id, d.id, finding);
  return finding;
}

/** Find the camera of one printer now (a person asked, or the assistant did). Null when the printer is not on the floor. */
export async function findPrinterCameraNow(db: Kysely<DigifabDB>, orgId: string, connId: string, deviceId: string) {
  const c = (await platform().devices.connections().list(orgId)).find((x) => x.id === connId);
  const driver = c ? await buildDriverById(db, orgId, connId) : null;
  if (!c || !driver) return null;
  const d = (await fetchDevicesCached(db, driver, connId)).devices.find((x) => x.id === deviceId);
  if (!d) return null;
  const typed = (await db.selectFrom("digifab_device_settings").select("camera_url").where("connection_id", "=", connId).where("remote_device_id", "=", deviceId).executeTakeFirst())?.camera_url ?? null;
  return findAndRecordCamera(db, orgId, c, d, typed);
}

export interface SweepResult { found: number; fed: number; printers: number }

/** One workspace: find what is new, start what is printing. */
export async function sweepCameras(db: Kysely<DigifabDB>, orgId: string, now = new Date()): Promise<SweepResult> {
  const out: SweepResult = { found: 0, fed: 0, printers: 0 };
  const conns = (await platform().devices.connections().list(orgId)).filter((c) => c.enabled);
  if (!conns.length) { known.delete(orgId); return out; }
  const have = new Map((await db.selectFrom("digifab_printer_cameras").select(["connection_id", "device_id", "state", "checked_at"]).execute()).map((r) => [`${r.connection_id}:${r.device_id}`, r]));
  const typed = new Map((await db.selectFrom("digifab_device_settings").select(["connection_id", "remote_device_id", "camera_url"]).execute()).map((r) => [`${r.connection_id}:${r.remote_device_id}`, r.camera_url]));
  for (const c of conns) {
    let devices: RemoteDevice[];
    try {
      const driver = await buildDriverById(db, orgId, c.id);
      if (!driver) continue;
      devices = (await fetchDevicesCached(db, driver, c.id)).devices;
    } catch (err) { platform().health.notePassFailure(CAMERA_SWEEP_PASS, `${orgId}:${c.id}`, err); continue; }
    for (const d of devices) {
      if (!isPrinterDevice(d)) continue;
      out.printers++;
      const key = `${c.id}:${d.id}`;
      const row = have.get(key);
      if (!row || row.state !== "found" && now.getTime() - new Date(row.checked_at).getTime() > RECHECK_MS) {
        await findAndRecordCamera(db, orgId, c, d, typed.get(key) ?? null);
        out.found++;
      }
      if (["printing", "paused"].includes(feedState(d.state))) {
        if (await ensureCameraFeed(db, orgId, c.id, d.id)) out.fed++;
      }
    }
  }
  return out;
}

let registered = false;
export function registerCameraSweep(): void {
  if (registered) return;
  registered = true;
  platform().sweeps.register({
    name: CAMERA_SWEEP_PASS,
    everyMs: EVERY_MS,
    firstAfterMs: 90_000,
    module: "digifab",
    // The workspaces this process has seen printers in; every tenth round (and the first) looks at them all,
    // so a workspace that gained its first printer elsewhere is found too.
    candidates: async (orgIds) => {
      round += 1;
      if (round === 1 || round % 10 === 0) return null;
      const inScope = new Set(orgIds);
      return [...known].filter((o) => inScope.has(o));
    },
    visit: async ({ orgId, db, now }) => {
      known.add(orgId);
      const r = await sweepCameras(db as Kysely<DigifabDB>, orgId, now);
      if (r.found || r.fed) console.log(`[digifab] camera sweep org ${orgId}: ${r.found} cameras looked for, ${r.fed} feeds started`);
    },
  });
}
