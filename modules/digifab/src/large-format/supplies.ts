import { sendDeviceNotice } from "../device-notice.js";
import { ObservationWatch } from "../notice-timing.js";
import { explainRepair } from "@cobblr/platform-contract/heal-pass";
import { z } from "zod";
import type { Kysely } from "kysely";
import { platform, type TenantSweepPass } from "@cobblr/platform-contract";
import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import type { DigifabDB } from "../db.js";
import { largePrinter, type Printer } from "./service.js";
import { inkTransition } from "./plan.js";

export const SupplySchema = z.object({
  id: z.string().min(1).max(100),
  name: z.string().max(300),
  percent: z.number().finite().min(0).max(100).nullable(),
  remaining_ml: z.number().finite().nonnegative().nullable(),
  type: z.number().int().nullable(),
});
export type SupplyReading = z.infer<typeof SupplySchema>;

const observations = new ObservationWatch();

export async function refreshSupplies(db: Kysely<DigifabDB>, orgId: string, b: z.infer<typeof Printer>) {
  const { device } = await largePrinter(db, orgId, b);
  const supplies = z.array(SupplySchema).max(32).parse(device.raw?.supplies ?? []);
  const prior = await db.selectFrom("digifab_printer_supplies").select("updated_at")
    .where("connection_id", "=", b.connection_id).where("device_id", "=", b.device_id).executeTakeFirst();
  const timing = observations.observe(`${orgId}:${b.connection_id}:${b.device_id}`, prior?.updated_at ?? null, new Date(), 120_000);
  const low: SupplyReading[] = [];
  for (const reading of supplies) {
    const notify = await db.transaction().execute(async (trx) => {
      await trx
        .insertInto("digifab_printer_supplies")
        .values({ connection_id: b.connection_id, device_id: b.device_id, supply_id: reading.id, reading, low: false })
        .onConflict((c) => c.columns(["connection_id", "device_id", "supply_id"]).doNothing())
        .execute();
      const old = await trx
        .selectFrom("digifab_printer_supplies")
        .select("low")
        .where("connection_id", "=", b.connection_id)
        .where("device_id", "=", b.device_id)
        .where("supply_id", "=", reading.id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const next = inkTransition(old.low, [3, 5, 6, 7, 21].includes(reading.type ?? 2) ? reading.percent : null, 10);
      await trx
        .updateTable("digifab_printer_supplies")
        .set({ reading, low: next.low, updated_at: new Date() })
        .where("connection_id", "=", b.connection_id)
        .where("device_id", "=", b.device_id)
        .where("supply_id", "=", reading.id)
        .execute();
      return next.notify;
    });
    if (notify) low.push(reading);
  }
  if (low.length) {
    const linked = await db.selectFrom("digifab_device_links").select("machine_id")
      .where("connection_id", "=", b.connection_id).where("remote_device_id", "=", b.device_id).executeTakeFirst();
    if (linked?.machine_id) for (const reading of low) await explainRepair(orgId, "machines:machine", linked.machine_id,
      "A supported ink or toner supply crossed below 10 percent; the saved policy asks once until it recovers.",
      { supply_low: false }, { supply_low: true, percent: reading.percent });
    const message = `${device.name}: low ink or toner. ${low.map((i) => `${i.name}: ${i.percent}%`).join(", ")}`;
    for (const userId of await platform().notifications.audienceFor(orgId, "digifab.ink.low")) {
      // dispatch-per-row-ok: one combined supply alert for each configured recipient.
      await sendDeviceNotice({
        timing, urgency: "ordinary",
        orgId,
        userId,
        eventType: "digifab.ink.low",
        module: "digifab",
        triggeredBy: "schedule",
        subjects: [{ kind: "digifab:device", id: `${b.connection_id}/${b.device_id}`, question: "ink-low", line: message }],
        priority: "normal",
        message,
        link_url: `/station/machine/${b.connection_id}/${encodeURIComponent(b.device_id)}`,
        payload: { connectionId: b.connection_id, deviceId: b.device_id, supplies: low },
      });
    }
  }
  return { ok: true, device };
}

const PASS = "digifab.printer-supplies";

/** A workspace has supplies to poll only once a large-format printer has been
 *  read into digifab_printer_supplies; before that the table is empty. Every
 *  insert into it changes the workspace's write fingerprint, so a workspace
 *  that was empty is visited again the round after its first printer is
 *  connected (PERF-06: it used to open every digifab workspace every minute). */
export async function hasSuppliesToPoll(db: Kysely<DigifabDB>): Promise<boolean> {
  const row = await db.selectFrom("digifab_printer_supplies").select("supply_id").limit(1).executeTakeFirst();
  return !!row;
}

async function pollSupplies(orgId: string, db: Kysely<DigifabDB>): Promise<void> {
  const printers = await db.selectFrom("digifab_printer_supplies").select(["connection_id", "device_id"]).distinct().execute();
  for (const printer of printers) {
    try {
      await refreshSupplies(db, orgId, printer);
    } catch (error) {
      platform().health.notePassFailure(PASS, orgId, error);
    }
  }
}

/** The pass, with the workspace write fingerprints a test can stand in for. */
export function supplyPollingPass(read?: Parameters<typeof narrowSweep>[2]): TenantSweepPass {
  return narrowSweep(
    {
      name: PASS,
      module: "digifab",
      everyMs: 60_000,
      visit: async ({ orgId, db }) => pollSupplies(orgId, db as Kysely<DigifabDB>),
    },
    async ({ db }) => hasSuppliesToPoll(db as Kysely<DigifabDB>),
    read,
  );
}

let registered = false;
export function registerSupplyPolling(): void {
  if (registered) return;
  registered = true;
  // SAYS-WHY: refreshSupplies explains low supplies after committing their readings; dispatch owns delivery outcomes.
  platform().sweeps.register(supplyPollingPass());
}
