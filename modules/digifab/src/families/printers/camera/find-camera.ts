// Finding a printer's camera when it joins the farm (#9891): what each driver can report, said once.
//
// The finding is a sentence about the camera, not a probe of the printer: a Bambu's camera is its LAN
// address and access code, and a picture over its own port is the feed's work, not this. Only an address
// the server would fetch itself is tried, once, so a camera the server cannot reach says so.
//
//   Bambu P1 / A1     one JPEG over TLS port 6000 with the access code, taken by the bridge
//   Bambu X1 / H2     an RTSP stream with the access code, taken by the bridge
//   Klipper           the webcam Moonraker lists (crowsnest)
//   Duet              the webcam URL the Duet is configured with
//   PrusaLink         the camera PrusaLink lists
//   OctoPrint         the webcam stream set in OctoPrint's settings
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import type { RemoteDevice } from "../../../drivers/types.js";

export type CameraSource = "bambu-jpeg" | "bambu-rtsp" | "moonraker" | "duet" | "prusalink" | "octoprint" | "address" | "bridge";
export interface CameraFinding {
  state: "found" | "none" | "unknown";
  /** True when the camera can only be reached from the printer's own network, through the edge bridge. */
  via_bridge: boolean;
  source: CameraSource | null;
  /** What the person is told: where the camera was found, or what to do to have one. */
  note: string;
}

/** What the drivers have said about one printer, which is all a finding is made from. */
export interface CameraFacts {
  /** The connection's type ("bambu", "edge_adapter", "fdm_monster", …). */
  connectionType: string;
  /** The bridge driver a printer is behind (config.driver of an edge connection). */
  driverKey: string | null;
  deviceId: string;
  /** A Bambu printer's LAN address and access code are known (a camera needs both): typed, or the account's code and the printer's reported address. */
  bambuLan: boolean;
  /** Which of the two a Bambu camera still lacks, when it lacks one. Absent means both are unknown. */
  bambuHas?: { code: boolean; address: boolean };
  /** An address a person typed for this printer's camera. */
  typedAddress: string | null;
  /** The address the driver reports for its camera (Moonraker webcams, a Duet's webcam URL, …). */
  reportedAddress: string | null;
  /** The bridge's own driver can grab frames from it (the device list says camera_available). */
  bridgeCamera: boolean;
  /** Whether the server could fetch the address itself: true/false when tried, null when there is none. */
  addressReachable: boolean | null;
}

/** The camera kind of a Bambu model, from its serial's first three characters. */
export function bambuCameraKind(serial: string): "jpeg" | "rtsp" {
  const prefix = serial.slice(0, 3).toUpperCase();
  // X1C, X1E, H2D, H2S: an RTSP stream. P1P, P1S, A1, A1 mini (and a model not listed): one JPEG at a time.
  return ["00M", "00W", "03W", "094", "093"].includes(prefix) ? "rtsp" : "jpeg";
}

const SOURCE_BY_DRIVER: Record<string, CameraSource> = { moonraker: "moonraker", duet: "duet", prusalink: "prusalink", octoprint: "octoprint" };
const SETUP_BY_DRIVER: Record<string, string> = {
  moonraker: "Add a webcam to Moonraker (crowsnest) and Cobblr finds it.",
  duet: "Set the webcam URL in the Duet's web control and Cobblr finds it.",
  prusalink: "Connect the camera in PrusaLink and Cobblr finds it.",
  octoprint: "Set the webcam stream URL in OctoPrint's settings and Cobblr finds it.",
};

/** PURE. What the drivers' reports add up to. */
export function cameraFinding(f: CameraFacts): CameraFinding {
  const edge = f.connectionType === "edge_adapter";
  if (f.connectionType === "bambu" || f.driverKey === "bambu") {
    if (!f.bambuLan) {
      const note = f.bambuHas?.code && !f.bambuHas.address ? ADDRESS_NEEDED_NOTE : !f.bambuHas?.code && f.bambuHas?.address ? CODE_NEEDED_NOTE : LAN_ACCESS_NEEDED_NOTE;
      return { state: "none", via_bridge: false, source: null, note };
    }
    const rtsp = bambuCameraKind(f.deviceId) === "rtsp";
    return {
      state: "found",
      via_bridge: true,
      source: rtsp ? "bambu-rtsp" : "bambu-jpeg",
      note: rtsp ? "An RTSP stream behind the access code, taken by the bridge on the printer's network." : "One JPEG over TLS port 6000 with the access code, taken by the bridge on the printer's network.",
    };
  }
  const address = f.typedAddress || f.reportedAddress;
  const driverSource = (f.driverKey && SOURCE_BY_DRIVER[f.driverKey]) || null;
  if (address) {
    // An address the server cannot fetch (a camera on the shop network, and the server is elsewhere) is
    // still a camera: the bridge sits on that network.
    if (f.addressReachable === false) {
      return edge
        ? { state: "found", via_bridge: true, source: f.typedAddress ? "address" : driverSource ?? "address", note: "Found, but its address answers only on the printer's network: only through the bridge." }
        : { state: "none", via_bridge: false, source: null, note: "Its address does not answer a picture from here. Check it is a snapshot or MJPEG stream address." };
    }
    return { state: "found", via_bridge: false, source: f.typedAddress ? "address" : driverSource ?? "address", note: f.typedAddress ? "The camera address set for this printer." : "The camera its manager reports." };
  }
  if (f.bridgeCamera) {
    return { state: "found", via_bridge: edge, source: driverSource ?? "bridge", note: edge ? "The bridge takes pictures from this printer's own camera: only through the bridge." : "The printer's manager takes the picture." };
  }
  return { state: "none", via_bridge: false, source: null, note: (f.driverKey && SETUP_BY_DRIVER[f.driverKey]) || "No camera reported. Set a camera address for this printer and it is watched." };
}

/** The note on a Bambu printer whose camera waits for its owner to type its LAN address and access code. */
export const LAN_ACCESS_NEEDED_NOTE = "No camera yet: give this printer its LAN address and access code (Printer, LAN access) and its camera is found.";

/** Cobblr holds this printer's access code (from the linked account) but not where it is on the network. */
export const ADDRESS_NEEDED_NOTE = "No camera yet: Cobblr has this printer's access code but not its address. It is found when the printer reports it, or type the address (Printer, LAN access).";
/** The printer's address is known but its access code is not (it is not on a linked account, or the account did not give it). */
export const CODE_NEEDED_NOTE = "No camera yet: this printer's access code is missing. Type it (Printer, LAN access) and its camera is found.";

/** Whether this finding is a camera that waits for its address or code, not a printer without one. */
export function cameraNeedsSetup(f: Pick<CameraFinding, "state" | "note"> | null | undefined): boolean {
  return f?.state === "none" && [LAN_ACCESS_NEEDED_NOTE, ADDRESS_NEEDED_NOTE, CODE_NEEDED_NOTE].includes(f.note);
}

export interface FindCameraDeps {
  /** One frame from an address, or null when it answers none. */
  frameFromAddress: (url: string) => Promise<{ bytes: Buffer } | null>;
}

/** Finds the camera and tries a plain address once, since the server fetches those itself. */
export async function findCamera(facts: CameraFacts, deps: FindCameraDeps): Promise<CameraFinding> {
  const address = facts.typedAddress || facts.reportedAddress;
  const bambu = facts.connectionType === "bambu" || facts.driverKey === "bambu";
  const reachable = address && !bambu ? !!(await deps.frameFromAddress(address).catch(() => null)) : null;
  return cameraFinding({ ...facts, addressReachable: reachable });
}

/** Keep what was found for one printer. A finding that is the same as the last one leaves its time alone. */
export async function recordCameraFinding(db: Kysely<DigifabDB>, connId: string, deviceId: string, f: CameraFinding): Promise<void> {
  const same = await db.selectFrom("digifab_printer_cameras").select(["state", "via_bridge", "source", "note"]).where("connection_id", "=", connId).where("device_id", "=", deviceId).executeTakeFirst();
  if (same && same.state === f.state && !!same.via_bridge === f.via_bridge && (same.source ?? null) === f.source && (same.note ?? "") === f.note) return;
  const row = { state: f.state, via_bridge: f.via_bridge, source: f.source, note: f.note, checked_at: new Date() };
  await db
    .insertInto("digifab_printer_cameras")
    .values({ connection_id: connId, device_id: deviceId, ...row })
    .onConflict((oc) => oc.columns(["connection_id", "device_id"]).doUpdateSet(row))
    .execute();
}

export interface StoredCamera extends CameraFinding { checked_at: Date }

export async function readCameraFindings(db: Kysely<DigifabDB>): Promise<Map<string, StoredCamera>> {
  const rows = await db.selectFrom("digifab_printer_cameras").selectAll().execute();
  return new Map(rows.map((r) => [`${r.connection_id}:${r.device_id}`, { state: r.state as StoredCamera["state"], via_bridge: !!r.via_bridge, source: (r.source as CameraSource | null) ?? null, note: r.note ?? "", checked_at: r.checked_at }]));
}

/** The words on the farm card. */
export function cameraLabel(f: Pick<CameraFinding, "state" | "via_bridge"> | null | undefined): string {
  if (!f || f.state === "unknown") return "Camera: looking";
  if (f.state === "none") return "Camera: none";
  return f.via_bridge ? "Camera: found, only through the bridge" : "Camera: found";
}
