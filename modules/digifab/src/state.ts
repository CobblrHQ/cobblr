// Coarse device-state classification, shared by the fleet view and the
// assignment worker. Drivers report wildly different free-form state strings
// ("operational", "Printing", "idle", "offline", "error") — bucket them loosely.
// No imports → safe to use from anywhere without a cycle.

export type DeviceClass = "printing" | "idle" | "paused" | "complete" | "offline" | "error" | "unknown";

export function classify(state: string): DeviceClass {
  const s = (state || "").toLowerCase();
  if (/print|run|busy|active/.test(s)) return "printing";
  if (/error|fault|fail|alarm/.test(s)) return "error";
  if (/offline|disconnect|unreachable/.test(s)) return "offline";
  // A finished print leaves the part on the bed; a paused print is mid-job.
  // Neither is free to take new work — so they are NOT "idle". Keeping them out
  // of the idle bucket is half the bed-clear safety gate; the other half is the
  // persistent digifab_device_attention flag the assign worker also checks.
  if (/pause|held|hold/.test(s)) return "paused";
  if (/complete|finish|done|cancel/.test(s)) return "complete";
  if (/idle|operational|ready|online|standby/.test(s)) return "idle";
  return "unknown";
}

/** Free to be SENT a new job right now? Only a truly idle device. (The assign
 *  worker additionally checks the bed-clear attention flag.) */
export function isAssignable(state: string): boolean {
  return classify(state) === "idle";
}

export function fleetState(deviceState: string, jobStatus?: string | null): string {
  if (jobStatus === "printing") return "Running";
  if (jobStatus === "paused") return "Paused";
  return deviceState;
}

/** A state as a person is shown it. `unknown` cannot be said without why, and what to do about it (#10065). */
export type ShownState = { state: "unknown"; state_why: string } | { state: string; state_why: null };

export function shownState(state: string | null | undefined, said: { why?: string | null; type: string }): ShownState {
  if (state && state.toLowerCase() !== "unknown") return { state, state_why: null };
  return { state: "unknown", state_why: said.why?.trim() || UNREAD_BY[said.type] || "The printer's software answered without saying what the printer is doing. Check that the printer is switched on and on the network, then test the connection." };
}

/** What to do when a driver gave no reason of its own, by how the printer is reached. */
const UNREAD_BY: Record<string, string> = {
  edge_adapter: "The bridge could not read this printer. Check that the printer is switched on and on the network, and that the key or code saved for it in the bridge is right. An updated bridge says which.",
  bambu: "Bambu has not sent this printer's state. Check that it is switched on and online in the Bambu app.",
};

export interface FloorSummaryDevice {
  klass: DeviceClass;
  out_of_contact?: unknown;
  needs_attention?: unknown;
}
export interface FloorSummaryConnection {
  error: string | null;
  unreachable?: string | null;
  /** A Bambu connection whose stored sign-in Bambu no longer accepts. */
  sign_in_expired?: boolean;
  /** Printers the connection lists that no machine record is linked to. */
  unlinked_devices?: unknown[];
  devices: FloorSummaryDevice[];
}

/** The words the Bambu driver uses when the account refused the stored token. */
export function bambuSignInExpired(...said: Array<string | null | undefined>): boolean {
  return said.some((m) => !!m && /sign-in has expired|sign in again|no Bambu sign-in stored/i.test(m));
}

/** The printers a connection lists that are linked to no machine record: what the
 *  floor offers Link and Add to, so a printer an account gained is never invisible. */
export function unlinkedDevices<T extends { id: string; stage?: string | null }>(devices: T[], linkedDeviceIds: ReadonlySet<string>): T[] {
  return devices.filter((d) => !linkedDeviceIds.has(d.id) && d.stage !== "Not in Bambu's list");
}

export function summarizeFloor(connections: FloorSummaryConnection[]) {
  const all = connections.flatMap((c) => c.devices);
  // A device out of contact shows its last reading, so its class is not now: it counts offline only.
  const klassOf = (d: FloorSummaryDevice): DeviceClass => (d.out_of_contact ? "offline" : d.klass);
  return {
    devices: all.length,
    printing: all.filter((d) => klassOf(d) === "printing").length,
    idle: all.filter((d) => klassOf(d) === "idle").length,
    offline: all.filter((d) => klassOf(d) === "offline").length,
    error: all.filter((d) => klassOf(d) === "error").length,
    // Every class has its own number, so the parts always add up to `devices`: a printer that gives no reading (switched off, no
    // state) was in none of them, and a farm of four of those read as nothing wrong.
    paused: all.filter((d) => klassOf(d) === "paused").length,
    complete: all.filter((d) => klassOf(d) === "complete").length,
    unknown: all.filter((d) => klassOf(d) === "unknown").length,
    connections: connections.length,
    connections_down: connections.filter((c) => c.error || c.unreachable).length,
    needs_attention: all.filter((d) => d.needs_attention).length,
    sign_in_expired: connections.filter((c) => c.sign_in_expired).length,
    unlinked_devices: connections.reduce((n, c) => n + (c.unlinked_devices?.length ?? 0), 0),
  };
}
