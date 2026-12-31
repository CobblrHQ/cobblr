import { outsideFailure } from "../failure-detect.js";
import { randomUUID } from "node:crypto";
import { sql, type Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { outsideMayAlarm, hashOutsideKey, mintOutsideKey, outsideChannel, parseOutsideEvents } from "./outside-watcher.js";

export async function createOutsideWatcher(db: Kysely<DigifabDB>, label: string): Promise<{ id: string; key: string }> {
  const clean = label.trim();
  if (!clean || clean.length > 160) throw new Error("Use a watcher name of 1 to 160 characters");
  const id = randomUUID();
  const { key, hash } = mintOutsideKey();
  await db.insertInto("digifab_outside_watchers").values({ id, label: clean, key_hash: hash }).execute();
  return { id, key };
}

export async function replaceOutsideKey(db: Kysely<DigifabDB>, id: string): Promise<{ key: string } | null> {
  const { key, hash } = mintOutsideKey();
  const result = await db.updateTable("digifab_outside_watchers").set({ key_hash: hash }).where("id", "=", id).executeTakeFirst();
  return result.numUpdatedRows === 0n ? null : { key };
}

export async function removeOutsideWatcher(db: Kysely<DigifabDB>, id: string): Promise<void> {
  await db.deleteFrom("digifab_outside_watchers").where("id", "=", id).execute();
}

export async function listOutsideWatchers(db: Kysely<DigifabDB>) {
  return db.selectFrom("digifab_outside_watchers").select(["id", "label", "created_at"]).orderBy("created_at").execute();
}

export async function listOutsidePrinters(db: Kysely<DigifabDB>, watcherId: string) {
  return db.selectFrom("digifab_outside_printers").select(["printer_id", "name", "machine_id"]).where("watcher_id", "=", watcherId).orderBy("name").execute();
}

export async function matchOutsidePrinter(db: Kysely<DigifabDB>, watcherId: string, printerId: string, machineId: string | null): Promise<void> {
  if (machineId && !await db.selectFrom("digifab_device_links").select("machine_id").where("machine_id", "=", machineId).executeTakeFirst()) throw new Error("Choose a machine linked in this workspace");
  const result = await db.updateTable("digifab_outside_printers").set({ machine_id: machineId }).where("watcher_id", "=", watcherId).where("printer_id", "=", printerId).executeTakeFirst();
  if (result.numUpdatedRows === 0n) throw new Error("Watcher printer not found");
}

export class OutsideWatcherRefusal extends Error {
  constructor(public readonly status: 401 | 429, message: string) { super(message); }
}

export async function acceptOutsideEvents(db: Kysely<DigifabDB>, watcherId: string, key: string, body: unknown, now = new Date(), orgId?: string): Promise<{ accepted: number }> {
  const events = parseOutsideEvents(body, now);
  if (!/^cbw_[A-Za-z0-9_-]{48}$/.test(key)) throw new OutsideWatcherRefusal(401, "Watcher key refused");
  return db.transaction().execute(async (tx) => {
    // Serialize ingestion with rotation and deletion; no cached credential can survive either.
    const watcher = await tx.selectFrom("digifab_outside_watchers").select(["id", "rate_window", "rate_count"]).where("id", "=", watcherId).where("key_hash", "=", hashOutsideKey(key)).forUpdate().executeTakeFirst();
    if (!watcher) throw new OutsideWatcherRefusal(401, "Watcher key refused");
    const inWindow = now.getTime() - new Date(watcher.rate_window).getTime() < 60_000;
    const count = inWindow ? watcher.rate_count : 0;
    if (count + events.length > 120) throw new OutsideWatcherRefusal(429, "Watcher limit is 120 events per minute");
    await tx.updateTable("digifab_outside_watchers").set({ rate_count: count + events.length, rate_window: inWindow ? watcher.rate_window : now }).where("id", "=", watcherId).execute();
    let accepted = 0;
    const insertedEvents: typeof events = [];
    for (const event of events) {
      const inserted = await tx.insertInto("digifab_outside_events").values({ watcher_id: watcherId, id: event.id, printer_id: event.printer.id, kind: event.kind, channel: outsideChannel(event.kind), taken_at: new Date(event.taken_at), received_at: now, say: event.say, score: event.score ?? null }).onConflict((oc) => oc.columns(["watcher_id", "id"]).doNothing()).returning("id").executeTakeFirst();
      if (!inserted) continue;
      accepted++;
      insertedEvents.push(event);
      await tx.insertInto("digifab_outside_printers").values({ watcher_id: watcherId, printer_id: event.printer.id, name: event.printer.name, machine_id: null }).onConflict((oc) => oc.columns(["watcher_id", "printer_id"]).doUpdateSet({ name: event.printer.name })).execute();
    }
    for (const event of insertedEvents.filter(e => e.kind === "failing")) {
      const link = await tx.selectFrom("digifab_outside_printers as p")
        .innerJoin("digifab_device_links as l", "l.machine_id", "p.machine_id")
        .select(["l.connection_id", "l.remote_device_id"]).where("p.watcher_id", "=", watcherId).where("p.printer_id", "=", event.printer.id).executeTakeFirst();
      if (!link || !orgId) continue;
      const bed = await tx.selectFrom("digifab_bed_state").selectAll().where("connection_id", "=", link.connection_id).where("remote_device_id", "=", link.remote_device_id).executeTakeFirst();
      if (!outsideMayAlarm(event, bed?.state === "printing", bed ? new Date(bed.state_since) : null, now)) continue;
      if (!bed?.print_ref) continue;
      await outsideFailure(tx, { orgId, connId: link.connection_id, deviceId: link.remote_device_id, printKey: bed.print_ref, cobblrJobId: bed!.print_kind === "job" ? bed!.print_ref : null, takenAt: new Date(event.taken_at), jpeg: Buffer.alloc(0), print: { state: "printing", printing: true, name: null, file: null, percent: null, layer: null, totalLayers: null, remainingMin: null, nozzle: null, bed: null } });
    }
    await sql`DELETE FROM digifab_outside_events e WHERE e.watcher_id = ${watcherId}
      AND e.received_at < ${new Date(now.getTime() - 7 * 86400_000)}
      AND EXISTS (SELECT 1 FROM digifab_outside_events newer WHERE newer.watcher_id = e.watcher_id
        AND newer.printer_id = e.printer_id AND newer.channel = e.channel
        AND (e.kind <> 'ok' OR newer.kind = 'ok')
        AND (newer.taken_at, newer.id) > (e.taken_at, e.id))`.execute(tx);
    return { accepted };
  });
}

export async function latestOutsideEvents(db: Kysely<DigifabDB>, watcherId: string, printerId: string) {
  const rows = await db.selectFrom("digifab_outside_events")
    .select(["id", "printer_id", "kind", "channel", "taken_at", "received_at", "say", "score"])
    .distinctOn("channel").where("watcher_id", "=", watcherId).where("printer_id", "=", printerId)
    .orderBy("channel").orderBy("taken_at", "desc").orderBy("id", "desc").execute();
  return rows.map((row) => ({
    channel: row.channel,
    event: { id: row.id, printer: { id: row.printer_id, name: "" }, kind: row.kind, taken_at: new Date(row.taken_at).toISOString(), received_at: new Date(row.received_at).toISOString(), say: row.say, ...(row.score === null ? {} : { score: row.score }) },
  }));
}
