import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import { isCurrency } from "@cobblr/platform-contract/money";
import { randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import { z } from "zod";
import { platform, ActionRefusal } from "@cobblr/platform-contract";
import { ORDER_INTAKE, type IncomingOrder } from "@cobblr/platform-contract/order-intake";
import type { SalesDB } from "./db.js";
import { CreateOrder, type CreateOrderInput } from "./create-order.js";

export const IntakeConfig = z.object({ on: z.boolean(), connection: z.string().uuid(), mapping: z.record(z.string().uuid()).default({}) });
export interface HeldIntakeOrder { key: string; order: IncomingOrder; error: string; from?: string | null; position?: number }
export interface IntakeSetting extends z.infer<typeof IntakeConfig> {
  by: string | null;
  cursor: string | null;
  job: string | null;
  run: string;
  error: string | null;
  checked_at: string | null;
  imported: number;
  duplicates: number;
  rewind?: { from: string | null };
  held?: HeldIntakeOrder[];
  held_sequence?: number;
  aside?: Array<{ row: HeldIntakeOrder; token: string }>;
  waiting?: Array<{ key: string; source: string; ref: string; error: string }>;
  held_count?: number;
  page?: { orders: IncomingOrder[]; cursor: string | null; next: number; from?: string | null };
}
const keyFor = (instance: string) => `order_intake:${instance}`;
async function readIntakeState(db: Kysely<SalesDB>, instance: string): Promise<IntakeSetting | null> {
  const row = await db.selectFrom("sales_settings").select("value").where("key", "=", keyFor(instance)).executeTakeFirst();
  if (!row) return null;
  const setting = row.value as unknown as IntakeSetting;
  let sequence = setting.held_sequence ?? 0;
  for (const held of setting.held ?? []) {
    if (held.position === undefined) held.position = ++sequence;
    else sequence = Math.max(sequence, held.position);
  }
  setting.held_sequence = sequence;
  return setting;
}
function intakeStatus(setting: IntakeSetting): IntakeSetting {
  const status = { ...setting };
  delete status.page;
  delete status.rewind;
  delete status.held_sequence;
  if (status.held?.length) status.held_count = status.held.length;
  status.waiting = (status.held ?? []).map(row => ({ key: row.key, source: row.order?.source ?? "Unknown source", ref: row.order?.ref ?? "Unknown reference", error: row.error }));
  delete status.held;
  delete status.aside;
  return status;
}
export async function readIntake(db: Kysely<SalesDB>, instance: string): Promise<IntakeSetting | null> {
  const setting = await readIntakeState(db, instance);
  return setting ? intakeStatus(setting) : null;
}
export async function writeIntake(db: Kysely<SalesDB>, instance: string, setting: IntakeSetting) {
  const value = JSON.stringify(setting);
  await db.insertInto("sales_settings").values({ key: keyFor(instance), value }).onConflict((oc) => oc.column("key").doUpdateSet({ value, updated_at: new Date() })).execute();
}
export async function configureIntake(db: Kysely<SalesDB>, orgId: string, instance: string, by: string, config: z.infer<typeof IntakeConfig>) {
  return platform().exclusive.serial(`sales:intake:${orgId}:${instance}`, async () => {
  const connections = await platform().services.connectionsFor(orgId, ORDER_INTAKE);
  if (config.on && !connections.some((c) => c.credentialId === config.connection && c.shared)) throw new Error("Share this order connection with the workspace before turning intake on.");
  return db.transaction().execute(async (trx) => {
    await trx.selectFrom("sales_settings").select("key").where("key", "=", keyFor(instance)).forUpdate().execute();
    const old = await readIntakeState(trx, instance);
    const same = old?.connection === config.connection;
    if (!same && old?.held?.length) throw new Error("Retry the waiting orders before changing the intake connection.");
    if (old?.on && !same) throw new Error("Turn intake off before changing its connection.");
    const next: IntakeSetting = { ...config, by, cursor: same ? old.cursor : null, job: same ? old.job : null, run: same ? old.run : randomUUID(), error: null, checked_at: old?.checked_at ?? null, imported: old?.imported ?? 0, duplicates: old?.duplicates ?? 0, ...(same ? { held_sequence: old.held_sequence } : {}), ...(same && old.page ? { page: old.page } : {}), ...(same && old.rewind ? { rewind: old.rewind } : {}), ...(same && old.held?.length ? { held: old.held } : {}), ...(same && old.aside?.length ? { aside: old.aside } : {}) };
    await writeIntake(trx, instance, next);
    return intakeStatus(next);
  });
  });
}

export function mapIntakeOrder(order: IncomingOrder, mapping: Record<string, string>, fallbackCurrency?: string): CreateOrderInput {
  if (!order || !Array.isArray(order.items)) throw new Error("The service did not return an order with lines.");
  const currency = order.currency || fallbackCurrency;
  if (currency && !isCurrency(currency)) throw new Error("The order currency is invalid.");
  return CreateOrder.parse({ status: order.review ? "draft" : "confirmed", metadata: { ...(currency ? { currency } : {}), ...(order.review ? { order_email: order.review } : {}) }, source: { name: order.source, ref: order.ref, ...(order.url ? { url: order.url } : {}) }, order_number: order.number,
    order_date: order.date, shipping_address: order.shipping_address, notes: order.notes, customer: order.customer,
    items: order.items.map((line) => {
      const sku = line.sku?.trim();
      const part = sku ? mapping[sku] : null;
      if (sku && !part && !order.review) throw new Error(`Map SKU ${sku} to an inventory part before importing order ${order.ref}.`);
      return { part_id: part ?? null, description: line.description, qty: line.qty, unit_price: line.unit_price, metadata: { ...(sku ? { source_sku: sku } : {}), ...(currency ? { currency } : {}) } };
    }),
  });
}
export async function intakePage(orders: IncomingOrder[], mapping: Record<string, string>, invoke: (args: CreateOrderInput) => Promise<unknown>, fallbackCurrency?: string) {
  const mapped = orders.map((o) => mapIntakeOrder(o, mapping, fallbackCurrency));
  let imported = 0, duplicates = 0;
  for (const args of mapped) {
    const r = await invoke(args) as { ok?: boolean; error?: string; duplicate?: boolean } | null;
    if (!r?.ok) throw new Error(r?.error || "The order could not be saved.");
    if (r.duplicate) duplicates++; else imported++;
  }
  return { imported, duplicates };
}

async function acknowledgeIntake(db: Kysely<SalesDB>, instance: string, run: string, change: (setting: IntakeSetting) => void) {
  return db.transaction().execute(async trx => {
    await trx.selectFrom("sales_settings").select("key").where("key", "=", keyFor(instance)).forUpdate().execute();
    const current = await readIntakeState(trx, instance);
    if (current?.run === run && current.on) {
      change(current);
      await writeIntake(trx, instance, current);
    }
    return current;
  });
}

async function deliverIntakeRound(db: Kysely<SalesDB>, orgId: string, instance: string, retry = false, resumePageOnly = false) {
  let s = await readIntakeState(db, instance);
  if (!s?.on || (s.error && !retry && !s.held?.length)) return s;
  if (retry && s.held?.length) {
    // Cursors are opaque; held rows keep their original encounter order.
    s.rewind = { from: s.held.some(row => row.from === undefined) ? null : s.held[0]!.from ?? null };
    s.job = null; delete s.page; s.run = randomUUID();
    await writeIntake(db, instance, s);
  }
  const run = s.run;
  const refreshing = retry || !!s.rewind;
  const save = async (change: (setting: IntakeSetting) => void) => {
    s = await acknowledgeIntake(db, instance, run, change);
    return s?.run === run && s.on;
  };
  try {
    const connections = await platform().services.connectionsFor(orgId, ORDER_INTAKE);
    if (!connections.some(c => c.credentialId === s!.connection && c.shared)) throw new Error("The order connection is no longer shared with this workspace. Reconnect it, then check again.");
    const currency = await platform().money.currency(orgId);
    const deliver = async (order: IncomingOrder) => {
      const args = mapIntakeOrder(order, s!.mapping, currency);
      for (const item of args.items) if (item.part_id && !await platform().entities.lookup(orgId, "inventory:part", item.part_id)) throw new Error(`The part mapped to ${String(item.metadata?.source_sku)} is no longer available. Choose another part.`);
      const result = await platform().actions.invoke("sales:create-order", { orgId, userId: s!.by, args: { ...args, instance }, event: { name: "sales.order-intake", payload: {}, timestamp: new Date().toISOString(), trigger_type: "schedule", actor: { user_id: s!.by, display_name: null, auth_method: "system" } } }) as { ok?: boolean; error?: string; duplicate?: boolean } | null;
      if (!result?.ok) throw new Error(result?.error || "The order could not be saved.");
      return result;
    };
    const messageOf = (error: unknown) => error instanceof z.ZodError ? `The order has invalid fields: ${error.issues.map(issue => issue.path.join(".")).join(", ")}. Correct it and check again.` : error instanceof Error ? error.message : "The order could not be saved.";
    const deliverWaiting = async (freshKeys = new Set<string>()) => {
      for (const held of [...(s!.held ?? [])]) {
        if (freshKeys.has(held.key)) continue;
        try {
          const result = await deliver(held.order);
          if (!await save(current => {
            if (!current.held?.some(row => row.key === held.key)) return;
            current.held = current.held.filter(row => row.key !== held.key);
            if (result.duplicate) current.duplicates++; else current.imported++;
            current.error = current.held[0]?.error ?? null;
          })) return false;
        // pass-catch: the waiting order keeps its error for intake settings and the next retry.
        } catch (error) {
          if (!await save(current => {
            const waiting = current.held?.find(row => row.key === held.key);
            if (waiting) waiting.error = messageOf(error);
            current.error = current.held?.[0]?.error ?? null;
          })) return false;
        }
      }
      return true;
    };
    if (!refreshing && !resumePageOnly && !await deliverWaiting()) return s;
    if (!s.page) {
      if (!s.job) {
        const ref = await platform().services.invoke({ orgId, capability: ORDER_INTAKE, via: { credentialId: s.connection }, input: { cursor: s.rewind ? s.rewind.from : s.cursor, limit: 20 }, idempotencyKey: `sales-intake:${instance}:${run}` });
        if (!await save(current => { current.job ??= ref.id; })) return s;
      }
      const job = await platform().services.job(orgId, s!.job!);
      if (!job || job.status === "failed" || job.status === "cancelled") {
        if (refreshing && !await deliverWaiting()) return s;
        const message = !job ? "The intake job is no longer available. Check again to read the source page." : job.error?.message || "The order service could not read this page. Check its connection, then check again.";
        await save(current => {
          if (current.page) return;
          current.job = null; current.run = randomUUID(); current.error = message; current.checked_at = new Date().toISOString();
        });
        return s;
      }
      if (job.status !== "done") { await save(current => { current.error = current.held?.[0]?.error ?? null; }); return s; }
      const page = job.output as { orders?: IncomingOrder[]; cursor?: string | null } | null;
      if (!page || !Array.isArray(page.orders) || page.orders.length > 20 || !(typeof page.cursor === "string" || page.cursor === null)) throw new Error("The order service returned an invalid page.");
      if (!await save(current => { current.page ??= { orders: page.orders!, cursor: page.cursor!, next: 0, from: current.rewind ? current.rewind.from : current.cursor }; })) return s;
    }
    const page = s!.page!;
    if (refreshing && !await deliverWaiting(new Set(page.orders.map(order => JSON.stringify([order?.source, order?.ref]))))) return s;
    for (let index = page.next; index < page.orders.length; index++) {
      const order = page.orders[index]!;
      const key = order && typeof order.source === "string" && typeof order.ref === "string" ? JSON.stringify([order.source, order.ref]) : `${run}:${index}`;
      if (s!.aside?.some(aside => aside.row.key === key)) {
        if (!await save(current => { if (current.page?.next === index) current.page.next++; })) return s;
        continue;
      }
      try {
        const result = await deliver(order);
        if (!await save(current => {
          if (current.page?.next !== index) return;
          current.page.next++;
          current.held = current.held?.filter(row => row.key !== key);
          if (result.duplicate) current.duplicates++; else current.imported++;
        })) return s;
      // pass-catch: the refused order and its error are saved before advancing its page.
      } catch (error) {
        const message = messageOf(error);
        if (!await save(current => {
          if (current.page?.next !== index) return;
          const waiting = current.held?.find(row => row.key === key);
          if (waiting) { waiting.order = order; waiting.error = message; }
          else {
            current.held_sequence = (current.held_sequence ?? 0) + 1;
            current.held = [...(current.held ?? []), { key, order, error: message, from: current.page.from === undefined ? current.cursor : current.page.from, position: current.held_sequence }];
          }
          current.page.next++;
          current.error = message;
        })) return s;
      }
    }
    await save(current => {
      if (!current.page || current.page.next !== current.page.orders.length) return;
      current.cursor = current.page.cursor; delete current.page; delete current.rewind;
      current.job = null; current.run = randomUUID(); current.error = current.held?.[0]?.error ?? null; current.checked_at = new Date().toISOString();
    });
  // pass-catch: the error is stored on the source and shown on it
  } catch (err) {
    await save(current => {
      current.error = err instanceof z.ZodError ? `The order has invalid fields: ${err.issues.map(e => e.path.join(".")).join(", ")}. Correct the source order and check again.` : err instanceof Error ? err.message : "Intake could not finish. Check the connection and try again.";
      current.checked_at = new Date().toISOString();
    });
  }
  return s;
}
export async function intakeRound(db: Kysely<SalesDB>, orgId: string, instance: string, retry = false) {
  return platform().exclusive.serial(`sales:intake:${orgId}:${instance}`, async () => {
  if (retry && (await readIntakeState(db, instance))?.page) {
    const resumed = await deliverIntakeRound(db, orgId, instance, false, true);
    if (resumed?.page || !resumed?.on) return resumed ? intakeStatus(resumed) : null;
  }
  const setting = await deliverIntakeRound(db, orgId, instance, retry);
  return setting ? intakeStatus(setting) : null;
  });
}

export async function setAsideIntakeOrder(db: Kysely<SalesDB>, orgId: string, instance: string, userId: string, key: string) {
  return platform().exclusive.serial(`sales:intake:${orgId}:${instance}`, () => platform().activity.transaction(orgId, db, async (trx, log) => {
    await trx.selectFrom("sales_settings").select("key").where("key", "=", keyFor(instance)).forUpdate().execute();
    const setting = await readIntakeState(trx, instance);
    const index = setting?.held?.findIndex(row => row.key === key) ?? -1;
    if (!setting || index < 0) throw new ActionRefusal("That order is no longer waiting. Check intake again.");
    const row = setting.held!.splice(index, 1)[0]!;
    const token = randomUUID();
    setting.aside = [...(setting.aside ?? []), { row, token }];
    setting.error = setting.held?.[0]?.error ?? null;
    await writeIntake(trx, instance, setting);
    await log({ orgId, userId, action: "intake_order_set_aside", ref: { module: "sales", entityType: "intake-order", entityId: token }, diff: { name: `${row.order?.source ?? "Unknown source"}: ${row.order?.ref ?? "Unknown reference"}`, error: row.error, instance } });
    return { ok: true as const, token, instance, summary: "The waiting order was set aside." };
  }));
}

export async function restoreIntakeOrder(db: Kysely<SalesDB>, orgId: string, instance: string, userId: string, token: string) {
  return platform().exclusive.serial(`sales:intake:${orgId}:${instance}`, () => platform().activity.transaction(orgId, db, async (trx, log) => {
    await trx.selectFrom("sales_settings").select("key").where("key", "=", keyFor(instance)).forUpdate().execute();
    const setting = await readIntakeState(trx, instance);
    const aside = setting?.aside?.find(row => row.token === token);
    if (!setting || !aside) throw new ActionRefusal("That order's intake changed. Check its source before holding it again.");
    if (setting.held?.some(row => row.key === aside.row.key)) throw new ActionRefusal("That order is already waiting. Keep its newer details.");
    setting.aside = setting.aside!.filter(row => row.token !== token);
    setting.held ??= [];
    setting.held.push(aside.row);
    setting.held.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    setting.error = setting.held[0]?.error ?? null;
    await writeIntake(trx, instance, setting);
    await log({ orgId, userId, action: "intake_order_held_again", ref: { module: "sales", entityType: "intake-order", entityId: token }, diff: { name: `${aside.row.order?.source ?? "Unknown source"}: ${aside.row.order?.ref ?? "Unknown reference"}`, error: aside.row.error, instance } });
    return { ok: true as const, summary: "The order is waiting again." };
  }));
}
export function registerIntakeSweep() {
  // SAYS-WHY: create-order.ts records each new imported order with the configured source rule; an unchanged duplicate does not create another order.
  platform().sweeps.register(narrowSweep({ name: "sales.order-intake", why: "The enabled sales intake imports each unseen source order once using its saved SKU mapping.", module: "sales", everyMs: 60_000, visit: async ({ orgId, db }) => {
    const sales = db as Kysely<SalesDB>;
    const rows = await sales.selectFrom("sales_settings").select("key").where("key", "like", "order_intake:%").execute();
    for (const row of rows) await intakeRound(sales, orgId, row.key.slice("order_intake:".length));
  } }, hasIntakeWork));
}

export async function hasIntakeWork({ db }: { db: unknown }): Promise<boolean> {
  const rows = await (db as Kysely<SalesDB>).selectFrom("sales_settings").select("value")
    .where("key", "like", "order_intake:%").execute();
  return rows.some(row => {
    const setting = row.value as unknown as IntakeSetting;
    return setting?.on && (!setting.error || !!setting.held?.length);
  });
}
