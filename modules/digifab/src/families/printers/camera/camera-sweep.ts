// The camera sweep: a printer that joins the farm has its camera found, and any printer seen printing gets
// its feed, whoever started the print (#9891).
//
// A feed started only by Cobblr's own poll of a job would never see a print begun at the printer's screen or
// in a slicer; this pass looks at every printer's own state, which is the one place all of those show.
import { explainRepair } from "@cobblr/platform-contract/heal-pass";
import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { edgeChannelKey } from "@cobblr/platform-contract/edge-channel";
import type { DigifabDB } from "../../../db.js";
import { frameFromAddress } from "../../../camera-frame.js";
import { buildDriverById } from "../../../jobs-core.js";
import { fetchDevicesCached } from "../../../api/fleet-device-cache.js";
import type { RemoteDevice } from "../../../drivers/types.js";
import { bambuCameraAccess } from "../bambu/bambu-lan.js";
import { addressFromDiscovery, rememberReportedAddress } from "../bambu/reported-address.js";
import { noteAddressScan } from "./address-wait.js";
import { ensureCameraFeed } from "./camera-feed.js";
import { feedState } from "./feed-wiring.js";
import { raiseAccessAsk, recordPrinterName } from "./camera-access-ask.js";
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
  const bambu = c.type === "bambu" ? await bambuCameraAccess(orgId, c.id, d.id).catch(() => null) : null;
  const driverKey = typeof (c.config as { driver?: unknown } | null)?.driver === "string" ? String((c.config as { driver: string }).driver) : null;
  const facts: CameraFacts = {
    connectionType: c.type, driverKey, deviceId: d.id,
    bambuLan: !!bambu?.lan, ...(bambu ? { bambuHas: { code: bambu.hasCode, address: bambu.hasAddress } } : {}),
    typedAddress, reportedAddress: d.camera_url ?? null, bridgeCamera: d.camera_available === true, addressReachable: null,
  };
  const finding = await findCamera(facts, { frameFromAddress: (u) => frameFromAddress(u) });
  const prior = await db.selectFrom("digifab_printer_cameras").select(["state", "note"]).where("connection_id", "=", c.id).where("device_id", "=", d.id).executeTakeFirst();
  await recordCameraFinding(db, c.id, d.id, finding);
  if (prior?.state !== finding.state || prior?.note !== finding.note) {
    const machine = await db.selectFrom("digifab_device_links").select("machine_id").where("connection_id", "=", c.id).where("remote_device_id", "=", d.id).executeTakeFirst();
    if (machine?.machine_id) await explainRepair(orgId, "machines:machine", machine.machine_id, finding.note, { camera_state: prior?.state ?? "unknown" }, { camera_state: finding.state });
  }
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

/** The bridge hears each Bambu on its own network announce its serial and address. Asked at most every ten minutes per
 *  workspace, and only while a printer's address is unknown: the printer's own report is the usual way, this is the other. */
const BRIDGE_SCAN_EVERY_MS = 10 * 60_000;
export const scannedAt = new Map<string, number>();
export async function learnAddressesFromBridge(db: Kysely<DigifabDB>, orgId: string, connId: string, serials: string[], now: Date): Promise<void> {
  if (now.getTime() - (scannedAt.get(orgId) ?? 0) < BRIDGE_SCAN_EVERY_MS) return;
  scannedAt.set(orgId, now.getTime());
  try {
    const found = await platform().edge.send(edgeChannelKey(orgId, null), { method: "GET", path: "/discover", timeoutMs: 10_000 });
    if (found.status >= 400) return;
    const items = (found.body as { items?: unknown } | null)?.items;
    for (const serial of serials) {
      const ip = addressFromDiscovery(items, serial);
      if (ip) await rememberReportedAddress(db, connId, serial, ip);
    }
  } catch (err) {
    // pass-catch: a bridge that is offline or silent is normal; the printer's own report is still the way, and the sweep reports its own failures
    console.warn(`[digifab] bridge scan for Bambu addresses, org ${orgId}: ${(err as Error).message}`);
  } finally {
    noteAddressScan(connId, serials, now);
  }
}

export interface SweepResult { found: number; fed: number; printers: number }

/** One workspace: find what is new, start what is printing. */
export async function sweepCameras(db: Kysely<DigifabDB>, orgId: string, now = new Date()): Promise<SweepResult> {
  const out: SweepResult = { found: 0, fed: 0, printers: 0 };
  const conns = (await platform().devices.connections().list(orgId)).filter((c) => c.enabled);
  if (!conns.length) { known.delete(orgId); return out; }
  const have = new Map((await db.selectFrom("digifab_printer_cameras").select(["connection_id", "device_id", "state", "checked_at", "name", "reported_ip"]).execute()).map((r) => [`${r.connection_id}:${r.device_id}`, r]));
  const typed = new Map((await db.selectFrom("digifab_device_settings").select(["connection_id", "remote_device_id", "camera_url"]).execute()).map((r) => [`${r.connection_id}:${r.remote_device_id}`, r.camera_url]));
  for (const c of conns) {
    let devices: RemoteDevice[];
    try {
      const driver = await buildDriverById(db, orgId, c.id);
      if (!driver) continue;
      devices = (await fetchDevicesCached(db, driver, c.id)).devices;
    } catch (err) { platform().health.notePassFailure(CAMERA_SWEEP_PASS, `${orgId}:${c.id}`, err); continue; }
    if (c.type === "bambu") {
      const lacking = devices.filter((d) => isPrinterDevice(d) && !have.get(`${c.id}:${d.id}`)?.reported_ip).map((d) => d.id);
      if (lacking.length) await learnAddressesFromBridge(db, orgId, c.id, lacking, now);
    }
    for (const d of devices) {
      if (!isPrinterDevice(d)) continue;
      out.printers++;
      const key = `${c.id}:${d.id}`;
      const row = have.get(key);
      if (c.type === "bambu") {
        // Cheap and local (the account's stored code, the reported address): looked at every pass, written only when it changed,
        // so an address that arrives or a code the account refreshed turns "none" into "found" without anybody asking.
        const before = row?.state;
        const f = await findAndRecordCamera(db, orgId, c, d, typed.get(key) ?? null);
        if (f.state !== before) out.found++;
      } else if (!row || row.state !== "found" && now.getTime() - new Date(row.checked_at).getTime() > RECHECK_MS) {
        await findAndRecordCamera(db, orgId, c, d, typed.get(key) ?? null);
        out.found++;
      }
      if (!row || !row.name) await recordPrinterName(db, c.id, d.id, d.name ?? "");
      if (["printing", "paused"].includes(feedState(d.state))) {
        if (await ensureCameraFeed(db, orgId, c.id, d.id)) out.fed++;
      }
    }
  }
  await raiseAccessAsk(db, orgId).catch((err) => console.warn(`[digifab] camera access request, org ${orgId}: ${(err as Error).message}`));
  return out;
}

let registered = false;
export function registerCameraSweep(): void {
  if (registered) return;
  registered = true;
  // SAYS-WHY: findAndRecordCamera explains changed findings on the linked machine; access asks use notifications.dispatch. Address and polling timestamps are only discovery state.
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
