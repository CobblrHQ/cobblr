// Locations CSV import/export — paste/upload a CSV, PREVIEW exactly what will
// happen (create vs update vs skip, parent resolution), then commit. Generic:
//   - Known columns map to fields: name, short_name, kind ('area'|'container'),
//     parent (references another row by the chosen match key).
//   - EVERY other column drops into metadata[column], nothing special-cased
//     (no app/migration concepts baked into the platform). A plan or a list
//     the export wrote comes back whole, and a cell that cannot stand in for
//     what a place holds refuses the file (metadataFromCell).
//   - `match_on` is a column YOU choose (default 'name'); a row whose match value
//     already exists is an UPDATE, otherwise a CREATE. `parent` resolves against
//     the same key, so hierarchy imports in one pass.
//
// Two endpoints: POST /locations/import (dry_run preview | commit) and
// GET /locations/export (current locations → CSV).

import { Router } from "express";
import { z } from "zod";
import { sql } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { ADMIN_TIER } from "@cobblr/platform-contract/org-roles";
import { csvCell, parseCsv, unguardCsvText } from "@cobblr/platform-contract/csv";
import { sessionUser, tenantContext, tenantDb } from "../db.js";
import { asyncHandler, badBody, hasSomethingToRead, requireRole } from "./util.js";
import { planByKey, planByName, writtenPath } from "./import-plan.js";
import { placesOffTheTree } from "./place-move.js";
import { insertPlace, withPlaceLock } from "@cobblr/platform-contract/place-lock";
import { byName } from "@cobblr/platform-contract/name-order";

/** The plan was made from places that changed before the import held the tree lock. */
class ImportStale extends Error {
  constructor() {
    super("places changed since the import's plan");
  }
}

/** What a plan would do, row by row: what it writes, to which place, under which parent. */
function planShape(plan: { rows: Array<{ action: string; id?: string | null; parentRef?: unknown }>; blocking: unknown[] }): string {
  return JSON.stringify([plan.blocking.length, plan.rows.map((r) => [r.action, r.id ?? null, r.parentRef ?? null])]);
}

class ImportLoop extends Error {
  readonly names: string[];
  constructor(names: string[]) {
    super("import makes a loop");
    this.names = names;
  }
}

export const locationsImportRouter = Router({ mergeParams: true });

const KNOWN = new Set(["name", "short_name", "kind", "parent", "description", "notes"]);

interface ParsedRow {
  row_number: number;
  name: string;
  short_name: string | null;
  short_name_absent: boolean;
  kind: "area" | "container" | null;
  parent_key: string | null; // the parent's match-key value
  match_value: string | null; // this row's match-key value
  metadata: Record<string, string>;
  name_is_literal: boolean;
  description?: string | null;
  notes?: string | null;
}

export function parseLocations(csv: string, matchOn: string): { headers: string[]; rows: ParsedRow[]; errors: { row_number: number; message: string }[] } {
  let raw: string[][];
  try {
    raw = parseCsv(csv, { strict: true }).filter((r) => r.some((f) => f.trim() !== ""));
  } catch (e) {
    return { headers: [], rows: [], errors: [{ row_number: 0, message: (e as Error).message }] };
  }
  if (raw.length === 0) return { headers: [], rows: [], errors: [] };
  const headers = raw[0]!.map((h) => unguardCsvText(h.trim()));
  const idx = (name: string) => headers.findIndex((h) => h.toLowerCase() === name.toLowerCase());
  const nameI = idx("name");
  const rows: ParsedRow[] = [];
  const errors: { row_number: number; message: string }[] = [];
  for (let r = 1; r < raw.length; r++) {
    const cells = raw[r]!;
    const get = (i: number) => (i >= 0 && i < cells.length ? unguardCsvText(cells[i]!.trim()) : "");
    const name = nameI >= 0 ? get(nameI) : "";
    if (!hasSomethingToRead(name)) { errors.push({ row_number: r, message: "Missing name, skipped" }); continue; }
    const kindRaw = get(idx("kind")).toLowerCase();
    const kind = kindRaw === "container" ? "container" : kindRaw ? "area" : null;
    const metadata: Record<string, string> = {};
    headers.forEach((h, ci) => {
      if (!KNOWN.has(h.toLowerCase())) {
        const v = get(ci);
        if (v) metadata[h] = v;
      }
    });
    const matchCell = matchOn.toLowerCase() === "name" ? name : get(idx(matchOn));
    rows.push({
      row_number: r,
      name,
      short_name: get(idx("short_name")) || null,
      short_name_absent: idx("short_name") < 0,
      name_is_literal: idx("parent") >= 0,
      ...(idx("description") >= 0 ? { description: get(idx("description")) || null } : {}),
      ...(idx("notes") >= 0 ? { notes: get(idx("notes")) || null } : {}),
      kind,
      parent_key: get(idx("parent")) || null,
      match_value: matchCell || null,
      metadata,
    });
  }
  return { headers, rows, errors };
}

const ImportBody = z.object({
  csv: z.string().min(1).max(5_000_000),
  match_on: z.string().min(1).max(120).default("name"),
  dry_run: z.boolean().default(false),
});

// Build the existing-location lookup keyed by the chosen match column.
const written = (p: { description?: string | null; notes?: string | null }) => ({
  ...(p.description !== undefined ? { description: p.description } : {}),
  ...(p.notes !== undefined ? { notes: p.notes } : {}),
});

// AI-REACH: exempt — a bulk import of up to 5 MB of CSV; as an action
// argument the whole file would be ledgered and put on a confirm card. The
// assistant adds places through create_records, one undoable set of up to 200
locationsImportRouter.post(
  "/import",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, ...ADMIN_TIER)) return;
    const parsed = ImportBody.safeParse(req.body);
    if (!parsed.success) return void badBody(res, parsed.error);
    const { csv, match_on } = parsed.data;
    const db = tenantDb(req);

    const { headers, rows, errors } = parseLocations(csv, match_on);
    const readExisting = async (q: typeof db) => (await q.selectFrom("core_locations_locations").select(["id", "name", "parent_id", "metadata", "kind", "short_name", "description", "notes"]).execute()).map((l) => ({
      ...l,
      metadata: (l.metadata as Record<string, unknown> | null) ?? null,
    }));
    // ONE plan for the preview and the commit, so the preview can never
    // promise what the commit does differently (import-plan.ts).
    const planOf = (existing: Awaited<ReturnType<typeof readExisting>>) => (match_on.toLowerCase() === "name" ? planByName(rows, existing) : planByKey(rows, existing, match_on));
    const plan = planOf(await readExisting(db));
    const preview = plan.rows.map((p) => ({
      row_number: p.row_number,
      name: p.name,
      short_name: p.short_name,
      kind: p.kind,
      match_value: p.match_value,
      action: p.action,
      parent: p.parent,
      path: p.path,
      metadata: p.metadata,
      error: p.error,
    }));
    const summary = {
      create: preview.filter((p) => p.action === "create" && !p.error).length,
      update: preview.filter((p) => p.action === "update" && !p.error).length,
      unchanged: preview.filter((p) => p.action === "unchanged" && !p.error).length,
      unresolved_parents: preview.filter((p) => p.parent && !p.parent.resolved).length,
      blocked: plan.blocking.length,
    };

    if (parsed.data.dry_run || rows.length === 0) {
      res.json({ match_on, detected_headers: headers, rows: preview, errors, blocking: plan.blocking, summary, committed: 0 });
      return;
    }
    if (plan.blocking.length > 0) {
      res.status(409).json({
        error: {
          code: "import_rows_blocked",
          message: `${plan.blocking.length} row${plan.blocking.length === 1 ? "" : "s"} cannot be imported as written: ${plan.blocking
            .slice(0, 3)
            .map((b) => `row ${b.row_number}, ${b.message}`)
            .join("; ")}`,
          blocking: plan.blocking,
        },
      });
      return;
    }

    // SIBLING-DUP-OK: an import writes the places the person's own file
    // names, under the parents the plan resolved; two places may share a name
    // when their paths differ, which is the case the plan exists for.
    const ctx = tenantContext(req);
    const session = sessionUser(req);
    let created = 0;
    let updated = 0;
    let unchanged = 0;

    const offTree = await platform().activity.transaction(ctx.org.id, db, (outer, log) => withPlaceLock(outer, "CSV import", async (trx) => {
      // Planned again under the tree lock: a place made through another door
      // since the plan above would be made a second time beside it, so a plan
      // that changed refuses the file whole (place-lock.ts).
      if (planShape(planOf(await readExisting(trx))) !== planShape(plan)) throw new ImportStale();
      const lostBefore = new Set((await placesOffTheTree(trx)).map((p) => p.id));
      const idOfRow = new Map<number, string>();
      for (const i of plan.order) {
        const p = plan.rows[i]!;
        const ref = p.parentRef;
        const parentId = ref ? ("existing" in ref ? ref.existing : idOfRow.get(ref.row) ?? null) : null;
        const setParent = p.parent ? { parent_id: parentId } : {};
        if (p.action === "unchanged" && p.id) {
          idOfRow.set(i, p.id);
          unchanged++;
        } else if (p.action === "update" && p.id) {
          await trx
            .updateTable("core_locations_locations")
            .set({ name: p.name, short_name: p.short_name, kind: p.kind, ...setParent, ...written(p), metadata: sql`metadata || ${JSON.stringify(p.metadata)}::jsonb` })
            .where("id", "=", p.id)
            .execute();
          idOfRow.set(i, p.id);
          updated++;
        } else {
          const ins = await insertPlace(trx)
            .values({ name: p.name, short_name: p.short_name, kind: p.kind, parent_id: parentId, ...written(p), metadata: sql`${JSON.stringify(p.metadata)}::jsonb` })
            .returning("id")
            .executeTakeFirstOrThrow();
          idOfRow.set(i, ins.id);
          created++;
        }
      }
      // A row may move a place under one that is inside it; the whole file
      // is refused then, before any of it lands (place-move.ts).
      const lost = (await placesOffTheTree(trx)).filter((p) => !lostBefore.has(p.id));
      if (lost.length > 0) throw new ImportLoop(lost.slice(0, 5).map((p) => p.name));
      await trx.executeQuery(sql`
        with recursive tree as (
          select id, 0 as d from core_locations_locations where parent_id is null
          union all
          select c.id, t.d + 1 from core_locations_locations c join tree t on c.parent_id = t.id
        )
        update core_locations_locations l set depth = tree.d from tree where tree.id = l.id
      `.compile(trx));
      if (created + updated > 0) await log({ orgId: ctx.org.id, userId: session.id, action: "locations_imported", ref: { module: "core-locations", entityType: "location", entityId: "" }, diff: { created, updated, match_on } });
    })).then((): string[] | null => []).catch((e: unknown) => {
      if (e instanceof ImportLoop) return e.names;
      if (e instanceof ImportStale) return null;
      throw e;
    });
    if (offTree === null) {
      res.status(409).json({
        error: { code: "places_changed", message: "Places changed while this file was being imported, so nothing was imported. Import it again." },
      });
      return;
    }
    if (offTree.length > 0) {
      res.status(409).json({
        error: { code: "cycle", message: `This file puts ${offTree.join(", ")} inside a place that is inside it, so nothing was imported.` },
      });
      return;
    }

    res.json({ committed: created + updated, created, updated, unchanged, errors });
  }),
);

export interface PlaceForFile {
  id: string;
  name: string;
  short_name: string | null;
  kind: string;
  parent_id: string | null;
  metadata: unknown;
  description: string | null;
  notes: string | null;
}

/** Every place as the file parseLocations reads back into the same tree. */
export function placesCsv(locs: readonly PlaceForFile[], hidden: ReadonlySet<string> | readonly string[] = []): string {
  const unread = new Set(hidden);
  const byId = new Map(locs.map((l) => [l.id, l]));
  // Every metadata key present gets a column, except the two that have one:
  // an older import kept them in metadata.
  const metaKeys = new Set<string>();
  for (const l of locs) for (const k of Object.keys((l.metadata as Record<string, unknown> | null) ?? {})) metaKeys.add(k);
  for (const k of [...unread, "description", "notes"]) metaKeys.delete(k);
  // A blank column would say every place has none, and an import of the file
  // would clear them all, so what a reader may not see has no column.
  const texts = (["description", "notes"] as const).filter((k) => !unread.has(k));
  const headers = ["name", "short_name", "kind", "parent", ...texts, ...metaKeys];
  // A parent is written by name, or by its path when its name is not unique,
  // so the file imports back into the same tree (import-plan.ts).
  const key = (name: string) => name.trim().toLowerCase();
  const nameCount = new Map<string, number>();
  for (const l of locs) nameCount.set(key(l.name), (nameCount.get(key(l.name)) ?? 0) + 1);
  const pathOf = (id: string): string => {
    const names: string[] = [];
    const seen = new Set<string>();
    for (let cur = byId.get(id); cur && !seen.has(cur.id); cur = cur.parent_id ? byId.get(cur.parent_id) : undefined) {
      seen.add(cur.id);
      names.unshift(cur.name);
    }
    return writtenPath(names);
  };
  const lines = [headers.map(csvCell).join(",")];
  for (const l of locs) {
    const p = l.parent_id ? byId.get(l.parent_id) : undefined;
    const parent = !p ? "" : (nameCount.get(key(p.name)) ?? 0) > 1 ? pathOf(p.id) : p.name;
    const meta = (l.metadata as Record<string, unknown> | null) ?? {};
    lines.push([l.name, l.short_name ?? "", l.kind, parent, ...texts.map((k) => l[k] ?? meta[k] ?? ""), ...[...metaKeys].map((k) => meta[k])].map(csvCell).join(","));
  }
  return lines.join("\n");
}

// Export current locations as CSV (so you can see the shape / round-trip).
locationsImportRouter.get(
  "/export",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const db = tenantDb(req);
    const locs = await db.selectFrom("core_locations_locations").select(["id", "name", "short_name", "kind", "parent_id", "metadata", "description", "notes"]).orderBy("depth").orderBy(byName("name")).execute();
    // A field this reader may not read is neither a column nor a value.
    const ctx = tenantContext(req);
    const hidden = await platform().entities.hiddenFields(ctx.org.id, "core-locations:location", { userId: sessionUser(req)?.id, role: ctx.role });
    await platform().recordAccess.logExport(ctx.org.id, locs.map((l) => ({ kind: "core-locations:location", id: l.id })), { how: "Spreadsheet" });
    res.setHeader("content-type", "text/csv");
    res.setHeader("content-disposition", 'attachment; filename="locations.csv"');
    res.send(placesCsv(locs, hidden));
  }),
);
