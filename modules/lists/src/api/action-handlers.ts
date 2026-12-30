import { eventTransaction, keepEvent } from "@cobblr/platform-contract/event-outbox";
// lists action handlers. `lists:add-item` is the wire target that
// lets ANY event auto-append to a list — the integration that makes
// "inventory.stock.low → shopping list" (and expiry → shopping list) work.
//
// The handler resolves WHICH list to add to and WHAT to add from the wire's
// args + the triggering event payload, and DEDUPES by title within the list so
// repeated low-stock events don't pile up duplicates. It resolves the source
// entity's title via platform().entities.lookup() so the wire doesn't need to
// hard-code the item name.

import { sql, type Kysely } from "kysely";
import { platform, requireActionEntity, type WireEffect } from "@cobblr/platform-contract";
import type { ListsDB } from "../db.js";

let registered = false;

interface AddItemArgs {
  /** Target list — by id (preferred) or by exact title (created if missing). */
  listId?: string;
  listTitle?: string;
  /** Explicit item title; else derived from the source entity. */
  title?: string;
  qty?: string;
  note?: string;
  /** Checking the line off adds it back to the source record's stock: the
   *  person put it on the list to buy it again ("Add to list" on a part
   *  running low). Kept on the line, so the gesture that asked is the consent
   *  (#6062), never a workspace-wide switch. */
  restocks?: boolean;
}

function shoppingDestination(effects: WireEffect[], line: { list_id: string; title: string }): boolean {
  return effects.some((effect) => effect.action_id === "lists:add-item" &&
    (effect.args?.listId ? effect.args.listId === line.list_id :
      String(effect.args?.listTitle ?? "Shopping list").trim().toLowerCase() === line.title.trim().toLowerCase()));
}

export function registerListActionHandlers(): void {
  registerUndos();
  if (registered) return;
  registered = true;

  platform().actions.registerHandler("lists.add-item", async (ctx) => {
    const args = (ctx.args as AddItemArgs | null) ?? {};
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<ListsDB>;

    // 1. Resolve the title — explicit arg, else the source entity's title.
    let title = args.title?.trim();
    if (!title && ctx.entity) {
      const resolved = await platform().entities.lookup(ctx.orgId, ctx.entity.kind, ctx.entity.id).catch(() => null);
      title = resolved?.title?.trim();
    }
    if (!title) {
      // A wire whose event named nothing skips, as it always has; a person
      // or the assistant asking with nothing to add is told so in words.
      const pressed = !ctx.event?.trigger_type || ctx.event.trigger_type === "user-invoked";
      return pressed ? { ok: false, error: "what should go on the list? say the item" } : { ok: true, skipped: "no title to add" };
    }

    // 2. Resolve the target list — id, or by title (create-on-miss so a fresh
    //    workspace's first low-stock event still has somewhere to go).
    let listId = args.listId;
    // A person adding a record without naming a list ("Add to list" on a part
    // running low): the list it last went on, or the question of which. A
    // wire still makes "Shopping list" on a miss, as it always has; a person
    // is never handed a list they did not choose.
    const pressed = !ctx.event?.trigger_type || ctx.event.trigger_type === "user-invoked";
    if (!listId && !args.listTitle && pressed && ctx.entity) {
      const last = await db
        .selectFrom("lists_source_last_list as s")
        .innerJoin("lists_lists as l", "l.id", "s.list_id")
        .select("s.list_id")
        .where("s.source_kind", "=", ctx.entity.kind)
        .where("s.source_id", "=", ctx.entity.id)
        .executeTakeFirst();
      if (!last) {
        const lists = await db.selectFrom("lists_lists").select(["id", "title"]).orderBy("updated_at", "desc").limit(50).execute();
        return { ok: false, needs_list: true, lists, error: `which list should "${title}" go on?` };
      }
      listId = last.list_id;
    }
    const itemTitle = title;
    const outcome = await eventTransaction(ctx.orgId, db, async (trx, log) => {
      let selectedListId = listId;
      if (!selectedListId) {
        const wantTitle = (args.listTitle ?? "Shopping list").trim();
        const existing = await trx
          .selectFrom("lists_lists")
          .select("id")
          .where(sql<boolean>`lower(title) = lower(${wantTitle})`)
          .executeTakeFirst();
        selectedListId = existing?.id ?? (await trx.insertInto("lists_lists").values({ title: wantTitle }).returning("id").executeTakeFirstOrThrow()).id;
      }

      // 3. Dedupe: skip if an OPEN item with the same title already exists.
      const dup = await trx
        .selectFrom("lists_items")
        .select("id")
        .where("list_id", "=", selectedListId)
        .where("checked", "=", false)
        .where(sql<boolean>`lower(title) = lower(${itemTitle})`)
        .executeTakeFirst();
      // The list by its name, for the sentence the person reads after Do it.
      const listName = (await trx.selectFrom("lists_lists").select("title").where("id", "=", selectedListId).executeTakeFirst())?.title ?? "the list";
      // Nothing changed, so it DECLINED (action-result.ts), with the reason in
      // the person's words: the card says milk is already there, not "Done".
      if (dup) return { ok: false, skipped: true, error: `"${itemTitle}" is already on ${listName}`, itemId: dup.id };

      // Carry a back-pointer to the entity that spawned this line (the
      // inventory part that ran low / is expiring). Generic — `source_ref` can
      // point at any kind — so lists never learns what inventory is. It's
      // what lets checking the item off close the loop back to stock (see the
      // food-cluster `item.checked → inventory:adjust-stock` wire).
      // `auto`: a wire put it here, so the wire's reason can lapse (the count is
      // back above its minimum) and take it off again; a line a person added
      // stays until a person removes it.
      const metadata =
        ctx.entity
          ? {
              source_ref: { kind: ctx.entity.kind, id: ctx.entity.id },
              ...(args.restocks === true ? { restocks: true } : {}),
              ...(ctx.event?.trigger_type && ctx.event.trigger_type !== "user-invoked" ? { auto: true } : {}),
            }
          : {};
      const row = await trx
        .insertInto("lists_items")
        .values({ list_id: selectedListId, title: itemTitle, qty: args.qty ?? null, note: args.note ?? null, metadata: sql`${JSON.stringify(metadata)}::jsonb` as never })
        .returning(["id", "list_id", "title"])
        .executeTakeFirstOrThrow();
      if (ctx.entity) {
        await trx
          .insertInto("lists_source_last_list")
          .values({ source_kind: ctx.entity.kind, source_id: ctx.entity.id, list_id: selectedListId })
          .onConflict((oc) => oc.columns(["source_kind", "source_id"]).doUpdateSet({ list_id: selectedListId!, updated_at: new Date() }))
          .execute();
      }
      await log({
        orgId: ctx.orgId,
        userId: ctx.userId ?? null,
        action: "item_created",
        ref: { module: "lists", entityType: "item", entityId: row.id },
        diff: { name: row.title, list_id: row.list_id },
      });
      await keepEvent(trx, `lists:${row.id}`, "lists.item.added", { orgId: ctx.orgId, listId: row.list_id, itemId: row.id, viaWire: Boolean(ctx.event?.trigger_type && ctx.event.trigger_type !== "user-invoked") });
      return { ok: true, added: true, itemId: row.id, listId: selectedListId, summary: `"${row.title}" added to ${listName}` };
    });
    return outcome;
  });

  // A module takes back a line it added (a pattern's shortfall that is no
  // longer short). Unticked only: a ticked line is somebody's record of buying it.
  platform().actions.registerHandler("lists.withdraw-item", async (ctx) => {
    const id = typeof (ctx.args as { item_id?: unknown } | null)?.item_id === "string" ? String((ctx.args as { item_id: string }).item_id) : "";
    if (!id) return { ok: false, error: "say which item" };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<ListsDB>;
    const res = await platform().deletedRecords.capture(ctx.orgId, "lists:item", id, () => db.deleteFrom("lists_items").where("id", "=", id).where("checked", "=", false).executeTakeFirst());
    const removed = Number(res.numDeletedRows ?? 0n);
    if (!removed && await db.selectFrom("lists_items").select("id").where("id", "=", id).executeTakeFirst()) {
      return { ok: false, error: "A bought item stays on the list." };
    }
    return { ok: true, removed };
  });

  // A typed line that names a record is pointed at it by that record's module.
  // Only a line with nothing behind it and not yet ticked: a line made from a
  // record, or one somebody already bought, is not rewritten.
  platform().actions.registerHandler("lists.link-item", async (ctx) => {
    const a = (ctx.args as { item_id?: unknown; kind?: unknown; id?: unknown; relink?: unknown; unlink?: unknown } | null) ?? {};
    const itemId = typeof a.item_id === "string" ? a.item_id : "";
    const kind = typeof a.kind === "string" ? a.kind : "";
    const id = typeof a.id === "string" ? a.id : "";
    const unlink = a.unlink === true;
    if (!itemId || (!unlink && (!kind || !id))) return { ok: false, error: "say which line and which record" };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<ListsDB>;
    if (!unlink && a.relink !== true) {
      const line = await db.selectFrom("lists_items as i")
        .innerJoin("lists_lists as l", "l.id", "i.list_id")
        .select(["i.list_id", "l.title"])
        .where("i.id", "=", itemId).executeTakeFirst();
      if (!line) return { ok: true, linked: 0 };
      // Choosing automatic shopping is consent for title matching on that
      // list. Words on another checklist never ask to buy a second object.
      const incoming = await platform().wires.effectsOf(ctx.orgId, "inventory.stock.low", kind, id);
      const chosen = shoppingDestination(incoming, line);
      if (!chosen) return { ok: true, linked: 0 };
    }
    // A line corrected into another thing (#7866) is pointed at the record its
    // new words name, or at none: the old record is not what is being bought.
    const patch = JSON.stringify({ source_ref: { kind, id }, restocks: true });
    const metadata = unlink
      ? sql`(coalesce(metadata, '{}'::jsonb) - 'source_ref' - 'restocks')`
      : sql`coalesce(metadata, '{}'::jsonb) || ${patch}::jsonb`;
    let q = db
      .updateTable("lists_items")
      .set({ metadata: metadata as never, updated_at: new Date() })
      .where("id", "=", itemId)
      .where("checked", "=", false);
    if (!unlink && a.relink !== true) q = q.where(sql<boolean>`coalesce(metadata->'source_ref'->>'id', '') = ''`);
    const res = await q.executeTakeFirst();
    return { ok: true, linked: Number(res.numUpdatedRows ?? 0n) };
  });

  // Clearing the ticked items had no door: add-item was the module's only
  // action, so the assistant could fill a list and never tidy it.
  platform().actions.registerHandler("lists.clear-done", async (ctx) => {
    const entity = requireActionEntity(ctx);
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<ListsDB>;
    const rows = await db.selectFrom("lists_items").select("id").where("list_id", "=", entity.id).where("checked", "=", true).execute();
    let removed = 0;
    for (const row of rows) {
      const res = await platform().deletedRecords.capture(ctx.orgId, "lists:item", row.id,
        () => db.deleteFrom("lists_items").where("id", "=", row.id).where("checked", "=", true).executeTakeFirst());
      removed += Number(res.numDeletedRows ?? 0n);
    }
    return {
      ok: true,
      result: {
        removed,
        note: removed ? `Cleared ${removed} done item(s).` : "Nothing was ticked off.",
      },
    };
  });
}

function registerUndos(): void {
  platform().actions.registerUndo("lists.add-item", (result) => {
    const r = result as { ok?: unknown; added?: unknown; itemId?: unknown } | null;
    if (r?.ok !== true || !r.added || typeof r.itemId !== "string") return null;
    return { tool: "delete", entity_kind: "lists:item", entity_id: r.itemId };
  });
}
