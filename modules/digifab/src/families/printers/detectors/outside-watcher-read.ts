import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { outsideAnswer, outsideAutomaticHold, WATCHER_SILENCE_MS } from "./outside-watcher.js";
import { latestOutsideEvents } from "./outside-watcher-store.js";

export async function outsideFleetFields(db: Kysely<DigifabDB>, now = new Date()) {
  const matched = await db.selectFrom("digifab_outside_printers").select("printer_id").where("machine_id", "is not", null).limit(1).executeTakeFirst();
  if (!matched) return (_conn: string, _dev: string) => [] as Array<{ id: string; label: string; bed: ReturnType<typeof outsideAnswer>; print: ReturnType<typeof outsideAnswer>; heard_at: string | null; watching: boolean; why: string; automatic_hold: string | null }>;
  const links = await db.selectFrom("digifab_outside_printers as p")
    .innerJoin("digifab_outside_watchers as w", "w.id", "p.watcher_id")
    .innerJoin("digifab_device_links as l", "l.machine_id", "p.machine_id")
    .select(["w.id", "w.label", "p.printer_id", "l.connection_id", "l.remote_device_id"]).execute();
  const result = new Map<string, Array<{
    id: string; label: string; bed: ReturnType<typeof outsideAnswer>; print: ReturnType<typeof outsideAnswer>;
    heard_at: string | null; watching: boolean; why: string; automatic_hold: string | null;
  }>>();
  for (const link of links) {
    const events = await latestOutsideEvents(db, link.id, link.printer_id);
    const bed = await db.selectFrom("digifab_bed_state").select(["state_since", "person_confirmed_at"])
      .where("connection_id", "=", link.connection_id).where("remote_device_id", "=", link.remote_device_id).executeTakeFirst();
    const received = await db.selectFrom("digifab_outside_events").select("received_at")
      .where("watcher_id", "=", link.id).where("printer_id", "=", link.printer_id).orderBy("received_at", "desc").limit(1).executeTakeFirst();
    const of = (channel: string) => events.find(e => e.channel === channel)?.event ?? null;
    const print = of("print");
    const trouble = of("health");
    const ok = await db.selectFrom("digifab_outside_events").select("taken_at").where("watcher_id", "=", link.id).where("printer_id", "=", link.printer_id).where("kind", "=", "ok").orderBy("taken_at", "desc").limit(1).executeTakeFirst();
    const unhealthy = trouble && (!ok || trouble.taken_at > new Date(ok.taken_at).toISOString());
    const heardAt = received ? new Date(received.received_at).toISOString() : null;
    const watching = !!heardAt && now.getTime() - new Date(heardAt).getTime() < WATCHER_SILENCE_MS && !unhealthy;
    const boundary = bed ? new Date(bed.state_since) : null;
    const human = bed?.person_confirmed_at ? new Date(bed.person_confirmed_at) : null;
    const bedBoundary = human && (!boundary || human > boundary) ? human : boundary;
    const heard = watching && print ? { ...print, received_at: heardAt! } : watching && of("bed") ? { ...of("bed")!, received_at: heardAt! } : null;
    const value = { id: link.id, label: link.label,
      bed: human && of("bed") && new Date(of("bed")!.taken_at).getTime() <= human.getTime() ? null : outsideAnswer(of("bed"), bedBoundary, now), print: outsideAnswer(print, boundary, now),
      heard_at: heardAt, watching, why: unhealthy ? trouble!.say : watching ? "the outside watcher is being heard from" : "the outside watcher has not been heard from for 10 minutes",
      automatic_hold: outsideAutomaticHold({ bed: of("bed"), heard, humanClearedAt: human, boundary, now }),
    };
    const key = `${link.connection_id}:${link.remote_device_id}`;
    result.set(key, [...(result.get(key) ?? []), value]);
  }
  return (conn: string, dev: string) => result.get(`${conn}:${dev}`) ?? [];
}

export async function outsideHoldFor(db: Kysely<DigifabDB>, conn: string, dev: string): Promise<string | null> {
  return (await outsideFleetFields(db))(conn, dev).find(w => w.automatic_hold)?.automatic_hold ?? null;
}
