import { createHash } from "node:crypto";
import { sql } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import type { Db } from "./db.js";
import { accountingOn } from "./order-money.js";
import { LedgerRefused } from "./ledger.js";

const receivers = new Map<string, (payload: unknown) => Promise<void>>();

export async function drainKeptEvents(db: Db): Promise<void> {
  const rows = await db.selectFrom("accounting_event_inbox").selectAll().orderBy("sequence").execute();
  const blocked = new Set<string>();
  let broken: unknown;
  for (const row of rows) {
    const payload = row.payload as Record<string, unknown>;
    const stream = row.event.startsWith("purchases.") ? `purchases:${payload.orderItemId}` : `${row.event}:${payload.orderId ?? payload.jobId ?? payload.ncrId}`;
    if (blocked.has(stream)) continue;
    const receive = receivers.get(row.event);
    if (!receive) continue;
    try {
      await receive(row.payload);
      await db.deleteFrom("accounting_event_inbox").where("id", "=", row.id).execute();
    // pass-catch: later events for this source wait and every other source goes on; a fault that is not the books' own refusal is thrown at the end.
    } catch (error) {
      await db.updateTable("accounting_event_inbox").set({ last_error: (error as Error).message }).where("id", "=", row.id).execute();
      if (!(error instanceof LedgerRefused)) broken ??= error;
      blocked.add(stream);
    }
  }
  if (broken) throw broken;
}

export function keepAccountingEvent(event: string, receive: (payload: unknown) => Promise<void>): void {
  receivers.set(event, receive);
  // SAYS-WHY: the receiver posts an entry with its source and memo, or keeps why it cannot yet.
  platform().events.on(event, "accounting", async (payload) => {
    const orgId = (payload as { orgId?: unknown } | null)?.orgId;
    if (typeof orgId !== "string" || !(await accountingOn(orgId))) return;
    const db = await platform().tenants.getDb(orgId) as Db;
    const id = createHash("sha256").update(event).update(JSON.stringify(payload)).digest("hex");
    await db.insertInto("accounting_event_inbox").values({ id, event, payload, last_error: null })
      // A source that says its whole state again says it is so now: it goes behind what came in between.
      .onConflict((c) => c.column("id").doUpdateSet({ sequence: sql`nextval(pg_get_serial_sequence('accounting_event_inbox', 'sequence'))` as never })).execute();
    // It is saved, so its sender is done: a fault here is the books' to retry (the sweep below), never a reason to hold the goods up.
    // SKIP-IF-BUSY OK: the event is already durable in accounting_event_inbox; the next sweep drains it.
    await platform().exclusive.run(`accounting:inbox:${orgId}`, () => drainKeptEvents(db)).catch((error: unknown) => {
      console.error(`[accounting] ${event} is kept and will be tried again:`, (error as Error).message);
    });
  });
}

export function registerKeptEventsSweep(): void {
  // SAYS-WHY: retry only events already saved by their receiver.
  platform().sweeps.register(narrowSweep({
    name: "accounting.kept-events", module: "accounting", everyMs: 60_000,
    visit: async ({ orgId, db }) => {
      // SKIP-IF-BUSY OK: the event is already durable in accounting_event_inbox; the next sweep drains it.
      await platform().exclusive.run(`accounting:inbox:${orgId}`, () => drainKeptEvents(db as Db));
    },
  }, async ({ db }) => !!await (db as Db).selectFrom("accounting_event_inbox").select("id").limit(1).executeTakeFirst()));
}
