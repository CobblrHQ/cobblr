import { randomId } from "@cobblr/platform-contract/random-id";
import { sql, type Kysely, type Transaction } from "kysely";
import { platform } from "@cobblr/platform-contract";
import type { ActivityLogParams, EventDelivery } from "./activity-and-events.js";
import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";

/** Stored in platform_local, whose key is producer-events:<record>.
 * Only public event fields belong here, never credentials or access tokens. */
export interface ProducerEvent {
  sourceWorkspace: string;
  actor?: import("./module-actions.js").ActionInvokeActor;
  id: string;
  name: string;
  payload: Record<string, unknown>;
  occurredAt: string;
  completed: string[];
  failures?: Record<string, number>;
  pending?: string[];
  nextAttempts?: Record<string, string>;
  chainId: string | null;
  rule: string | null;
  /** The automations already running when the change was saved, opaque here: their loop guard outlives the request.
   *  Null means none; absent means nobody said yet (a row trigger cannot know). */
  automation?: unknown;
}
export const PRODUCER_RETRY_DELAYS_MS = [0, 60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000, 8 * 60 * 60_000] as const;
/** Longer than any automation chain may run (eight events); what is left is the recovery sweep's. */
const MAX_DRAIN_ROUNDS = 12;
const PREFIX = "producer-events:";
// Bound by the next letter, since locale collations can ignore punctuation.
const END = "producer-eventt";
const touched = new WeakMap<object, Set<string>>();
const recordKinds: Record<string, string> = {
  machines: "machines:machine", inventory: "inventory:part", sales: "sales:order", purchases: "purchases:order", builds: "builds:build",
  digifab: "digifab:job", "customer-material": "customer-material:receipt", "core-scan": "core-scan:inbox",
  "core-files": "core-files:attachment", "core-devices": "core-devices:connection", lists: "lists:item",
  expiry: "inventory:part", discussion: "core-discussion:conversation", services: "core-services:job",
  estimates: "estimates:estimate",
};

function dueProducerEvent(now: Date) {
  return sql`(not (e ? 'pending') or jsonb_array_length(e->'pending') = 0 or exists (
    select 1 from jsonb_array_elements_text(e->'pending') r
    where coalesce((e->'nextAttempts'->>r)::timestamptz, '-infinity'::timestamptz) <= ${now}))`;
}

function historyRef(record: string, event: ProducerEvent): ActivityLogParams["ref"] {
  const p = event.payload;
  if (typeof p.source_module === "string" && typeof p.source_type === "string" && typeof p.source_id === "string") {
    return { module: p.source_module, entityType: p.source_type, entityId: p.source_id };
  }
  if (typeof p.listId === "string") return { module: "lists", entityType: "list", entityId: p.listId };
  const attach = p.attachTo as { kind?: unknown; id?: unknown } | undefined;
  const parts = record.split(":");
  let entityId = parts.pop()!;
  let kind = parts.length > 1 ? parts.join(":") : recordKinds[parts[0]!] ?? `${parts[0]}:record`;
  if (parts[0] === "placement") kind = parts.slice(1).join(":");
  if (typeof attach?.kind === "string" && typeof attach.id === "string") { kind = attach.kind; entityId = attach.id; }
  if (parts[0] === "builds" && typeof p.jobId === "string") { kind = "builds:job"; entityId = p.jobId; }
  const [module, entityType] = kind.split(":");
  return { module: module || null, entityType: entityType || "record", entityId };
}

export async function keepEvent(transaction: unknown, record: string, name: string, payload: Record<string, unknown>): Promise<void> {
  if (transaction && typeof transaction === "object") touched.get(transaction)?.add(record);
  await platform().events.keep(transaction, record, name, payload);
}

export async function deliverKeptEvents(orgId: string, connection: unknown, records: readonly string[]): Promise<void> {
  try { await platform().events.flush(orgId, connection, records); }
  catch (error) { console.error("[events] Saved follow-ups await recovery:", error); }
}

/** Append on the very transaction that writes the change. The row lock orders
 * concurrent changes to one record without opening another connection. */
export async function appendProducerEvent(transaction: unknown, record: string, name: string, payload: Record<string, unknown>, actor?: EventDelivery["actor"], automation?: unknown): Promise<void> {
  const trx = transaction as Kysely<unknown>;
  if (!trx?.isTransaction) throw new Error("Keep the event on the transaction that writes its change.");
  if (typeof payload.orgId !== "string") throw new Error("A kept event needs its workspace id.");
  const context = platform().activity.context();
  const event: ProducerEvent = { sourceWorkspace: `workspace:${payload.orgId}`, actor, automation, id: randomId(), name, payload, occurredAt: new Date().toISOString(), completed: [], chainId: context.chainId, rule: context.reason?.rule ?? null };
  touched.get(trx)?.add(record);
  await sql`insert into platform_local (key, value) values (${PREFIX + record}, ${JSON.stringify([event])}::jsonb)
    on conflict (key) do update set value = platform_local.value || excluded.value, updated_at = now()
    `.execute(trx);
}

/** A row trigger cannot know which automation wrote its row. The writer says so
 * when it hands the records over, before anything delivers them. */
export async function nameKeptEventsAutomation(connection: unknown, records: readonly string[], automation: unknown): Promise<void> {
  if (!records.length) return;
  await sql`update platform_local set value = (select jsonb_agg(case when e ? 'automation' then e
      else e || jsonb_build_object('automation', ${JSON.stringify(automation)}::jsonb) end order by position)
      from jsonb_array_elements(value) with ordinality q(e, position))
    where key in (${sql.join([...new Set(records)].map(record => sql`${PREFIX + record}`))})
      and exists (select 1 from jsonb_array_elements(value) e where not e ? 'automation')`.execute(connection as Kysely<unknown>);
}

/** Each receiver sees record order; a failed receiver never holds up its peers.
 * Subscribers and automations get six spaced attempts,
 * then one History line saved atomically with their final acknowledgment. */
export async function flushProducerEvents(orgId: string, connection: unknown, records?: readonly string[]): Promise<void> {
  const db = connection as Kysely<unknown>;
  if (db.isTransaction) throw new Error("Deliver kept events after commit.");
  const keys = records ? [...new Set(records)].map(record => PREFIX + record) :
    (await sql<{ key: string }>`select key from platform_local where key >= ${PREFIX} and key < ${END} and starts_with(key, ${PREFIX})
      and (value = '[]'::jsonb or exists (select 1 from jsonb_array_elements(value) e where ${dueProducerEvent(new Date(Date.now()))}))
      order by key limit 50`.execute(db)).rows.map(row => row.key);
  for (const key of keys) {
    // SKIP-IF-BUSY OK: the owning drainer or the recovery sweep finishes this saved record.
    await platform().exclusive.run(`producer-event:${orgId}:${key}`, async () => {
      const blocked = new Map<string, string | undefined>();
      // An automation may change this same record while its event is told. Its own hand-over finds the record
      // busy, so this drainer goes round again rather than leaving it to the next minute's recovery.
      const told = new Set<string>();
      let stopped = false;
      let cleared = false;
      for (let round = 0; round < MAX_DRAIN_ROUNDS && !stopped; round++) {
        const at = new Date(Date.now());
        const waitingReceivers = (await sql<{ recipient: string; position: number; due: string }>`
          select distinct on (recipient) recipient, position::int as position, e->'nextAttempts'->>recipient as due
          from platform_local cross join lateral jsonb_array_elements(value) with ordinality q(e, position)
          cross join lateral jsonb_array_elements_text(e->'pending') p(recipient)
          where key = ${key} and e->>'sourceWorkspace' = ${`workspace:${orgId}`} and e->'payload'->>'orgId' = ${orgId}
            and (e->'nextAttempts'->>recipient)::timestamptz > ${at}
          order by recipient, position`.execute(db)).rows.sort((a, b) => a.position - b.position);
        let waitingCursor = 0;
        const events = (await sql<{ event: ProducerEvent; position: number }>`select e as event, position::int as position from platform_local,
          lateral jsonb_array_elements(value) with ordinality as q(e, position)
          where key = ${key} and (e->>'sourceWorkspace' is distinct from ${`workspace:${orgId}`}
            or e->'payload'->>'orgId' is distinct from ${orgId} or ${dueProducerEvent(at)})
          order by position limit 50`.execute(db)).rows.filter(({ event }) => !told.has(event.id));
        if (!events.length) break;
        for (const { event, position } of events) {
          told.add(event.id);
          while (waitingCursor < waitingReceivers.length) {
            const earlier = waitingReceivers[waitingCursor]!;
            if (earlier.position >= position) break;
            if (!blocked.has(earlier.recipient)) blocked.set(earlier.recipient, earlier.due);
            waitingCursor++;
          }
          const remove = async () => {
            // Usually the only event waiting: one statement takes it and its row away together.
            const gone = await sql`delete from platform_local where key = ${key} and jsonb_array_length(value) = 1
              and value->0->>'id' = ${event.id}`.execute(db);
            cleared = Number(gone.numAffectedRows ?? 0n) > 0;
            if (cleared) return;
            await sql`update platform_local set value = coalesce((select jsonb_agg(e order by position)
              from jsonb_array_elements(value) with ordinality q(e, position) where e->>'id' <> ${event.id}), '[]'::jsonb),
              updated_at = now() where key = ${key}`.execute(db);
          };
          // Restore remaps bare ids; the prefixed binding keeps the source workspace.
          if (event.sourceWorkspace !== `workspace:${orgId}` || event.payload.orgId !== orgId) { await remove(); continue; }
          const pending = new Set<string>();
          const waiting = Object.entries(event.nextAttempts ?? {}).filter(([, at]) => new Date(at).getTime() > Date.now()).map(([receiver]) => receiver);
          for (const receiver of waiting) pending.add(receiver);
          const persist = async (connection: Kysely<unknown> = db) => {
            event.pending = [...pending];
            await sql`update platform_local set value = (select jsonb_agg(case when e->>'id' = ${event.id}
              then ${JSON.stringify(event)}::jsonb else e end order by position)
              from jsonb_array_elements(value) with ordinality q(e, position)), updated_at = now() where key = ${key}`.execute(connection);
          };
          try {
            await platform().activity.chain(() => platform().activity.decision(event.rule ?? "Finish the event saved with this change.", () => platform().events.emit(event.name, event.payload, {
              id: event.id, occurredAt: event.occurredAt, completed: event.completed, actor: event.actor, automation: event.automation,
              deferred: recipient => { pending.add(recipient); const at = blocked.get(recipient); if (at) (event.nextAttempts ??= {})[recipient] = at; },
              blocked: [...new Set([...blocked.keys(), ...waiting])],
              acknowledge: async recipient => {
                pending.delete(recipient);
                delete event.nextAttempts?.[recipient];
                if (!event.completed.includes(recipient)) event.completed.push(recipient);
                // Automations come last and keep receipts of their own: with nobody left waiting, removing the event says it all.
                if (recipient === "wire-admission" && !pending.size) return;
                await persist();
              },
              failed: async (recipient, _message, receiverKey = recipient) => {
                if (blocked.has(receiverKey)) {
                  const at = blocked.get(receiverKey);
                  if (at) (event.nextAttempts ??= {})[receiverKey] = at;
                  pending.add(receiverKey); await persist(); return;
                }
                const due = event.nextAttempts?.[receiverKey];
                if (due && new Date(due).getTime() > Date.now()) { pending.add(receiverKey); await persist(); return; }
                const count = (event.failures ??= {})[recipient] = (event.failures?.[recipient] ?? 0) + 1;
                if (count < PRODUCER_RETRY_DELAYS_MS.length) {
                  (event.nextAttempts ??= {})[receiverKey] = new Date(Date.now() + PRODUCER_RETRY_DELAYS_MS[count]!).toISOString();
                  pending.add(receiverKey); await persist(); return;
                }
                delete event.nextAttempts?.[receiverKey];
                event.completed.push(recipient);
                const record = key.slice(PREFIX.length);
                const label = recipient.startsWith("subscriber:") ? recipient.split(":")[1]!.replace(/^core-/, "").replace(/[-_.]/g, " ") : "an automation";
                const receiver = label[0]!.toUpperCase() + label.slice(1);
                await platform().activity.transaction(orgId, db, async (trx, log) => {
                  await log({ orgId, userId: null, action: "follow_up_failed",
                    ref: historyRef(record, event),
                    diff: { said: `${receiver} could not finish the saved ${event.name.replace(/[._-]/g, " ")} follow-up after its last attempt, number ${PRODUCER_RETRY_DELAYS_MS.length}. Later changes will still be delivered.` },
                    because: { rule: "A failed follow-up must be visible without preventing the next save." },
                  });
                  await persist(trx);
                });
              },
            }), orgId), event.chainId ?? undefined);
            if (pending.size) { for (const recipient of pending) blocked.set(recipient, event.nextAttempts?.[recipient]); await persist(); }
            else await remove();
          } catch (error) {
            await sql`update platform_local set updated_at = now() where key = ${key}`.execute(db);
            console.error("[events] Saved follow-ups await recovery:", event.name, error);
            stopped = true;
            break;
          }
        }
      }
      // An upsert racing this deletion waits for its row lock, then inserts afresh
      // if deletion won. The value guard preserves an append that won first.
      if (!cleared) await sql`delete from platform_local where key = ${key} and value = '[]'::jsonb`.execute(db);
    });
  }
}

export async function producerEventDeadline({ db }: { db: unknown }): Promise<Date | false> {
  const now = new Date(Date.now());
  const rows = (await sql<{ due: string | null }>`select min(case when e is null or not (e ? 'pending') or jsonb_array_length(e->'pending') = 0 then ${now}
    else coalesce((e->'nextAttempts'->>r)::timestamptz, ${now}) end) as due
    from platform_local left join lateral jsonb_array_elements(value) e on true
    left join lateral jsonb_array_elements_text(e->'pending') r on true
    where key >= ${PREFIX} and key < ${END} and starts_with(key, ${PREFIX})`.execute(db as Kysely<unknown>)).rows;
  return rows[0]?.due ? new Date(rows[0].due) : false;
}

export function registerProducerEventRecovery(): void {
  // SAYS-WHY: the saved chain and rule explain the recipients' own History writes.
  platform().sweeps.register(narrowSweep({
    name: "platform.producer-events", everyMs: 60_000,
    visit: async ({ orgId, db }) => flushProducerEvents(orgId, db),
  }, producerEventDeadline));
}

/** The same History transaction, followed by its saved events. */
export async function eventTransaction<DB, T>(orgId: string, db: Kysely<DB>, work: (trx: Transaction<DB>, log: (params: ActivityLogParams) => Promise<void>) => Promise<T>): Promise<T> {
  if (db.isTransaction) throw new Error("Open the event transaction on the workspace database.");
  const records = new Set<string>();
  const result = await platform().activity.transaction(orgId, db, async (trx, log) => {
    touched.set(trx, records);
    try { return await work(trx, log); }
    finally { touched.delete(trx); }
  });
  await deliverKeptEvents(orgId, db, [...records]);
  return result;
}
