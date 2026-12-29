import { deliverKeptEvents } from "@cobblr/platform-contract/event-outbox";
import { explainRepair } from "@cobblr/platform-contract/heal-pass";
import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import { serializeSpoolWrite } from "../spoolman-write-queue.js";
import { sameSpoolLink } from "../spoolman-link.js";
import { assertSafeUrl, spoolmanRequest } from "./spoolman-client.js";
import { authorityOf, autoReadOn, noteRead, noteUnread, readingOf, readRecently } from "./spoolman-state.js";
import { countedByHandSince } from "./stock-ledger.js";
import { keepCorrection, weightRead } from "./spoolman-weight.js";
export { assertSafeUrl };
import { Router } from "express";
import { z } from "zod";
import { sql, type Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { tenantContext, tenantDb } from "../db.js";
import type { InventoryDB } from "../db.js";
import { asyncHandler, badBody, requireRole } from "./util.js";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { optionalField, optionalText } from "@cobblr/platform-contract/optional-fields";
import { webLink } from "@cobblr/platform-contract/web-link";
import { whyNoAnswer } from "@cobblr/platform-contract/address-reach";

export const spoolmanRouter = Router({ mergeParams: true });

export const SPOOLMAN_TYPE = "spoolman";
const store = () => platform().devices.connections();

interface SpoolmanSpool {
  id: number;
  archived?: boolean;
  remaining_weight?: number;
  location?: string;
  filament?: {
    name?: string;
    vendor?: { name?: string };
    material?: string;
    density?: number;
    diameter?: number;
    spool_weight?: number;
    weight?: number; // full filament weight (capacity), grams
    color_hex?: string;
  };
}

export async function fetchSpools(orgId: string, baseUrl: string, apiKey: string | null): Promise<SpoolmanSpool[]> {
  const res = await spoolmanRequest(orgId, { base_url: baseUrl, apiKey }, "/spool");
  if (!res.ok) throw new Error(`Spoolman responded ${res.status}`);
  const body = JSON.parse(res.text) as SpoolmanSpool[];
  if (!Array.isArray(body)) throw new Error("Spoolman's answer is not a list");
  return body;
}

/** Why this Spoolman cannot be connected, or null when it answered. */
export async function spoolmanRefusal(orgId: string, baseUrl: string, apiKey: string | null): Promise<string | null> {
  try {
    await fetchSpools(orgId, baseUrl, apiKey);
    return null;
  } catch (err) {
    const status = /^Spoolman responded (\d{3})$/.exec((err as Error).message)?.[1];
    if (status === "401" || status === "403") return "Spoolman answered, but refused the API key. Check the key, or leave it empty if yours has none.";
    if (status || err instanceof SyntaxError) return `Something answered at ${baseUrl.trim()}, but not a Spoolman${status ? ` (status ${status})` : ""}. Check the port: Spoolman's own is usually 7912.`;
    return whyNoAnswer(baseUrl, err, "Spoolman");
  }
}

// ── connection CRUD (type-scoped to spoolman) ──
spoolmanRouter.get(
  "/connections",
  asyncHandler(async (req, res) => {
    const all = await store().list(tenantContext(req).org.id);
    res.json({
      items: all.filter((c) => c.type === SPOOLMAN_TYPE).map((c) => ({
        ...c,
        authority: authorityOf(c),
        auto_read: autoReadOn(c),
        reading: readingOf(c),
      })),
      // Decided by this deployment's egress policy, never by the address: under
      // "strict" (hosted) a server on the person's own network is out of reach,
      // and the connect form says so before anything is typed.
      own_network: platform().ai.getEndpointPolicy() !== "strict",
    });
  }),
);

const ConnCreate = z.object({
  label: z.string().min(1).max(120),
  base_url: webLink().max(500),
  api_key: optionalText(500),
  instance: optionalText(120),
  authority: optionalField(z.enum(["spoolman", "cobblr"])),
});
// AI-REACH: exempt — takes a Spoolman's address and API key; the assistant
// never handles a secret
spoolmanRouter.post(
  "/connections",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const p = ConnCreate.safeParse(req.body);
    if (!p.success) return void badBody(res, p.error);
    // "Connected" is said once it has answered: an address nobody could reach
    // was saved and called connected, and the first sync then failed (#10077).
    const orgId = tenantContext(req).org.id;
    const refused = await spoolmanRefusal(orgId, p.data.base_url, p.data.api_key ?? null);
    if (refused) return void res.status(422).json({ error: { code: "spoolman_not_connected", message: refused } });
    const row = await store().create(orgId, {
      type: SPOOLMAN_TYPE,
      label: p.data.label,
      base_url: p.data.base_url,
      creds: p.data.api_key ? { apiKey: p.data.api_key } : {},
      config: {
        connected_by: platform().accounts.currentUserId(),
        ...(p.data.instance ? { instance: p.data.instance } : {}),
        ...(p.data.authority ? { authority: p.data.authority } : {}),
      },
    });
    res.status(201).json(row);
  }),
);
/** Turn a connection's automatic reading on or off; answers what it was. */
export async function setAutoRead(orgId: string, connectionId: string, on: boolean): Promise<{ was: boolean; label: string } | null> {
  const conn = await store().get(orgId, connectionId);
  if (!conn || conn.type !== SPOOLMAN_TYPE) return null;
  await store().update(orgId, conn.id, { config: { ...conn.config, auto_read: on } });
  return { was: autoReadOn(conn), label: conn.label };
}

const ConnPatch = z.object({ auto_read: z.boolean() });
// AI-ACTION: inventory:set-connected-stock-auto-read
spoolmanRouter.patch(
  "/connections/:id",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "inventory:set-connected-stock-auto-read"))) return;
    const p = ConnPatch.safeParse(req.body);
    if (!p.success) return void badBody(res, p.error);
    const out = await setAutoRead(tenantContext(req).org.id, req.params.id!, p.data.auto_read);
    if (!out) return void res.status(404).json({ error: { code: "not_found", message: "no such Spoolman connection" } });
    res.json({ ok: true, auto_read: p.data.auto_read });
  }),
);

// AI-REACH: exempt — deletes a Spoolman connection and its stored key for
// good; no undo can bring a secret back
spoolmanRouter.delete(
  "/connections/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    await store().remove(tenantContext(req).org.id, req.params.id!);
    res.status(204).end();
  }),
);

// ── sync: pull Spoolman spools → upsert parts (qty = remaining) ──
const SyncBody = z.object({ connection_id: z.string().uuid(), instance: z.string().max(120).optional(), authority: z.enum(["spoolman", "cobblr"]).optional() });
/** Pull a Spoolman's spools into stock: the route's sync and inventory:pull-connected-stock. */
export async function syncSpoolman(
  db: Kysely<InventoryDB>,
  orgId: string,
  connectionId: string,
  opts: SyncOptions,
): Promise<SyncResult> {
  // One read of a connection at a time: Sync and the automatic pass at the same
  // moment would otherwise write the older answer over the newer.
  let out!: SyncResult;
  await serializeSpoolWrite(`read:${orgId}:${connectionId}`, async () => { out = await readSpoolman(db, orgId, connectionId, opts); });
  return out;
}

/** Where the automatic read puts a new spool nobody named a list for: the
 *  Filament list if the workspace has one, else plain Inventory. A list that
 *  is not there would hold spools nobody can open. */
async function spoolList(orgId: string): Promise<string> {
  const lists = await platform().instances.list(orgId);
  return lists.some((l) => l.instance_name === "filament") ? "filament" : "inventory";
}

type SyncOptions = {
  instance?: string;
  authority?: "spoolman" | "cobblr";
  /** The pass's own read: it never writes back to Spoolman, and never touches
   *  a spool Cobblr counts. */
  automatic?: boolean;
  now?: Date;
};
type SyncResult = { status: 200; synced: number; created: number; updated: number } | { status: 404 | 502; code: string; message: string };

async function readSpoolman(db: Kysely<InventoryDB>, orgId: string, connectionId: string, opts: SyncOptions): Promise<SyncResult> {
    const now = opts.now ?? new Date();
    const conn = await store().getInternal(orgId, connectionId);
    if (!conn || conn.type !== SPOOLMAN_TYPE) return { status: 404, code: "not_found", message: "no such Spoolman connection" } as const;
    let apiKey: string | null = null;
    if (conn.credentials_enc) {
      const creds = await platform().integrations.decryptCredentials(orgId, conn.credentials_enc);
      apiKey = (creds.apiKey as string | undefined) ?? null;
    }

    const saved = await store().get(orgId, conn.id);
    if (!saved) return { status: 404, code: "not_found", message: "no such Spoolman connection" } as const;

    let spools: SpoolmanSpool[];
    try {
      spools = await fetchSpools(orgId, conn.base_url, apiKey);
    } catch (err) {
      await noteUnread(orgId, saved, err, now).catch((e) => console.error("[inventory] could not record the failed Spoolman read:", (e as Error).message));
      return { status: 502, code: "spoolman_unreachable", message: (err as Error).message } as const;
    }

    const authority = opts.authority ?? authorityOf(saved);
    const onlyConnection = (await store().list(orgId)).filter((c) => c.type === SPOOLMAN_TYPE).length === 1;
    // Sync with no list named keeps the old default. The automatic read goes to
    // the list the connection was made or last synced from, else the one its
    // spools are already on.
    const linkedTo = opts.instance || !opts.automatic ? undefined : (await db.selectFrom("inventory_parts").select("instance")
      .where(sql`metadata->>'spoolman_connection_id'`, "=", conn.id).limit(1).executeTakeFirst())?.instance;
    const remembered = typeof saved.config.instance === "string" ? saved.config.instance : undefined;
    const instance = opts.instance || (opts.automatic ? remembered ?? linkedTo ?? await spoolList(orgId) : "inventory");
    const fresh = readRecently(saved, now);
    // Unknown after a failed read: then any hand count is kept.
    const lastSynced = saved.last_sync_status === "ok" && saved.last_sync_at ? new Date(saved.last_sync_at) : null;
    let created = 0;
    let updated = 0;
    for (const sp of spools) {
      if (sp.archived) continue;
      const name =
        [sp.filament?.vendor?.name, sp.filament?.name].filter(Boolean).join(" ").trim() || `Spool ${sp.id}`;
      const weighed = typeof sp.remaining_weight === "number";
      const remaining = weighed ? Math.round(sp.remaining_weight! * 1000) / 1000 : 0;
      const meta: Record<string, unknown> = {
        spoolman_id: String(sp.id),
        spoolman_connection_id: conn.id,
        spoolman_mode: authority,
        tracked_by: authority === "spoolman" ? SPOOLMAN_TYPE : null,
        spoolman_location: sp.location ?? null,
      };
      if (typeof sp.filament?.weight === "number") { meta.capacity = sp.filament.weight; meta.initial_g = sp.filament.weight; }
      if (typeof sp.filament?.density === "number") meta.density = sp.filament.density;
      if (typeof sp.filament?.diameter === "number") meta.diameter = `${sp.filament.diameter} mm`;
      if (typeof sp.filament?.spool_weight === "number") meta.empty_spool_g = sp.filament.spool_weight;
      if (sp.filament?.color_hex) meta.color = `#${sp.filament.color_hex.replace(/^#/, "")}`;
      if (sp.filament?.material) meta.material = sp.filament.material;

      const candidates = await db
        .selectFrom("inventory_parts")
        .select(["id", "metadata", "qty", "unit", "name", "min_qty"])
        .where(sql`metadata->>'spoolman_id'`, "=", String(sp.id))
        .execute();
      const legacy = candidates.filter((r) => !r.metadata.spoolman_connection_id);
      const existing = candidates.find((r) => sameSpoolLink(r.metadata, conn.id, sp.id))
        ?? (onlyConnection && legacy.length === 1 ? legacy[0] : undefined);

      // What Spoolman last said, to tell a hand correction from a stale count.
      const pulls = !existing || authority === "spoolman" || (existing.metadata.spoolman_mode !== "cobblr" && existing.metadata.tracked_by === "spoolman");
      if (!pulls) meta.spoolman_g = null;
      else if (weighed) meta.spoolman_g = remaining;

      if (existing) {
        if (opts.automatic && authority === "spoolman" && existing.metadata.spoolman_mode === "cobblr") continue;
        if (authority === "cobblr" && existing.metadata.tracked_by === "firmware") meta.tracked_by = "firmware";
        const pulling = pulls;
        // A spool Spoolman gives no weight for keeps the one it has.
        let before: number | null = null;
        if (pulling && weighed) {
          before = existing.unit === "g" ? Number(existing.qty) : await platform().units.convert(orgId, Number(existing.qty), existing.unit, "g");
        }
        // No baseline yet: the first automatic read of a spool from before it. A
        // hand count newer than the last Sync stays; the rest is catching up.
        const first = !!opts.automatic && typeof existing.metadata.spoolman_g !== "number";
        const hand = first && before != null && await countedByHandSince(db, existing.id, lastSynced);
        const after = !opts.automatic || before == null ? remaining
          : hand ? before
          : keepCorrection({ cobblr: before, spoolman: remaining, last: existing.metadata.spoolman_g, fresh });
        const moved = pulling && weighed && (existing.unit !== "g" || Number(existing.qty) !== after);
        const described = existing.name !== name
          || Object.entries(meta).some(([k, v]) => JSON.stringify(existing.metadata[k] ?? null) !== JSON.stringify(v ?? null));
        // Read every minute: only a spool that differs is written.
        if (moved || described) {
          const wrote = await db.transaction().execute(async trx => {
          let q = trx
            .updateTable("inventory_parts")
            .set({
              name,
              ...(moved ? { qty: String(after), unit: "g" } : {}),
              // Overlay just the Spoolman-synced keys, DB-side — a part's metadata
              // is multi-writer, and a snapshot rewrite dropped the rest on each sync.
              metadata: sql`coalesce(metadata, '{}'::jsonb) || ${JSON.stringify(meta)}::jsonb` as never,
              updated_at: new Date(),
            })
            .where("id", "=", existing.id);
          // Another process wrote this count first: it records the change.
          if (moved) q = q.where("qty", "=", existing.qty);
          const wrote = await q.returning("id").executeTakeFirst();
            if (wrote && moved && before != null) {
              await weightRead(trx, orgId, {
                partId: existing.id, connectionId: conn.id, before, after,
                minQty: existing.min_qty == null ? null : Number(existing.min_qty),
                run: (existing.metadata.spoolman_run as { from: number; at: string } | undefined) ?? null,
                // Catching up after an update is not use, and says nothing about running low.
                adopted: first || existing.metadata.spoolman_mode !== "spoolman",
                now,
              });
            }
            return wrote;
          });
          await deliverKeptEvents(orgId, db, [`inventory:${existing.id}`]);
          if (wrote) {
            if (opts.automatic) await explainRepair(orgId, "inventory:part", existing.id,
              pulling ? "The connected stock service is authoritative for this spool; accepted its correction while preserving newer hand counts." : "The connected stock service supplied descriptive fields; Cobblr kept authority over the count.",
              { name: existing.name, qty: existing.qty }, { name, qty: moved ? String(after) : existing.qty });
            updated++;

          }
        }
        if (authority === "cobblr" && !opts.automatic) await publishSpool(orgId, db, existing.id);
      } else {
        const inserted = await db
          .insertInto("inventory_parts")
          .values({
            instance,
            name,
            qty: String(remaining),
            unit: "g",
            metadata: sql`${JSON.stringify(meta)}::jsonb` as never,
          })
          // Two syncs at once both found no part for this spool: it is made once
          // (the spoolman link is unique), and the second skips it.
          .onConflict((oc) => oc.doNothing())
          .returning("id").executeTakeFirst();
        if (inserted) {
          await explainRepair(orgId, "inventory:part", inserted.id, "The connected stock service reported a spool not recorded here, so its record was imported.", null, { qty: String(remaining), unit: "g" });
          created++;
        }
      }
    }
    if (!opts.automatic) {
      const config: Record<string, unknown> = { ...saved.config, authority, ...(opts.instance ? { instance: opts.instance } : {}) };
      // A connection made before the connector was kept: the first person to sync it.
      const person = platform().accounts.currentUserId();
      if (!config.connected_by && person) config.connected_by = person;
      await store().update(orgId, conn.id, { config });
    }
    await noteRead(orgId, saved, spools.length, now).catch((e) => console.error("[inventory] could not record the Spoolman read:", (e as Error).message));
    return { status: 200, synced: spools.length, created, updated };
}

// AI-ACTION: inventory:pull-connected-stock
spoolmanRouter.post(
  "/sync",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "inventory:pull-connected-stock"))) return;
    const parsed = SyncBody.safeParse(req.body);
    if (!parsed.success) return void badBody(res, parsed.error);
    const out = await syncSpoolman(tenantDb(req) as Kysely<InventoryDB>, tenantContext(req).org.id, parsed.data.connection_id, parsed.data);
    if (out.status !== 200) return void res.status(out.status).json({ error: { code: out.code, message: out.message } });
    res.json({ ok: true, synced: out.synced, created: out.created, updated: out.updated });
  }),
);


export async function publishSpool(orgId: string, db: Kysely<InventoryDB>, id: string): Promise<void> {
  return serializeSpoolWrite(`${orgId}:${id}`, () => publishLatestSpool(orgId, db, id));
}

async function publishLatestSpool(orgId: string, db: Kysely<InventoryDB>, id: string): Promise<void> {
  const row = await db.selectFrom("inventory_parts").select(["id", "qty", "unit", "metadata"]).where("id", "=", id).executeTakeFirst();
  const md = row?.metadata;
  if (!row || md?.spoolman_mode !== "cobblr" || typeof md.spoolman_connection_id !== "string") return;
  const publicConnection = await store().get(orgId, md.spoolman_connection_id);
  if (!publicConnection?.enabled || publicConnection.type !== SPOOLMAN_TYPE) return;
  const conn = await store().getInternal(orgId, md.spoolman_connection_id);
  if (!conn || conn.type !== SPOOLMAN_TYPE) return;
  const creds = conn.credentials_enc ? await platform().integrations.decryptCredentials(orgId, conn.credentials_enc) : {};
  const remaining = await platform().units.convert(orgId, Number(row.qty), row.unit, "g");
  if (remaining == null) throw new Error("The linked spool must be kept in a weight unit.");
  if (!/^\d+$/.test(String(md.spoolman_id))) throw new Error("The linked spool has no valid Spoolman id.");
  const paths = await platform().placement.pathsOf({ orgId, containees: [{ kind: "inventory:part", id }] });
  const location = (paths.get(`inventory:part:${id}`) ?? []).map((p) => p.name).join(" / ") || String(md.spoolman_location ?? "");
  const reply = await spoolmanRequest(orgId, { base_url: conn.base_url, apiKey: (creds.apiKey as string | undefined) ?? null },
    `/spool/${md.spoolman_id}`, { method: "PATCH", body: { remaining_weight: remaining, location } });
  if (!reply.ok) throw new Error(`Spoolman write-back responded ${reply.status}`);
}

export function registerSpoolmanWriteBack() {
  // SAYS-WHY: syncSpoolman records changed spools through explainRepair and stockWrite; connection.changed only invalidates the polling watch set.
  platform().events.on("inventory.stock.changed", "inventory", async (raw) => {
    const event = raw as { orgId?: string; partId?: string };
    if (!event.orgId || !event.partId) return;
    const db = await platform().tenants.getDb(event.orgId) as Kysely<InventoryDB>;
    void publishSpool(event.orgId, db, event.partId).catch((err) => console.error("[inventory] Spoolman write-back deferred until sync:", (err as Error).message));
  });
  // SAYS-WHY: syncSpoolman records changed spools through explainRepair and stockWrite; connection.changed only invalidates the polling watch set.
  platform().sweeps.register(narrowSweep({
    name: "inventory.spoolman-write-back", module: "inventory", everyMs: 5 * 60 * 1000,
    visit: async ({ orgId, db: raw }) => {
      const db = raw as Kysely<InventoryDB>;
      const rows = await db.selectFrom("inventory_parts").select("id").where(sql`metadata->>'spoolman_mode'`, "=", "cobblr").execute();
      let published = 0;
      for (const row of rows) {
        try { await publishSpool(orgId, db, row.id); published++; } catch (err) {
          platform().health.notePassFailure("inventory.spoolman-write-back", orgId, err);
          console.error("[inventory] Spoolman write-back deferred:", (err as Error).message);
        }
      }
      return { published };
    },
  }, hasSpoolmanWork));
}

export async function hasSpoolmanWork({ db }: { db: unknown }): Promise<boolean> {
  return !!await (db as Kysely<InventoryDB>).selectFrom("inventory_parts").select("id")
    .where(sql`metadata->>'spoolman_mode'`, "=", "cobblr").limit(1).executeTakeFirst();
}
