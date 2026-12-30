import { eventTransaction, keepEvent } from "@cobblr/platform-contract/event-outbox";
// lists CRUD — lists + their items. Mounted at
//   /api/v1/orgs/:slug/modules/lists/
// Routes:
//   GET    /lists                 list all lists (+ open item counts)
//   POST   /lists                 create a list
//   GET    /lists/:id             one list + its items
//   PATCH  /lists/:id             rename / edit a list
//   DELETE /lists/:id             delete a list (cascades items)
//   POST   /lists/:id/clear-done  remove all checked items (the "clear done" sweep)
//   POST   /items                 add an item (body.list_id)
//   GET    /items/:id             one item
//   PATCH  /items/:id             toggle checked / claimed / edit
//   DELETE /items/:id             remove an item

import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { Router } from "express";
import { sql } from "kysely";
import { platform, sourceIdKey, type WireEffect } from "@cobblr/platform-contract";
import { customFieldsToMetadata } from "@cobblr/platform-contract/entity-metadata";
import { goodUntil, shelfLifeDaysOf, startsFreshLot } from "@cobblr/platform-contract/fresh-lot";
import { z } from "zod";
import { tenantContext, tenantDb, sessionUser } from "../db.js";
import { asyncHandler, badBody, requireRole } from "./util.js";
import { lineAmountText, parseLineAmount } from "../line-amount.js";
import { optionalField, optionalText } from "@cobblr/platform-contract/optional-fields";
import { hasSomethingToRead } from "@cobblr/platform-contract/readable-text";

export const listsRouter = Router({ mergeParams: true });

const jsonb = (v: unknown) => sql`${JSON.stringify(v ?? {})}::jsonb`;

// ── lists ───────────────────────────────────────────────────────────────────
/** A pasted line break stays allowed; a row with nothing on it to read or press doesn't. */
const listText = (max: number) => z.string().trim().min(1).max(max).refine(hasSomethingToRead, "This needs something to read.");

const ListCreate = z.object({
  title: listText(200),
  description: optionalText(2000),
  metadata: z.record(z.unknown()).optional(),
});
const ListUpdate = ListCreate.partial();

listsRouter.get(
  "/lists",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const db = tenantDb(req);
    const lists = await db.selectFrom("lists_lists").selectAll().orderBy("created_at", "desc").execute();
    // open-item counts in one grouped query
    const counts = await db
      .selectFrom("lists_items")
      .select(["list_id", (eb) => eb.fn.countAll().as("total"), (eb) => eb.fn.sum(eb.case().when("checked", "=", true).then(1).else(0).end()).as("done")])
      .groupBy("list_id")
      .execute();
    const byList = new Map(counts.map((c) => [c.list_id, c]));
    res.json({
      items: lists.map((l) => {
        const c = byList.get(l.id);
        const total = Number(c?.total ?? 0);
        const done = Number(c?.done ?? 0);
        return { ...l, item_count: total, open_count: total - done, done_count: done };
      }),
    });
  }),
);

// AI-REACH: crud
listsRouter.post(
  "/lists",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const parsed = ListCreate.safeParse(await customFieldsToMetadata(req, req.body, Object.keys(ListCreate.shape), "lists:list"));
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const row = await platform().activity.transaction(tenantContext(req).org.id, db, async (trx, log) => {
      const row = await trx
        .insertInto("lists_lists")
        .values({
          title: parsed.data.title,
          description: parsed.data.description ?? null,
          metadata: jsonb(parsed.data.metadata) as never,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await log({
        orgId: ctx.org.id,
        userId: sessionUser(req)?.id ?? null,
        action: "list_created",
        ref: { module: "lists", entityType: "list", entityId: row.id },
        diff: { name: row.title },
      });
      return row;
    });
    // event-loss-ok: The list and claim are read from saved rows; buying and taking a purchase back have separate retained events, so this activity notice is optional.
    void platform().events.emit("lists.list.created", { orgId: ctx.org.id, listId: row.id });
    res.status(201).json(row);
  }),
);

/** What checking the line off will stamp on its record, when the restock it
 *  fires starts a dated lot (the same rule the record applies:
 *  @cobblr/platform-contract/fresh-lot). The record's on-hand count and shelf
 *  life come through the entities door; a record with no shelf life is dated
 *  but not given a use-by. Null when the check-off restocks nothing, or adds to
 *  a stocked record without a restock wire. */
/** A wire effect that adds stock back: the thing "+N to stock when checked" says. */
const isRestock = (e: WireEffect) => /:adjust-stock$/.test(e.action_id) && typeof e.args?.delta === "number" && (e.args.delta as number) > 0;

/** The restock a line carries itself, in a wire effect's words. The record's
 *  own module does it, from the check-off event's `restocks`. */
function lineRestock(kind: string): WireEffect {
  return { binding_id: "line", action_id: "line:adjust-stock", action_label: "Add it back to stock", source_kind: kind, args: { delta: 1, restock: true } };
}

async function willDate(
  orgId: string,
  ref: { kind: string; id: string },
  effects: WireEffect[],
  actorId: string | null,
): Promise<WillDate | null> {
  const restock = effects.find(isRestock);
  if (!restock) return null;
  let fields: Record<string, unknown> = {};
  try {
    fields = (await platform().entities.lookup(orgId, ref.kind, ref.id))?.fields ?? {};
  } catch {
    return null;
  }
  const qty = Number(fields.qty);
  const starts = startsFreshLot({
    delta: restock.args!.delta as number,
    qtyBefore: Number.isFinite(qty) ? qty : 0,
    restock: restock.args?.restock === true,
  });
  if (!starts) return null;
  // The day it is where the PERSON restocking is. The UTC day dated a lot
  // bought at 6pm in the Americas as tomorrow, and counted its shelf life from
  // tomorrow (#3351).
  const today = await platform().accounts.dayFor(actorId);
  // Custom fields ride under `metadata` on a resolved record; the shelf life
  // is the same key the lots read (batches.ts), through the same reader.
  const md = (fields.metadata as Record<string, unknown> | null) ?? {};
  const until = goodUntil(today, shelfLifeDaysOf(md.shelf_life_days ?? fields.shelf_life_days));
  // What is already there keeps its date and stays first: the record's
  // visible expiry is the earliest lot, so a fresh lot behind an older one
  // does not move it. The row says so, or the person reads "good until
  // Sep 23" and then a record that still says Sep 12 (2026-09-13).
  const onHand = Number.isFinite(qty) && qty > 0 ? qty : 0;
  const keeps = typeof md.expires_on === "string" && md.expires_on ? md.expires_on : null;
  return { on: today, until, ...(onHand > 0 ? { on_hand: { qty: onHand, until: keeps } } : {}) };
}

/** What checking the line off will stamp, and what it will leave alone. */
export interface WillDate {
  on: string;
  until: string | null;
  /** Stock already on the record, with the date it keeps; the visible expiry
   *  stays the earlier of the two. Absent when the record is empty. */
  on_hand?: { qty: number; until: string | null };
}

listsRouter.get(
  "/lists/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const db = tenantDb(req);
    const list = await db.selectFrom("lists_lists").selectAll().where("id", "=", req.params.id!).executeTakeFirst();
    if (!list) return void res.status(404).json({ error: { code: "not_found", message: "List not found." } });
    const items = await db
      .selectFrom("lists_items")
      .selectAll()
      .where("list_id", "=", req.params.id!)
      // open items first, then by creation; checked sink to the bottom
      .orderBy("checked", "asc")
      .orderBy("created_at", "asc")
      .execute();
    // What checking a line off will DO, on the line. A line seeded from another
    // record restocks it (and files a purchase) through wires, and the row said
    // nothing about it: milk went 0 to 2 with no visible amount or reason
    // (2026-09-12). The kernel says which wires would fire for the line's
    // record; the row shows them and lets the amount be corrected first.
    const ctx = tenantContext(req);
    const effectsByKind = new Map<string, WireEffect[]>();
    const annotated = [];
    for (const it of items) {
      const meta = (it.metadata as { source_ref?: { kind?: string; id?: string }; restocks?: boolean } | null) ?? {};
      const ref = meta.source_ref;
      if (!ref?.kind || !ref.id || it.checked) {
        annotated.push(it);
        continue;
      }
      // A collection's kind answers for all its lines at once. A line that names
      // its record by the module's kind may point into a collection, whose wires
      // are for its own records only, so that one is asked about the record.
      const asked = (await platform().entities.baseKindOf(ctx.org.id, ref.kind)) === ref.kind ? ref.id : undefined;
      const key = asked ? `${ref.kind}:${asked}` : ref.kind;
      let effects = effectsByKind.get(key);
      if (!effects) {
        effects = await platform().wires.effectsOf(ctx.org.id, "lists.item.checked", ref.kind, asked);
        effectsByKind.set(key, effects);
      }
      // A line put there to buy again restocks its record on its own (#6062):
      // said here like a wire's effect, once, and only where no wire already
      // restocks that kind (the source module skips it then, too).
      const own = meta.restocks === true && !effects.some(isRestock) ? [lineRestock(ref.kind)] : [];
      const all = [...effects, ...own];
      annotated.push({ ...it, on_check: all, will_date: await willDate(ctx.org.id, { kind: ref.kind, id: ref.id }, all, sessionUser(req)?.id ?? null) });
    }
    res.json({ ...list, items: annotated.map(it => ({ ...it, claimed_by_me: !!it.claimed_by && it.claimed_by === sessionUser(req)?.id })) });
  }),
);

const sameWords = (t: string) => t.trim().replace(/\s+/g, " ").toLowerCase();

// AI-REACH: crud
listsRouter.patch(
  "/lists/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const parsed = ListUpdate.safeParse(await customFieldsToMetadata(req, req.body, Object.keys(ListUpdate.shape), "lists:list"));
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const patch: Record<string, unknown> = { updated_at: new Date() };
    if (parsed.data.title !== undefined) patch.title = parsed.data.title;
    if (parsed.data.description !== undefined) patch.description = parsed.data.description;
    // The custom fields MERGE into the live row (#3625).
    if (parsed.data.metadata !== undefined) patch.metadata = platform().db.mergeJsonb("metadata", parsed.data.metadata as Record<string, unknown>) as never;
    // The row as it was: the log says what this edit changed (#4517).
    const before = await db.selectFrom("lists_lists").selectAll().where("id", "=", req.params.id!).executeTakeFirst();
    const row = await platform().activity.transaction(tenantContext(req).org.id, db, async (trx, log) => {
      const row = await trx.updateTable("lists_lists").set(patch).where("id", "=", req.params.id!).returningAll().executeTakeFirst();
      // The request as sent, on the record's history: the one place a value
      // a later write replaced can still be read back (#3625).
      if (row) await log({
        orgId: tenantContext(req).org.id,
        userId: sessionUser(req)?.id ?? null,
        action: "list_updated",
        ref: { module: "lists", entityType: "list", entityId: String(req.params.id) },
        diff: parsed.data as Record<string, unknown>,
        before,
      });
      return row;
    });
    if (!row) return void res.status(404).json({ error: { code: "not_found", message: "List not found." } });

    res.json(row);
  }),
);

// AI-REACH: crud
listsRouter.delete(
  "/lists/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      await trx.deleteFrom("lists_lists").where("id", "=", req.params.id!).execute();
      await log({
        orgId: ctx.org.id,
        userId: sessionUser(req)?.id ?? null,
        action: "list_deleted",
        ref: { module: "lists", entityType: "list", entityId: req.params.id! },
      });
    });
    // event-loss-ok: The list and claim are read from saved rows; buying and taking a purchase back have separate retained events, so this activity notice is optional.
    void platform().events.emit("lists.list.deleted", { orgId: ctx.org.id, listId: req.params.id });
    res.status(204).end();
  }),
);

// AI-ACTION: lists:clear-done
listsRouter.post(
  "/lists/:id/clear-done",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "lists:clear-done"))) return;
    const db = tenantDb(req);
    const rows = await db.selectFrom("lists_items").select("id").where("list_id", "=", req.params.id!).where("checked", "=", true).execute();
    let cleared = 0;
    for (const row of rows) {
      const r = await platform().deletedRecords.capture(tenantContext(req).org.id, "lists:item", row.id,
        () => db.deleteFrom("lists_items").where("id", "=", row.id).where("checked", "=", true).executeTakeFirst());
      cleared += Number(r.numDeletedRows ?? 0);
    }
    res.json({ cleared });
  }),
);

// ── items ───────────────────────────────────────────────────────────────────
const ItemCreate = z.object({
  list_id: z.string().uuid(),
  title: listText(300),
  note: optionalText(2000),
  qty: optionalText(64),
  metadata: z.record(z.unknown()).optional(),
});
const ItemUpdate = z.object({
  title: listText(300).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
  note: optionalText(2000),
  qty: optionalText(64),
  checked: z.boolean().optional(),
  /** How many were bought, stated with the check. The wires that restock the
   *  line's record and file its purchase take this over their fixed amount;
   *  the row shows that amount as the default and lets it be corrected. */
  quantity: optionalField(z.number().positive().max(100_000)),
  /** "I'm getting this" / "never mind". The claimer is always the caller — a
   *  claim is a statement about yourself, never an assignment handed to someone
   *  else, so there is no user id in the body to spoof. */
  claimed: z.boolean().optional(),
  metadata: z.record(z.unknown()).optional(),
});

// AI-REACH: crud
listsRouter.post(
  "/items",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const parsed = ItemCreate.safeParse(await customFieldsToMetadata(req, req.body, Object.keys(ItemCreate.shape), "lists:item"));
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    // the list must exist (and scopes to this tenant DB)
    const list = await db.selectFrom("lists_lists").select("id").where("id", "=", parsed.data.list_id).executeTakeFirst();
    if (!list) return void res.status(404).json({ error: { code: "not_found", message: "List not found." } });
    const row = await eventTransaction(tenantContext(req).org.id, db, async (trx, log) => {
      const row = await trx
        .insertInto("lists_items")
        .values({
          list_id: parsed.data.list_id,
          title: parsed.data.title,
          note: parsed.data.note ?? null,
          qty: parsed.data.qty ?? null,
          metadata: jsonb(parsed.data.metadata) as never,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await log({
        orgId: ctx.org.id,
        userId: sessionUser(req)?.id ?? null,
        action: "item_created",
        ref: { module: "lists", entityType: "item", entityId: row.id },
        diff: { name: row.title, list_id: row.list_id },
      });
      await keepEvent(trx, `lists:${row.id}`, "lists.item.added", { orgId: ctx.org.id, listId: row.list_id, itemId: row.id });
      return row;
    });
    res.status(201).json(row);
  }),
);

// The one item, at the address its kind declares (getEndpoint "/items/{id}").
// The declaration said it existed for as long as nothing read an item alone;
// the trial carry was the first thing that did, and met a 404.
listsRouter.get(
  "/items/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const row = await tenantDb(req).selectFrom("lists_items").selectAll().where("id", "=", req.params.id!).executeTakeFirst();
    if (!row) return void res.status(404).json({ error: { code: "not_found", message: "Item not found." } });
    res.json({ ...row, claimed_by_me: !!row.claimed_by && row.claimed_by === sessionUser(req)?.id });
  }),
);

// AI-REACH: crud
listsRouter.patch(
  "/items/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const parsed = ItemUpdate.safeParse(await customFieldsToMetadata(req, req.body, Object.keys(ItemUpdate.shape), "lists:item"));
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const patch: Record<string, unknown> = { updated_at: new Date() };
    // The row as it was: the log says what this edit changed (#4517), and the
    // amount the line already states is what a check-off must not rewrite.
    const before = await db.selectFrom("lists_items").selectAll().where("id", "=", req.params.id!).executeTakeFirst();
    if (!before) return void res.status(404).json({ error: { code: "not_found", message: "Item not found." } });
    const who = sessionUser(req);
    const changingClaim = parsed.data.claimed !== undefined && parsed.data.checked !== true;
    if (parsed.data.claimed === true && parsed.data.checked === true) {
      return void res.status(400).json({ error: { code: "invalid_body", message: "A bought item cannot also be claimed." } });
    }
    if (changingClaim && !who) return void res.status(403).json({ error: { code: "forbidden", message: "Sign in to claim an item." } });
    const own = parseLineAmount(parsed.data.qty ?? before.qty);
    if (parsed.data.title !== undefined) patch.title = parsed.data.title;
    if (parsed.data.note !== undefined) patch.note = parsed.data.note;
    if (parsed.data.qty !== undefined) patch.qty = parsed.data.qty;
    // The custom fields MERGE into the live row (#3625).
    // Who bought a line is on the line, so a second shopper who ticks what
    // someone else already bought is told, and the list shows the buyer (#8861).
    const buyer = who ? { id: who.id, name: who.display_name || who.email || null } : null;
    const keptBuyer = (before.metadata as { bought_by?: { id?: string; name?: string | null } } | null)?.bought_by;
    const metaPatch: Record<string, unknown> = { ...(parsed.data.metadata ?? {}) };
    if (parsed.data.checked === true && !before.checked) metaPatch.bought_by = buyer;
    if (parsed.data.checked === false) metaPatch.bought_by = null;
    if (Object.keys(metaPatch).length) patch.metadata = platform().db.mergeJsonb("metadata", metaPatch) as never;
    if (parsed.data.checked !== undefined) {
      patch.checked = parsed.data.checked;
      patch.checked_at = parsed.data.checked ? (before.checked ? before.checked_at : new Date()) : null;
      // The amount bought is the line's amount from now on, so a shared list
      // reads "×3" on every phone, not only the one that said so.
      // Said as the line wrote it: "1 kg" stays "1 kg" when the amount is the
      // one it already carries, and a corrected amount keeps the unit (#7867).
      if (parsed.data.checked && typeof parsed.data.quantity === "number" && parsed.data.quantity !== own?.value) {
        patch.qty = lineAmountText(parsed.data.quantity, own?.unit ?? null);
      }
      // Buying it settles the question of who was getting it. Leaving the claim
      // on a checked line would show "Sam is getting this" next to a line Sam
      // already got.
      if (parsed.data.checked) {
        patch.claimed_by = null;
        patch.claimed_by_name = null;
        patch.claimed_at = null;
      }
    }
    if (changingClaim) {
      patch.claimed_by = parsed.data.claimed ? (who?.id ?? null) : null;
      patch.claimed_by_name = parsed.data.claimed ? (who?.display_name || who?.email || null) : null;
      patch.claimed_at = parsed.data.claimed ? new Date() : null;
    }
    const eventRef = (({ ...((before.metadata as Record<string, unknown> | null) ?? {}), ...metaPatch }) as { source_ref?: { kind?: string; id?: string } }).source_ref;
    const eventRefBaseKind = eventRef?.kind && eventRef.id ? await platform().entities.baseKindOf(ctx.org.id, eventRef.kind) : null;
    const eventUnitKnown = own?.unit ? await platform().units.resolve(ctx.org.id, own.unit).catch(() => null) : null;
    const { row, claimNoop, unchanged } = await eventTransaction(ctx.org.id, db, async (trx, log) => {
      let update = trx.updateTable("lists_items").set(patch).where("id", "=", req.params.id!);
      if (changingClaim) {
        // The ownership check must see the row when it is written, not the earlier read.
        update = update.where("checked", "=", false);
        update = parsed.data.claimed
          ? update.where(eb => eb.or([eb("claimed_by", "is", null), eb("claimed_by", "=", who!.id)]))
          : update.where("claimed_by", "=", who!.id);
      }
      let row = await update.returningAll().executeTakeFirst();
      // Never mind on a line nobody holds is already what was asked: it answers
      // as done and changes nothing, so a stale screen or a retry is not an
      // error. Only another shopper's claim refuses (#8803).
      let claimNoop = false;
      if (!row && changingClaim && parsed.data.claimed === false) {
        const now = await trx.selectFrom("lists_items").selectAll().where("id", "=", req.params.id!).executeTakeFirst();
        if (now && !now.claimed_by) {
          claimNoop = true;
          const others = Object.keys(parsed.data).filter(k => k !== "claimed");
          row = others.length ? await trx.updateTable("lists_items").set(patch).where("id", "=", req.params.id!).returningAll().executeTakeFirst() : now;
          if (!others.length) return { row: now, claimNoop, unchanged: true };
        }
      }
      if (row) await log({
        orgId: tenantContext(req).org.id,
        userId: sessionUser(req)?.id ?? null,
        action: "list_item_updated",
        ref: { module: "lists", entityType: "item", entityId: String(req.params.id) },
        diff: parsed.data as Record<string, unknown>,
        before,
      });
      if (row) {
      if (parsed.data.checked !== undefined) {
        // If this line was seeded from another entity (carries a source_ref) and
        // is being CHECKED (bought), surface that entity's id under the wire
        // engine's <kindSuffix>Id convention — for WHATEVER kind seeded it, via
        // the shared sourceIdKey() helper, no per-kind branch. A food-cluster wire
        // (source_kind inventory:part) reads `partId` and restocks; a future
        // source kind works the same with zero changes here. On uncheck — or a
        // line with no source_ref — the key is absent and the wire engine resolves
        // no source entity and fires nothing (a clean no-op).
        const meta = (row.metadata as { source_ref?: { kind?: string; id?: string }; restocks?: boolean } | null) ?? {};
        const ref = meta.source_ref;
        // Through the BASE kind for the same reason the wire engine reads it that
        // way: a line seeded from an INSTANCE record carries `supplies:item`,
        // which would publish `itemId` while the listening wire reads `partId`.
        // Both ends have to agree on the module's key, not the instance's.
        const sourceKey =
          parsed.data.checked && eventRefBaseKind && ref?.id ? sourceIdKey(eventRefBaseKind) : undefined;
        // Awaited: the wires on this event MOVE stock (adjust-stock, the
        // cadence purchase), and the client re-reads that stock the moment this
        // route answers (the row's inventory badge, the Groceries page). A
        // fire-and-forget emit let the answer beat the restock, the same shape
        // as the digifab cancel race (#2826). the saved event is retried if delivery fails.
        // A tick that states no amount (the assistant, the API) buys what the
        // line says, as the phone's tick does (#8860).
        const statedAmount = parsed.data.quantity ?? own?.value;
        await keepEvent(trx, `lists:${row.id}`, "lists.item.checked", {
          orgId: ctx.org.id,
          listId: row.list_id,
          itemId: row.id,
          checked: parsed.data.checked,
          ...(sourceKey ? { [sourceKey]: ref!.id, sourceRef: ref } : {}),
          // `quantity`: how many the person said they got. An action whose
          // amount is a wire's fixed arg (adjust-stock's delta, record-event's
          // qty_delta) takes a stated quantity over it; see those handlers.
          ...(parsed.data.checked && statedAmount !== undefined ? { quantity: statedAmount } : {}),
          // The unit it was written in, when the workspace knows it, so 1 kg
          // lands on a pantry item kept in g as 1000; a word it does not know
          // ("boxes") is a count and goes without (#7867).
          ...(parsed.data.checked && statedAmount !== undefined && own?.unit && eventUnitKnown ? { unit: own.unit } : {}),
          // Whatever a tick does to the record it counts once per line: a
          // mis-tap and a second tick is still one purchase (the wires' adjust
          // and record steps read these to refuse the repeat).
          ...(sourceKey ? { once: true, reversible: true, sourceKind: "lists:item", sourceId: row.id } : {}),
          // The line was put there to buy again: the record's own module adds
          // it back to stock (#6062), and who checked it is who restocked.
          ...(sourceKey && meta.restocks === true ? { restocks: true, actorId: sessionUser(req)?.id ?? null } : {}),
        });
      }
      if (parsed.data.checked === false && before?.checked) {
        // Taking a tick back says the line was not bought after all: the record
        // it restocked and the purchase it filed go back with it. A separate
        // event, because a wire hung on "checked" must never fire on an untick.
        const ref = ((row.metadata as { source_ref?: { kind?: string; id?: string } } | null) ?? {}).source_ref;
        if (eventRefBaseKind && ref?.id) {
          await keepEvent(trx, `lists:${row.id}`, "lists.item.unchecked", {
            orgId: ctx.org.id,
            listId: row.list_id,
            itemId: row.id,
            [sourceIdKey(eventRefBaseKind)]: ref.id,
            sourceRef: ref,
            actorId: sessionUser(req)?.id ?? null,
          });
        }
      }
      // A correction that makes the line a different thing: whatever record the
      // old words pointed at is no longer what is being bought (#7866). Said to
      // the modules that own those records; an unticked line only, a ticked one
      // is the record of what was bought.
      if (parsed.data.title !== undefined && before && !before.checked && !row.checked && sameWords(before.title) !== sameWords(row.title)) {
        const sourceRef = ((row.metadata as { source_ref?: { kind?: string; id?: string } } | null) ?? {}).source_ref;
        await keepEvent(trx, `lists:${row.id}`, "lists.item.renamed", { orgId: ctx.org.id, listId: row.list_id, itemId: row.id, from: before.title, to: row.title, ...(sourceRef?.id ? { sourceRef } : {}) });
      }
      }
      return { row, claimNoop, unchanged: false };
    });
    if (unchanged && row) return void res.json({ ...row, claimed_by_me: false });
    if (!row) {
      if (changingClaim) return void res.status(409).json({ error: { code: "claim_conflict", message: "This item's claim has changed. Refresh the list before trying again." } });
      return void res.status(404).json({ error: { code: "not_found", message: "Item not found." } });
    }
    if (parsed.data.claimed !== undefined && !claimNoop) {
      // event-loss-ok: The list and claim are read from saved rows; buying and taking a purchase back have separate retained events, so this activity notice is optional.
      void platform().events.emit("lists.item.claimed", {
        orgId: ctx.org.id,
        listId: row.list_id,
        itemId: row.id,
        claimed: parsed.data.claimed,
        claimedBy: row.claimed_by,
        claimedByName: row.claimed_by_name,
      });
    }
    // The request as sent, on the record's history: the one place a value
    // a later write replaced can still be read back (#3625).

    const alreadyBoughtBy = parsed.data.checked === true && before.checked && keptBuyer?.id && keptBuyer.id !== who?.id ? (keptBuyer.name ?? "someone") : undefined;
    res.json({ ...row, claimed_by_me: !!row.claimed_by && row.claimed_by === sessionUser(req)?.id, ...(alreadyBoughtBy ? { already_bought_by: alreadyBoughtBy } : {}) });
  }),
);

// AI-REACH: crud
listsRouter.delete(
  "/items/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const row = await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      const row = await trx.deleteFrom("lists_items").where("id", "=", req.params.id!).returning(["id", "list_id"]).executeTakeFirst();
      if (row) {
        await log({
          orgId: ctx.org.id,
          userId: sessionUser(req)?.id ?? null,
          action: "item_deleted",
          ref: { module: "lists", entityType: "item", entityId: row.id },
        });
      }
      return row;
    });
    if (row) {
      // event-loss-ok: The list and claim are read from saved rows; buying and taking a purchase back have separate retained events, so this activity notice is optional.
      void platform().events.emit("lists.item.removed", { orgId: ctx.org.id, listId: row.list_id, itemId: row.id });
    }
    res.status(204).end();
  }),
);
