// A print Cobblr has no id for is followed by the printer it is on. The id is missing when a start was never answered, or a
// manager took the job and named none: the job then sat in the queue until somebody pressed Cancel, its bed Printing for good.
// What the printer itself reads (printing, paused, finished, in error, idle) is enough to follow it, with two limits: in the
// first minutes a "finished" may be the print before, and "idle" does not say how a print ended, so a person is asked.
import type { Selectable } from "kysely";
import type { DigifabDB } from "./db.js";
import { JUST_STARTED_MS } from "./bed-person.js";
import type { ControlDef, CommandResult, JobStatus, MachineDriver } from "./drivers/types.js";
import { refusedCommand } from "./drivers/types.js";
import { classify } from "./state.js";

type Job = Selectable<DigifabDB["digifab_jobs"]>;
type Followed = Pick<Job, "remote_job_id" | "connection_id" | "target_device" | "status" | "start_unknown_at" | "embroidery_run" | "resin_print" | "cnc_setup" | "laser_layout" | "send_token">;

/** Is this job on a printer with no id of its own to ask about? Machines with a station of their own (a laser, a CNC, a resin
 *  printer, an embroidery machine) end their jobs there, never here. */
export function followsPrinter(job: Partial<Followed>): boolean {
  if (job.remote_job_id || !job.connection_id || !job.target_device || job.send_token) return false;
  if (job.embroidery_run || job.resin_print || job.cnc_setup || job.laser_layout) return false;
  return ["sent", "printing", "paused"].includes(job.status ?? "") || !!job.start_unknown_at;
}

/** Since when a printer that reads idle has been asked about: this long, and a person is asked how the print ended. */
export const END_UNKNOWN_MS = 90_000;
export const endIsUnknown = (idleSince: Date | string | null | undefined, now = new Date()): boolean => !!idleSince && now.getTime() - new Date(idleSince).getTime() >= END_UNKNOWN_MS;
export const SAY_HOW_IT_ENDED = "The printer is idle but did not report how this print ended. Look at it, then say how it ended.";

/** What the printer says, read as the status of the one print Cobblr put on it. */
export async function statusFromPrinter(driver: MachineDriver, job: Pick<Job, "id" | "target_device" | "sent_at" | "cancel_requested_at">, now = new Date()): Promise<JobStatus & { ended: boolean }> {
  const device = (await driver.listDevices()).find((d) => d.id === job.target_device);
  const base = { jobId: job.id, deviceId: job.target_device, raw: undefined };
  const kind = classify(device?.state ?? "");
  const at = { progress: device?.job?.fractionPrinted ?? null, timeRemainingSec: device?.job?.timeLeftSec ?? null, elapsedSec: device?.job?.durationSec ?? null };
  if (kind === "printing" || kind === "paused") return { ...base, ...at, state: kind, ended: false };
  if (kind === "offline" || kind === "unknown") return { ...base, state: "unknown", ended: false };
  // The maker's cloud can go on answering with the print before for minutes after a start (bed-person.ts). A stop Cobblr asked
  // for is not held back by it: the printer reading idle is the stop having worked.
  const early = !!job.sent_at && now.getTime() - new Date(job.sent_at).getTime() < JUST_STARTED_MS && !job.cancel_requested_at;
  if (early) return { ...base, state: "unknown", ended: false };
  return { ...base, state: kind === "complete" ? "completed" : kind === "error" ? "failed" : "idle", ended: true };
}

/** A file name without its folder, its ending and whatever a manager changes in it (spaces, accents, capitals). */
const plainName = (name: string): string => name.split("/").pop()!.replace(/\.(gcode|bgcode|gco|g|3mf|ufp)$/i, "").toLowerCase().replace(/[^a-z0-9]/g, "");

/** The file the printer is printing when it is NOT this job's, else null. A name that cannot be compared never counts as another
 *  print: saying a running job has ended is worse than following it a little longer. */
export function otherPrintOn(st: Pick<JobStatus, "state" | "fileName">, remoteJobId: string | null): string | null {
  if (st.state !== "printing" && st.state !== "paused") return null;
  const running = plainName(st.fileName ?? "");
  const ours = plainName(remoteJobId ?? "");
  return running && ours && running !== ours ? st.fileName!.split("/").pop()! : null;
}

/** Stop whatever runs on a printer, by the name its driver gives the control (OctoPrint, Klipper, PrusaLink and Duet call it `cancel`). */
export async function stopOnPrinter(driver: MachineDriver | null, deviceId: string): Promise<CommandResult> {
  if (!driver?.runControl) return refusedCommand("this printer can't be stopped from here");
  const controls: ControlDef[] = await Promise.resolve(driver.listControls?.(deviceId)).then((c) => c ?? [], () => []);
  const id = controls.some((c) => c.id === "stop") || !controls.some((c) => c.id === "cancel") ? "stop" : "cancel";
  return driver.runControl(deviceId, id, {});
}
