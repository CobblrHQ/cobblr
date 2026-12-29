import type { Kysely } from "kysely";
import type { FilamentSourceView } from "@cobblr/platform-contract/filament-sources";
import type { DigifabDB } from "./db.js";
import type { MachineDriver } from "./drivers/types.js";
import { familyPrinting } from "./core/families.js";
import { machineOfJob } from "./core/printing.js";
import { extractPlateMetadata } from "./library/extract-metadata.js";
import { filamentSourceView, sourceAcknowledgement } from "./job-filament-sources.js";

export type SourceJob = { connection_id: string | null; target_device: string | null; linked_machine_id: string | null; target_pool?: string | null; filament_sources?: unknown; filament_sources_acknowledged?: boolean; filament_sources_acknowledged_for?: string | null };

export async function readJobFilamentSources(db: Kysely<DigifabDB>, orgId: string, job: SourceJob, driver: MachineDriver, filename: string, bytes: Uint8Array): Promise<FilamentSourceView | null> {
  if (driver.filamentSourceKind !== "bambu") {
    if (Array.isArray(job.filament_sources) && job.filament_sources.length) throw new Error("These filament sources need a Bambu printer. Choose the job's Bambu connection again.");
    return null;
  }
  if (!job.target_device && job.connection_id && job.linked_machine_id) {
    const link = await db.selectFrom("digifab_device_links").select("remote_device_id").where("connection_id", "=", job.connection_id).where("machine_id", "=", job.linked_machine_id).executeTakeFirst();
    if (link) job = { ...job, target_device: link.remote_device_id };
  }
  const metadata = extractPlateMetadata(filename, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  const device = job.target_device ? (await driver.listDevices().catch(() => [])).find(device => device.id === job.target_device) : undefined;
  const machine = await machineOfJob(db, job);
  const printing = familyPrinting();
  const options = job.connection_id && job.target_device ? await printing?.sourceOptions?.(db, orgId, job.connection_id, job.target_device, machine, device?.raw) ?? [] : [];
  let view = filamentSourceView(metadata, job.filament_sources, options);
  if (job.filament_sources_acknowledged && job.filament_sources_acknowledged_for === sourceAcknowledgement(view)) view = filamentSourceView(metadata, job.filament_sources, options, true);
  view.acknowledged_material = job.filament_sources_acknowledged === true;
  view.acknowledgement = sourceAcknowledgement(view);
  view.automatic_pool = !!job.target_pool;
  if (!printing?.sourceOptions) view.problem = "This workspace cannot review Bambu filament sources: its printers family is not available.";
  if (!job.target_device) view.problem = "Choose one Bambu printer before choosing filament sources.";
  return view;
}
