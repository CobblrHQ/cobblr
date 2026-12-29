// Catalog CRUD + CSV import + entry browsing.
//
// Catalogs are imported reference datasets. The user's own entities
// (parts, machines, etc.) match against rows inside them via
// entity_pairings with relationship_kind='matches'.

import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { Router } from "express";
import { z } from "zod";
import { sql } from "kysely";
import { platform, CatalogSchemaConfig, likeNeedle } from "@cobblr/platform-contract";
import { sessionUser, tenantContext, tenantDb } from "../db.js";
import { asyncHandler, badBody, requireRole } from "./util.js";
import { catalogResolverConfigured, datasetForKind, hostedSearch, isHostedSearchable } from "../services/hosted-resolver.js";
import { entriesOf, parseCsv } from "../services/csv-rows.js";
import { gunzipBounded, readBodyBounded } from "../services/bounded-decompress.js";
import { optionalField, optionalText } from "@cobblr/platform-contract/optional-fields";
import { customFieldsToMetadata } from "@cobblr/platform-contract/entity-metadata";
import { byName } from "@cobblr/platform-contract/name-order";
import { webLink } from "@cobblr/platform-contract/web-link";

export const catalogsRouter = Router({ mergeParams: true });

// The catalog-schema shape is the SINGLE source of truth in
// @cobblr/platform-contract (CatalogSchemaConfig), shared with the bundle
// installer so the two can't drift and silently strip keys (the field_map /
// exclude_from_global_search trap). Add a catalog-schema key there, once.
const SchemaConfig = CatalogSchemaConfig;

const CatalogCreate = z.object({
  name: z.string().min(1).max(160),
  description: optionalText(2000),
  source_url: optionalField(webLink().max(2000)),
  puller_id: optionalText(80),
  schema: SchemaConfig.optional(),
  metadata: z.record(z.unknown()).optional(),
});

const CatalogUpdate = CatalogCreate.partial();

const ListQuery = z.object({
  q: z.string().optional(),
  /** Exact match on entry's external_id (the catalog's canonical id).
   *  Useful when scripts know the source key — e.g. matching a part
   *  to a specific Rebrickable set number. */
  external_id: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

catalogsRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    const rows = await db
      .selectFrom("core_catalogs_catalogs")
      .selectAll()
      .orderBy(byName("name"))
      .execute();
    res.json({ items: rows });
  }),
);

// Cross-catalog search — one call, every catalog in the workspace.
// Used by the catalog-aware quick-add typeahead on entity create
// forms (NewPartDialog etc.) so the user types "millenn" once and
// sees results from Rebrickable sets + minifigs + anything else.
//
// Each catalog can have its own title_column, so we read the catalog
// rows first to discover them, then fan out one per-catalog query
// substituting the right column into the LIKE filter. Catalogs can
// opt out via schema.exclude_from_global_search=true (e.g. the BOM
// table whose 5M rows would drown out the real catalogs).
//
// MUST be declared before any "/:id" route — Express matches in
// declaration order and "search" would otherwise be parsed as an id.
const SearchQuery = z.object({
  q: z.string().min(1),
  limit: z.coerce.number().int().min(1).max(60).default(30),
  /** Restrict to specific catalog ids if the caller knows which
   *  catalogs are relevant (e.g. inventory:part create form might
   *  only want catalogs whose entries are bindable to parts). */
  catalog_ids: z.string().optional(), // comma-separated
  /** When set, the picker filters out catalogs whose
   *  `schema.bindable_to_kinds` is declared and doesn't include this
   *  source kind. Lets NewPartDialog hit /search?source_kind=inventory:part
   *  and only see Rebrickable + other Lego catalogs. */
  source_kind: z.string().optional(),
  /** Preferred catalog id — its hits sort above all others (within their own
   *  match tier), so a Sets form leads with sets, not minifigs. */
  prefer: z.string().optional(),
});

// Lookup a catalog by its semantic_type. The cross-module discovery
// surface — a different module asks "give me the canonical lego.set
// catalog" and gets a single row, regardless of which bundle
// installed it. Returns null if no catalog declares that type.
// See 2026-05-25-audit.md S5.
catalogsRouter.get(
  "/by-semantic-type/:semantic_type",
  asyncHandler(async (req, res) => {
    const semType = req.params.semantic_type;
    if (!semType) {
      res.status(400).json({
        error: { code: "missing_semantic_type", message: "semantic_type required" },
      });
      return;
    }
    const db = tenantDb(req);
    const row = await db
      .selectFrom("core_catalogs_catalogs")
      .selectAll()
      .where(
        sql<boolean>`schema->>'semantic_type' = ${semType}`,
      )
      .limit(1)
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({
        error: {
          code: "no_catalog_for_semantic_type",
          message: `No catalog declares semantic_type='${semType}' in this workspace.`,
        },
      });
      return;
    }
    res.json(row);
  }),
);

catalogsRouter.get(
  "/search",
  asyncHandler(async (req, res) => {
    const parsed = SearchQuery.safeParse(req.query);
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const orgId = tenantContext(req).org.id;
    const like = likeNeedle(parsed.data.q);
    const restrict = parsed.data.catalog_ids
      ?.split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    let catalogsQuery = db
      .selectFrom("core_catalogs_catalogs")
      .select(["id", "name", "schema", "entry_count", "source"]);
    if (restrict && restrict.length > 0) {
      catalogsQuery = catalogsQuery.where("id", "in", restrict);
    }
    const catalogs = (await catalogsQuery.execute()).filter((c) => {
      const s = (c.schema ?? {}) as Record<string, unknown>;
      if (s.exclude_from_global_search === true) return false;
      // Apply bindable_to_kinds filter when the caller supplied a
      // source_kind. Catalogs that don't declare bindings are kept
      // (workspace-authored catalogs without explicit scoping).
      if (parsed.data.source_kind && Array.isArray(s.bindable_to_kinds)) {
        // Declared at all → gate strictly. Empty array means
        // "binds to nothing" (taxonomies); omit the field entirely
        // to mean "binds to everything" (legacy / generic catalogs).
        const kinds = s.bindable_to_kinds as string[];
        if (!kinds.includes(parsed.data.source_kind)) return false;
      }
      return true;
    });
    if (catalogs.length === 0) {
      res.json({ items: [] });
      return;
    }

    const results: Array<{
      id: string;
      catalog_id: string;
      catalog_name: string;
      external_id: string;
      payload: Record<string, unknown>;
      title: string;
      title_column: string;
      field_map?: Record<string, string>;
    }> = [];
    // Pull a generous per-catalog slice so client-side ranking has
    // room: a typed part-number query alphabetically lands between
    // 30014 and 30019, so a stingy limit risks dropping the exact
    // hit ("3001") on the floor. 20 is plenty for 6 catalogs.
    const perCatalogLimit = Math.max(
      20,
      Math.ceil(parsed.data.limit / catalogs.length),
    );
    await Promise.all(
      catalogs.map(async (c) => {
        const s = (c.schema ?? {}) as Record<string, unknown>;
        const titleColumn = String(s.title_column ?? "name");
        // Hosted catalog → search the shared service, not the (empty) local
        // table. Skip kinds the service can't search (the BOM). The hit id is
        // the COMPOSITE `<catalogId>::<external_id>` so a match pairing resolves
        // back through the hosted resolver (same id shape as the entity-kind
        // resolver / browse).
        // Declared catalog→field prefill map, passed through to the client so a
        // picked hit auto-fills the instance's fields (Lego Sets).
        const fieldMap =
          s.field_map && typeof s.field_map === "object"
            ? (s.field_map as Record<string, string>)
            : undefined;
        if (c.source === "hosted") {
          const kind = typeof s.semantic_type === "string" ? (s.semantic_type as string) : "";
          if (!kind || !catalogResolverConfigured() || !(await isHostedSearchable(orgId, kind))) return;
          const dataset = await datasetForKind(orgId, kind);
          if (!dataset) return;
          const imageColumn = String(s.image_column ?? "image_url");
          const r = await hostedSearch(orgId, dataset, kind, parsed.data.q, perCatalogLimit);
          for (const e of r?.results ?? []) {
            const title = e.title ?? e.name ?? e.external_id;
            results.push({
              id: `${c.id}::${e.external_id}`,
              catalog_id: c.id,
              catalog_name: c.name,
              external_id: e.external_id,
              payload: {
                [titleColumn]: title,
                [imageColumn]: e.image ?? null,
                category: e.category ?? null,
                external_id: e.external_id,
                ...(e.facets ?? {}),
              },
              title,
              title_column: titleColumn,
              ...(fieldMap ? { field_map: fieldMap } : {}),
            });
          }
          return;
        }
        // Match on title_column OR on the canonical external_id —
        // both are valid lookups (the user might type a set number or
        // a name).
        const rows = await db
          .selectFrom("core_catalogs_entries")
          .select(["id", "catalog_id", "external_id", "payload"])
          .where("catalog_id", "=", c.id)
          .where(
            sql<boolean>`(lower(payload->>${titleColumn}) like ${like} or lower(external_id) like ${like})`,
          )
          .orderBy(sql<string>`payload->>${titleColumn}` as never)
          .limit(perCatalogLimit)
          .execute();
        for (const r of rows) {
          const title = String(
            (r.payload as Record<string, unknown>)[titleColumn] ?? r.external_id,
          );
          results.push({
            id: r.id,
            catalog_id: r.catalog_id,
            catalog_name: c.name,
            external_id: r.external_id,
            payload: r.payload as Record<string, unknown>,
            title,
            title_column: titleColumn,
            ...(fieldMap ? { field_map: fieldMap } : {}),
          });
        }
      }),
    );

    // Rank: external_id-prefix (the user typed a part #) >
    // title-prefix > word-start > substring. Alphabetical within a
    // tier so paging is stable.
    const q = parsed.data.q.toLowerCase();
    const rank = (hit: {
      title: string;
      external_id: string;
    }): number => {
      const t = hit.title.toLowerCase();
      const eid = hit.external_id.toLowerCase();
      if (eid === q) return 0;
      if (eid.startsWith(q)) return 1;
      if (t.startsWith(q)) return 2;
      if (t.includes(` ${q}`)) return 3;
      return 4;
    };
    // Preferred catalog first (a Sets form leads with sets), then match tier,
    // then alphabetical. The preferred catalog still only wins where it has
    // hits — type a minifig name and its results show as before.
    const prefer = parsed.data.prefer;
    results.sort((a, b) => {
      const pa = prefer && a.catalog_id === prefer ? 0 : 1;
      const pb = prefer && b.catalog_id === prefer ? 0 : 1;
      if (pa !== pb) return pa - pb;
      const ra = rank(a);
      const rb = rank(b);
      if (ra !== rb) return ra - rb;
      return a.title.localeCompare(b.title);
    });
    res.json({ items: results.slice(0, parsed.data.limit) });
  }),
);

catalogsRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const row = await db
      .selectFrom("core_catalogs_catalogs")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "catalog not found" } });
      return;
    }
    res.json(row);
  }),
);

// AI-REACH: crud
catalogsRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const parsed = CatalogCreate.safeParse(await customFieldsToMetadata(req, req.body, Object.keys(CatalogCreate.shape), "core-catalogs:catalog"));
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const created = await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      const created = await trx
        .insertInto("core_catalogs_catalogs")
        .values({
          name: parsed.data.name,
          description: parsed.data.description ?? null,
          source_url: parsed.data.source_url ?? null,
          puller_id: parsed.data.puller_id ?? null,
          schema: sql`${JSON.stringify(parsed.data.schema ?? {})}::jsonb` as never,
          metadata: sql`${JSON.stringify(parsed.data.metadata ?? {})}::jsonb` as never,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await log({
        orgId: ctx.org.id,
        userId: sessionUser(req)?.id ?? null,
        action: "catalog_created",
        ref: { module: "core-catalogs", entityType: "catalog", entityId: created.id },
        diff: { name: created.name },
      });
      return created;
    });
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    void platform().events.emit("core-catalogs.catalog.created", {
      orgId: ctx.org.id,
      catalogId: created.id,
      name: created.name,
    });
    res.status(201).json(created);
  }),
);

// AI-REACH: crud
catalogsRouter.patch(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const parsed = CatalogUpdate.safeParse(await customFieldsToMetadata(req, req.body, Object.keys(CatalogUpdate.shape), "core-catalogs:catalog"));
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const patch: Record<string, unknown> = { updated_at: new Date() };
    if (parsed.data.name !== undefined) patch.name = parsed.data.name;
    if (parsed.data.description !== undefined)
      patch.description = parsed.data.description;
    if (parsed.data.source_url !== undefined)
      patch.source_url = parsed.data.source_url;
    if (parsed.data.puller_id !== undefined)
      patch.puller_id = parsed.data.puller_id;
    if (parsed.data.schema !== undefined)
      patch.schema = sql`${JSON.stringify(parsed.data.schema)}::jsonb`;
    // A custom field saved on its own merges into what the catalog holds.
    if (parsed.data.metadata !== undefined)
      patch.metadata = platform().db.mergeJsonb("metadata", parsed.data.metadata);
    // The row as it was: the catalog's history says what this edit changed (#4517).
    const before = await db.selectFrom("core_catalogs_catalogs").selectAll().where("id", "=", id).executeTakeFirst();
    const updated = await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      const updated = await trx
        .updateTable("core_catalogs_catalogs")
        .set(patch as never)
        .where("id", "=", id)
        .returningAll()
        .executeTakeFirst();
      if (updated) await log({
        orgId: ctx.org.id,
        userId: sessionUser(req)?.id ?? null,
        action: "catalog_updated",
        ref: { module: "core-catalogs", entityType: "catalog", entityId: id },
        diff: parsed.data as Record<string, unknown>,
        before,
      });
      return updated;
    });
    if (!updated) {
      res.status(404).json({ error: { code: "not_found", message: "catalog not found" } });
      return;
    }
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    void platform().events.emit("core-catalogs.catalog.updated", {
      orgId: ctx.org.id,
      catalogId: id,
    });
    res.json(updated);
  }),
);

// AI-REACH: crud
catalogsRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    // The entries go with the catalog, so the matches pointing at them go too:
    // a link left behind makes every matched record ask for an entry that is
    // gone (#7918).
    const entryIds = (await db.selectFrom("core_catalogs_entries").select("id").where("catalog_id", "=", id).execute()).map((e) => e.id);
    for (let i = 0; i < entryIds.length; i += 1000) {
      await platform().pairings.removeByTargets({ orgId: ctx.org.id, targetKind: "core-catalogs:entry", targetIds: entryIds.slice(i, i + 1000), relationshipKind: "matches" });
    }
    const result = await db
      .deleteFrom("core_catalogs_catalogs")
      .where("id", "=", id)
      .executeTakeFirst();
    if (Number(result.numDeletedRows) === 0) {
      res.status(404).json({ error: { code: "not_found", message: "catalog not found" } });
      return;
    }
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    void platform().events.emit("core-catalogs.catalog.deleted", {
      orgId: ctx.org.id,
      catalogId: id,
    });
    res.status(204).end();
  }),
);

// CSV import — the built-in v0.1 puller. POST a CSV body; importer
// reads catalog.schema for column mappings, upserts entries by
// (catalog_id, external_id).
const CsvImportBody = z.object({
  csv: z.string().min(1).max(20_000_000), // 20MB cap; revisit if real datasets need more
  /** Override the catalog's stored schema for this import only. */
  schema: SchemaConfig.optional(),
});

/** What an import did with the file's rows: `unchanged` ones were already as
 *  the file has them and were not written. */
interface RowCounts {
  created: number;
  updated: number;
  unchanged: number;
}

/** Shared CSV → catalog upsert (the built-in v0.1 puller's core). Used by the
 *  manual import-csv route AND the source-URL pull route. Returns an error shape
 *  instead of throwing so each caller maps it to its own HTTP status. */
export async function importCsvIntoCatalog(
  db: ReturnType<typeof tenantDb>,
  orgId: string,
  catalog: { id: string; schema: unknown },
  csvText: string,
  schemaOverride?: z.infer<typeof SchemaConfig>,
): Promise<
  | ({ ok: true; imported: number; total: number; skipped: number; repeated: number; schema_used: z.infer<typeof SchemaConfig> } & RowCounts)
  | { ok: false; code: string; message: string }
> {
  const { headers, rows } = parseCsv(csvText);
  if (headers.length === 0) return { ok: false, code: "empty_csv", message: "CSV had no header row." };
  const writeAll = async (tx: typeof db) => {
    const locked = await tx.selectFrom("core_catalogs_catalogs").select("schema").where("id", "=", catalog.id).forUpdate().executeTakeFirstOrThrow();
    const schemaConfig = {
      ...(locked.schema as Record<string, unknown>),
      ...(schemaOverride ?? {}),
    } as z.infer<typeof SchemaConfig>;
    const idCol = schemaConfig.id_column ?? headers[0]!;
    const idIdx = headers.indexOf(idCol);
    if (idIdx < 0)
      return {
        ok: false as const,
        code: "id_column_missing",
        message: `CSV has no column named '${idCol}'. Available: ${headers.join(", ")}`,
      };

    const { entries: parsedRows, skipped, repeated } = entriesOf(headers, rows, idIdx);

    // One transaction: a batch that fails leaves the catalog as it was, not
    // half written with a stale entry count. Batched so a 50k-row import does
    // not ship one monstrous statement.
    const BATCH = 500;
    let created = 0;
    let updated = 0;

    for (let start = 0; start < parsedRows.length; start += BATCH) {
      const batch = parsedRows.slice(start, start + BATCH);
      const written = await tx
        .insertInto("core_catalogs_entries")
        .values(
          batch.map((r) => ({
            catalog_id: catalog.id,
            external_id: r.external_id,
            payload: sql`${JSON.stringify(r.payload)}::jsonb` as never,
          })),
        )
        .onConflict((oc) =>
          oc
            .columns(["catalog_id", "external_id"])
            .doUpdateSet({ payload: sql`excluded.payload` as never, updated_at: new Date() })
            // An entry already as the file has it is not written, and so not
            // returned: importing the same file again touches nothing.
            .where(sql<boolean>`core_catalogs_entries.payload is distinct from excluded.payload`),
        )
        // A row this statement inserted has no older version (xmax 0).
        .returning(sql<boolean>`(xmax = 0)`.as("made"))
        .execute();
      const made = written.filter((w) => w.made).length;
      created += made;
      updated += written.length - made;
    }

    const { count } = (await tx
      .selectFrom("core_catalogs_entries")
      .select((eb) => eb.fn.countAll().as("count"))
      .where("catalog_id", "=", catalog.id)
      .executeTakeFirstOrThrow()) as { count: string | number };
    await tx
      .updateTable("core_catalogs_catalogs")
      .set({
        entry_count: Number(count),
        last_sync_at: new Date(),
        // jsonb-replace-ok: the schema IS the document this endpoint owns
        schema: sql`${JSON.stringify(schemaConfig)}::jsonb` as never,
        updated_at: new Date(),
      } as never)
      .where("id", "=", catalog.id)
      .execute();

    return { ok: true as const, imported: parsedRows.length, created, updated, unchanged: parsedRows.length - created - updated, total: Number(count), skipped, repeated, schema_used: schemaConfig };
  };
  const result = db.isTransaction ? await writeAll(db) : await db.transaction().execute((tx) => writeAll(tx as unknown as typeof db));

  if (!result.ok) return result;
  // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
  void platform().events.emit("core-catalogs.catalog.synced", {
    orgId,
    catalogId: catalog.id,
    imported: result.imported,
    total: result.total,
  });

  return result;
}

// AI-REACH: exempt — a bulk upsert of up to 5 MB of CSV that overwrites
// entries by key with no undo; as an action argument the whole file would be
// ledgered and put on a confirm card, so it stays the catalog page's import
catalogsRouter.post(
  "/:id/import-csv",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const parsed = CsvImportBody.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const catalog = await db
      .selectFrom("core_catalogs_catalogs")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!catalog) {
      res.status(404).json({ error: { code: "not_found", message: "catalog not found" } });
      return;
    }
    const result = await importCsvIntoCatalog(db, ctx.org.id, catalog, parsed.data.csv, parsed.data.schema);
    if (!result.ok) {
      res.status(400).json({ error: { code: result.code, message: result.message } });
      return;
    }
    res.json({ imported: result.imported, created: result.created, updated: result.updated, unchanged: result.unchanged, total: result.total, skipped: result.skipped, repeated: result.repeated, schema_used: result.schema_used });
  }),
);

// The built-in PULLER: fetch a catalog's source_url and import it, so a bundle
// that ships catalog shells with a source_url (the Rebrickable feature) becomes
// a one-tap "import" instead of a hand-run seeder script. Fetch is SSRF-guarded
// (platform egress); .gz is gunzipped; a size cap rejects the multi-million-row
// BOM (that one still uses the bulk seeder — it would OOM an in-request import).
// See docs/architecture/invokable-flows-and-lego-redesign.md §C.5–C.6.
const PULL_MAX_BYTES = 80 * 1024 * 1024; // 80 MB decompressed
// A compressed body larger than the decompressed cap is never a legitimate
// catalog (gzip only ever SHRINKS), so we reject an over-large compressed read
// early — before it is materialized — to stop a huge compressed payload OOMing
// us on its own. The decompressed ceiling (PULL_MAX_BYTES) is enforced during
// gunzip via zlib's maxOutputLength, so a gzip bomb aborts mid-inflate.
const PULL_MAX_COMPRESSED_BYTES = PULL_MAX_BYTES;

/** Fetch a catalog's source_url and import it. Shared with the
 *  core-catalogs:refresh ACTION so refreshing by hand and asking the assistant
 *  to refresh cannot diverge (the size cap, the gzip handling and the SSRF
 *  guard are the same either way). */
export async function pullCatalogFromSource(
  db: ReturnType<typeof tenantDb>,
  orgId: string,
  catalog: { id: string; name?: string | null } & Record<string, unknown>,
  url: string,
): Promise<
  | ({ ok: true; imported: number; total: number } & RowCounts)
  | { ok: false; status: number; code: string; message: string }
> {
  let csvText: string;
  try {
    const resp = await platform().egress.guardedFetch(orgId, url);
    if (!resp.ok) {
      return { ok: false, status: 502, code: "fetch_failed", message: `Source responded ${resp.status}.` };
    }
    // Bound BOTH the compressed read and the decompressed output, aborting
    // before a decompression bomb (small .gz → many GB) can be materialized.
    let raw: Buffer;
    try {
      const buf = await readBodyBounded(resp, PULL_MAX_COMPRESSED_BYTES);
      raw = url.endsWith(".gz") ? gunzipBounded(buf, PULL_MAX_BYTES) : buf;
    } catch (e) {
      // zlib throws RangeError past maxOutputLength; readBodyBounded throws a
      // (Range)DecompressLimitError past the compressed cap — both mean the
      // dataset is over the ceiling, not a transient fetch failure.
      if (e instanceof RangeError) {
        return {
          ok: false,
          status: 413,
          code: "too_large",
          message: "This dataset is too large to pull in one request. Use the bulk CSV importer / seeder.",
        };
      }
      throw e;
    }
    if (raw.length > PULL_MAX_BYTES) {
      return {
        ok: false,
        status: 413,
        code: "too_large",
        message: "This dataset is too large to pull in one request. Use the bulk CSV importer / seeder.",
      };
    }
    csvText = raw.toString("utf8");
  } catch {
    return { ok: false, status: 502, code: "pull_failed", message: "Couldn't fetch or decompress the source file." };
  }
  const result = await importCsvIntoCatalog(db, orgId, catalog as never, csvText);
  if (!result.ok) return { ok: false, status: 400, code: result.code, message: result.message };
  return { ok: true, imported: result.imported, created: result.created, updated: result.updated, unchanged: result.unchanged, total: result.total };
}

// AI-ACTION: core-catalogs:refresh
catalogsRouter.post(
  "/:id/pull",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-catalogs:refresh"))) return;
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const catalog = await db
      .selectFrom("core_catalogs_catalogs")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!catalog) {
      res.status(404).json({ error: { code: "not_found", message: "catalog not found" } });
      return;
    }
    const url = (catalog.source_url as string | null) ?? null;
    if (!url) {
      res.status(400).json({
        error: {
          code: "no_source_url",
          message: "This catalog has no source_url to pull from, import a CSV instead.",
        },
      });
      return;
    }

    const outcome = await pullCatalogFromSource(db, ctx.org.id, catalog, url);
    if (!outcome.ok) {
      res.status(outcome.status).json({ error: { code: outcome.code, message: outcome.message } });
      return;
    }
    res.json({ imported: outcome.imported, created: outcome.created, updated: outcome.updated, unchanged: outcome.unchanged, total: outcome.total, source_url: url });
  }),
);

// Entry listing within a catalog — paginated, optionally
// title-filtered. Used by both the entry browser UI and the match
// picker modal.
const EntryListQuery = ListQuery;

catalogsRouter.get(
  "/:id/entries",
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const parsed = EntryListQuery.safeParse(req.query);
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const catalog = await db
      .selectFrom("core_catalogs_catalogs")
      .select(["id", "schema", "source"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (!catalog) {
      res.status(404).json({ error: { code: "not_found", message: "catalog not found" } });
      return;
    }
    const schema = (catalog.schema ?? {}) as Record<string, unknown>;
    const titleColumn = schema.title_column ?? "name";

    // Hosted catalogs keep their rows in the shared reference-catalog service,
    // not this tenant's DB — so browse/search them THROUGH the service. Maps the
    // hosted hit into the same {external_id, payload} shape the local rows use,
    // so the page renders identically. The BOM (exclude_from_global_search) and
    // any kind the service doesn't hold aren't browsable here.
    if (catalog.source === "hosted") {
      const orgId = tenantContext(req).org.id;
      const kind =
        typeof schema.semantic_type === "string" ? (schema.semantic_type as string) : "";
      // A hosted kind is browsable only if the service can /search it. Some kinds
      // are HELD (eligible) but not browse targets — the BOM powers Disassemble
      // and isn't paged through. (Its schema's exclude_from_global_search flag
      // isn't persisted on install, so gate on the service's own `searchable`.)
      const dataset =
        kind && catalogResolverConfigured() && (await isHostedSearchable(orgId, kind))
          ? await datasetForKind(orgId, kind)
          : null;
      if (!dataset) {
        res.json({ items: [], title_column: titleColumn, hosted: true, browsable: false });
        return;
      }
      const imageColumn = String(schema.image_column ?? "image_url");
      const r = await hostedSearch(
        orgId,
        dataset,
        kind,
        parsed.data.q ?? "",
        parsed.data.limit,
        parsed.data.offset,
      );
      const items = (r?.results ?? []).map((e) => ({
        id: e.external_id,
        catalog_id: id,
        external_id: e.external_id,
        payload: {
          [String(titleColumn)]: e.title ?? e.name ?? e.external_id,
          [imageColumn]: e.image ?? null,
          category: e.category ?? null,
          external_id: e.external_id,
          ...(e.facets ?? {}),
        },
      }));
      res.json({ items, title_column: titleColumn, hosted: true, browsable: true });
      return;
    }

    let query = db
      .selectFrom("core_catalogs_entries")
      .selectAll()
      .where("catalog_id", "=", id);
    if (parsed.data.external_id) {
      query = query.where("external_id", "=", parsed.data.external_id);
    }
    if (parsed.data.q) {
      const like = likeNeedle(parsed.data.q);
      query = query.where(
        sql<boolean>`lower(payload->>${String(titleColumn)}) like ${like}`,
      );
    }
    const items = await query
      .orderBy(sql<string>`payload->>${String(titleColumn)}` as never)
      .limit(parsed.data.limit)
      .offset(parsed.data.offset)
      .execute();
    res.json({ items, title_column: titleColumn });
  }),
);

catalogsRouter.get(
  "/:id/entries/:entryId",
  asyncHandler(async (req, res) => {
    const catalogId = req.params.id;
    const entryId = req.params.entryId;
    if (!catalogId || !entryId) {
      res.status(400).json({ error: { code: "missing_id", message: "ids required" } });
      return;
    }
    const db = tenantDb(req);
    const row = await db
      .selectFrom("core_catalogs_entries")
      .selectAll()
      .where("catalog_id", "=", catalogId)
      .where("id", "=", entryId)
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "entry not found" } });
      return;
    }
    res.json(row);
  }),
);

// Manual sync trigger. For CSV catalogs (no puller_id), no-op + 400.
// For pullable catalogs (v0.3), kicks off a core-queue job.
// AI-REACH: exempt — answers 501 until pullers have a runtime; there is
// nothing to reach yet, and a puller that ships gets its action with it
// UI-REACH: reserved puller protocol currently returns 501; people refresh catalogs through CSV import until pullers have a runtime.
catalogsRouter.post(
  "/:id/sync",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const catalog = await db
      .selectFrom("core_catalogs_catalogs")
      .select(["id", "puller_id"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (!catalog) {
      res.status(404).json({ error: { code: "not_found", message: "catalog not found" } });
      return;
    }
    if (!catalog.puller_id) {
      res.status(400).json({
        error: {
          code: "no_puller",
          message:
            "Catalog has no registered puller. Re-import the CSV manually to refresh.",
        },
      });
      return;
    }
    // v0.3: enqueue a sync job that calls the registered puller.
    // Not implemented yet — return 501 so callers don't silently
    // think a sync happened.
    res.status(501).json({
      error: {
        code: "not_implemented",
        message: `Live-API pullers are v0.3 work. Puller '${catalog.puller_id}' is declared on this catalog but the runtime isn't built yet.`,
      },
    });
    return;
    // intentionally unreachable
    void sessionUser;
  }),
);
