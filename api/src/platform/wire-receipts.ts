import { configuredRetentionDays, cutoffOf } from "./retention.js";
import { activateStagedEvent } from "./wire-transaction.js";
import { actionLabelOf } from "./actions.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { identifierSha1 } from "@cobblr/platform-contract/approved-crypto";
import { sql } from "kysely";
import { sourceIdKey, platform, type ActionInvokeActor, type ActionInvokeContext, type EventDelivery } from "@cobblr/platform-contract";
import { sandboxAwaitingVisitor } from "./sandbox-awaiting.js";
import { baseKindOf } from "./entities.js";
import { meta } from "../db/meta.js";
import { fireBindings, matchingWireBindings, resolveTargets, resolveActor, logWireFailure } from "./wires.js";
import { WireChainRefusal, checkWireFanOut, MAX_WIRE_CHAIN_ACTIONS, runWireChain, wireChainSnapshot, restoreWireChain } from "./wire-chain.js";

type Bindings = Parameters<typeof fireBindings>[3];
interface Receipt {
  id: string;
  root_id: string;
  event_name: string;
  payload: Record<string, unknown>;
  actor: ActionInvokeActor;
  occurred_at: Date;
  bindings: Bindings;
  prepared: boolean;
  required: string[];
  chain: ReturnType<typeof wireChainSnapshot>;
  status: string;
  retry_count: number;
  retry_started_at: Date | null;
}
const receipts = new WeakMap<EventDelivery, { id: string; root: string }>();
const root = new AsyncLocalStorage<string>();
const transientEvents = new Set(["core-devices.record.reading", "inventory.stock.observed"]);

export function transientWireEvent(name: string): boolean {
  return transientEvents.has(name);
}

export function producerReceiptId(orgId: string, name: string, producerId: string): string {
  const namespace = Buffer.from("6ba7b8109dad11d180b400c04fd430c8", "hex");
  const bytes = Buffer.from(identifierSha1(Buffer.concat([namespace, Buffer.from(JSON.stringify([orgId, name, producerId]))])), "hex").subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20,32)}`;
}

export async function prepareWireEvent(name: string, payload: unknown, upstream?: EventDelivery): Promise<string | false | null> {
  if (transientEvents.has(name)) return null;
  if (upstream?.receiptId === null) return false;
  const orgId = (payload as { orgId?: unknown } | null)?.orgId;
  if (typeof orgId !== "string") return null;
  if (upstream) {
    const id = upstream.receiptId ?? producerReceiptId(orgId, name, upstream.id);
    const existing = await sql`select id from wire_event_receipts where id = ${id}::uuid and org_id = ${orgId}::uuid
      union all select id from wire_delivery_markers where id = ${id}::uuid and org_id = ${orgId}::uuid`.execute(meta);
    if (existing.rows.length) return id;
    // A staged receipt's recipient list cannot be reconstructed. Restored outboxes
    // may still name the source workspace's receipt, which must never run here.
    if (upstream.receiptId) return false;
  }
  const data = payload as Record<string, unknown>;
  return (await recordWireEvent(orgId, name, data, await matchingWireBindings(name, orgId, data, upstream), upstream)) ?? false;
}

export async function recordWireEvent(orgId: string, name: string, payload: Record<string, unknown>, bindings: Bindings, upstream?: EventDelivery, admission?: { id: string; status: "staged"; replaceRolledBack: boolean }): Promise<string | null> {
  if (transientEvents.has(name) || !bindings.length) return null;
  if (upstream) {
    const epoch = (await sql<{ starts_at: Date }>`select starts_at from wire_delivery_epoch where singleton`.execute(meta)).rows[0]!;
    bindings = bindings.filter(b => upstream.required?.includes(b.action_id) || (upstream.occurredAt && new Date(upstream.occurredAt) >= new Date(epoch.starts_at)));
    if (!bindings.length) return null;
  }
  const id = admission?.id ?? (upstream ? producerReceiptId(orgId, name, upstream.id) : randomUUID());
  // Committed deliveries keep their original recipients, including across upgrades.
  await sql`insert into wire_event_receipts (id, org_id, event_name, payload, bindings, chain, required, root_id, actor, occurred_at, status)
    select ${id}::uuid, ${orgId}::uuid, ${name}, ${JSON.stringify(payload)}::jsonb,
      ${JSON.stringify(bindings)}::jsonb, ${JSON.stringify({ ...wireChainSnapshot(), ...(upstream?.failed ? { producerQueue: true } : {}) })}::jsonb, ${JSON.stringify(upstream?.required ?? [])}::jsonb, ${root.getStore() ?? id}::uuid, ${JSON.stringify(upstream?.actor ?? await resolveActor())}::jsonb, ${upstream?.occurredAt ? new Date(upstream.occurredAt) : new Date()}, ${admission?.status ?? "pending"}
    where not exists (select 1 from wire_delivery_markers where id = ${id}::uuid)
    on conflict (id) do update set payload = excluded.payload, bindings = excluded.bindings,
      chain = excluded.chain, required = excluded.required, root_id = excluded.root_id,
      actor = excluded.actor, occurred_at = excluded.occurred_at, status = excluded.status,
      prepared = false, error = null, retry_count = 0, retry_started_at = null,
      next_attempt_at = null, action_attempts = 0, updated_at = now()
    where ${admission?.replaceRolledBack ?? false} and wire_event_receipts.org_id = excluded.org_id
      and wire_event_receipts.status in ('staged', 'rolled_back')`.execute(meta);
  return id;
}

export async function deliverWireEvent(orgId: string, id: string, upstream?: EventDelivery, workspaceDb?: unknown): Promise<void> {
  const lock = await platform().exclusive.run(`wire-receipt:${orgId}:${id}`, async () => {
    const marker = (await sql<{ acks: Array<{ recipient: string; error: string | null }>; error: string | null }>`select acks, error from wire_delivery_markers where id = ${id}::uuid and org_id = ${orgId}::uuid`.execute(meta)).rows[0];
    if (marker) {
      if (upstream) {
        for (const ack of marker.acks) {
          if (ack.error && !upstream.failed) {
            if (!upstream.refused) throw new Error(ack.error);
            await upstream.refused(ack.recipient, ack.error);
          }
          await upstream.acknowledge(ack.recipient);
        }
        if (marker.error) throw new Error(marker.error);
      }
      return;
    }
    if (upstream?.failed) {
      const handedOff = (await sql<{ bindings: Bindings }>`select id, bindings from wire_event_receipts where id = ${id}::uuid and org_id = ${orgId}::uuid
        and not (chain ? 'producerQueue') and status <> 'staged'`.execute(meta)).rows[0];
      if (handedOff) {
        for (const binding of handedOff.bindings) await upstream.acknowledge(`guard:${binding.id}`);
        return;
      }
    }
    let found = (await sql<Receipt>`select * from wire_event_receipts where id = ${id}::uuid and org_id = ${orgId}::uuid and (status in ('pending', 'staged') or (status = 'failed' and (${!!upstream} or next_attempt_at <= now())))`.execute(meta)).rows[0];
    if (!found) {
      if (upstream) {
        const acks = await sql<{ recipient: string; error: string | null }>`select recipient, error from wire_delivery_acks where event_id = ${id}::uuid and exists (select 1 from wire_event_receipts where id = ${id}::uuid and org_id = ${orgId}::uuid)`.execute(meta);
        for (const ack of acks.rows) {
          if (ack.error && !upstream.failed) {
            if (!upstream.refused) throw new Error(ack.error);
            await upstream.refused(ack.recipient, ack.error);
          }
          await upstream.acknowledge(ack.recipient);
        }
        const failed = (await sql<{error: string}>`select error from wire_event_receipts where id = ${id}::uuid and org_id = ${orgId}::uuid and status in ('failed', 'may_have_run')`.execute(meta)).rows[0];
        if (failed) throw new Error(failed.error);
      }
      return;
    }
    if (found.status === "staged") {
      if (!(await activateStagedEvent(orgId, id, workspaceDb))) {
        if (upstream) throw new Error("The event's business transaction has not committed.");
        return;
      }
      found = (await sql<Receipt>`select * from wire_event_receipts where id = ${id}::uuid and org_id = ${orgId}::uuid and status = 'pending'`.execute(meta)).rows[0];
      if (!found) return;
    }
    const row = found;
    const acks = (await sql<{ recipient: string }>`select recipient from wire_delivery_acks where event_id = ${id}::uuid`.execute(meta)).rows.map(r => r.recipient);
    const delivery: EventDelivery = {
      id, blocked: upstream?.blocked, deferred: upstream?.deferred, failed: upstream?.failed, completed: [...(upstream?.completed ?? []), ...acks], required: upstream?.required ?? row.required,
      acknowledge: async key => {
        await sql`insert into wire_delivery_acks(event_id, recipient) values (${id}::uuid, ${key}) on conflict do nothing`.execute(meta);
        await upstream?.acknowledge(key);
      },
      refused: async (key, message) => {
        await sql`insert into wire_delivery_acks(event_id, recipient, error) values (${id}::uuid, ${key}, ${message})
          on conflict (event_id, recipient) do update set error = excluded.error`.execute(meta);
        if (upstream && !upstream.refused) throw new Error(message);
        await upstream?.refused?.(key, message);
      },
    };
    receipts.set(delivery, { id, root: row.root_id });
    try {
      if (await sandboxAwaitingVisitor(orgId)) throw new Error("Workspace automations are paused");
      if (!row.prepared) {
        const snapshot = await Promise.all(row.bindings.map(async b => {
          if (b.receiptTargets !== undefined && !b.preparationError) return b;
          try {
            const key = sourceIdKey(await baseKindOf(orgId, b.source_kind));
            const targets = await resolveTargets(orgId, b.source_kind, typeof row.payload[key] === "string" ? row.payload[key] as string : "", b.target);
            checkWireFanOut(targets.length);
            return { ...b, preparationError: undefined, receiptTargets: targets };
          } catch (error) {
            // pass-catch: fireBindings reports this saved preparationError through logWireFailure and rethrows it; peers still run.
            return { ...b, preparationRefused: error instanceof WireChainRefusal, preparationError: `${b.action_id} (${b.id}): ${error instanceof Error ? error.message : String(error)}` };
          }
        }));
        await sql`update wire_event_receipts set bindings = ${JSON.stringify(snapshot)}::jsonb, prepared = ${!snapshot.some(b => b.preparationError)} where id = ${id}::uuid`.execute(meta);
        row.bindings = snapshot;
      }
      let entered = false;
      try {
        await root.run(row.root_id, () => restoreWireChain(row.chain, () => runWireChain(async () => {
          entered = true;
          await fireBindings(row.event_name, orgId, row.payload, row.bindings, delivery, row.actor, new Date(row.occurred_at).toISOString());
        })));
      } catch (error) {
        if (!entered) for (const b of row.bindings) await logWireFailure(orgId, b.id, b.action_id, row.event_name, error instanceof Error ? error.message : String(error));
        throw error;
      }
      const unfinished = await sql`select 1 from wire_action_receipts where event_id = ${id}::uuid and status = 'started' limit 1`.execute(meta);
      if (unfinished.rows.length) throw new MayHaveRun("An interrupted action is no longer selected by its condition. Check what happened before Retry or Dismiss.");
      await sql`update wire_event_receipts set status = 'done', error = null, next_attempt_at = null, updated_at = now() where id = ${id}::uuid`.execute(meta);
    } catch (error) {
      const started = (await sql`select 1 from wire_action_receipts where event_id = ${id}::uuid and status = 'started' and not replay_safe limit 1`.execute(meta)).rows.length > 0;
      // Tried again by itself only for an error that passes, and only while it is still news. An action that answered
      // "no" (a bed that is not clear) waits for a person: a machine must not start hours later on its own.
      const held = (error instanceof Error && error.message.includes("Delivery held")) || (await sql`select 1 from wire_action_receipts where event_id = ${id}::uuid and status = 'held' limit 1`.execute(meta)).rows.length > 0;
      const message = held ? "Delivery held because the author's read permissions changed. Retry to render it with current permissions." : error instanceof Error ? error.message : String(error);
      const status = error instanceof WireChainRefusal ? 'dismissed' : error instanceof MayHaveRun || started ? 'may_have_run' : 'failed';
      await sql`update wire_event_receipts set status = ${status}, error = ${message},
        retry_count = retry_count + 1, retry_started_at = coalesce(retry_started_at, now()),
        next_attempt_at = case when ${status} = 'failed' and not ${held} and coalesce(retry_started_at, now()) > now() - interval '1 hour'
          and not exists (select 1 from wire_action_receipts a where a.event_id = ${id}::uuid and a.status in ('refused', 'held'))
          and not ${!!upstream?.failed} then now() + least(interval '15 minutes', interval '1 minute' * power(2, least(retry_count, 4))) else null end,
        updated_at = now() where id = ${id}::uuid`.execute(meta);
      if (upstream && !(error instanceof WireChainRefusal)) throw error;
    }
  });
  if (!lock.ran && upstream) throw new Error("This delivery is being handled by another process.");
}

class MayHaveRun extends Error {}
export async function durableAction(delivery: EventDelivery | undefined, binding: string, target: { kind: string; id: string }, action: string, work: (key?: string, saved?: ActionInvokeContext) => Promise<unknown>, context?: ActionInvokeContext, validateSaved?: (saved: ActionInvokeContext) => Promise<void>): Promise<unknown> {
  const receipt = delivery && receipts.get(delivery);
  if (!receipt) return work();
  const event = receipt.id;
  const recipient = JSON.stringify([binding, target.kind, target.id]);
  const inserted = await sql<{ operation_id: string }>`insert into wire_action_receipts (event_id, recipient, operation_id, context, replay_safe)
    values (${event}::uuid, ${recipient}, ${action === "inventory:adjust-stock" && delivery?.required?.includes(action) && typeof context?.event.payload.operationId === "string" ? context.event.payload.operationId : randomUUID()}::uuid, ${JSON.stringify(context ?? null)}::jsonb, ${action === "inventory:adjust-stock"}) on conflict do nothing returning operation_id`.execute(meta);
  const row = (await sql<{ operation_id: string; status: string; result: unknown; context: ActionInvokeContext | null }>`select * from wire_action_receipts where event_id = ${event}::uuid and recipient = ${recipient}`.execute(meta)).rows[0]!;
  if (row.status === 'done') return row.result;
  if (row.status === 'refused' && delivery?.failed) throw new Error("The action refused this delivery. Check its result before Retry or Dismiss.");
  if (row.status === 'held') throw new Error("Delivery held because the author's read permissions changed. Retry to render it with current permissions.");
  if (!inserted.rows.length && row.status !== 'retry_authorized' && row.status !== 'prepared' && row.status !== 'refused' && action !== 'inventory:adjust-stock') throw new MayHaveRun("This action may have run before delivery stopped. Check its result before Retry, or Dismiss it.");
  if (!row.context && context) {
    await sql`update wire_action_receipts set context = ${JSON.stringify(context)}::jsonb where event_id = ${event}::uuid and recipient = ${recipient}`.execute(meta);
    row.context = context;
  }
  if (row.context && validateSaved) {
    try { await validateSaved(row.context); }
    catch (error) {
      await sql`update wire_action_receipts set status = 'held' where event_id = ${event}::uuid and recipient = ${recipient}`.execute(meta);
      throw error;
    }
  }
  const budget = await sql`update wire_event_receipts set action_attempts = action_attempts + 1 where id = ${receipt.root}::uuid and action_attempts < ${MAX_WIRE_CHAIN_ACTIONS} returning id`.execute(meta);
  if (!budget.rows.length) {
    const exists = await sql`select id from wire_event_receipts where id = ${receipt.root}::uuid`.execute(meta);
    if (!exists.rows.length) throw new Error("The automation's root receipt is missing; check its delivery before Retry.");
    throw new WireChainRefusal(`Automation chain exceeds ${MAX_WIRE_CHAIN_ACTIONS} actions; narrow its records.`);
  }
  await sql`update wire_action_receipts set status = 'started' where event_id = ${event}::uuid and recipient = ${recipient}`.execute(meta);
  let result: unknown;
  try { result = await work(row.operation_id, row.context ?? undefined); }
  catch (error) {
    if (action === "inventory:adjust-stock") await sql`update wire_action_receipts set status = 'prepared' where event_id = ${event}::uuid and recipient = ${recipient}`.execute(meta);
    throw error;
  }
  const outcome = result as { ok?: boolean; error?: unknown; skipped?: boolean; deliverySatisfied?: boolean; final?: boolean } | null;
  if (!(outcome?.skipped && (outcome.deliverySatisfied || !delivery?.required?.includes(action))) && (outcome?.ok === false || outcome?.error)) {
    await sql`update wire_action_receipts set status = 'refused', result = ${JSON.stringify(result ?? null)}::jsonb where event_id = ${event}::uuid and recipient = ${recipient}`.execute(meta);
    if (outcome?.final !== true) throw new Error(String(outcome.error || "The action did not complete."));
    return result;
  }
  await sql`update wire_action_receipts set status = 'done', result = ${JSON.stringify(result ?? null)}::jsonb where event_id = ${event}::uuid and recipient = ${recipient}`.execute(meta);
  return result;
}

export async function listWireReceipts(orgId: string, limit = 50) {
  // paginate-ok: newest fifty unresolved deliveries; resolving one reveals the next.
  const rows = (await sql<{ id: string; event_name: string; status: string; error: string | null; bindings: Bindings }>`select id, event_name, status, error, bindings from wire_event_receipts
    where org_id = ${orgId}::uuid and status in ('failed', 'may_have_run') order by created_at desc limit ${limit}`.execute(meta)).rows;
  const labels = new Map<string, Promise<string | null>>();
  return Promise.all(rows.map(async ({ bindings, ...row }) => ({
    ...row,
    automations: await Promise.all(bindings.map(async b => {
      if (!labels.has(b.action_id)) labels.set(b.action_id, actionLabelOf(b.action_id).catch(() => null));
      return { id: b.id, label: await labels.get(b.action_id) ?? "Automation" };
    })),
  })));
}

export async function resolveWireReceipt(orgId: string, id: string, decision: "retry" | "dismiss") {
  let changed = false;
  const lock = await platform().exclusive.run(`wire-receipt:${orgId}:${id}`, async () => {
    await meta.transaction().execute(async (trx) => {
      const result = await sql`update wire_event_receipts set status = ${decision === 'retry' ? 'pending' : 'dismissed'}, error = null, next_attempt_at = null, retry_count = 0, retry_started_at = null, chain = chain - 'producerQueue', updated_at = now()
        where id = ${id}::uuid and org_id = ${orgId}::uuid and status in ('failed', 'may_have_run') returning id`.execute(trx);
      changed = result.rows.length > 0;
      if (changed && decision === 'dismiss') {
        await sql`insert into wire_delivery_acks(event_id, recipient, error)
          select distinct r.id, 'dismissed:' || (b->>'action_id'), 'The required action was dismissed before it completed.'
          from wire_event_receipts r cross join lateral jsonb_array_elements(r.bindings) b
          where r.id = ${id}::uuid and r.required ? (b->>'action_id')
            and (not exists (select 1 from wire_action_receipts a where a.event_id = r.id and starts_with(a.recipient, '["' || (b->>'id') || '",'))
              or exists (select 1 from wire_action_receipts a where a.event_id = r.id and starts_with(a.recipient, '["' || (b->>'id') || '",') and a.status <> 'done')
              or jsonb_array_length(coalesce(b->'receiptTargets', '[]'::jsonb)) > (select count(*) from wire_action_receipts a where a.event_id = r.id and starts_with(a.recipient, '["' || (b->>'id') || '",') and a.status = 'done'))
          on conflict (event_id, recipient) do update set error = excluded.error`.execute(trx);
      }
      if (changed && decision === 'retry') {
        await sql`update wire_action_receipts set context = case when status = 'held' then null else context end, status = 'retry_authorized' where event_id = ${id}::uuid and status <> 'done'`.execute(trx);
      }
    });
  });
  if (!lock.ran) return { ok: false, error: "This delivery is being handled. Try again shortly." };
  if (!changed) return { ok: false, error: "No unresolved delivery with that id in this workspace." };
  if (decision === "dismiss") return { ok: true, summary: "Delivery dismissed." };
  // Started now, not awaited: the answer does not wait for the action. The recovery sweep is the backup, and
  // the receipt's own lock and status let only one of them run it.
  void deliverWireEvent(orgId, id).catch((error) => console.error(`[wires] Retry of delivery ${id} did not run; the recovery sweep tries it again:`, error));
  return { ok: true, summary: "Trying it again now. If it fails again, it comes back to this list." };
}

export function registerWireRecovery(): void {
  // SAYS-WHY: each automation run is recorded by fireBindings in wires.ts, and logWireFailure records a delivery that failed; the rest of a pass only marks and clears receipts.
  platform().sweeps.register({
    name: "platform.wire-recovery", everyMs: 60_000,
    candidates: async (orgIds) => {
      if (orgIds.length === 0) return [];
      const days = configuredRetentionDays("WIRE_FINISHED_RETENTION_DAYS");
      const expired = days === null ? sql`false` : sql`status in ('done', 'dismissed', 'rolled_back') and updated_at < ${cutoffOf(days, new Date())}`;
      return (await sql<{ org_id: string }>`select distinct org_id from wire_event_receipts where org_id in (${sql.join(orgIds.map(id => sql`${id}::uuid`))}) and (
        (not (chain ? 'producerQueue') and status in ('pending', 'staged') and updated_at < now() - interval '1 minute') or
        (not (chain ? 'producerQueue') and status = 'failed' and next_attempt_at <= now()) or (${expired}))`.execute(meta)).rows.map(r => r.org_id);
    },
    visit: async ({ orgId, db }) => {
      const rows = await sql<{ id: string }>`select id from wire_event_receipts where not (chain ? 'producerQueue') and org_id = ${orgId}::uuid and (status in ('pending', 'staged') or (status = 'failed' and next_attempt_at <= now())) and updated_at < now() - interval '1 minute' order by created_at limit 25`.execute(meta);
      for (const row of rows.rows) await deliverWireEvent(orgId, row.id, undefined, db);
      await cleanWireReceipts(orgId);
    },
  });
}

export async function cleanWireReceipts(orgId: string): Promise<void> {
  const days = configuredRetentionDays("WIRE_FINISHED_RETENTION_DAYS");
  if (days === null) return;
  const cutoff = cutoffOf(days, new Date());
  const expired = await sql<{ id: string }>`select r.id from wire_event_receipts r
    where r.org_id = ${orgId}::uuid and (
      r.status in ('done', 'dismissed', 'rolled_back') and r.updated_at < ${cutoff})
    and not exists (select 1 from wire_event_receipts child where child.root_id = r.id and child.id <> r.id
      and child.status in ('pending', 'staged', 'failed', 'may_have_run'))
    order by r.updated_at limit 25`.execute(meta);
  // SKIP-IF-BUSY OK: retention runs each sweep; a live delivery keeps its receipt until a later cleanup visit.
  for (const { id } of expired.rows) await platform().exclusive.run(`wire-receipt:${orgId}:${id}`, async () => {
    await sql`with removed as (
      delete from wire_event_receipts r where r.id = ${id}::uuid and r.org_id = ${orgId}::uuid
      and (r.status in ('done', 'dismissed', 'rolled_back') and r.updated_at < ${cutoff})
      and not exists (select 1 from wire_event_receipts child where child.root_id = r.id and child.id <> r.id
        and child.status in ('pending', 'staged', 'failed', 'may_have_run'))
      returning r.id, r.org_id, r.status, r.error
    ) insert into wire_delivery_markers(id, org_id, error, acks)
      select r.id, r.org_id, case when r.status in ('failed', 'may_have_run') then r.error else null end,
        coalesce((select jsonb_agg(jsonb_build_object('recipient', a.recipient, 'error', a.error)) from wire_delivery_acks a where a.event_id = r.id), '[]'::jsonb)
      from removed r where r.status <> 'rolled_back' on conflict do nothing`.execute(meta);
  });
}
